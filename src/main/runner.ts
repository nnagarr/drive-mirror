/**
 * The sync runner.
 *
 * This is the part that ties everything together for one mirror: it scans
 * the disk, checks the guards, builds the Drive tree, asks the diff engine
 * what should happen, and runs the plan.
 *
 * The guards come first, and they come before anything that writes. A guard
 * that trips skips the whole mirror: not a subtree, not a file. Trashing
 * the tree one level at a time is how a partial unmount becomes a mass
 * deletion.
 *
 * The guards also have a memory. A mirror that was skipped keeps its
 * previous file counts, so the next run compares against the same baseline
 * and trips again. Only a run that completed - including one the user
 * explicitly overrode - updates them.
 *
 * Two locks stand in front of a run. The first is in this process: a second
 * "Sync now" while a run is going joins the run that is already happening
 * instead of starting a second one, because two runs that read the manifest
 * at the same time would both write it and the last writer would win. The
 * second is a file on disk, so a scheduled run in its own process and the
 * window the user is looking at cannot write the manifest at the same time
 * either. Both locks are released when the run ends, and a run that fails
 * releases them too.
 *
 * The settings are read when a run starts, not when the app starts. A
 * folder the user adds in the interface is mirrored by the next run, with
 * no restart in between.
 */

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { mkdir, open, readFile, rm, stat, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { writeAtomic } from '../core/atomic'
import { buildDriveTree, FOLDER_MIME } from '../core/driveTree'
import { resolveMirrorPath } from '../core/drivePath'
import { adjustCountsForExclusions, checkCountDrop, checkVolumeFingerprint, rebaseMirror } from '../core/guards'
import { exportInfoFor } from '../core/googleMime'
import { scanLocal } from '../core/localScan'
import { buildClaimIndex, planExportPaths } from '../core/claims'
import { planDeletedFolders } from '../core/folderDiff'
import { canon } from '../core/paths'
import { diffMirror } from '../core/diff'
import { executePlan, localDisplayName } from '../core/sync'
import type {
  DiffIo,
  DriveTree,
  LocalTree,
  Manifest,
  MirrorManifest,
  Report,
  RetiredRecord,
} from '../core/types'
import { applyManifestOp, emptyManifest, emptyMirror, serialiseManifest } from '../core/manifest'
import type { ManifestStore } from '../core/manifest'
import { isExcludedPath, normalizeExcludedFolders } from '../core/mirrorConfig'
import type { MirrorConfig } from '../core/mirrorConfig'
import type { DriveClient } from '../drive/client'
import { appDataDir } from './settings'
import type { AppSettings } from './settings'
import { defaultAccountSettings } from './accountSettings'

import type { AccountSettings } from './accountSettings'
import { backupDirFor } from './accountPaths'
import type { AppEvent, AppState, MirrorCard, RunSummary } from './ipc'

/** The id of the user's Drive root folder. */
export const MY_DRIVE_ID = 'root'

/** How long a lock file may be old before it is treated as stale. */
const LOCK_STALE_MS = 6 * 60 * 60 * 1000

/** How long a removed mirror is remembered before it is forgotten. */
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

/** Everything one account needs for a run. */
export interface AccountRuntime {
  id: string
  email: string
  /** Whether the account has a sign-in. */
  signedIn: boolean
  /** The Drive client of this account. */
  client: DriveClient
  /** This account's manifest store, rooted in the account's own folder. */
  store: ManifestStore
  /**
   * The account's settings as they are now.
   *
   * A getter, not a value: the user can add a folder, pause a mirror or
   * change a destination while the app is running, and the next run must
   * see it without a restart.
   */
  settings: () => Promise<AccountSettings>
}

/** What the runner needs from the outside world. */
export interface RunnerDeps {
  /** The account to run, and everything it needs. */
  account: (id: string) => Promise<AccountRuntime | null>
  /**
   * The app's own settings as they are now.
   *
   * The guard threshold, the list of accounts and the extra backup
   * location belong to the machine, not to a Google account.
   */
  appSettings: () => Promise<AppSettings>
  /**
   * Where copies of the manifest are kept: the app's own folder, and any
   * extra place the user named.
   */
  backupPaths: () => Promise<string[]>
  emit: (event: AppEvent) => void
  /**
   * Where the lock file lives.
   *
   * The lock is what stops a scheduled run and the window from writing the
   * manifest at the same time. It sits with the app's other files.
   */
  lockPath?: string
  /** Whether the app holds usable credentials. */
  hasCredentials?: () => boolean | Promise<boolean>
  /** Save part of an account's settings. */
  saveAccountSettings?: (id: string, patch: Partial<AccountSettings>) => Promise<AccountSettings>
  /**
   * How long to keep trying for the lock before a run is given up on.
   *
   * Two accounts never sync at the same time, so a run that arrives while
   * the other one is going waits rather than being dropped.
   */
  lockWait?: { attempts: number; intervalMs: number }
  /** Waiting, in a way a test can stand in for. */
  sleep?: (ms: number) => Promise<void>
  /**
   * Where a message about the run that is not an error goes.
   *
   * A backup copy that could not be written is one of those: the run
   * itself is fine, but the user should be able to find out that their
   * safety net was not refreshed.
   */
  log?: (message: string, account?: string) => void
}

/** The runner's public surface. */
export interface Runner {
  syncNow(
    accountId: string,
    mirrorName?: string,
    options?: { overrideGuard?: boolean },
  ): Promise<RunSummary>
  /**
   * Resolve when this account has no run in flight.
   *
   * A run that fails still counts as finished: the caller is waiting for
   * the files to be quiet, not for the run to have succeeded.
   */
  whenIdle(accountId: string): Promise<void>
  state(accountId: string): Promise<AppState>
  /** Fill in the file counts without syncing anything. */
  prime(accountId: string): Promise<void>
  /**
   * Approve a new volume for a mirror.
   *
   * The mirror's live entries describe the volume it was mirrored from.
   * They become retired records, and the next run merges the two sides
   * with the Drive copy winning - the only surviving version of the work.
   */
  rebase(accountId: string, mirrorName: string): Promise<void>

  /**
   * Move a mirror's folder on Drive to a new destination.
   *
   * The folder is moved rather than copied: the file ids stay valid, so the
   * manifest keeps working and nothing is uploaded again.
   */
  moveMirrorDestination(
    accountId: string,
    mirrorName: string,
    drivePath: string,
  ): Promise<{ ok: true } | { ok: false; message: string }>

  /**
   * Forget the mirrors the user removed more than thirty days ago.
   *
   * Their history goes: the file list, the retired records, the counts.
   * The files on Drive are not touched.
   */
  pruneRemovedMirrors(accountId: string): Promise<number>

  /**
   * Pull a restored file back down to the disk.
   *
   * A file the app trashed, that the user then restored on Drive, can be
   * brought back. Nothing is overwritten: if something is already at the
   * path and it is not the same file, the download is refused.
   */
  downloadRestored(
    accountId: string,
    mirrorName: string,
    driveFileId: string,
  ): Promise<{ ok: true; path: string } | { ok: false; message: string }>
}

/** What the runner remembers about one account. */
interface AccountState {
  /** One card per mirror this account has. */
  cards: Map<string, MirrorCard>
  /** Mirrors whose persisted UI status has been hydrated into `cards`. */
  hydrated: Set<string>
  /** Mirrors whose local file count has been measured on disk in this process. */
  scanned: Set<string>
  /** The last run this account had. */
  lastRun: RunSummary | null
  /** Recent runs this account had. */
  runHistory: RunSummary[]
  /** Whether a run is going. */
  running: boolean
  /** Where the run has got to. */
  phase: string
  /** The run that is going, when there is one. */
  inFlight: Promise<RunSummary> | null
}

/** The counts a mirror reports. */
interface Counts {
  uploaded: number
  updated: number
  downloaded: number
  trashed: number
  errors: number
}

/** An empty set of counts. */
function noCounts(): Counts {
  return { uploaded: 0, updated: 0, downloaded: 0, trashed: 0, errors: 0 }
}

/**
 * Create the runner.
 */
export function createRunner(deps: RunnerDeps): Runner {
  /**
   * What the runner remembers about each account.
   *
   * Two accounts can hold a mirror with the same name, and each has to
   * show its own counts, its own status and its own last run. So the
   * memory is kept per account, not per mirror.
   */
  const states = new Map<string, AccountState>()
  const lockPath = deps.lockPath ?? defaultLockPath()

  /** What is remembered about one account. */
  function stateFor(id: string): AccountState {
    let state = states.get(id)
    if (!state) {
      state = {
        cards: new Map<string, MirrorCard>(),
        hydrated: new Set<string>(),
        scanned: new Set<string>(),
        lastRun: null,
        runHistory: [],
        running: false,
        phase: 'idle',
        inFlight: null,
      }
      states.set(id, state)
    }
    return state
  }

  /**
   * Take the lock, waiting for it when another account has it.
   *
   * Two accounts never sync at the same time. A run that arrives while the
   * other one is going waits rather than being dropped, and the user is
   * told it is waiting.
   */
  async function takeLock(accountId: string): Promise<boolean> {
    const wait = deps.lockWait ?? { attempts: 5, intervalMs: 60_000 }
    const sleep =
      deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (let attempt = 0; attempt < wait.attempts; attempt++) {
      const locked = await acquireSyncLock(lockPath, new Date())
      if (locked) return true
      stateFor(accountId).phase = 'waiting'
      emitState(accountId)
      await sleep(wait.intervalMs)
    }
    // The wait gave up: the phase must not stay at 'waiting' or the verdict
    // hangs on "Waiting for the other account" with no run going.
    stateFor(accountId).phase = 'idle'
    emitState(accountId)
    return false
  }

  /** The card for a mirror, created when it is not known yet. */
  function card(accountId: string, name: string): MirrorCard {
    const cards = stateFor(accountId).cards
    const existing = cards.get(name)
    if (existing) return existing
    const created: MirrorCard = {
      name,
      localRoot: '',
      drivePath: `My Drive/${name}`,
      fileCount: 0,
      lastSyncedAt: null,
      status: 'idle',
      counts: noCounts(),
      recovered: [],
      enabled: true,
      excludedFolders: [],
    }
    cards.set(name, created)
    return created
  }


  /**
   * The state of the app, as the interface sees it.
   *
   * The mirrors come from the settings, which are the source of truth; the
   * cards are only what the last run learned about them. A mirror the user
   * added a moment ago therefore has a card at once.
   */
  function buildState(
    accountId: string,
    account: AccountRuntime | null,
    settings: AccountSettings,
    manifest: Manifest,
  ): AppState {
    const state = stateFor(accountId)
    // Hydrate the last run from the persisted record whenever disk has a newer run
    const isNewerRun =
      settings.lastRun &&
      (!state.lastRun || settings.lastRun.finishedAt > state.lastRun.finishedAt)
    if (isNewerRun && settings.lastRun) {
      state.lastRun = settings.lastRun
    }
    const historyFromSettings = settings.runHistory ?? (settings.lastRun ? [settings.lastRun] : [])
    if (state.runHistory.length === 0 || isNewerRun) {
      state.runHistory = historyFromSettings
    }
    return {
      accountId,
      mirrors: configuredMirrors(settings).map((config) => {
        const mirrorCard = card(accountId, config.name)
        // Hydrate a fresh card from the persisted state and the manifest.
        const persisted = settings.mirrorState?.[config.name]
        if (persisted) {
          const hasZeroCounts =
            mirrorCard.counts.uploaded === 0 &&
            mirrorCard.counts.updated === 0 &&
            mirrorCard.counts.downloaded === 0 &&
            mirrorCard.counts.trashed === 0 &&
            mirrorCard.counts.errors === 0
          if (hasZeroCounts || isNewerRun) {
            mirrorCard.counts = { ...persisted.counts }
          }
          if (!state.hydrated.has(config.name) || isNewerRun) {
            mirrorCard.status = persisted.status
            // A mirror the last run stopped keeps the reason with it, so
            // the drawer can show what happened without a new run.
            if (persisted.status === 'skipped') {
              mirrorCard.note = persisted.note
              mirrorCard.canOverride = persisted.canOverride
            } else {
              mirrorCard.note = undefined
              mirrorCard.canOverride = undefined
            }
          }
        }
        state.hydrated.add(config.name)
        const mm = manifest.mirrors[config.name]
        if (mm?.lastSyncAt) {
          if (!mirrorCard.lastSyncedAt || mm.lastSyncAt >= mirrorCard.lastSyncedAt) {
            mirrorCard.lastSyncedAt = mm.lastSyncAt
          }
        }
        if (!state.scanned.has(config.name) && mirrorCard.fileCount === 0 && mm?.lastCounts?.['']) {
          mirrorCard.fileCount = mm.lastCounts[''] ?? 0
        }
        mirrorCard.localRoot = config.root
        mirrorCard.drivePath = `My Drive/${config.drivePath}`
        mirrorCard.enabled = config.enabled
        mirrorCard.excludedFolders = normalizeExcludedFolders(config.excludedFolders ?? [])
        // The files the user restored on Drive, waiting to be pulled back.
        mirrorCard.recovered = Object.values(manifest.mirrors[config.name]?.retired ?? {})
          .filter((record) => record.state === 'restored')
          .filter(
            (record) =>
              !isExcludedPath(record.localPath ?? record.path, mirrorCard.excludedFolders ?? []),
          )
          .map((record) => {
            const relPath = record.localPath ?? record.path
            const target = join(config.root, ...relPath.split('/'))
            let blocked: string | undefined
            try {
              statSync(target)
              blocked = 'There is already a file at that path. Move it or delete it first.'
            } catch {
              // Nothing is there, so the file can come back.
            }
            return {
              driveFileId: record.id,
              path: record.path,
              at: record.at,
              blocked,
            }
          })
        return { ...mirrorCard }
      }),
      running: state.running,
      phase: state.phase,
      lastRun: state.lastRun,
      runHistory: state.runHistory,
      accountEmail: account?.email ?? null,
      needsAuth: !(account?.signedIn ?? false),
    }
  }

  function emitState(accountId: string): void {
    void (async () => {
      try {
        const account = await deps.account(accountId)
        const settings = account ? await account.settings() : defaultAccountSettings()
        const manifest = account ? await account.store.read() : emptyManifest()
        deps.emit({
          type: 'state',
          accountId,
          state: buildState(accountId, account, settings, manifest),
        })
      } catch {
        // The state event is a picture of the app for the interface. A
        // failure to draw it must not take the run down with it.
      }
    })()
  }

  type LocalGuardOutcome =
    | {
        blocked: true
        reason: 'missing-root' | 'volume-changed' | 'count-drop'
        message: string
        canOverride: boolean
        local?: LocalTree
      }
    | {
        blocked: false
        rootStat: Stats
        driveLetter: string | null
        local: LocalTree
      }

  /** True when a skipped mirror's note came from a local guard (root, volume, or count-drop). */
  function isLocalGuardNote(note: string | undefined, canOverride: boolean | undefined): boolean {
    return canOverride === true || (note?.startsWith('the folder ') ?? false)
  }

  /**
   * Run the three local safety guards (missing root, volume serial, count drop)
   * and scan the mirror's directory tree.
   */
  async function evaluateLocalGuards(
    config: MirrorConfig,
    mirrorManifest: MirrorManifest,
    manifest: Manifest,
    options: { knownPaths: string[]; overrideGuard: boolean; guardThreshold: number },
  ): Promise<LocalGuardOutcome> {
    // --- Guard 1: the local root must exist -------------------------
    let rootStat: Stats
    try {
      rootStat = statSync(config.root)
    } catch {
      return {
        blocked: true,
        reason: 'missing-root',
        message: `the folder ${config.root} does not exist`,
        canOverride: false,
      }
    }

    // --- Guard 2: the volume must be the same one -------------------
    // Two things have to hold: the drive letter must still be the same
    // volume it was, and the mirror's own root must be on that volume.
    // A reassigned drive letter or a swapped disk would otherwise look
    // exactly like "every file was deleted".
    //
    // A path with no drive letter - a UNC share, say - has no letter to
    // check, so there is nothing to compare and the root's own device is
    // all there is.
    const driveLetter = driveLetterOf(config.root)
    if (driveLetter) {
      const driveDev = volumeDevOf(driveLetter)

      // 1. The drive letter must still be the volume it was. A reassigned
      //    letter or a swapped disk changes the serial.
      const recorded = manifest.volumes[driveLetter]
      if (checkVolumeFingerprint(recorded, { dev: driveDev ?? rootStat.dev })) {
        return {
          blocked: true,
          reason: 'volume-changed',
          message: `the drive ${driveLetter} is now a different volume, so the files on it are not the ones that were mirrored`,
          canOverride: true,
        }
      }

      // 2. The mirror's own root must be on that drive. A folder that has
      //    become a junction to another disk would otherwise look like
      //    every file was deleted.
      if (driveDev !== null && driveDev !== rootStat.dev) {
        return {
          blocked: true,
          reason: 'volume-changed',
          message: `the folder ${config.root} is on a different volume from the drive ${driveLetter}`,
          canOverride: true,
        }
      }
    }

    // The scan tells us what is on disk, and how many files each folder
    // holds.
    const local = await scanLocal({
      root: config.root,
      knownPaths: options.knownPaths,
      excludedFolders: config.excludedFolders,
    })

    // --- Guard 3: no folder may have lost more than half its files ---
    if (!options.overrideGuard) {
      const hits = checkCountDrop(
        adjustCountsForExclusions(mirrorManifest.lastCounts, config.excludedFolders ?? []),
        local.recursiveCounts,
        options.guardThreshold,
      )
      if (hits.length > 0) {
        const where = hits.map((hit) => hit.dir || 'the root').join(', ')
        return {
          blocked: true,
          reason: 'count-drop',
          message: `the number of files fell by more than half in: ${where}`,
          canOverride: true,
          local,
        }
      }
    }

    return { blocked: false, rootStat, driveLetter, local }
  }

  /**
   * Run one mirror.
   */
  async function runMirror(
    accountId: string,
    account: AccountRuntime,
    config: MirrorConfig,
    manifest: Manifest,
    overrideGuard: boolean,
    guardThreshold: number,
  ): Promise<{ counts: Counts; changed: Array<{ mirror: string; relPath: string; action: string }>; reports: Report[]; skipped: boolean }> {
    const changed: Array<{ mirror: string; relPath: string; action: string }> = []
    const reports: Report[] = []
    const counts = noCounts()
    const mirrorCard = card(accountId, config.name)

    const mirrorManifest = manifest.mirrors[config.name] ?? emptyMirror(config.root)

    const knownPaths = [
      ...Object.keys(mirrorManifest.files),
      ...Object.values(mirrorManifest.files).map((entry) => entry.localPath),
      ...Object.values(mirrorManifest.retired).map((record) => record.path),
    ]
    const guard = await evaluateLocalGuards(config, mirrorManifest, manifest, {
      knownPaths,
      overrideGuard,
      guardThreshold,
    })
    if (guard.blocked) {
      skipMirror(
        accountId,
        config.name,
        guard.reason,
        guard.message,
        guard.canOverride,
        reports,
      )
      return { counts, changed, reports, skipped: true }
    }
    const { rootStat, driveLetter, local } = guard

    // --- Guard 4: resolve the Drive folder ---------------------------
    mirrorCard.status = 'syncing'
    mirrorCard.note = undefined
    mirrorCard.canOverride = undefined
    mirrorCard.fileCount = local.recursiveCounts[''] ?? mirrorCard.fileCount
    stateFor(accountId).hydrated.add(config.name)
    stateFor(accountId).scanned.add(config.name)
    stateFor(accountId).phase = 'folders'
    emitState(accountId)
    // The destination is a path under My Drive. The stored id wins, so a
    // folder the user renamed in the Drive browser is honoured rather
    // than duplicated.
    const resolved = await resolveMirrorPath(
      account.client,
      config.drivePath,
      MY_DRIVE_ID,
      mirrorManifest.driveFolderId,
    )
    if ('ambiguous' in resolved) {
      skipMirror(
        accountId,
        config.name,
        'ambiguous-folder',
        `there is more than one folder called ${resolved.segment} on Drive, so the mirror was left alone`,
        false,
        reports,
      )
      return { counts, changed, reports, skipped: true }
    }
    const folderId = resolved.id

    // --- The Drive tree ----------------------------------------------
    const nodes = await listTree(account.client, folderId)
    const drive: DriveTree = buildDriveTree(nodes)

    // The only ids this run may write under are the ones inside the
    // resolved folder. They are rebuilt from the tree, so a stale id in
    // the manifest cannot point somewhere else.
    mirrorManifest.driveFolderId = folderId
    mirrorManifest.driveFolderName = resolved.name
    mirrorManifest.drivePath = config.drivePath
    mirrorManifest.dirs = {}
    for (const [path, id] of drive.dirs) {
      mirrorManifest.dirs[path] = { driveFolderId: id }
    }

    // A folder that exists on disk but not on Drive is created, parents
    // first, so an empty folder is mirrored as an empty folder.
    await createMissingFolders(account.client, config.root, local, mirrorManifest, folderId)

    const excluded = normalizeExcludedFolders(config.excludedFolders ?? [])
    mirrorCard.excludedFolders = excluded

    if (excluded.length > 0 && !(mirrorManifest.rebase?.pending ?? false)) {
      const matched = [...drive.dirs.entries()].filter(([dir]) =>
        isExcludedPath(dir, excluded),
      )
      const matchedDirs = new Set(matched.map(([dir]) => dir))
      const topLevel = matched.filter(([dir]) => {
        const parts = dir.split('/')
        for (let i = 1; i < parts.length; i += 1) {
          if (matchedDirs.has(parts.slice(0, i).join('/'))) return false
        }
        return true
      })
      const failedExcludedRoots: string[] = []
      const now = new Date().toISOString()
      const retireExcludedFile = async (
        filePath: string,
        entry: MirrorManifest['files'][string],
      ): Promise<void> => {
        const record: RetiredRecord = {
          id: entry.driveFileId,
          path: filePath,
          state: 'gone',
          at: now,
          md5: entry.driveMd5,
          driveMimeType: entry.driveMimeType,
          localPath: entry.localPath,
          prevLocalMd5: entry.localMd5,
        }
        const setRetired = { op: 'set-retired' as const, id: entry.driveFileId, record }
        const delFile = { op: 'del-file' as const, path: filePath }
        applyManifestOp(mirrorManifest, setRetired)
        applyManifestOp(mirrorManifest, delFile)
        await account.store.appendJournal({
          op: 'change',
          mirror: config.name,
          change: setRetired,
        })
        await account.store.appendJournal({
          op: 'change',
          mirror: config.name,
          change: delFile,
        })
      }
      for (const [dir, id] of topLevel) {
        try {
          await account.client.trash(id)
        } catch (err) {
          counts.errors += 1
          reports.push({
            code: 'anomaly',
            relPath: dir,
            message: `the excluded Drive folder could not be moved to the trash: ${
              err instanceof Error ? err.message : String(err)
            }`,
          })
          failedExcludedRoots.push(dir)
          continue
        }
        counts.trashed += 1
        changed.push({ mirror: config.name, relPath: dir, action: 'trash-folder' })
        for (const d of [...drive.dirs.keys()]) {
          if (d === dir || d.startsWith(dir + '/')) drive.dirs.delete(d)
        }
        for (const d of Object.keys(mirrorManifest.dirs)) {
          if (d === dir || d.startsWith(dir + '/')) delete mirrorManifest.dirs[d]
        }
        for (const [fid, p] of [...drive.dirById.entries()]) {
          if (p === dir || p.startsWith(dir + '/')) drive.dirById.delete(fid)
        }
        for (const f of [...drive.files.keys()]) {
          if (f === dir || f.startsWith(dir + '/')) drive.files.delete(f)
        }
        for (const [filePath, entry] of Object.entries(mirrorManifest.files)) {
          if (filePath !== dir && !filePath.startsWith(dir + '/')) continue
          await retireExcludedFile(filePath, entry)
        }
      }
      for (const [filePath, entry] of Object.entries(mirrorManifest.files)) {
        if (!isExcludedPath(filePath, excluded)) continue
        if (
          failedExcludedRoots.some(
            (root) => filePath === root || filePath.startsWith(root + '/'),
          )
        )
          continue
        if (drive.files.has(filePath)) continue
        await retireExcludedFile(filePath, entry)
      }
    }

    // --- The plan ----------------------------------------------------
    const io = buildIo(account.client, config.root, drive)
    const exportPlan = planExportPaths(drive, mirrorManifest, local)
    buildClaimIndex(mirrorManifest, exportPlan, drive)

    const plan = await diffMirror({
      local,
      drive,
      manifest: mirrorManifest,
      io,
      mergeOnly: mirrorManifest.rebase?.pending ?? false,
      driveWins: (mirrorManifest.rebase?.mergePolicy ?? 'local-wins') === 'drive-wins',
      excludedFolders: excluded,
    })

    // --- Run it ------------------------------------------------------
    stateFor(accountId).phase = 'uploads'
    const result = await executePlan(plan, {
      client: account.client,
      store: account.store,
      manifest: mirrorManifest,
      root: config.root,
      mirrorName: config.name,
      checkpointEvery: 100,
      onCheckpoint: async () => {
        manifest.mirrors[config.name] = mirrorManifest
        await account.store.checkpoint(manifest)
      },
      onProgress: (event) => {
        stateFor(accountId).phase = event.phase
        deps.emit({
          type: 'progress',
          accountId,
          mirror: config.name,
          relPath: event.relPath,
          phase: event.phase,
          done: event.done,
          total: event.total,
        })
      },
    })

    counts.uploaded = result.uploaded
    counts.updated = result.replaced
    counts.downloaded = result.downloaded + result.exported
    counts.trashed += result.trashed
    counts.errors += result.errors.length
    reports.push(...result.reports)
    for (const err of result.errors) {
      note(deps.log, `${config.name}: ${err.relPath}: ${err.message}`, account.email)
    }
    const maxErrorReports = 50
    for (const err of result.errors.slice(0, maxErrorReports)) {
      reports.push({ code: 'anomaly', relPath: err.relPath, message: err.message })
    }
    if (result.errors.length > maxErrorReports) {
      reports.push({
        code: 'anomaly',
        relPath: '',
        message: `${result.errors.length - maxErrorReports} more file errors occurred`,
      })
    }

    // --- Folders the user deleted locally -----------------------------
    // The file rules trash each file, but a deleted local folder is not a
    // file path, and its Drive folder would sit there empty forever. The
    // Drive folders whose directory is gone from the disk — and whose
    // absence the scan can vouch for — go to the trash as well. A rebase
    // performs no destructive action, so it skips this too.
    if (!(mirrorManifest.rebase?.pending ?? false)) {
      const folderPlan = planDeletedFolders(drive.dirs, local, excluded)
      for (const trash of folderPlan) {
        try {
          await account.client.trash(trash.driveFolderId)
          counts.trashed += 1
          changed.push({
            mirror: config.name,
            relPath: trash.relPath,
            action: 'trash-folder',
          })
        } catch (err) {
          counts.errors += 1
          reports.push({
            code: 'anomaly',
            relPath: trash.relPath,
            message: `the Drive folder could not be moved to the trash: ${
              err instanceof Error ? err.message : String(err)
            }`,
          })
        }
      }
    }

    for (const step of plan.steps) {
      if (step.action) {
        changed.push({
          mirror: config.name,
          relPath: step.action.relPath,
          action: step.action.kind,
        })
      }
    }

    // --- Remember what was there -------------------------------------
    // The counts are merged: a folder that has since been deleted is
    // recorded as empty rather than forgotten, so its disappearance is
    // visible next time.
    const merged: Record<string, number> = {}
    for (const dir of Object.keys(mirrorManifest.lastCounts)) merged[dir] = 0
    for (const [dir, count] of Object.entries(local.recursiveCounts)) {
      merged[dir] = count
    }
    mirrorManifest.lastCounts = merged
    mirrorManifest.lastSyncAt = new Date().toISOString()

    // The volume is only remembered when the path has a drive letter.
    // There is no letter to key it by otherwise.
    if (driveLetter) {
      manifest.volumes[driveLetter] = {
        dev: rootStat.dev,
        checkedAt: new Date().toISOString(),
      }
    }
    manifest.mirrors[config.name] = mirrorManifest

    mirrorCard.status = counts.errors > 0 ? 'error' : 'idle'
    // The mirror is no longer stopped, so the reason for the stop goes.
    mirrorCard.note = undefined
    mirrorCard.canOverride = undefined
    mirrorCard.fileCount = local.recursiveCounts[''] ?? 0
    mirrorCard.lastSyncedAt = mirrorManifest.lastSyncAt ?? null
    mirrorCard.counts = counts
    stateFor(accountId).hydrated.add(config.name)
    stateFor(accountId).scanned.add(config.name)

    return { counts, changed, reports, skipped: false }
  }

  function skipMirror(
    accountId: string,
    name: string,
    reason: string,
    message: string,
    canOverride: boolean,
    reports: Report[],
  ): void {
    const mirrorCard = card(accountId, name)
    stateFor(accountId).hydrated.add(name)
    mirrorCard.status = 'skipped'
    // The reason travels with the card, so the folder's drawer can show
    // what happened even after the app has been restarted.
    mirrorCard.note = message
    mirrorCard.canOverride = canOverride
    // A skipped mirror is something the user has to know about. Without
    // this in the summary, a run that skipped half the mirrors reads as
    // "everything is up to date".
    reports.push({ code: 'anomaly', relPath: '', message })
    deps.emit({
      type: 'guard',
      accountId,
      mirror: name,
      reason,
      message,
      canOverride,
    })
  }

  /**
   * The run itself, without the in-process lock.
   *
   * The lock file is taken first and given back in the `finally`, so a run
   * that fails does not leave the next one waiting for a lock nobody
   * holds.
   */
  async function runSync(
    accountId: string,
    mirrorName?: string,
    options?: { overrideGuard?: boolean },
  ): Promise<RunSummary> {
    const account = await deps.account(accountId)
    if (!account) {
      const message = 'there is no account to sync'
      note(deps.log, message)
      const missing = emptySummary()
      missing.errors = 1
      missing.reports.push({ code: 'anomaly', relPath: '', message })
      return missing
    }
    const locked = await takeLock(accountId)
    if (!locked) {
      const message = 'another sync was already running, so this run was skipped'
      note(deps.log, message, account.email)
      const skipped = emptySummary()
      // The run did nothing, but the user has to be told that. A summary
      // with no numbers reads as "everything is up to date", which is the
      // opposite of the truth.
      skipped.skipped = true
      skipped.reports.push({ code: 'anomaly', relPath: '', message })
      return skipped
    }

    try {
      const startedAt = new Date().toISOString()
      const state = stateFor(accountId)
      state.running = true
      state.phase = 'starting'
      emitState(accountId)

      // The settings are read now, not when the app started: a folder the
      // user added a moment ago is mirrored by this run.
      const settings = await account.settings()
      const store = account.store
      const manifest = await store.replayJournal(await store.read())
      const selected = mirrorName
        ? configuredMirrors(settings).filter((config) => config.name === mirrorName)
        : mirrorsToSync(settings)

      // An explicit request to sync a mirror re-enables it if it was paused.
      const requestedMirror = selected[0]
      if (mirrorName && requestedMirror && !requestedMirror.enabled && deps.saveAccountSettings) {
        requestedMirror.enabled = true
        await deps.saveAccountSettings(accountId, {
          mirrors: settings.mirrors.map((m) =>
            m.name === mirrorName ? { ...m, enabled: true } : m,
          ),
        })
      }

      const summary: RunSummary = {
        startedAt,
        finishedAt: startedAt,
        uploaded: 0,
        updated: 0,
        downloaded: 0,
        trashed: 0,
        errors: 0,
        mirrors: [],
        changed: [],
        reports: [],
      }

      if (selected.length === 0) {
        // Nothing to sync (e.g. all folders are paused or removed).
        // Preserve existing last-run history, manifest, and checkpoint.
        const current = await account.settings()
        return stateFor(accountId).lastRun ?? current.lastRun ?? summary
      }

      // The manifest belongs to one Google account. A file id in it
      // points at a file that account can see, so a different account
      // cannot use it at all. The run is blocked rather than quietly
      // producing a broken mirror.
      //
      // The address is the running account's own - the account the
      // manifest is filed under - so the check needs no call to Drive, no
      // network failure can turn it off, and the account on screen cannot
      // change the answer half way through a run.
      const signedIn = account.email
      const owner =
        typeof manifest.accountEmail === 'string' ? manifest.accountEmail : null
      if (signedIn && owner && owner !== signedIn) {
        const message =
          `this manifest belongs to ${owner}, but you are signed in as ${signedIn}. ` +
          'Start a new manifest for this account before syncing.'
        deps.emit({ type: 'error', accountId, message })
        note(deps.log, message, account.email)
        summary.errors = 1
        summary.reports.push({ code: 'anomaly', relPath: '', message })
        return summary
      }
      if (signedIn && !owner) {
        // The first run on this account. The manifest now belongs to it.
        manifest.accountEmail = signedIn
      }

      for (const config of selected) {
        const outcome = await runMirror(
          accountId,
          account,
          config,
          manifest,
          options?.overrideGuard ?? false,
          (await deps.appSettings()).guardThreshold,
        )
        summary.uploaded += outcome.counts.uploaded
        summary.updated += outcome.counts.updated
        summary.downloaded += outcome.counts.downloaded
        summary.trashed += outcome.counts.trashed
        summary.errors += outcome.counts.errors
        summary.mirrors.push({ name: config.name, counts: outcome.counts })
        summary.changed.push(...outcome.changed)
        summary.reports.push(...outcome.reports)
      }

      // If some mirrors were not part of this run (e.g. paused or when syncing a single mirror),
      // keep their last-run records so their sync history is not lost.
      const previousSummary = stateFor(accountId).lastRun ?? settings.lastRun
      if (previousSummary) {
        const selectedNames = new Set(selected.map((c) => c.name))
        for (const prevMirror of previousSummary.mirrors) {
          if (!selectedNames.has(prevMirror.name)) {
            summary.mirrors.push(prevMirror)
          }
        }
        for (const prevChanged of previousSummary.changed) {
          if (!selectedNames.has(prevChanged.mirror)) {
            summary.changed.push(prevChanged)
          }
        }
      }

      summary.finishedAt = new Date().toISOString()
      await store.checkpoint(manifest)
      const backups = await writeBackups(await deps.backupPaths(), manifest, account.email, deps.log)
      for (const path of backups.failed) {
        // The sync itself is fine, but the safety net is not being
        // refreshed, and the user has to know that.
        deps.emit({
          type: 'notice',
          accountId,
          message: `the backup copy at ${path} could not be written, so the manifest has no safety net there`,
        })
      }
      // A manual "Sync now" is a run too. It resets the missed-slot
      // clock, so the app does not also do a catch-up run on top of it.
      if (deps.saveAccountSettings) {
        const current = await account.settings()
        const cards = stateFor(accountId).cards
        const mirrorState: Record<string, { status: 'idle' | 'skipped' | 'attention' | 'error'; counts: { uploaded: number; updated: number; downloaded: number; trashed: number; errors: number }; note?: string; canOverride?: boolean }> = {
          ...(current.mirrorState ?? {}),
        }
        for (const [name, mirrorCard] of cards) {
          mirrorState[name] = {
            status: mirrorCard.status === 'syncing' ? 'idle' : (mirrorCard.status as 'idle' | 'skipped' | 'attention' | 'error'),
            counts: { ...mirrorCard.counts },
            note: mirrorCard.note,
            canOverride: mirrorCard.canOverride,
          }
        }
        const existingHistory = Array.isArray(current.runHistory) ? current.runHistory : []
        const updatedHistory = [
          summary,
          ...existingHistory.filter((h) => h.finishedAt !== summary.finishedAt),
        ].slice(0, 10)
        await deps.saveAccountSettings(accountId, {
          schedule: { ...current.schedule, lastRunAt: summary.finishedAt },
          lastRun: summary,
          runHistory: updatedHistory,
          mirrorState,
        })
        stateFor(accountId).runHistory = updatedHistory
      }

      stateFor(accountId).lastRun = summary
      deps.emit({ type: 'finished', accountId, summary })
      return summary
    } finally {
      // Whatever happened, the app is not syncing any more and the lock
      // is free again.
      stateFor(accountId).running = false
      stateFor(accountId).phase = 'idle'
      const cards = stateFor(accountId).cards
      for (const mirrorCard of cards.values()) {
        if (mirrorCard.status === 'syncing') {
          mirrorCard.status = 'idle'
        }
      }
      // Persist the per-mirror state on every terminal path, including a
      // failed run, so a restart never shows a stale "syncing" status.
      if (deps.saveAccountSettings) {
        try {
          const current = await account.settings()
          const mirrorState: Record<string, { status: 'idle' | 'skipped' | 'attention' | 'error'; counts: { uploaded: number; updated: number; downloaded: number; trashed: number; errors: number }; note?: string; canOverride?: boolean }> = {
            ...(current.mirrorState ?? {}),
          }
          for (const [name, mirrorCard] of cards) {
            mirrorState[name] = {
              status: mirrorCard.status as 'idle' | 'skipped' | 'attention' | 'error',
              counts: { ...mirrorCard.counts },
              note: mirrorCard.note,
              canOverride: mirrorCard.canOverride,
            }
          }
          await deps.saveAccountSettings(accountId, { mirrorState })
        } catch {
          // A failure to persist UI state must not hide the run's error.
        }
      }
      emitState(accountId)
      try {
        await releaseSyncLock(lockPath)
      } catch (err) {
        // A lock that cannot be removed is stale in six hours' time. It
        // must not hide the error the run failed with.
        note(
          deps.log,
          `the sync lock could not be removed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
  }

  const runner: Runner = {
    async prime(accountId: string): Promise<void> {
      const state = stateFor(accountId)
      if (state.running) return
      const account = await deps.account(accountId)
      if (!account) return
      const settings = await account.settings()
      const guardThreshold = (await deps.appSettings()).guardThreshold
      const isNewerRun =
        settings.lastRun &&
        (!state.lastRun || settings.lastRun.finishedAt > state.lastRun.finishedAt)
      if (isNewerRun && settings.lastRun) {
        state.lastRun = settings.lastRun
      }
      const primeHistory = settings.runHistory ?? (settings.lastRun ? [settings.lastRun] : [])
      if (state.runHistory.length === 0 || isNewerRun) {
        state.runHistory = primeHistory
      }
      const store = account.store
      const manifest = await store.read()
      for (const config of configuredMirrors(settings)) {
        const mirrorCard = card(accountId, config.name)
        mirrorCard.localRoot = config.root
        mirrorCard.drivePath = `My Drive/${config.drivePath}`
        mirrorCard.enabled = config.enabled
        mirrorCard.excludedFolders = normalizeExcludedFolders(config.excludedFolders ?? [])
        const persisted = settings.mirrorState?.[config.name]
        if (persisted) {
          const hasZeroCounts =
            mirrorCard.counts.uploaded === 0 &&
            mirrorCard.counts.updated === 0 &&
            mirrorCard.counts.downloaded === 0 &&
            mirrorCard.counts.trashed === 0 &&
            mirrorCard.counts.errors === 0
          if (hasZeroCounts || isNewerRun) {
            mirrorCard.counts = { ...persisted.counts }
          }
          if (!state.hydrated.has(config.name) || isNewerRun) {
            mirrorCard.status = persisted.status
            if (persisted.status === 'skipped') {
              mirrorCard.note = persisted.note
              mirrorCard.canOverride = persisted.canOverride
            } else {
              mirrorCard.note = undefined
              mirrorCard.canOverride = undefined
            }
          }
        }
        const mirrorManifest = manifest.mirrors[config.name]
        if (mirrorManifest?.lastSyncAt) {
          if (!mirrorCard.lastSyncedAt || mirrorManifest.lastSyncAt >= mirrorCard.lastSyncedAt) {
            mirrorCard.lastSyncedAt = mirrorManifest.lastSyncAt
          }
        }
        if (!config.enabled) {
          try {
            const local = await scanLocal({
              root: config.root,
              knownPaths: [],
              excludedFolders: config.excludedFolders,
            })
            mirrorCard.fileCount = local.recursiveCounts[''] ?? 0
            state.scanned.add(config.name)
          } catch {
            // The folder is not there; paused mirrors stay paused.
          }
        } else {
          const guard = await evaluateLocalGuards(
            config,
            mirrorManifest ?? emptyMirror(config.root),
            manifest,
            { knownPaths: [], overrideGuard: false, guardThreshold },
          )
          if (guard.local) {
            mirrorCard.fileCount = guard.local.recursiveCounts[''] ?? 0
            state.scanned.add(config.name)
          }
          if (guard.blocked) {
            mirrorCard.status = 'skipped'
            mirrorCard.note = guard.message
            mirrorCard.canOverride = guard.canOverride
          } else if (
            mirrorCard.status === 'skipped' &&
            isLocalGuardNote(mirrorCard.note, mirrorCard.canOverride)
          ) {
            mirrorCard.status = mirrorCard.counts.errors > 0 ? 'error' : 'idle'
            mirrorCard.note = undefined
            mirrorCard.canOverride = undefined
          }
        }
        state.hydrated.add(config.name)
      }
      emitState(accountId)
    },

    async rebase(accountId: string, mirrorName: string): Promise<void> {
      const account = await deps.account(accountId)
      if (!account) return
      // A re-approve must not interleave with a run. The run holds the
      // manifest in memory and would write it back over this change, so
      // the user's approval would be lost without a word. Wait for a run
      // in this process, and take the lock for the rest.
      const running = stateFor(accountId).inFlight
      if (running) {
        await running.catch(() => undefined)
      }
      const locked = await acquireSyncLock(lockPath, new Date())
      if (!locked) {
        throw new Error(
          'another sync is running, so the drive could not be re-approved yet',
        )
      }

      try {
        const settings = await account.settings()
        const store = account.store
        const manifest = await store.replayJournal(await store.read())
        const config = settings.mirrors.find((m) => m.name === mirrorName)
        if (!config) return

        const mirrorManifest = manifest.mirrors[mirrorName] ?? emptyMirror(config.root)

        // The live entries describe the OLD volume. They become retired
        // records, so the engine can later tell "the same file came back"
        // from "a different file took its place".
        manifest.mirrors[mirrorName] = rebaseMirror(
          mirrorManifest,
          new Date().toISOString(),
        )

        // The new volume's serial is what is recorded from now on.
        const driveLetter = driveLetterOf(config.root)
        if (driveLetter) {
          const dev = volumeDevOf(driveLetter)
          if (dev !== null) {
            manifest.volumes[driveLetter] = {
              dev,
              checkedAt: new Date().toISOString(),
            }
          }
        }

        await store.checkpoint(manifest)
        await writeBackups(await deps.backupPaths(), manifest, account.email, deps.log)
      } finally {
        try {
          await releaseSyncLock(lockPath)
        } catch (err) {
          // A lock that cannot be removed is stale in six hours' time. It
          // must not hide the error the re-approve failed with.
          note(
            deps.log,
            `the sync lock could not be removed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
      }
    },

    async moveMirrorDestination(
      accountId: string,
      mirrorName: string,
      drivePath: string,
    ): Promise<{ ok: true } | { ok: false; message: string }> {
      const account = await deps.account(accountId)
      if (!account) {
        return { ok: false, message: 'There is no account to do this for.' }
      }
      const settings = await account.settings()
      const config = settings.mirrors.find((m) => m.name === mirrorName)
      if (!config) {
        return { ok: false, message: `There is no mirror called ${mirrorName}.` }
      }
      if (config.drivePath === drivePath) return { ok: true }

      const store = account.store
      const manifest = await store.replayJournal(await store.read())
      const mirrorManifest = manifest.mirrors[mirrorName]
      const folderId = mirrorManifest?.driveFolderId
      if (!folderId) {
        // Nothing is on Drive for this mirror yet, so there is nothing to
        // move. The next run puts it where it belongs.
        return { ok: true }
      }

      const segments = drivePath.split('/').filter((s) => s.length > 0)
      const newName = segments[segments.length - 1] ?? config.name
      const parentPath = segments.slice(0, -1).join('/')

      let parentId = MY_DRIVE_ID
      if (parentPath) {
        const resolved = await resolveMirrorPath(account.client, parentPath, MY_DRIVE_ID)
        if ('ambiguous' in resolved) {
          return {
            ok: false,
            message:
              `There is more than one folder called ${resolved.segment} on Drive, ` +
              'so the folder was not moved.',
          }
        }
        parentId = resolved.id
      }

      try {
        await account.client.moveFolder(folderId, parentId, newName)
      } catch (err) {
        return {
          ok: false,
          message:
            'The folder on Drive could not be moved: ' +
            (err instanceof Error ? err.message : String(err)),
        }
      }

      // The id does not change when a folder moves, so the manifest keeps
      // working and nothing is uploaded again.
      if (mirrorManifest) {
        mirrorManifest.driveFolderName = newName
        mirrorManifest.drivePath = drivePath
      }
      await store.checkpoint(manifest)
      return { ok: true }
    },

    async pruneRemovedMirrors(accountId: string): Promise<number> {
      const account = await deps.account(accountId)
      if (!account) return 0
      const settings = await account.settings()
      const store = account.store
      const manifest = await store.replayJournal(await store.read())
      const cutoff = Date.now() - THIRTY_DAYS_MS
      const forgotten: string[] = []
      for (const config of settings.mirrors) {
        if (!config.removedAt) continue
        if (Date.parse(config.removedAt) > cutoff) continue
        if (!manifest.mirrors[config.name]) continue
        delete manifest.mirrors[config.name]
        forgotten.push(config.name)
      }
      if (forgotten.length === 0) return 0
      await store.checkpoint(manifest)
      // The configuration goes too, so the mirror is forgotten entirely.
      if (deps.saveAccountSettings) {
        const current = await account.settings()
        await deps.saveAccountSettings(accountId, {
          mirrors: current.mirrors.filter((m) => !forgotten.includes(m.name)),
        })
      }
      return forgotten.length
    },

    async downloadRestored(
      accountId: string,
      mirrorName: string,
      driveFileId: string,
    ): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
      const account = await deps.account(accountId)
      if (!account) {
        return { ok: false, message: 'There is no account to do this for.' }
      }
      const settings = await account.settings()
      const config = settings.mirrors.find((m) => m.name === mirrorName)
      if (!config) {
        return { ok: false, message: `There is no mirror called ${mirrorName}.` }
      }

      const store = account.store
      const manifest = await store.replayJournal(await store.read())
      const mirrorManifest = manifest.mirrors[mirrorName]
      const record = Object.values(mirrorManifest?.retired ?? {}).find(
        (r) => r.id === driveFileId,
      )
      if (!record) {
        return {
          ok: false,
          message: 'That file is not one this app stopped tracking.',
        }
      }
      if (record.state !== 'restored') {
        return { ok: false, message: 'That file is not waiting to be recovered.' }
      }

      // The path it lands at: the export path for a Google-native file,
      // and the relative path for anything else.
      const relPath = record.localPath ?? record.path
      const dest = join(config.root, ...relPath.split('/'))

      const node = await account.client.getFile(driveFileId)
      if (!node) {
        return { ok: false, message: 'That file is not on Drive any more.' }
      }

      // The bytes are fetched first, into a temporary file. The comparison
      // is then between the file that is there and the file that is
      // coming - which works for a Google-native file too, where Drive
      // has no hash of its own to compare against.
      const tempPath = join(
      appDataDir(),
      `recovered-${driveFileId}-${randomBytes(4).toString('hex')}.tmp`,
    )
      try {
        const native = exportInfoFor(record.driveMimeType)
        if (native) {
          await account.client.exportTo(driveFileId, tempPath, native.exportMime)
        } else {
          await account.client.downloadTo(driveFileId, tempPath)
        }
      } catch (err) {
        await rm(tempPath, { force: true })
        return {
          ok: false,
          message:
            'The file could not be brought back: ' +
            (err instanceof Error ? err.message : String(err)),
        }
      }

      // Something already at that path is only replaced when it is the
      // same file.
      const incoming = await md5OfFile(tempPath)
      const existing = await md5OfFile(dest)
      if (existing !== null && existing !== incoming) {
        await rm(tempPath, { force: true })
        return {
          ok: false,
          message:
            `There is already a file at ${relPath}, and it is not the same one. ` +
            'Nothing was replaced.',
        }
      }

      try {
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(tempPath, dest)
      } catch (err) {
        await rm(tempPath, { force: true })
        return {
          ok: false,
          message:
            'The file could not be put back: ' +
            (err instanceof Error ? err.message : String(err)),
        }
      }
      await rm(tempPath, { force: true })

      // The file is live again.
      const info = await stat(dest).catch(() => null)
      const localMd5 = (await md5OfFile(dest)) ?? incoming
      record.state = 'resynced'
      record.at = new Date().toISOString()
      if (mirrorManifest) {
        mirrorManifest.files[record.path] = {
          displayPath: record.path,
          driveFileId,
          driveMd5: node.entry.md5Checksum ?? null,
          driveModifiedTime: node.entry.modifiedTime,
          driveMimeType: node.entry.mimeType,
          exportMime: exportInfoFor(node.entry.mimeType)?.exportMime ?? null,
          localPath: relPath,
          localMd5,
          localSize: info?.size ?? 0,
          localMtimeMs: info?.mtimeMs ?? 0,
        }
      }
      await store.checkpoint(manifest)
      return { ok: true, path: relPath }
    },

    async syncNow(accountId: string, mirrorName?: string, options?: { overrideGuard?: boolean }) {
      const state = stateFor(accountId)
      // A run that is already going is the run. A second "Sync now"
      // joins it rather than starting a second one, because two runs
      // that read the manifest at the same time would both write it.
      //
      // Only this account's run is joined. Another account's run is a
      // different world, and it must never hand back this one's results.
      if (state.inFlight) return state.inFlight
      state.inFlight = runSync(accountId, mirrorName, options).finally(() => {
        state.inFlight = null
      })
      return state.inFlight
    },

    async whenIdle(accountId: string): Promise<void> {
      const running = stateFor(accountId).inFlight
      if (running) await running.catch(() => undefined)
    },

    async state(accountId: string): Promise<AppState> {
      const account = await deps.account(accountId)
      const settings = account ? await account.settings() : defaultAccountSettings()
      const manifest = account ? await account.store.read() : emptyManifest()
      return buildState(accountId, account, settings, manifest)
    },
  }

  return runner
}


/**
 * The mirrors the app is configured with.
 *
 * A mirror the user removed is not one of them: it keeps its name and its
 * folder until it is forgotten, but it is not mirrored any more.
 */
function configuredMirrors(settings: AccountSettings): MirrorConfig[] {
  return settings.mirrors.filter((config) => !config.removedAt)
}

/**
 * The mirrors a run should sync: the ones that are enabled and have not
 * been removed.
 */
function mirrorsToSync(settings: AccountSettings): MirrorConfig[] {
  return settings.mirrors.filter((config) => config.enabled && !config.removedAt)
}

/** A summary of a run that did not happen. */
function emptySummary(): RunSummary {
  const now = new Date().toISOString()
  return {
    startedAt: now,
    finishedAt: now,
    uploaded: 0,
    updated: 0,
    downloaded: 0,
    trashed: 0,
    errors: 0,
    mirrors: [],
    changed: [],
    reports: [],
  }
}

/**
 * The lock file's place: with the app's other files.
 */
function defaultLockPath(): string {
  return join(appDataDir(), 'sync.lock')
}

/**
 * Take the lock that says a sync is running.
 *
 * The file is created with the exclusive-create flag, so only one process
 * can hold it: the other one is told the lock is taken. A lock older than
 * six hours is stale - the run that took it is long gone - and is taken
 * over, so a crash cannot wedge the schedule forever.
 *
 * The lock is held for the duration of a run, not for the lifetime of the
 * app. A scheduled run therefore still happens while the app is open and
 * idle, and is skipped only when a sync is genuinely in progress.
 */
export async function acquireSyncLock(lockPath: string, now: Date): Promise<boolean> {
  await mkdir(dirname(lockPath), { recursive: true }).catch(() => {
    // The directory may already be there, or it may not be ours to make.
    // Creating the lock file is the real test either way.
  })
  if (await createLockFile(lockPath)) return true

  const info = await stat(lockPath).catch(() => null)
  if (!info) {
    // The lock was given back between the two calls. Try once more.
    return await createLockFile(lockPath)
  }
  // A lock that is exactly this old is taken over. With a schedule of
  // every six hours, a lock left behind by a crashed run would
  // otherwise block the very next slot.
  // Check if the lock was held by a process that is no longer running.
  const content = await readFile(lockPath, 'utf8').catch(() => '')
  const pid = parseInt(content.trim(), 10)
  let processAlive = false
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0)
      processAlive = true
    } catch {
      processAlive = false
    }
  }

  const hasValidPid = Number.isInteger(pid) && pid > 0
  if (hasValidPid && processAlive) return false
  const isDeadProcess = hasValidPid && !processAlive
  const isTimeStale = !hasValidPid && now.getTime() - info.mtimeMs >= LOCK_STALE_MS

  if (!isDeadProcess && !isTimeStale) return false

  // The lock is stale: the run that took it is long gone.
  await rm(lockPath, { force: true })
  return await createLockFile(lockPath)
}

