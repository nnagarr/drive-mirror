# Exclude Folders & Codebase Fixes Design

**Date:** 2026-12-10
**Scope:** Project (Core sync engine, Safety guards, Main runner/IPC, Renderer UI, plus 6 existing bug fixes)

---

## 1. Intent & Context

Users mirror local folders up to Google Drive using `drive-mirror`. Inside those mirrored folders, there are often specific subfolders containing unimportant or disposable data (caches, build artifacts, scratch assets) that the user does not want backed up because they consume Google Drive storage quota.

This project adds per-mirror **Excluded Folders**—allowing the user to pick specific subfolders inside any mirrored folder (both when adding a new folder and anytime later in its drawer) so they are skipped locally and never stored on Drive—while also fixing 6 confirmed bugs in the existing codebase.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Allow selecting specific subfolders per mirrored folder (`excludedFolders`) via an expandable, lazy-loaded checkbox tree inside the app.
- Allow configuring exclusions both when adding a new folder (before its first backup) and anytime afterwards from the folder's drawer.
- Skip excluded subfolders completely during local scanning (`scanLocal`) and exclude them from `fileCount` and folder creation (`createMissingFolders`).
- When a previously backed-up subfolder is excluded, move its existing Drive copy to Google Drive Trash on the **next sync** (in one API call per top-level excluded Drive folder), leaving the local folder untouched on disk.
- Adjust the 50% count-drop safety guard baseline so excluding a large subfolder does not false-trip the guard, while keeping full protection for the remaining backed-up files.
- Support un-excluding a folder later so it backs up cleanly again on the next sync.
- Fix the 6 existing bugs listed in Section 6.

### Non-Goals
- **No name/glob pattern rules** (e.g., `node_modules` everywhere, `*.tmp`, `.git` across all mirrors) — users pick exact subfolders per mirror.
- **No individual file exclusions** — exclusions apply to folders only.
- **No immediate Drive network call on UI save** — Drive Trash cleanup is deferred until the next sync so editing exclusions works offline, is reversible until sync runs, and is recorded in `RunSummary` / Activity.
- **No permanent deletion on Drive** — `drive-mirror` strictly uses `trash` (`trashed: true`), preserving Drive's 30-day Trash recovery.

### Anti-Goals
- Never delete, move, or modify excluded local folders or files on disk.
- Never allow `diffMirror` to interpret an excluded folder's absence from `scanLocal` as a normal local deletion that leaves stale/conflicting `trashed` records blocking re-inclusion, or trips the safety guard.
- Never download, export, or restore Drive files into an excluded local folder.
- Never follow symlinks or Windows junctions when browsing subfolders in the tree picker.

---

## 3. Constraints

- **Canonical paths:** All mirror-relative paths use `canon()` from `src/core/paths.ts` (forward slashes, Unicode NFC, lowercased for Windows case-insensitivity).
- **Pure core:** Modules under `src/core/` must remain free of Electron and UI dependencies so they run directly in Vitest.
- **IPC contract:** Every channel added in `src/main/ipc.ts` must be exposed in `src/preload/index.ts` and covered by `test/ipc.test.ts`.
- **Exhaustiveness:** `test/exhaustiveness.test.ts` invariants on `diffMirror` and `matchRule` must remain valid and passing.
- **Rebase safety:** During a pending volume rebase (`mergeOnly: true`), no destructive actions (including trashing newly excluded Drive folders) may run.

---

## 4. Approaches Considered

### Approach A: Exclusion-aware scanner + 1-call Drive-folder trash + Guard baseline adjustment *(Chosen)*
1. `scanLocal` skips excluded directories during traversal and omits excluded `knownPaths` from `'absent'`/`'unknown'` marking.
2. `runner.ts` trashes each top-level excluded Drive folder in `drive.dirs` in a single `client.trash(folderId)` call before `diffMirror`, retires any live manifest entries under it as `'gone'`, and removes those subtree entries from `drive` and `mirrorManifest.dirs`.
3. `guards.ts` adjusts `lastCounts` before `checkCountDrop` by subtracting the last known counts of excluded subtrees from their ancestors.
4. `AddMirrorDialog` + `FolderDrawer` + a lazy-loading `FolderTreePicker` handle picking and editing exclusions.

**Tradeoffs:** Slightly more coordination across `localScan.ts`, `guards.ts`, and `runner.ts`, **but** avoids thousands of individual file-trash API calls, prevents broken child-inside-trashed-parent restores on re-inclusion, and preserves accurate safety-guard protection.

