# Drive Mirror

Mirrors folders on your computer up to Google Drive, so that a second
machine - or a lost laptop - still has your work.

[![CI](https://github.com/nnagarr/drive-mirror/actions/workflows/ci.yml/badge.svg)](https://github.com/nnagarr/drive-mirror/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

You choose the folders. Each one is mirrored to a folder under `My Drive`,
and the app keeps them backed up manually or on a schedule while open or
minimized to the system tray.

Files are matched by their **full relative path**, never by their name alone.
Two files called `final.psd` in different folders are two different files,
and the app never guesses which one it means.

## What it will not do

- **It never permanently deletes anything from Drive.** A file or folder you
  delete locally (or a previously synced subfolder you exclude) is moved to
  the **Drive Trash**, where Google keeps it for thirty days before purging
  it. If you remove something by accident, it remains recoverable in Drive
  Trash.
- **It never overwrites a Google-native file.** A Google Doc, Sheet, Slide, or
  Drawing is never uploaded over and never trashed. The app keeps a local
  *export* of it (`.pdf`, `.csv`, `.png`), which it can regenerate anytime.
- **It never writes outside a folder you gave it.** Every run resolves the
  Drive destination folder first and writes only inside it.
- **It never keeps a duplicate local copy.** Nothing is archived locally: a
  file that changes replaces its Drive copy, and a file removed locally goes
  to the Drive Trash.
- **It never follows symbolic links or Windows junctions.** Links and
  junctions are skipped during scanning and subfolder browsing so syncs stay
  strictly inside each configured root.
- **It never mixes two Google accounts.** Each account has its own folders,
  schedule, manifest, and credentials, and one account's sign-in is never
  used with another account's manifest.

> **Replacing a file is not reversible.** Drive keeps no version history here
> for ordinary files, so the previous version on Drive is overwritten once a
> new one goes up.

## Adding and managing folders

Press **+ Add folder** on the **Home** tab, pick a folder on your computer,
review its destination path under `My Drive`, and optionally select any
subfolders to exclude before saving.

- **Non-overlapping roots:** A folder nested inside (or containing) another
  mirrored folder cannot be added, so files are never synced twice.
- **Folder sorting and filtering:** **Home** provides filter tabs (**All**,
  **Needs you**, **Paused**) and a sort selector (**Sort: A–Z** or
  **Sort: Order added**, defaulting to alphabetical order across restarts).
- **Folder drawer (`Edit` / `Review`):** Opens a side drawer for any folder to
  change its Drive destination (moving the existing folder on Drive without
  re-uploading files), edit excluded subfolders, **Pause** / **Resume**,
  sync that folder individually, recover files restored from Drive Trash
  (**Waiting to come back**), or **Remove folder**. Removing a mirror leaves
  its copy in Google Drive untouched and keeps its history for 30 days in
  case you re-add the same folder.

### Excluding subfolders

Inside any mirrored folder, you can select specific subfolders to exclude
using an expandable folder tree when adding a folder or anytime from its
drawer:

- Excluded folders are skipped during local scans, left untouched on disk,
  and excluded from backed-up file counts.
- Drive files are never downloaded or exported into an excluded folder.
- When you exclude a subfolder that was already backed up to Drive, its Drive
  folder moves to the **Drive Trash** on the next sync in one operation,
  while the safety-guard baseline adjusts automatically so excluding large
  folders does not trigger a false deletion warning.
- If you un-exclude a subfolder later, its local files are backed up again on
  the next sync.

## Setting up the Google side

This is done once in the Google Cloud console. The app walks you through
these steps on first launch (or under **Settings > This app**):

1. Open the [Google Cloud Console](https://console.cloud.google.com/), create
   a project, and enable the **Google Drive API**.
2. Open **APIs and Services > Credentials** and create an **OAuth client ID**
   of type **Desktop app** (the app signs in via a local loopback listener on
   `127.0.0.1`).
3. Open **OAuth consent screen** and publish it to **In production** (leaving
   it in Testing mode expires OAuth refresh tokens after 7 days; publishing
   keeps your background sign-in active without needing Google verification
   for personal use).
4. Enter the **Client ID** and **Client Secret** in the setup wizard or
   **Settings > This app**.

The client secret is encrypted with Windows DPAPI on your machine. **It is
never written to logs or the repository, and never leaves your computer**
except to exchange and refresh tokens with Google.

**You only do this once.** The same OAuth client works across every Google
account you connect.

## Using it

Open **Settings > This app**, save your Client ID and Client Secret, press
**Connect an account**, and finish signing in through your browser.

- **Sync now** syncs every enabled folder for the active account.
- **Sync anyway** appears when a safety check pauses a folder for losing
  more than half its files; clicking it (from the Home banner or inside a
  folder's drawer) runs across all enabled folders with that count-drop
  protection bypassed for the run.
- **Activity** shows the most recent run alongside the last 10 runs (persisted
  across restarts), with per-file change logs and diagnostic reports.

When nothing has changed, the app says so and finishes quietly.

## Running on a schedule & system tray

**Settings > This account > Schedule** configures automatic backups:
every few hours, every day at a chosen time, every few days, or once a week.

- **Background tray operation:** Closing the main window minimizes the app
  to the Windows system tray so scheduled syncs keep running; use the tray
  menu to open the window, trigger a sync, or quit.
- **Start with Windows:** Under **Settings > This app**, enabling **Start
  with Windows** launches the app hidden in the tray (`--hidden`) when you
  sign in.
- **Wake & startup catch-up:** If your PC was asleep, locked, or turned off
  when a scheduled sync was due, the app detects the missed slot on wake or
  startup, waits briefly for networking to settle (with automatic retries on
  transient errors), runs the catch-up sync once, and notifies you via desktop
  notifications when hidden.
- **Window state persistence:** Window bounds, display placement, and
  maximized state are saved and restored across launches.

## The four guards

The app stops rather than act when something looks wrong. Each guard protects
the **whole** mirror it applies to:

1. **The local folder is missing.** An unmounted or disconnected drive must
   never look like an empty folder that deletes everything on Drive.
2. **The drive volume changed.** Windows reports each volume's serial number
   (`dev`). If a drive letter now points to a different physical disk, the app
   stops until you approve a **Rebase** (merging Drive and local safely with
   no destructive deletions).
3. **Too many files disappeared.** If a directory held at least *N* files (5
   by default, configurable under **Settings > This app**) and loses more than
   half of them between syncs (or is wiped to zero), the app pauses that
   mirror so you can review or click **Sync anyway**.
4. **The Drive folder is ambiguous.** If more than one folder on Drive matches
   a mirror's destination segment, the app stops rather than guess.

## Multiple Google accounts

Each Google account is completely isolated with its own mirrors, schedule,
run history, manifest, and encrypted OAuth tokens:

- **Connect an account** adds and activates another Google account from the
  sidebar switcher or Settings.
- **Sign out** clears the account's active token while keeping its folders,
  schedule, and manifest intact.
- **Remove this account** deletes the account's local configuration,
  manifest, backups, and log entries without touching files on disk or on
  Google Drive.

Two accounts never write at the same time: an atomic process + file lock
serializes concurrent runs (`sync.lock`).

## Where things are kept

| What | Where |
| --- | --- |
| App settings | `%LOCALAPPDATA%\DriveMirror\settings.json` |
| Encrypted OAuth credentials | `%LOCALAPPDATA%\DriveMirror\credentials.json` |
| An account's folder | `%LOCALAPPDATA%\DriveMirror\accounts\<id>\` |
| An account's settings & history | `%LOCALAPPDATA%\DriveMirror\accounts\<id>\settings.json` |
| An account's manifest & journal | `%LOCALAPPDATA%\DriveMirror\accounts\<id>\manifest.json` & `journal.ndjson` |
| An account's encrypted sign-in | `%LOCALAPPDATA%\DriveMirror\accounts\<id>\tokens.json` |
| Manifest backup copies | `%LOCALAPPDATA%\DriveMirror\backups\<address>\` |
| Application logs | `%LOCALAPPDATA%\DriveMirror\logs\app.log` |

## Building it

```bash
npm install
npm test          # the test suite
npm run typecheck # both TypeScript projects
npm run build     # build main, preload, and renderer bundles
npm run dev       # run it from source
npm run dist      # build the Windows installer into dist\
```

The installer is built to `dist\Drive-Mirror-<version>-Setup.exe`.

## Updates & Releases

The application includes built-in auto-updates via GitHub Releases:

- **Automatic checks & downloads:** Configured under **Settings > This app**
  (`Check for updates automatically on startup` and `Automatically download
  updates when available`).
- **In-app install:** An update card in the sidebar and under **Settings >
  This app** shows download progress and lets you **Restart and install**
  once downloaded (blocked if a sync is currently running).

### Publishing a Release

Releases are automated via GitHub Actions (`.github/workflows/release.yml`):

1. Bump the version, commit, and tag:
   ```bash
   npm version <version> -m "chore: release v%s"
   git push origin main
   git push origin v<version>
   ```
2. GitHub Actions runs `typecheck`, `test`, and `electron-builder --win --publish always`,
   publishing `Drive-Mirror-<version>-Setup.exe`, its `.blockmap`, and
   `latest.yml` to the GitHub Release.

## Architecture & Code Layout

- `src/core/` - Pure decision engine: diff calculation (`diff.ts`,
  `folderDiff.ts`), local scanner (`localScan.ts`), exclusion & mirror rules
  (`mirrorConfig.ts`), safety guards (`guards.ts`), manifest/journal storage
  (`manifest.ts`), executor (`sync.ts`), and schedule math (`schedule.ts`). No
  Electron or network dependencies.
- `src/drive/` - Google Drive REST client, resumable chunked upload engine,
  and OAuth token exchange/refresh.
- `src/main/` - Electron main process, IPC dispatch (`ipc.ts`), sync runner
  (`runner.ts`), safe subfolder listing (`subfolders.ts`), in-app scheduler &
  wake monitor (`scheduler.ts`, `wakeMonitor.ts`), tray & window state (`tray.ts`,
  `windowState.ts`), auto-updater (`updater.ts`), and DPAPI credential/token
  stores.
- `src/preload/` - Secure IPC bridge (`contextIsolation` + `sandbox`).
- `src/renderer/` - React 19 UI with **Home**, **Activity**, and
  **Settings** views, folder drawer, lazy-loaded exclusion tree picker, and
  light/dark architectural zinc tokens.
- `test/` - Full Vitest suite including invariant exhaustiveness matrices over
  all diff states.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines, and
[SECURITY.md](SECURITY.md) for security policy and reporting.