/**
 * Give the lock back.
 *
 * A lock that is not there is not a problem: the run is over either way.
 */
export async function releaseSyncLock(lockPath: string): Promise<void> {
  await rm(lockPath, { force: true })
}

/** Create the lock file, if it is not already there. */
async function createLockFile(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, 'wx')
    await handle.writeFile(String(process.pid))
    await handle.close()
    return true
  } catch {
    // The lock is taken, or it cannot be created at all. Either way this
    // run does not hold it.
    return false
  }
}

/**
 * Write a copy of the manifest to every place the user keeps one.
 *
 * The manifest is the app's memory: without it, every file would look
 * deleted. The first copy sits beside the manifest itself, and the rest
 * are the places the user names - usually a copy on another disk, which
 * is the copy that survives a failure of the app's own disk.
 *
 * Writing a copy is best-effort. A copy that cannot be written is
 * reported, the other copies are still written, and the run carries on:
 * the manifest has already been written where the app reads it, and a
 * mirror is a mirror whether or not its safety net could be refreshed.
 *
 * The copy is written atomically, and it holds the same bytes the store
 * writes - the same version stamp, the same formatting, the same trailing
 * newline. A copy that is half written would be worse than no copy: the
 * act of refreshing the safety net would destroy the previous good one.
 */