### Approach B: Pure diff-level filtering (trash file-by-file)
Let `diffMirror`'s existing `absent -> trash` rule trash every file inside a newly excluded folder one-by-one, then let `planDeletedFolders` trash the empty folders.

**Tradeoffs:** Simpler in `runner.ts`, **but** makes $N+1$ API calls for an $N$-file excluded folder, writes `trashed` retired records whose children would attempt to untrash into a trashed parent folder upon re-inclusion, and still requires guard baseline handling. Rejected.

---

## 5. Architecture & Component Design

### 5.1 Configuration & Normalization (`src/core/mirrorConfig.ts`, `src/main/accountSettings.ts`)

Extend `MirrorConfig` in `src/core/mirrorConfig.ts`:
```ts
export interface MirrorConfig {
  name: string
  root: string
  drivePath: string
  enabled: boolean
  removedAt?: string
  /** Canonical mirror-relative paths of excluded subfolders (e.g. "node_modules", "build/cache"). */
  excludedFolders?: string[]
}
```

Add pure helpers in `src/core/mirrorConfig.ts`:
- `normalizeExcludedFolders(paths: string[]): string[]`:
  - Converts backslashes to `/`, trims leading/trailing `/`, normalizes via `canon()`, drops empty strings or any path containing `.` or `..` segments or illegal Windows/control characters.
  - Deduplicates and collapses redundant descendants: if both `"a"` and `"a/b"` are present, only `"a"` is retained.
  - Returns a sorted `string[]`.
- `isExcludedPath(relPath: string, excludedFolders: readonly string[]): boolean`:
  - Canonicalizes `relPath` (if non-empty; `''` mirror root is never excluded) and returns `true` iff any `ex` in `excludedFolders` satisfies `rel === ex || rel.startsWith(ex + '/')`.

Update `src/main/accountSettings.ts`:
- Replace raw `mergeValue(defaults.mirrors, file.mirrors)` with a sanitizing `readAccountMirrors(file.mirrors)` helper (mirroring `readMirrors` in `settings.ts`) that validates `name`, `root`, `drivePath`, `enabled`, `removedAt`, and normalizes `excludedFolders` (omitting if empty or keeping sanitized `string[]`).

---

### 5.2 Local Scanner (`src/core/localScan.ts`)

Extend `ScanOptions`:
```ts
export interface ScanOptions {
  root: string
  knownPaths: string[]
  /** Mirror-relative subfolder paths to skip completely. */
  excludedFolders?: string[]
}
```
Behavior in `scanLocal(opts)`:
1. Normalize `opts.excludedFolders ?? []` using `normalizeExcludedFolders`.
2. In `walk(absDir, relDir)`: when `entry.isDirectory()` (after symlink/junction check) and `isExcludedPath(rel, excluded)` is `true`, `continue` immediately without recursing into `walk(abs, rel)` and without adding `rel` to `dirs`.
3. In the `knownPaths` pass (lines 155–163): if `isExcludedPath(known, excluded)` is `true`, `continue` without adding `known` to `files` as `'absent'` or `'unknown'`.
4. Result: `local.dirs`, `local.files`, and `local.recursiveCounts` reflect only backed-up folders and files (`local.recursiveCounts['']` becomes the accurate backed-up file count shown in `MirrorCard.fileCount`).

---

### 5.3 Safety Guard Baseline Adjustment (`src/core/guards.ts`, `src/main/runner.ts`)

Add a pure function in `src/core/guards.ts`:
```ts
export function adjustCountsForExclusions(
  lastCounts: Record<string, number>,
  excludedFolders: readonly string[],
): Record<string, number>
```
Algorithm:
1. Normalize `excludedFolders` (so no entry is nested inside another).
2. If empty, return `lastCounts`.
3. Copy `lastCounts` into `adjusted`.
4. For each `ex` of `excluded`:
   - `removed = adjusted[ex] ?? 0`
   - Delete `ex` and every key `k` where `k.startsWith(`${ex}/`)` from `adjusted`.
   - If `removed > 0`, subtract `removed` from every strict ancestor of `ex` (all parent path prefixes plus `''` root) present in `adjusted`, clamping at `0`.
5. Return `adjusted`.

