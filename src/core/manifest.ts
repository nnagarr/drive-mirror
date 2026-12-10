/**
 * The manifest store: durable, crash-safe persistence for the sync state.
 *
 * The manifest is the record that lets the app tell "the user deleted this
 * file locally" apart from "this file is new on Drive". Losing it would make
 * the app re-download every file the user ever deleted, so the store is
 * deliberately paranoid:
 *
 * - writes are atomic (temp file + fsync + rename, in `atomic.ts`), so a
 *   crash never leaves a half-written manifest;
 * - a journal records every completed operation, and the journal is fsynced,
 *   so operations after the last checkpoint can be replayed;
 * - retired records are never pruned.
 */

import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './atomic'
import { canon } from './paths'
import type {
  JournalOp,
  Manifest,
  ManifestOp,
  MirrorManifest,
  RetiredRecord,
} from './types'

/** The manifest schema version this build reads and writes. */
export const MANIFEST_VERSION = 11

const MANIFEST_FILE = 'manifest.json'
const JOURNAL_FILE = 'journal.ndjson'

/** Durable storage for the manifest and its journal. */
export interface ManifestStore {
  read(): Promise<Manifest>
  write(m: Manifest): Promise<void>
  checkpoint(m: Manifest): Promise<void>
  appendJournal(op: JournalOp): Promise<void>
  readJournal(): Promise<JournalOp[]>
  replayJournal(base: Manifest): Promise<Manifest>
}

/** A manifest with nothing in it. */
export function emptyManifest(): Manifest {
  return {
    version: MANIFEST_VERSION,
    updatedAt: new Date().toISOString(),
    volumes: {},
    mirrors: {},
    accountEmail: null,
  }
}

/** A mirror manifest with nothing in it. */
export function emptyMirror(root: string): MirrorManifest {
  return {
    root,
    lastCounts: {},
    rebase: null,
    dirs: {},
    files: {},
    retired: {},
  }
}

/**
 * Indexes over a mirror's retired records.
 *
 * `retiredByPath` answers "what was retired at this path?", newest first.
 * `retiredById` answers "what do we know about this Drive file id?".
 */
export function buildIndexes(m: MirrorManifest): {
  retiredByPath: Map<string, RetiredRecord[]>
  retiredById: Map<string, RetiredRecord>
} {
  const retiredByPath = new Map<string, RetiredRecord[]>()
  const retiredById = new Map<string, RetiredRecord>()

  for (const [id, record] of Object.entries(m.retired)) {
    retiredById.set(id, record)
    const key = canon(record.path)
    const bucket = retiredByPath.get(key)
    if (bucket) bucket.push(record)
    else retiredByPath.set(key, [record])
  }

  for (const bucket of retiredByPath.values()) {
    bucket.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  }

  return { retiredByPath, retiredById }
}

/**
 * Apply one manifest mutation to a mirror in place.
 *
 * `set-retired` never deletes an existing record for the same id; it
 * overwrites it in place. A *state change* refreshes `at`, because `at` is
 * the tie-break for "which retired record is newest at this path". Writing
 * the same state again preserves the original `at`.
 */
export function applyManifestOp(m: MirrorManifest, op: ManifestOp): void {
  switch (op.op) {
    case 'set-file':
      m.files[op.path] = op.entry
      return
    case 'del-file':
      delete m.files[op.path]
      return
    case 'set-retired': {
      const existing = m.retired[op.id]
      const record = { ...op.record }
      if (existing) {
        if (existing.state === record.state) {
          // Same state: the record is not a new event, so its timestamp stands.
          record.at = existing.at
        } else {
          // A state change is a new event, and `at` is the tie-break for
          // "which retired record is newest at this path".
          record.at = new Date().toISOString()
        }
      }
      m.retired[op.id] = record
      return
    }
    case 'del-retired':
      delete m.retired[op.id]
      return
    case 'set-dir':
      m.dirs[op.path] = { driveFolderId: op.driveFolderId }
      return
  }
}