export async function writeBackups(
  paths: string[],
  manifest: Manifest,
  email: string,
  log?: (message: string, account?: string) => void,
): Promise<{ written: string[]; failed: string[] }> {
  const written: string[] = []
  const failed: string[] = []
  if (paths.length === 0) {
    note(log, 'no backup copy is configured, so the manifest has no safety net')
  }
  for (const path of paths) {
    // Each account's manifest has a folder of its own inside the backup
    // root, named after the account, so two accounts never write over one
    // another.
    const folder = backupDirFor(path, email)
    try {
      await mkdir(folder, { recursive: true })
      await writeAtomic(join(folder, 'manifest.json'), serialiseManifest(manifest))
      written.push(folder)
    } catch (err) {
      failed.push(folder)
      note(
        log,
        `the backup copy at ${folder} could not be written: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }
  return { written, failed }
}

/**
 * Say what happened, without letting the saying break the run.
 *
 * A logger that cannot be written is not a reason to fail a sync.
 */
function note(
  log: ((message: string, account?: string) => void) | undefined,
  message: string,
  account?: string,
): void {
  try {
    log?.(message, account)
  } catch {
    // The message is lost, and the run goes on.
  }
}

/**
 * The drive letter of a path, or null when it has none.
 *
 * A UNC path and a path that is not absolute have no drive letter, and
 * guessing one would report the wrong volume - or a volume that is not
 * there at all.
 */
export function driveLetterOf(root: string): string | null {
  const match = /^([a-zA-Z]):/.exec(root)
  return match ? `${match[1]!.toUpperCase()}:` : null
}

/**
 * The volume serial number of a drive letter, or null when it cannot be
 * read.
 *
 * On Windows, `fs.statSync(path).dev` IS the volume serial number, so a
 * change in it means a different physical volume is now mounted at the
 * same letter.
 */
/**
 * The volume a drive letter points at.
 */
function volumeDevOf(driveLetter: string): number | null {
  try {
    return statSync(`${driveLetter}\\`).dev
  } catch {
    return null
  }
}

/**
 * Create the Drive folders for the local directories that do not have one.
 *
 * The order is by depth, so a folder is always created after the folder
 * that holds it. Every folder created here is inside the resolved mirror
 * folder: the run never writes outside the tree it was given.
 */
async function createMissingFolders(
  client: DriveClient,
  root: string,
  local: LocalTree,
  mirrorManifest: MirrorManifest,
  mirrorFolderId: string,
): Promise<void> {
  const byDepth = new Map<number, string[]>()
  for (const dir of local.dirs) {
    if (dir === '' || mirrorManifest.dirs[dir]) continue
    const d = depth(dir)
    const bucket = byDepth.get(d)
    if (bucket) bucket.push(dir)
    else byDepth.set(d, [dir])
  }

  const depths = [...byDepth.keys()].sort((a, b) => a - b)
  const FOLDER_CONCURRENCY = 6

  for (const d of depths) {
    const dirs = byDepth.get(d)!.sort((a, b) => a.localeCompare(b))
    let idx = 0
    const workers = Array.from(
      { length: Math.min(FOLDER_CONCURRENCY, dirs.length) },
      async () => {
        while (idx < dirs.length) {
          const dir = dirs[idx]!
          idx += 1
          if (mirrorManifest.dirs[dir]) continue
          const parent = parentPathOf(dir)
          const parentId =
            parent === ''
              ? mirrorFolderId
              : mirrorManifest.dirs[parent]?.driveFolderId
          if (!parentId) continue
          const name =
            (await localDisplayName(root, dir)) ?? dir.split('/').pop() ?? dir
          const created = await client.createFolder(name, parentId)
          mirrorManifest.dirs[dir] = { driveFolderId: created.id }
        }
      },
    )
    await Promise.all(workers)
  }
}

/** How deep a canonical path is. */
function depth(path: string): number {
  return path.split('/').filter((p) => p.length > 0).length
}

/** The containing directory of a canonical path. */
function parentPathOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '' : path.slice(0, index)
}

/**
 * List a Drive subtree, and assemble the paths.
 */
async function listTree(
  client: DriveClient,
  rootFolderId: string,
): Promise<Array<{ entry: import('../core/types').DriveNode['entry']; parentPath: string }>> {
  const out: Array<{ entry: import('../core/types').DriveNode['entry']; parentPath: string }> = []
  const seen = new Set<string>()
  const queue: Array<{ id: string; path: string }> = [{ id: rootFolderId, path: '' }]
  const listMany = (client as DriveClient & { listMany?: (parentIds: string[]) => Promise<import('../core/types').DriveNode[]> }).listMany

  if (typeof listMany === 'function') {
    const BATCH_SIZE = 15
    while (queue.length > 0) {
      const batch: Array<{ id: string; path: string }> = []
      const pathById = new Map<string, string>()
      while (queue.length > 0 && batch.length < BATCH_SIZE) {
        const next = queue.shift()!
        if (seen.has(next.id)) continue
        seen.add(next.id)
        batch.push(next)
        pathById.set(next.id, next.path)
      }
      if (batch.length === 0) break

      const children = await listMany(batch.map((b) => b.id))
      for (const node of children) {
        const matchedParent = node.entry.parents.find((p) => pathById.has(p))
        const parentPath = matchedParent !== undefined ? pathById.get(matchedParent)! : ''
        const childPath =
          parentPath === ''
            ? canon(node.entry.name)
            : `${parentPath}/${canon(node.entry.name)}`
        out.push({ entry: node.entry, parentPath })
        if (node.entry.mimeType === FOLDER_MIME && !seen.has(node.entry.id)) {
          queue.push({ id: node.entry.id, path: childPath })
        }
      }
    }
    return out
  }

  const LIST_CONCURRENCY = 6
  while (queue.length > 0) {
    const batch: Array<{ id: string; path: string }> = []
    while (queue.length > 0 && batch.length < LIST_CONCURRENCY) {
      const current = queue.shift()!
      if (seen.has(current.id)) continue
      seen.add(current.id)
      batch.push(current)
    }
    if (batch.length === 0) break

    const results = await Promise.all(
      batch.map(async (current) => ({
        current,
        children: await client.listChildren(current.id),
      })),
    )
    for (const { current, children } of results) {
      for (const node of children) {
        const childPath =
          current.path === ''
            ? canon(node.entry.name)
            : `${current.path}/${canon(node.entry.name)}`
        out.push({ entry: node.entry, parentPath: current.path })
        if (node.entry.mimeType === FOLDER_MIME && !seen.has(node.entry.id)) {
          queue.push({ id: node.entry.id, path: childPath })
        }
      }
    }
  }

  return out
}

/**
 * The port through which the diff engine reaches the outside world.
 */
function buildIo(client: DriveClient, root: string, drive: DriveTree): DiffIo {
  // Where each Drive file id lives now, so a probe can say whether a file
  // moved.
  const pathById = new Map<string, string>()
  for (const [path, files] of drive.files) {
    for (const file of files) pathById.set(file.id, path)
  }

  const mimeById = new Map<string, string>()
  for (const files of drive.files.values()) {
    for (const file of files) mimeById.set(file.id, file.mimeType)
  }

  return {
    async probe(driveFileId: string) {
      let node: Awaited<ReturnType<DriveClient['getFile']>>
      try {
        node = await client.getFile(driveFileId)
      } catch {
        return { status: 'missing' as const }
      }
      if (!node) return { status: 'missing' as const }
      if (node.entry.trashed) return { status: 'trashed' as const }
      return {
        status: 'alive' as const,
        currentPath: pathById.get(driveFileId) ?? '',
      }
    },

    async md5Of(relPath: string) {
      return md5OfFile(join(root, relPath))
    },

    async readLocalBytes(relPath: string) {
      try {
        return await readFile(join(root, relPath))
      } catch {
        return null
      }
    },

    async exportNative(driveFileId: string) {
      const info = exportInfoFor(mimeById.get(driveFileId) ?? '')
      if (!info) return null
      const temp = join(tmpdir(), `drive-mirror-export-${driveFileId}`)
      try {
        await client.exportTo(driveFileId, temp, info.exportMime)
        return await readFile(temp)
      } catch {
        return null
      } finally {
        await rm(temp, { force: true })
      }
    },
  }
}

/** The MD5 of a file, or null when it cannot be read. */
async function md5OfFile(abs: string): Promise<string | null> {
  try {
    const hash = createHash('md5')
    await pipeline(createReadStream(abs), hash)
    return hash.digest('hex')
  } catch {
    return null
  }
}