In `runner.ts` (`evaluateLocalGuards`):
- Pass `excludedFolders: config.excludedFolders` into `scanLocal`.
- Pass `adjustCountsForExclusions(mirrorManifest.lastCounts, config.excludedFolders ?? [])` into `checkCountDrop(...)`.
- Note: When `prime()` runs after the user adds a large exclusion, `evaluateLocalGuards` will immediately compute the accurate non-excluded `fileCount` and will not false-trip Guard 3.

---

### 5.4 Drive Cleanup, Diffing & Re-inclusion (`src/main/runner.ts`, `src/core/diff.ts`, `src/core/folderDiff.ts`)

#### Cleanup in `runMirror()` (before `diffMirror`)
When `excluded.length > 0` and `!(mirrorManifest.rebase?.pending ?? false)`:
1. **Top-level Drive folders to trash:** Find all `[dir, folderId]` in `drive.dirs` where `isExcludedPath(dir, excluded)`. Filter to only top-level ones whose parent is NOT also in that matched set (e.g., if `a` and `a/b` are on Drive and `a` is excluded, only trash `a`). Sort deepest-first or parent-only (since only top-level excluded folders are selected, each is independent).
2. For each `{ dir, folderId }`:
   - Call `await account.client.trash(folderId)`.
   - On success:
     - `counts.trashed += 1`
     - `changed.push({ mirror: config.name, relPath: dir, action: 'trash-folder' })`
     - Remove `dir` and all `d` with `d === dir || d.startsWith(dir + '/')` from `drive.dirs`, `drive.dirById`, and `mirrorManifest.dirs`.
     - Remove all `filePath` with `filePath.startsWith(dir + '/')` from `drive.files`.
     - Retire every `mirrorManifest.files[filePath]` under `dir/` as `state: 'gone'` in `mirrorManifest.retired` and delete from `mirrorManifest.files` (persisting via `account.store.appendJournal` so mid-run checkpoints/crashes stay consistent).
   - On failure:
     - Increment `counts.errors += 1`, push `{ code: 'anomaly', relPath: dir, message }` to `reports`, and leave that subtree's manifest entries untouched so the next sync retries trashing it.
