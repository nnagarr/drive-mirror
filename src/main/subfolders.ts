/**
 * Safe listing of the subfolders inside a mirror root.
 *
 * The folder tree picker asks for one level at a time: the subfolders of
 * the mirror root, then the subfolders of one of those, and so on. The
 * relative path comes from the renderer, so it is treated as untrusted:
 * an absolute path, a `..` segment, or anything that resolves outside
 * the mirror root is refused, and a symbolic link or Windows junction is
 * never followed - neither as the folder being listed nor as an entry
 * inside it. Following one could walk out of the mirror entirely.
 */

import { lstat, opendir, readdir, stat } from 'node:fs/promises'
import type { Dir } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { canon } from '../core/paths'

/** One visible subfolder of the folder being listed. */
export interface SubfolderNode {
  /** The folder's own name, as it appears on disk. */
  name: string
  /** Its canonical path relative to the mirror root. */
  relPath: string
  /** Whether it holds at least one subfolder of its own. */
  hasChildren: boolean
}

/** The folders under a mirror-relative path, or why they could not be listed. */
export type ListSubfoldersResult =
  | { ok: true; folders: SubfolderNode[] }
  | { ok: false; message: string }

const COULD_NOT_READ = 'The folder could not be read.'
const OUTSIDE = 'That path is outside the mirrored folder.'

/** True when `dirAbs` holds a real subdirectory; symlinks are not followed. */
async function hasSubdirectory(dirAbs: string): Promise<boolean> {
  let dir: Dir
  try {
    dir = await opendir(dirAbs)
  } catch {
    return false
  }
  try {
    for await (const entry of dir) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) return true
      if (!entry.isFile()) {
        // The dirent's type is unknown on some filesystems; confirm with lstat.
        try {
          const info = await lstat(join(dirAbs, entry.name))
          if (!info.isSymbolicLink() && info.isDirectory()) return true
        } catch {
          continue
        }
      }
    }
    return false
  } catch {
    return false
  } finally {
    try {
      await dir.close()
    } catch {
      // Already closed by an early exit from the iteration.
    }
  }
}

/**
 * The subfolders directly inside `relPath` within `mirrorRoot`, sorted by
 * name. `relPath` defaults to the mirror root itself.
 */
export async function listSubfolders(
  mirrorRoot: string,
  relPath = '',
): Promise<ListSubfoldersResult> {
  if (!mirrorRoot || mirrorRoot.trim().length === 0) {
    return { ok: false, message: COULD_NOT_READ }
  }
  let rootInfo
  try {
    rootInfo = await stat(mirrorRoot)
  } catch {
    return { ok: false, message: COULD_NOT_READ }
  }
  if (!rootInfo.isDirectory()) {
    return { ok: false, message: COULD_NOT_READ }
  }

  const rawRel = relPath ?? ''
  const cleanRel = rawRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const rootAbs = resolve(mirrorRoot)

  if (isAbsolute(rawRel)) {
    return { ok: false, message: OUTSIDE }
  }
  if (cleanRel !== '') {
    for (const segment of cleanRel.split('/')) {
      if (segment === '' || segment === '.' || segment === '..') {
        return { ok: false, message: OUTSIDE }
      }
    }
  }

  const targetAbs =
    cleanRel === '' ? rootAbs : resolve(rootAbs, ...cleanRel.split('/'))
  const relFromRoot = relative(rootAbs, targetAbs)
  if (relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    return { ok: false, message: OUTSIDE }
  }

  let targetInfo
  try {
    targetInfo = await lstat(targetAbs)
  } catch {
    return { ok: false, message: COULD_NOT_READ }
  }
  if (targetInfo.isSymbolicLink()) {
    return { ok: false, message: OUTSIDE }
  }
  if (!targetInfo.isDirectory()) {
    return { ok: false, message: COULD_NOT_READ }
  }

  let entries
  try {
    entries = await readdir(targetAbs, { withFileTypes: true })
  } catch {
    return { ok: false, message: COULD_NOT_READ }
  }

  const folders: SubfolderNode[] = []
  for (const entry of entries) {
    const abs = join(targetAbs, entry.name)
    let isDirectory = entry.isDirectory()
    let isLink = entry.isSymbolicLink()
    if (!isLink && !entry.isDirectory() && !entry.isFile()) {
      // The dirent's type is unknown on some filesystems; confirm with lstat.
      try {
        const info = await lstat(abs)
        isLink = info.isSymbolicLink()
        isDirectory = info.isDirectory()
      } catch {
        continue
      }
    }
    // A symlink or junction is never listed, and only directories are.
    if (isLink || !isDirectory) continue

    folders.push({
      name: entry.name,
      relPath:
        cleanRel === '' ? canon(entry.name) : `${cleanRel}/${canon(entry.name)}`,
      hasChildren: await hasSubdirectory(abs),
    })
  }

  folders.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  )
  return { ok: true, folders }
}
