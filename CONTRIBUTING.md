# Contributing

Thanks for looking at Drive Mirror.

## Getting set up

```bash
npm install
npm test          # the test suite
npm run typecheck # both TypeScript projects
npm run build     # build main, preload, and renderer bundles
npm run dev       # run it from source
npm run dist      # build the Windows installer
```

Node 24 and Windows are the primary development environment. The unit test suite
itself runs anywhere Node does.

## How the code is laid out

- `src/core/` - The pure decision engine: scanning (`localScan.ts`), diffing
  (`diff.ts`, `folderDiff.ts`), exclusion and mirror validation
  (`mirrorConfig.ts`), safety guards (`guards.ts`), atomic manifest/journal
  persistence (`atomic.ts`, `manifest.ts`), plan execution (`sync.ts`), and
  schedule arithmetic (`schedule.ts`). It has no Electron imports, no network
  calls, and no knowledge of the UI.
- `src/drive/` - The only layer that communicates with Google Drive APIs
  (`client.ts`, `httpClient.ts`, `resumable.ts`, `oauth.ts`).
- `src/main/` - The Electron main process: window lifecycle & bounds
  persistence (`window.ts`, `windowState.ts`), system tray (`tray.ts`), typed
  IPC handlers (`ipc.ts`), safe subfolder browsing (`subfolders.ts`), DPAPI
  credential and token storage (`settings.ts`, `accountTokens.ts`), sync runner
  (`runner.ts`), in-app scheduler & wake recovery (`scheduler.ts`,
  `wakeMonitor.ts`), and auto-updater (`updater.ts`).
- `src/preload/` - Secure IPC bridge (`contextIsolation` + `sandbox`) isolating
  the renderer from Node and Electron APIs.
- `src/renderer/` - The React 19 user interface. It cannot read files or reach
  the network directly; it communicates with the main process strictly through
  `window.driveMirror`.
- `test/` - The Vitest test suite, including an invariant exhaustiveness matrix
  (`test/exhaustiveness.test.ts`) over the diff engine states and IPC surface
  symmetry checks (`test/ipc.test.ts`).

## The core invariants

1. **The app must never permanently delete anything from Drive.** Files and
   folders removed locally—or previously synced subfolders that are excluded—are
   moved to the Drive Trash, where Google keeps them for thirty days. The
   `DriveClient` interface has no permanent delete method.
2. **The app must never write outside a folder the user configured.** Every run
   resolves the Drive destination folder first and writes only beneath it.
3. **The app must never mix two Google accounts.** A Drive file ID in one
   account means nothing in another. Account credentials, manifests, mirrors,
   schedules, and run histories remain isolated per account.
4. **Excluded subfolders stay untouched locally and isolated from sync.**
   Excluded folders are skipped during scans, omitted from counts, never
   downloaded into, and their existing Drive copies are trashed while safety
   guard baselines adjust to avoid false trips.
5. **Symlinks and Windows junctions are never followed.** Both `scanLocal` and
   `listSubfolders` skip symbolic links/junctions, and `listSubfolders` rejects
   path traversal outside the mirror root.
6. **No drive letters hardcoded in `src/`.** The application must run cleanly
   across any Windows volume layout, UNC paths, and custom mirror names.
7. **No test writes outside temporary directories.** All test operations use
   isolated temporary folders (`mkdtemp`).
8. **The mirror list is configuration; the manifest is history.** Changing a
   mirror's destination or exclusions does not erase history; write-ahead
   journal entries key by the mirror's config name.
9. **One in-app scheduler per account, with double locking.** Background
   schedules run through the app's own timer/tray lifecycle (legacy Windows
   scheduled tasks are unregistered), serialized by an in-process promise lock
   plus an on-disk `sync.lock` file.
10. **Core modules remain pure.** `src/core` never imports from `electron`.

## Pull requests

- `npm run typecheck`, `npm test`, and `npm run build` must pass cleanly.
  Unused variables and dead code fail the build.
- Every IPC channel registered in `src/main/ipc.ts` must be exposed in
  `src/preload/index.ts` and covered in `test/ipc.test.ts`.
- If you modify a rule in `src/core/diff.ts`, add unit test coverage and
  ensure `test/exhaustiveness.test.ts` passes.
- Keep commits clear, focused, and well-described.