3. **Orphaned live manifest entries (no Drive folder present):**
   - For any remaining `[filePath, entry]` in `Object.entries(mirrorManifest.files)` where `isExcludedPath(filePath, excluded)`:
     - Check if a live Drive file still exists at `filePath` in `drive.files` (e.g. a file directly inside an excluded folder whose folder wasn't trashed due to a partial state). If its parent folder wasn't trashed and failed, skip; otherwise if Drive has no file there (already deleted/trashed externally), retire `entry` as `'gone'` and delete from `mirrorManifest.files`.
4. **Why retire as `'gone'`?**
   - On Drive, `listTree` stops at trashed folders (`trashed = false`). If the user later un-excludes the folder, `createMissingFolders` creates a fresh Drive folder and Group D3 (`state === 'gone'`) uploads the local files cleanly into the new folder instead of trying to untrash child files inside a trashed parent folder.

#### Filtering `diffMirror`, `planDeletedFolders`, and `recovered`
- Add `excludedFolders?: string[]` to `DiffInput` (optional, defaults to `[]`) and filter out excluded paths in `diffMirror` (and `matchRule`, returning `['P10']` or skipping excluded paths? Wait: to keep `exhaustiveness.test.ts` clean, excluded paths shouldn't enter the `paths` set in `diffMirror`, and if `runner.ts` filters `drive` / `manifest` or `diffMirror` skips `isExcludedPath(path, excluded)` before dispatch, nothing inside an excluded folder can ever be uploaded, downloaded, or untrashed even during a `mergeOnly` rebase or after a failed folder trash!).
  - Specifically in `diffMirror`: if `excluded.length > 0` and `isExcludedPath(path, excluded)`, `continue` immediately at the top of the `for (const path of paths)` loop.
- In `planDeletedFolders`: accept optional `excludedFolders?: string[]` and skip any `dir` matching `isExcludedPath(dir, excluded)` (excluded folders are handled by the exclusion cleanup step above, and must never be trashed during a rebase or after a failed exclusion trash check).
- In `runner.ts` `buildState()`: filter `mirrorCard.recovered` to omit any retired record whose `path` or `localPath` matches `isExcludedPath(..., config.excludedFolders ?? [])`.

---

### 5.5 IPC & Preload Contract (`src/main/ipc.ts`, `src/main/index.ts`, `src/preload/index.ts`)

1. **`MirrorCard` (`src/main/ipc.ts`):**
   - Add `excludedFolders: string[]` to `MirrorCard` (populated in `runner.ts` `buildState()` and `prime()` from `normalizeExcludedFolders(config.excludedFolders ?? [])`).
2. **Update existing mirror IPC channels:**
   - `drive-mirror:add-mirror`: accept optional `excludedFolders?: string[]`, normalize with `normalizeExcludedFolders`, validate, and store on `MirrorConfig`.
   - `drive-mirror:update-mirror`: accept `{ name: string; drivePath?: string; excludedFolders?: string[] }`. Only call `moveMirrorDestination` if `drivePath !== undefined && existing.drivePath !== drivePath`. When `excludedFolders` is provided, normalize and save, then call `void deps.runner.prime(id)` (or await `deps.runner.prime(id)`) so `MirrorCard.fileCount`, `excludedFolders`, and guard status update right away.
3. **New IPC channel `drive-mirror:list-subfolders`:**
   - Request: `(mirrorRoot: string, relPath?: string)`
   - Response: `{ ok: true; folders: Array<{ name: string; relPath: string; hasChildren: boolean }> } | { ok: false; message: string }`
   - Implementation (`src/main/index.ts` -> `IpcDeps.listSubfolders`):
     - Verify `mirrorRoot` is a valid non-empty directory path (`stat`).
     - Validate `relPath`: canonicalize separators, reject any `.` or `..` segment or path escaping `mirrorRoot` (`resolve(mirrorRoot, relPath)` must equal `mirrorRoot` or start with `mirrorRoot + sep`).
     - Read target directory with `readdir(targetAbs, { withFileTypes: true })`.
     - For each entry: skip symlinks/junctions (`entry.isSymbolicLink()`, plus `lstat` fallback if type is unknown). Keep directories only.
     - For each subdirectory, compute `hasChildren` via `opendir` (iterating entries until the first non-symlink directory is found, then closing early — fast even on large directories).
     - Sort alphabetically (`a.name.localeCompare(b.name)`), return `{ name: entry.name, relPath: childRel, hasChildren }`.
     - Wrap `readdir` errors cleanly into `{ ok: false, message }` (if root is unreadable) or skip unreadable child probe (`hasChildren: false`).
4. **Preload (`src/preload/index.ts`):**
   - Expose `listSubfolders(mirrorRoot: string, relPath?: string)` and update `addMirror` / `updateMirror` types.
   - Add `'drive-mirror:list-subfolders'` to `PRELOAD_CHANNELS` in `test/ipc.test.ts`.

---

### 5.6 UI Design (`AddMirrorDialog.tsx`, `FolderTreePicker.tsx`, `FolderDrawer.tsx`, `FolderRow.tsx`, `App.tsx`)

1. **`FolderTreePicker.tsx` (New component in `src/renderer/components/folder/`):**
   - Props: `root: string`, `excludedFolders: string[]`, `onChange: (next: string[]) => void`, `disabled?: boolean`.
   - On mount (or `root` change), calls `window.driveMirror.listSubfolders(root, '')`.
   - Renders an accessible tree (`role="tree"` / `role="treeitem"`):
     - Each folder row has:
       - Expand/collapse button (`▸` / `▾`) if `hasChildren` (lazy-loads `listSubfolders(root, node.relPath)` on first expand, caches loaded children in component state).
       - Checkbox + folder icon + folder name.
       - **Ancestor exclusion behavior:** If an ancestor is excluded, descendant checkboxes render checked & disabled with an `"Excluded via parent"` hint.
       - **Partial exclusion behavior:** If a non-excluded folder has excluded descendants, set `input.indeterminate = true`.
       - Toggling a folder updates `excludedFolders` through `normalizeExcludedFolders` (so checking a parent collapses child exclusions; unchecking removes the exact path).
     - Displays a compact chip list of currently excluded paths below/above the tree with `×` remove buttons (or `"No folders excluded"`).
   - Handles loading, empty folder (no subfolders), and read-error states cleanly.

2. **`App.tsx` — Adding a folder (`+ Add folder`):**
   - When the user clicks **+ Add folder**:
     1. Call `window.driveMirror.chooseFolder()`. If canceled, do nothing.
     2. Open `AddMirrorDialog` in add mode (`editing = { name: autoMirrorName(chosen), root: chosen, drivePath: suggestDrivePath(...), excludedFolders: [], isNew: true }`), instead of bypassing the dialog.
     3. Inside `AddMirrorDialog` (add mode): user sees the chosen local folder (with option to choose a different one), the Drive destination (`drivePath` editable or displayed), and the `FolderTreePicker` to check off any subfolders to exclude before the first sync!

3. **`FolderDrawer.tsx` & `FolderRow.tsx`:**
   - **`FolderRow.tsx`:** When `(mirror.excludedFolders?.length ?? 0) > 0`, show a subtle pill/metadata tag (e.g. `2 excluded`) alongside the file count.
   - **`FolderDrawer.tsx`:**
     - Add an **Excluded folders** section showing the list of excluded relative paths (or `"None — all subfolders are backed up"`), plus an **Edit exclusions** button (disabled while syncing).
     - Clicking **Edit exclusions** opens `AddMirrorDialog` in edit mode for that mirror (showing Drive destination + `FolderTreePicker` pre-populated with `mirror.excludedFolders`, plus the warning note if `mirror.lastSyncedAt` is set and new exclusions are added: *"Already backed-up folders you exclude will be moved to Google Drive Trash on the next sync. Your local files stay untouched."*).

---

## 6. Existing Codebase Bug Fixes (Included in Scope)

1. **`My Drive/My Drive/...` duplication (`FolderDrawer.tsx` & `App.tsx`):**
   - `runner.ts` populates `mirrorCard.drivePath = \`My Drive/${config.drivePath}\``, while `FolderDrawer.tsx` line 89 renders `` `My Drive/${mirror.drivePath}` `` and `App.tsx` line 530 passes `mirror.drivePath` into `AddMirrorDialog` without stripping `My Drive/`.
   - Fix: Store/strip consistently (`mirror.drivePath.replace(/^My Drive\//, '')` in `FolderDrawer.tsx` and `App.tsx`, or keep `MirrorCard.drivePath` as the bare relative `config.drivePath` and prefix `My Drive/` only at display sites — check `test/status.test.ts` / `test/runner.test.ts` first so no existing test expectations break!).
2. **Missing `await` on `moveFolder` (`src/main/runner.ts` line 1235):**
   - `account.client.moveFolder(folderId, parentId, newName)` returns a `Promise<void>` that is not `await`ed inside `try/catch`. Add `await`.
3. **Journal replay mirror key mismatch (`src/core/sync.ts` line 118 & `src/main/runner.ts`):**
   - `executePlan` currently uses `const mirrorName = basename(ctx.root)`, whereas `manifest.mirrors` and `replayJournal` key by `config.name`. For drive-letter roots (`D:\`) or custom mirror names, journal replay silently drops ops.
   - Fix: Add optional `mirrorName?: string` to `ExecutorContext`, pass `mirrorName: config.name` from `runner.ts`, and fall back to `basename(ctx.root)` only if omitted.
4. **`extraBackupPath` wiped on Save (`src/renderer/components/settings/AppSettings.tsx` line 83):**
   - `saveAppSettings` passes `extraBackupPath: null`, silently wiping any configured backup path when saving other settings.
   - Fix: Omit `extraBackupPath` from the patch (or preserve `settings.extraBackupPath`).
5. **`signOut` race & ignored `installUpdate` result (`src/renderer/App.tsx`):**
   - Line 475: `await window.driveMirror.signOut(id)` before calling `await refresh()`.
   - Lines 405 & 468: handle the `{ ok: false, message }` return value from `window.driveMirror.installUpdate()` and surface `message` via `setError` (and update `DriveMirrorApi['installUpdate']` return type in `preload/index.ts`).
6. **Stale schedule form state on account switch (`src/renderer/components/SchedulePanel.tsx`):**
   - Sync `SchedulePanel`'s `shape` state and `NumberField`'s `draft` state via `useEffect` when `schedule` / `value` changes.

---

## 7. What Is Left to the Builder

- CSS rules in `src/renderer/styles/components.css` using existing design tokens (`tokens.css`) for `FolderTreePicker` (indentation, expand chevrons, disabled-inherited checkbox styling, exclusion chips).
- Exact unit/integration test structure in `test/` covering `mirrorConfig`, `localScan`, `guards`, `diff`, `runner`, `ipc`, `sync` journal mirrorName, and `moveFolder` error handling.