/**
 * The manifest as it is written to a file.
 *
 * This is the one place the version stamp and the JSON formatting live, so
 * the manifest the app reads and the copies the app keeps cannot drift
 * apart: a hand-diff of a backup against the original shows no differences.
 *
 * The file carries the version of the schema it is written in. A manifest
 * that was read from an older file is written back as the version this
 * build writes; the mirrors, the files, the retired records and the counts
 * in it are left exactly as they were.
 */
export function serialiseManifest(manifest: Manifest): string {
  const copy: Manifest = { ...manifest, version: MANIFEST_VERSION }
  return `${JSON.stringify(copy, null, 2)}\n`
}

/** Create a manifest store rooted at `dir`. */
export function createManifestStore(dir: string): ManifestStore {
  const manifestPath = join(dir, MANIFEST_FILE)
  const journalPath = join(dir, JOURNAL_FILE)

  /** Serialize disk writes/checkpoints/journal appends so checkpoints never drop concurrent journal entries. */
  let ioQueue: Promise<void> = Promise.resolve()
  function serializeIo<T>(fn: () => Promise<T>): Promise<T> {
    const next = ioQueue.then(fn, fn)
    ioQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** Write the manifest file, atomically. */
  async function saveManifestFile(contents: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    await writeAtomic(manifestPath, contents)
  }

  return {
    async read(): Promise<Manifest> {
      let raw: string
      try {
        raw = await readFile(manifestPath, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyManifest()
        throw err
      }
      const parsed = JSON.parse(raw) as Partial<Manifest>
      if (typeof parsed !== 'object' || parsed === null) return emptyManifest()
      // A file whose version field is not a number is damaged, but it is
      // not empty. Throwing it away would lose every mirror, every file
      // and every retired record it holds, which is the one thing this
      // file must never do. The version this build writes stands in for
      // the one that was damaged; everything else in the file is kept.
      const version =
        typeof parsed.version === 'number' ? parsed.version : MANIFEST_VERSION
      // The file is read as it is. An older manifest keeps every mirror,
      // every file and every retired record it holds, and only gains the
      // fields this build knows and the file does not mention - the account
      // above all. There is no migration step and no data is moved.
      return { ...emptyManifest(), ...parsed, version }
    },

    async write(m: Manifest): Promise<void> {
      return serializeIo(async () => {
        // The file carries a fresh `updatedAt`, and the version this build
        // writes. Everything else in the manifest is left exactly as it was.
        const copy: Manifest = { ...m, updatedAt: new Date().toISOString() }
        await saveManifestFile(serialiseManifest(copy))
        await rm(journalPath, { force: true })
      })
    },

    async checkpoint(m: Manifest): Promise<void> {
      return serializeIo(async () => {
        await saveManifestFile(serialiseManifest(m))
        await rm(journalPath, { force: true })
      })
    },

    async appendJournal(op: JournalOp): Promise<void> {
      return serializeIo(async () => {
        await mkdir(dir, { recursive: true })
        const handle = await open(journalPath, 'a')
        try {
          await handle.writeFile(`${JSON.stringify(op)}\n`, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
      })
    },

    async readJournal(): Promise<JournalOp[]> {
      let raw: string
      try {
        raw = await readFile(journalPath, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw err
      }
      const ops: JournalOp[] = []
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        try {
          ops.push(JSON.parse(trimmed) as JournalOp)
        } catch {
          // A torn final line from a crash mid-append is skipped; every other
          // line is still replayable.
        }
      }
      return ops
    },

    async replayJournal(base: Manifest): Promise<Manifest> {
      const ops = await this.readJournal()
      const result: Manifest = {
        ...base,
        mirrors: { ...base.mirrors },
      }
      for (const op of ops) {
        if (op.op === 'intent') continue
        const mirror = result.mirrors[op.mirror]
        if (!mirror) continue
        applyManifestOp(mirror, op.change)
        result.mirrors[op.mirror] = mirror
      }
      return result
    },
  }
}
