# Exclude Folders & Codebase Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-mirror folder exclusions (with an expandable lazy-loaded folder tree picker in Add/Edit flows, exclusion-aware scanning/diffing, 1-call Drive folder trashing on the next sync, and safety-guard baseline adjustment) and fix 6 existing bugs across main, core, and renderer.

**Architecture:** `mirrorConfig.ts` normalizes and matches canonical relative `excludedFolders` paths; `localScan.ts` skips excluded directories and excludes them from `absent`/`unknown` marking; `guards.ts` adjusts `lastCounts` for excluded subtrees before checking count drops; `runner.ts` trashes excluded Drive folders once per top-level folder and retires their manifest entries as `gone` while `diff.ts` and `folderDiff.ts` skip excluded paths; `subfolders.ts` + IPC + preload power a React `FolderTreePicker` used in both `AddMirrorDialog` and `FolderDrawer`.

**Tech Stack:** TypeScript, Electron, React 19, Node `fs/promises`, Vitest, `electron-vite`.

**Spec:** [2026-12-10-exclude-folders-design.md](file:///e:/dev/drive-mirror/docs/superpowers/specs/2026-12-10-exclude-folders-design.md)

## Global Constraints

- All mirror-relative paths are canonicalized via `canon()` (`src/core/paths.ts`): forward slashes, Unicode NFC, lowercased.
- `src/core/` modules must remain free of Electron and UI imports.
- Every IPC channel in `src/main/ipc.ts` must be exposed in `src/preload/index.ts` and tested in `test/ipc.test.ts`.
- `test/exhaustiveness.test.ts` invariants must remain valid and passing.
- During a pending rebase (`mergeOnly: true`), no destructive actions (including trashing excluded Drive folders) may run.
- Never permanently delete (`DELETE` API) on Google Drive; only `trash` (`trashed: true`). Never delete or modify local excluded files on disk.
- Never follow symlinks or Windows junctions during scanning or subfolder browsing.

## Review Focus

1. **Nested & mixed-case/backslash exclusions:** Excluding `"A\\B"` then excluding `"a"` must collapse to `["a"]`, and checking an ancestor in the UI must show descendants as inherited-excluded without duplicate paths. Pinned to **Task 1** & **Task 6**.
2. **Large folder exclusion (>50% of mirror files):** Excluding a folder holding >50% of the mirror's previously synced files must not trip `checkCountDrop`, while still tripping if the remaining non-excluded files drop by >50%. Pinned to **Task 2** & **Task 4**.
3. **Partial failure when trashing an excluded Drive folder:** If `client.trash(folderId)` fails during sync, the folder's live manifest entries must NOT be retired/deleted, an error must be reported, and `diffMirror` must still skip excluded paths so nothing is uploaded or downloaded inside it. Pinned to **Task 3** & **Task 4**.
4. **Un-excluding a folder later:** After an excluded Drive folder was trashed and its manifest entries retired as `gone`, removing it from `excludedFolders` must cleanly re-create the folder on Drive and upload its local files without attempting to untrash children inside a trashed parent folder. Pinned to **Task 4**.
5. **Path traversal & symlink/junction escape in `list-subfolders`:** Passing `../` or an absolute path as `relPath` must be rejected with `{ ok: false, message }`, and symlinks/junctions inside the mirror must be omitted from the folder tree. Pinned to **Task 5**.

---

### Task 1: Config Normalization & Account Settings Sanitization

**Files:**
- Modify: `src/core/mirrorConfig.ts`
- Modify: `src/main/accountSettings.ts`
- Test: `test/mirrorConfig.test.ts`
- Test: `test/accountSettingsData.test.ts`

**Interfaces:**
- Consumes: `canon` (`src/core/paths.ts`)
- Produces:
  - `MirrorConfig.excludedFolders?: string[]` (`src/core/mirrorConfig.ts`)
  - `normalizeExcludedFolders(paths: readonly string[]): string[]` (`src/core/mirrorConfig.ts`)
  - `isExcludedPath(relPath: string, excludedFolders: readonly string[]): boolean` (`src/core/mirrorConfig.ts`)
  - Sanitized `mirrors` parsing in `createAccountSettingsStore` (`src/main/accountSettings.ts`)

- [ ] **Step 1: Write failing tests in `test/mirrorConfig.test.ts` and `test/accountSettingsData.test.ts`**

In `test/mirrorConfig.test.ts`:
```ts
import {
  isExcludedPath,
  normalizeExcludedFolders,
} from '../src/core/mirrorConfig'

it('normalizes, deduplicates, sorts, and collapses nested excluded folders', () => {
  expect(
    normalizeExcludedFolders([
      'Build\\Cache\\',
      '/node_modules/',
      'a/b/c',
      'A',
      '',
      '.',
      '../escape',
      'bad:name',
      'NODE_MODULES',
    ]),
  ).toEqual(['a', 'build/cache', 'node_modules'])
})

it('matches exact excluded folders and their descendants, never sibling prefixes or root', () => {
  const excluded = ['cache', 'src/temp']
  expect(isExcludedPath('', excluded)).toBe(false)
  expect(isExcludedPath('Cache', excluded)).toBe(true)
  expect(isExcludedPath('cache/sub/file.bin', excluded)).toBe(true)
  expect(isExcludedPath('cache2/file.bin', excluded)).toBe(false)
  expect(isExcludedPath('src/TEMP/x.txt', excluded)).toBe(true)
  expect(isExcludedPath('src/temporary/x.txt', excluded)).toBe(false)
})
```

In `test/accountSettingsData.test.ts`:
```ts
it('sanitizes mirror configs and normalizes excludedFolders on read', async () => {
  const root = await tempRoot()
  await mkdir(accountDir(root, 'acc_x'), { recursive: true })
  await writeFile(
    accountSettingsPath(root, 'acc_x'),
    JSON.stringify({
      ...defaultAccountSettings(),
      mirrors: [
        { name: 'Docs', root: 'D:\\Docs', drivePath: 'Docs', enabled: true, excludedFolders: ['Cache\\Sub', 'cache', 123] },
        { name: '', root: 'D:\\Bad' },
      ],
    }),
    'utf8',
  )
  const s = await createAccountSettingsStore(root).read('acc_x')
  expect(s.mirrors).toEqual([
    { name: 'Docs', root: 'D:\\Docs', drivePath: 'Docs', enabled: true, excludedFolders: ['cache'] },
  ])
  await rm(root, { recursive: true, force: true })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/mirrorConfig.test.ts test/accountSettingsData.test.ts`
Expected: FAIL (`normalizeExcludedFolders` and `isExcludedPath` not exported; `mirrors` not sanitized).

- [ ] **Step 3: Implement `MirrorConfig.excludedFolders`, `normalizeExcludedFolders`, `isExcludedPath`, and `readAccountMirrors`**

- In `src/core/mirrorConfig.ts`:
  - Add `excludedFolders?: string[]` to `MirrorConfig`.
  - Implement `normalizeExcludedFolders(paths: readonly string[]): string[]`:
    - For each entry: replace `\` with `/`, strip leading/trailing `/`, split segments and reject if empty or any segment is `.` or `..` or fails `ILLEGAL_SEGMENT_CHARS` / `CONTROL_CHARS` / trailing space or dot. Canonicalize with `canon()`.
    - Deduplicate, sort lexicographically (`a.localeCompare(b)` or `< / >`), and drop any path `p` when a strictly shorter entry `parent` in the list satisfies `p.startsWith(parent + '/')`.
  - Implement `isExcludedPath(relPath: string, excludedFolders: readonly string[]): boolean`:
    - Return `false` if `relPath === ''` or `excludedFolders.length === 0`.
    - Canonicalize `rel = canon(relPath).replace(/^\/+|\/+$/g, '')`; return `excludedFolders.some((ex) => rel === ex || rel.startsWith(`${ex}/`))`.
- In `src/main/accountSettings.ts`:
  - Add `readAccountMirrors(value: unknown): MirrorConfig[]` validating `name`, `root`, `drivePath` (fallback `name`), `enabled === true`, optional `removedAt`, and optional `excludedFolders` (filter strings -> `normalizeExcludedFolders`, only attach `excludedFolders` property when `normalized.length > 0`).
  - Use `readAccountMirrors(file.mirrors)` in `createAccountSettingsStore.read`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/mirrorConfig.test.ts test/accountSettingsData.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/mirrorConfig.ts src/main/accountSettings.ts test/mirrorConfig.test.ts test/accountSettingsData.test.ts
git commit -m "feat(core,settings): add excludedFolders config normalization and sanitization"
```

---

### Task 2: Exclusion-Aware Local Scanner & Safety Guard Baseline Adjustment

**Files:**
- Modify: `src/core/localScan.ts`
- Modify: `src/core/guards.ts`
- Test: `test/localScan.test.ts`
- Test: `test/guards.test.ts`

**Interfaces:**
- Consumes: `normalizeExcludedFolders`, `isExcludedPath` (`src/core/mirrorConfig.ts`)
- Produces:
  - `ScanOptions.excludedFolders?: string[]` (`src/core/localScan.ts`)
  - `adjustCountsForExclusions(lastCounts: Record<string, number>, excludedFolders: readonly string[]): Record<string, number>` (`src/core/guards.ts`)

- [ ] **Step 1: Write failing tests in `test/localScan.test.ts` and `test/guards.test.ts`**

In `test/localScan.test.ts`:
```ts
it('skips excluded directories, omits them from counts/dirs, and does not mark knownPaths inside them as absent', async () => {
  await mkdir(join(root, 'keep'), { recursive: true })
  await mkdir(join(root, 'cache', 'nested'), { recursive: true })
  await writeFile(join(root, 'keep', 'a.txt'), 'a')
  await writeFile(join(root, 'cache', 'b.txt'), 'b')
  await writeFile(join(root, 'cache', 'nested', 'c.txt'), 'c')

  const tree = await scanLocal({
    root,
    knownPaths: [canon('keep/a.txt'), canon('cache/b.txt'), canon('cache/old.txt')],
    excludedFolders: ['Cache'],
  })

  expect(tree.dirs.has('keep')).toBe(true)
  expect(tree.dirs.has('cache')).toBe(false)
  expect(tree.dirs.has('cache/nested')).toBe(false)
  expect(tree.files.has('keep/a.txt')).toBe(true)
  expect(tree.files.has('cache/b.txt')).toBe(false)
  expect(tree.files.has('cache/old.txt')).toBe(false)
  expect(tree.recursiveCounts['']).toBe(1)
  expect(tree.recursiveCounts['cache']).toBeUndefined()
})
```

In `test/guards.test.ts`:
```ts
import { adjustCountsForExclusions } from '../src/core/guards'

it('adjusts lastCounts across ancestors when folders are excluded so large exclusions do not trip checkCountDrop', () => {
  const lastCounts = { '': 100, src: 20, 'src/node_modules': 80, 'src/node_modules/pkg': 80 }
  const adjusted = adjustCountsForExclusions(lastCounts, ['src/node_modules', 'src/node_modules/pkg'])
  expect(adjusted).toEqual({ '': 20, src: 20 })
  expect(checkCountDrop(adjusted, { '': 20, src: 20 }, 5)).toEqual([])
  // Still trips if remaining files drop >50%
  expect(checkCountDrop(adjusted, { '': 5, src: 5 }, 5).map((h) => h.dir).sort()).toEqual(['', 'src'])
})

it('clamps adjusted ancestor counts at zero when lastCounts are stale', () => {
  const adjusted = adjustCountsForExclusions({ '': 5, sub: 10 }, ['sub'])
  expect(adjusted).toEqual({ '': 0 })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/localScan.test.ts test/guards.test.ts`
Expected: FAIL (`excludedFolders` ignored; `adjustCountsForExclusions` not defined).

- [ ] **Step 3: Implement exclusion skipping in `src/core/localScan.ts` and `adjustCountsForExclusions` in `src/core/guards.ts`**

- In `src/core/localScan.ts`:
  - Normalize `const excluded = normalizeExcludedFolders(opts.excludedFolders ?? [])`.
  - In `walk()`: when `entry.isDirectory()`, if `isExcludedPath(rel, excluded)` is true, `continue` before calling `walk(abs, rel)`.
  - In the `knownPaths` loop: if `isExcludedPath(known, excluded)` is true, `continue`.
- In `src/core/guards.ts`:
  - Implement `adjustCountsForExclusions(lastCounts, excludedFolders)` using `normalizeExcludedFolders`:
    - Return `lastCounts` if normalized list is empty.
    - Copy `lastCounts` into `adjusted`.
    - For each `ex` in normalized list: read `removed = adjusted[ex] ?? 0`; delete `ex` and any key starting with `${ex}/`; if `removed > 0`, walk strict ancestor directories of `ex` (splitting on `/` and prefix-joining down to `''`) and subtract `removed` from any ancestor present in `adjusted`, clamped to `Math.max(0, ...)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/localScan.test.ts test/guards.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/localScan.ts src/core/guards.ts test/localScan.test.ts test/guards.test.ts
git commit -m "feat(core): skip excluded folders in localScan and adjust guard baseline"
```

---

### Task 3: Diff & Folder-Diff Exclusion Filtering + `executePlan` `mirrorName` Fix

**Files:**
- Modify: `src/core/diff.ts`
- Modify: `src/core/folderDiff.ts`
- Modify: `src/core/sync.ts`
- Test: `test/diff.test.ts`
- Test: `test/folderDiff.test.ts`
- Test: `test/sync.test.ts`
- Verify: `test/exhaustiveness.test.ts`

**Interfaces:**
- Consumes: `normalizeExcludedFolders`, `isExcludedPath` (`src/core/mirrorConfig.ts`)
- Produces:
  - `DiffInput.excludedFolders?: string[]` (`src/core/diff.ts`)
  - `planDeletedFolders(driveDirs, local, excludedFolders?: readonly string[])` (`src/core/folderDiff.ts`)
  - `ExecutorContext.mirrorName?: string` (`src/core/sync.ts`)

- [ ] **Step 1: Write failing tests in `test/diff.test.ts`, `test/folderDiff.test.ts`, and `test/sync.test.ts`**

In `test/diff.test.ts`:
```ts
it('ignores local, Drive, and manifest paths inside excludedFolders', async () => {
  const local = localTree({ 'cache/a.txt': { state: 'present', md5: 'm1' }, 'keep.txt': { state: 'present', md5: 'm2' } })
  const drive = driveTree([{ id: 'D1', name: 'b.txt', parentPath: 'cache' }])
  const manifest = mirrorManifest('E:\\Docs', {
    'cache/c.txt': liveEntry('cache/c.txt', 'D2'),
  })

  const plan = await diffMirror({
    local,
    drive,
    manifest,
    io: stubIo(),
    mergeOnly: false,
    driveWins: false,
    excludedFolders: ['cache'],
  })

  expect(plan.steps.filter((s) => s.action && s.action.relPath.startsWith('cache/'))).toEqual([])
  expect(plan.steps.some((s) => s.action?.relPath === 'keep.txt' && s.action.kind === 'upload')).toBe(true)
})
```

In `test/folderDiff.test.ts`:
```ts
it('skips excluded Drive folders when planning deleted folders', () => {
  const driveDirs = new Map([
    ['cache', 'DIR_CACHE'],
    ['cache/sub', 'DIR_SUB'],
    ['gone', 'DIR_GONE'],
  ])
  const local = localTree()

  expect(planDeletedFolders(driveDirs, local, ['cache'])).toEqual([
    { relPath: 'gone', driveFolderId: 'DIR_GONE' },
  ])
})
```

In `test/sync.test.ts`:
```ts
it('records journal entries under ExecutorContext.mirrorName when provided (e.g. Drive D for D:\\)', async () => {
  const box = await sandbox()
  await localFile(box.root, 'a.txt')
  const p = plan([
    {
      action: { kind: 'upload', relPath: 'a.txt', localPath: 'a.txt', md5: 'm1', size: 11 },
      ops: [{ op: 'set-file', path: 'a.txt', entry: { displayPath: 'a.txt', driveFileId: '', driveMd5: null, driveModifiedTime: '', driveMimeType: 'application/octet-stream', exportMime: null, localPath: 'a.txt', localMd5: 'm1', localSize: 11, localMtimeMs: 1 } }],
    },
  ])

  await executePlan(p, {
    client: box.client,
    store: box.store,
    manifest: box.manifest,
    root: box.root,
    mirrorName: 'Drive D',
  })

  expect(box.store.journal.some((op) => op.op === 'change' && op.mirror === 'Drive D')).toBe(true)
  expect(box.store.journal.some((op) => op.op === 'intent' && op.mirror === 'Drive D')).toBe(true)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/diff.test.ts test/folderDiff.test.ts test/sync.test.ts`
Expected: FAIL on the 3 new tests.

- [ ] **Step 3: Implement changes in `src/core/diff.ts`, `src/core/folderDiff.ts`, and `src/core/sync.ts`**

- In `src/core/diff.ts`:
  - Add `excludedFolders?: string[]` to `DiffInput`.
  - In `diffMirror`: normalize `const excluded = normalizeExcludedFolders(input.excludedFolders ?? [])`; inside `for (const path of paths)`, if `excluded.length > 0 && isExcludedPath(path, excluded)` then `continue`. (Also update `matchRule` if `excludedFolders` is passed so `matchRule` and `diffMirror` stay aligned.)
- In `src/core/folderDiff.ts`:
  - Add optional 3rd param `excludedFolders: readonly string[] = []` to `planDeletedFolders`; normalize with `normalizeExcludedFolders` and skip `dir` if `isExcludedPath(dir, excluded)`.
- In `src/core/sync.ts`:
  - Add `mirrorName?: string` to `ExecutorContext`.
  - Line 118: `const mirrorName = ctx.mirrorName ?? basename(ctx.root)`.

- [ ] **Step 4: Run tests including exhaustiveness to verify they pass**

Run: `npx vitest run test/diff.test.ts test/folderDiff.test.ts test/sync.test.ts test/exhaustiveness.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/diff.ts src/core/folderDiff.ts src/core/sync.ts test/diff.test.ts test/folderDiff.test.ts test/sync.test.ts
git commit -m "feat(core): filter excluded paths in diff/folderDiff and fix journal mirrorName"
```

---

### Task 4: Runner Drive-Folder Cleanup, Guard & Recovered Integration, and `await moveFolder` Fix

**Files:**
- Modify: `src/main/ipc.ts` (add `excludedFolders: string[]` to `MirrorCard`)
- Modify: `src/main/runner.ts`
- Test: `test/runner.test.ts`

**Interfaces:**
- Consumes: `normalizeExcludedFolders`, `isExcludedPath` (`src/core/mirrorConfig.ts`), `adjustCountsForExclusions` (`src/core/guards.ts`), `ExecutorContext.mirrorName` (`src/core/sync.ts`)
- Produces:
  - `MirrorCard.excludedFolders: string[]` (`src/main/ipc.ts`)
  - Cleanup of excluded Drive folders (`trash` + retire as `'gone'`) in `runner.ts`
  - Awaited `moveFolder` in `moveMirrorDestination` (`src/main/runner.ts`)

- [ ] **Step 1: Write failing tests in `test/runner.test.ts`**

Add tests covering:
1. Initial sync skips excluded folders (never creates folder or uploads files inside them; `MirrorCard.fileCount` and `MirrorCard.excludedFolders` reflect only non-excluded files).
2. Excluding a folder that was previously backed up (even holding >50% of files) does NOT trip the safety guard, trashes the top-level excluded Drive folder in 1 call, retires its manifest entries as `'gone'`, logs `'trash-folder'` in `RunSummary.changed`, and leaves the local files untouched on disk.
3. If `client.trash` rejects for an excluded Drive folder, `counts.errors` increments, manifest entries under that folder remain intact for retry on next sync, and excluded files are NOT uploaded/downloaded.
4. Re-including (un-excluding) a previously excluded folder creates a fresh Drive folder and re-uploads local files cleanly.
5. During a pending volume rebase (`rebase.pending === true`), excluded Drive folders are NOT trashed.
6. `moveMirrorDestination` awaits `client.moveFolder` and returns `{ ok: false, message }` without updating `mirrorManifest.drivePath` when `moveFolder` rejects.
7. `buildState` omits recovered files whose paths fall inside `excludedFolders`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/runner.test.ts`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement changes in `src/main/ipc.ts` and `src/main/runner.ts`**

- In `src/main/ipc.ts`: add `excludedFolders: string[]` to `MirrorCard` (and initialize `excludedFolders: []` in `runner.ts` `card()`).
- In `src/main/runner.ts`:
  - In `buildState` and `prime`: set `mirrorCard.excludedFolders = normalizeExcludedFolders(config.excludedFolders ?? [])`.
  - In `buildState`: filter `mirrorCard.recovered` to exclude records where `isExcludedPath(record.localPath ?? record.path, mirrorCard.excludedFolders)` is `true`.
  - In `evaluateLocalGuards`: pass `excludedFolders: config.excludedFolders` to `scanLocal`, and pass `adjustCountsForExclusions(mirrorManifest.lastCounts, config.excludedFolders ?? [])` to `checkCountDrop`.
  - In `runMirror`:
    - Compute `const excluded = normalizeExcludedFolders(config.excludedFolders ?? [])`.
    - Pass `excludedFolders: excluded` to `createMissingFolders`? Wait: `scanLocal` already excluded them from `local.dirs`, so `createMissingFolders` won't see them!
    - Before `diffMirror` (and only if `excluded.length > 0 && !(mirrorManifest.rebase?.pending ?? false)`):
      - Find top-level excluded Drive folders in `drive.dirs`: all `[dir, id]` where `isExcludedPath(dir, excluded)` and no strict ancestor in `drive.dirs` also satisfies `isExcludedPath(ancestor, excluded)`.
      - Track `failedExcludedRoots: string[] = []`.
      - For each `{ dir, id }`: try `await account.client.trash(id)`. On success: `counts.trashed += 1`, `changed.push({ mirror: config.name, relPath: dir, action: 'trash-folder' })`, remove `dir` and `dir/*` from `drive.dirs`, `drive.dirById`, `mirrorManifest.dirs`, remove `dir/*` from `drive.files`, and retire all `mirrorManifest.files` keys matching `p === dir || p.startsWith(`${dir}/`)` via `set-retired` (`state: 'gone'`) + `del-file` + `account.store.appendJournal`. On failure: `counts.errors += 1`, push anomaly report, push `dir` to `failedExcludedRoots`.
      - Also check any remaining `mirrorManifest.files` entries matching `isExcludedPath(path, excluded)` that are NOT under `failedExcludedRoots` and NOT present in `drive.files` (already gone on Drive) and retire them as `'gone'` + `del-file` + journal.
    - Pass `excludedFolders: excluded` to `diffMirror(...)` and `planDeletedFolders(drive.dirs, local, excluded)`.
    - Pass `mirrorName: config.name` in `executePlan` context (`sync.ts`).
  - In `moveMirrorDestination`: add `await` to `await account.client.moveFolder(folderId, parentId, newName)` on line 1235.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/runner.test.ts test/status.test.ts`
Expected: PASS. (Check any existing test helper creating `MirrorCard` mocks in `test/status.test.ts` / `test/ipc.test.ts` — keep `excludedFolders?: string[]` or update fixtures if TS requires `excludedFolders`; making `excludedFolders?: string[]` on `MirrorCard` or updating fixtures cleanly avoids breaking existing tests—check `npm run typecheck`!)

- [ ] **Step 5: Commit**

```bash
git add src/main/ipc.ts src/main/runner.ts test/runner.test.ts
git commit -m "feat(runner): trash excluded Drive folders cleanly, adjust guards, and await moveFolder"
```

---

### Task 5: Subfolder Listing Service, IPC Handlers, & Preload Bridge

**Files:**
- Create: `src/main/subfolders.ts`
- Modify: `src/main/ipc.ts`
- Modify: `src/main/index.ts`
- Modify: `src/preload/index.ts`
- Create: `test/subfolders.test.ts`
- Modify: `test/ipc.test.ts`

**Interfaces:**
- Consumes: `normalizeExcludedFolders` (`src/core/mirrorConfig.ts`), `canon` (`src/core/paths.ts`)
- Produces:
  - `listSubfolders(mirrorRoot: string, relPath?: string): Promise<ListSubfoldersResult>` (`src/main/subfolders.ts`)
  - IPC channels: `'drive-mirror:list-subfolders'`, updated `'drive-mirror:add-mirror'` and `'drive-mirror:update-mirror'` (`src/main/ipc.ts`, `src/preload/index.ts`)

- [ ] **Step 1: Write failing tests in `test/subfolders.test.ts` and `test/ipc.test.ts`**

In `test/subfolders.test.ts`:
- Lists only subdirectories (skips files), computes `hasChildren` accurately, sorts alphabetically.
- Skips symlinks and Windows junctions (`symlink(..., 'junction')`).
- Rejects `relPath` with `..` traversal or absolute paths (`../outside`, `C:\\Windows`) returning `{ ok: false, message }`.
- Returns `{ ok: false, message }` when `mirrorRoot` does not exist or is not a directory.

In `test/ipc.test.ts`:
- Add `'drive-mirror:list-subfolders'` to `PRELOAD_CHANNELS` and `listSubfolders` stub to `stubDeps()`.
- Test `drive-mirror:add-mirror` normalizes and saves `excludedFolders`.
- Test `drive-mirror:update-mirror` updates `excludedFolders` without calling `moveMirrorDestination` when `drivePath` is unchanged, and triggers `runner.prime(id)`.
- Test `drive-mirror:list-subfolders` delegates to `deps.listSubfolders`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/subfolders.test.ts test/ipc.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/main/subfolders.ts`, update `src/main/ipc.ts`, `src/main/index.ts`, and `src/preload/index.ts`**

- `src/main/subfolders.ts`:
  - Export `SubfolderNode = { name: string; relPath: string; hasChildren: boolean }` and `ListSubfoldersResult = { ok: true; folders: SubfolderNode[] } | { ok: false; message: string }`.
  - Validate `mirrorRoot` is an existing directory via `stat`.
  - Validate `relPath`: reject if `isAbsolute(relPath)`, contains `..` or `.` segments, or `resolve(rootAbs, relPath)` escapes `rootAbs`.
  - Read `readdir(targetAbs, { withFileTypes: true })`; skip symlinks/junctions (`entry.isSymbolicLink()`, plus `lstat` check when dirent type unknown); for directories check `hasSubdir(childAbs)` via `opendir` closing on first real subdirectory; sort case-insensitively (`a.name.localeCompare(b.name)`); return `{ ok: true, folders }`.
- `src/main/ipc.ts`:
  - Add `listSubfolders(mirrorRoot: string, relPath?: string): Promise<ListSubfoldersResult>` to `IpcDeps`.
  - Register `ipcMain.handle('drive-mirror:list-subfolders', (_event, mirrorRoot: string, relPath?: string) => deps.listSubfolders(mirrorRoot, relPath))`.
  - In `drive-mirror:add-mirror`: accept `excludedFolders?: string[]`, normalize via `normalizeExcludedFolders`, save on mirror config (`excludedFolders` omitted if empty, or stored if non-empty), and `void deps.runner.prime(id)`.
  - In `drive-mirror:update-mirror`: accept `{ name: string; drivePath?: string; excludedFolders?: string[] }`. Default `nextDrivePath = config.drivePath ?? existing.drivePath`. Move Drive destination only when `nextDrivePath !== existing.drivePath`. Normalize `excludedFolders` when provided; update mirror config; call `await deps.runner.prime(id)`.
- `src/main/index.ts`: wire `listSubfolders` into `registerIpc`.
- `src/preload/index.ts`: add `listSubfolders` and update `addMirror` / `updateMirror` signatures + `installUpdate` return type (`Promise<{ ok: boolean; message?: string }>`).

- [ ] **Step 4: Run tests & typecheck to verify they pass**

Run: `npx vitest run test/subfolders.test.ts test/ipc.test.ts; npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/subfolders.ts src/main/ipc.ts src/main/index.ts src/preload/index.ts test/subfolders.test.ts test/ipc.test.ts
git commit -m "feat(ipc): add list-subfolders service and wire excludedFolders through IPC/preload"
```

---

### Task 6: UI Components (`FolderTreePicker`, `AddMirrorDialog`, `FolderDrawer`, `FolderRow`) & Renderer Bug Fixes

**Files:**
- Create: `src/renderer/components/folder/FolderTreePicker.tsx`
- Modify: `src/renderer/components/AddMirrorDialog.tsx`
- Modify: `src/renderer/components/folder/FolderDrawer.tsx`
- Modify: `src/renderer/components/overview/FolderRow.tsx`
- Modify: `src/renderer/App.tsx`
- Modify: `src/renderer/components/settings/AppSettings.tsx`
- Modify: `src/renderer/components/SchedulePanel.tsx`
- Modify: `src/renderer/styles/components.css`

**Interfaces:**
- Consumes: `window.driveMirror.listSubfolders`, `addMirror`, `updateMirror`, `normalizeExcludedFolders`, `isExcludedPath` (`src/core/mirrorConfig.ts`), `MirrorCard.excludedFolders`
- Produces: Complete UI for picking/editing excluded folders + fixes for `My Drive/` duplication, `extraBackupPath` preservation, `signOut` await, `installUpdate` error handling, and `SchedulePanel` prop sync.

- [ ] **Step 1: Create `src/renderer/components/folder/FolderTreePicker.tsx`**

- Props: `{ root: string; excludedFolders: string[]; onChange: (next: string[]) => void; disabled?: boolean }`.
- Loads top-level subfolders on mount / `root` change via `window.driveMirror.listSubfolders(root, '')`.
- Supports expanding/collapsing nodes (`▸`/`▾`), lazy-loading children once and caching in state (`childrenByPath`).
- Checkbox states:
  - Inherited exclusion (strict ancestor in `excludedFolders`): checked, `disabled={true}`, with badge `"Excluded via parent"`.
  - Direct exclusion (`excludedFolders.includes(canonPath)`): checked.
  - Partial exclusion (non-excluded folder has an excluded descendant in `excludedFolders`): `input.indeterminate = true` via ref callback.
  - Toggle adds/removes path and normalizes via `normalizeExcludedFolders`.
- Shows chip list of currently excluded paths above/below the tree with `×` buttons to quickly un-exclude.

- [ ] **Step 2: Update `AddMirrorDialog.tsx`, `FolderDrawer.tsx`, `FolderRow.tsx`, and `App.tsx`**

- `AddMirrorDialog.tsx`:
  - Accept `mirror?: { name: string; root: string; drivePath: string; excludedFolders?: string[] }`, `initialRoot?: string` (or pass `isNew` flag in `mirror`/separate prop so `App.tsx` can open the dialog pre-filled with the folder picked from `chooseFolder()`!).
  - Cleanest prop shape:
    ```ts
    export interface AddMirrorDialogProps {
      mode: 'add' | 'edit'
      initial: { name: string; root: string; drivePath: string; excludedFolders: string[]; hasSynced?: boolean }
      onClose: () => void
      onSave: (config: { name: string; root: string; drivePath: string; excludedFolders: string[] }) => Promise<{ ok: true } | { ok: false; message: string }>
    }
    ```
  - Render `<FolderTreePicker root={root} excludedFolders={excludedFolders} onChange={setExcludedFolders} disabled={busy} />` in both `add` and `edit` modes.
  - In `edit` mode, if `initial.hasSynced` and `excludedFolders` gained new entries compared to `initial.excludedFolders`, show inline notice: `"Already backed-up folders you exclude will be moved to Google Drive Trash on the next sync. Your local files stay untouched."`
- `FolderDrawer.tsx`:
  - Fix line 89: `{`My Drive/${mirror.drivePath.replace(/^My Drive\//, '')}`}` (no more `My Drive/My Drive/...`).
  - Fix line 84: pass `mirror.drivePath.replace(/^My Drive\//, '')` to `onChangeDrive`.
  - Add **Excluded folders** section displaying `(mirror.excludedFolders ?? [])` chips/list (or `"None — all subfolders are backed up"`) and an **Edit exclusions** button (`onEditExclusions`, disabled while syncing).
- `FolderRow.tsx`:
  - When `(mirror.excludedFolders?.length ?? 0) > 0`, show `${mirror.excludedFolders!.length} excluded` pill/meta next to file count.
- `App.tsx`:
  - Update `addFolder()` to call `chooseFolder()` and then open `AddMirrorDialog` in `'add'` mode pre-filled with `{ name, root: chosen, drivePath: suggestDrivePath(name), excludedFolders: [] }`.
  - Fix `onChangeDrive` / `onEditExclusions` to pass `drivePath: mirror.drivePath.replace(/^My Drive\//, '')` and `excludedFolders: mirror.excludedFolders ?? []`, `hasSynced: mirror.lastSyncedAt !== null`.
  - Fix `onSignOut`: `async () => { const id = settings.currentAccountId; if (id) await window.driveMirror.signOut(id); await refresh() }`.
  - Fix `onInstallUpdate` (in `Sidebar` and `SettingsPage`): check `const res = await window.driveMirror.installUpdate(); if (res && !res.ok && res.message) setError(res.message)`.

- [ ] **Step 3: Fix `AppSettings.tsx` & `SchedulePanel.tsx` and add CSS in `components.css`**

- `AppSettings.tsx`: omit `extraBackupPath: null` from `onSaveSettings` payload (lines 80–86) so existing `extraBackupPath` is preserved.
- `SchedulePanel.tsx`: add `useEffect(() => { setShape(schedule.shape) }, [schedule.shape])` and in `NumberField` add `useEffect(() => { setDraft(String(value)) }, [value])` so switching accounts refreshes form state.
- `src/renderer/styles/components.css`: add styles for `.folder-tree`, `.folder-tree__row`, `.folder-tree__toggle`, `.folder-tree__label`, `.folder-tree__badge`, `.exclusion-chips`, `.exclusion-chip`, `.folder-row__excluded` matching existing CSS variables in `tokens.css`.

- [ ] **Step 4: Run full verification gates**

Run:
- `npm run typecheck` -> Expected: `ok tsconfig.node.json`, `ok tsconfig.web.json`.
- `npm test` -> Expected: all test files and tests pass.
- `npm run build` -> Expected: `electron-vite build` succeeds cleanly for main, preload, and renderer.

- [ ] **Step 5: Commit**

```bash
git add src/renderer/components/folder/FolderTreePicker.tsx src/renderer/components/AddMirrorDialog.tsx src/renderer/components/folder/FolderDrawer.tsx src/renderer/components/overview/FolderRow.tsx src/renderer/App.tsx src/renderer/components/settings/AppSettings.tsx src/renderer/components/SchedulePanel.tsx src/renderer/styles/components.css
git commit -m "feat(ui): add FolderTreePicker for exclusions and fix drawer, settings, and app bugs"
```

---

## Self-Review Check

- **Spec coverage:** Every section of `2026-12-10-exclude-folders-design.md` (5.1–5.6 and all 6 fixes in §6) maps directly to Tasks 1–6.
- **Type consistency:** `MirrorConfig.excludedFolders`, `normalizeExcludedFolders`, `isExcludedPath`, `adjustCountsForExclusions`, `MirrorCard.excludedFolders`, `ExecutorContext.mirrorName`, `listSubfolders`, and `AddMirrorDialogProps` match across all tasks.
- **Review Focus coverage:** All 5 failure modes are explicitly pinned with tests in Tasks 1–5.
