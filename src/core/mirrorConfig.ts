/**
 * The rules for which folders may be mirrored.
 *
 * A mirror is a folder on this machine and a folder under My Drive. This
 * module holds the shape of that pair and every rule about it, so the rules
 * can be tested without a screen, a disk or a network.
 *
 * The rules exist because a mirror is not a private affair. The name is the
 * key the manifest knows the mirror by, so two mirrors cannot share one -
 * not even with the names differing only by case. And a mirror cannot sit
 * inside another mirror's folder, nor contain one: a file would then be
 * synced twice, once through each mirror, and the two histories would
 * disagree about it.
 *
 * The module is pure. It imports nothing from Electron and nothing from
 * Node; it only knows the manifest's shape.
 */

import { canon } from './paths'
import type { Manifest } from './types'

/** One of the trees the user mirrors. */
export interface MirrorConfig {
  /** The name of the tree. It is the key the manifest knows it by. */
  name: string
  /** The folder on this machine. */
  root: string
  /** Where it lives under My Drive. */
  drivePath: string
  /** Whether the app syncs it. */
  enabled: boolean
  /** ISO timestamp. Set when the mirror is removed. */
  removedAt?: string
  /**
   * Canonical mirror-relative paths of subfolders to exclude from syncing,
   * e.g. `"node_modules"` or `"build/cache"`.
   */
  excludedFolders?: string[]
}

/** One thing that is wrong with a candidate mirror. */
export interface MirrorProblem {
  /** The field the problem is about. */
  field: 'name' | 'root' | 'drivePath'
  /** The message shown to the user. */
  message: string
}

/** Characters Windows forbids in a folder name. */
const ILLEGAL_NAME_CHARS = /[<>:"/\\|?*]/

/** Characters Windows forbids in a path segment, the separator apart. */
const ILLEGAL_SEGMENT_CHARS = /[<>:"|?*]/

/** Control characters, which Windows forbids in a name. */
const CONTROL_CHARS = /[\u0000-\u001f]/

/** The most characters a Drive path segment may hold. */
const MAX_SEGMENT_LENGTH = 255

/** A root is a drive letter, a colon and a separator. */
const DRIVE_ROOT = /^[A-Za-z]:[\\/]/

/** A root is a UNC share: `\\server\share`. */
const UNC_ROOT = /^\\\\/

/**
 * True when `name` can be used as the name of a mirror.
 *
 * The name is the key the manifest knows the mirror by, so it has to be a
 * name Windows can hold: not empty, not `.` or `..`, without the
 * characters Windows forbids in a folder name, and not ending in a space
 * or a dot - Windows strips both, so the folder on disk would not carry
 * the name the manifest knows it by.
 */
export function isValidMirrorName(name: string): boolean {
  if (name.length === 0) return false
  if (name === '.' || name === '..') return false
  if (ILLEGAL_NAME_CHARS.test(name)) return false
  if (CONTROL_CHARS.test(name)) return false
  if (name.endsWith(' ') || name.endsWith('.')) return false
  return true
}

/**
 * True when `drivePath` is a folder path under My Drive.
 *
 * The path is relative to My Drive and its segments are separated by `/`.
 * Every segment follows the same rule as a mirror name, plus Drive's own
 * limits (spec §12 A14): it is not empty, it is not `.` or `..`, it holds
 * no `/` or `\` and no control character, it is at most 255 characters
 * long, and it does not end in a space or a dot. A segment that breaks a
 * rule is a folder the app could not create on Drive, so the mirror is
 * refused before it is configured.
 *
 * The rule is deliberately stricter than Drive's own, which allows more:
 * a segment may not hold a character Windows forbids in a name
 * (`: * ? " < > |`) either. That can only refuse a path, never admit one
 * that cannot be used, and `suggestDrivePath` rewrites those characters
 * to `-`, so the user is always offered a path that works.
 */
export function isValidDrivePath(drivePath: string): boolean {
  if (drivePath.length === 0) return false
  for (const segment of drivePath.split('/')) {
    if (segment.length === 0) return false
    if (characterCount(segment) > MAX_SEGMENT_LENGTH) return false
    if (segment === '.' || segment === '..') return false
    if (segment.includes('\\')) return false
    if (ILLEGAL_SEGMENT_CHARS.test(segment)) return false
    if (CONTROL_CHARS.test(segment)) return false
    if (segment.endsWith(' ') || segment.endsWith('.')) return false
  }
  return true
}

/**
 * True when two roots are the same folder or one of them holds the other.
 *
 * A file inside both would be synced twice, so the two may never be two
 * mirrors. The roots are compared the way Windows compares them: the
 * separator is a slash either way and the letters do not matter.
 */
export function overlaps(rootA: string, rootB: string): boolean {
  const a = normaliseRoot(rootA)
  const b = normaliseRoot(rootB)
  if (a === b) return true
  return a.startsWith(b + '/') || b.startsWith(a + '/')
}

/**
 * The excluded folders, canonicalised and without redundancy.
 *
 * Each entry is read as a mirror-relative path: the separators are
 * normalised and the leading and trailing separators dropped, so
 * `"/Node_Modules/"` and `"build\\cache"` name the same folders however
 * they were spelled. An entry that is empty, or that holds a segment
 * Windows cannot hold - empty, `.` or `..`, a forbidden character, a
 * control character, or a trailing space or dot - names no folder inside
 * the mirror, so it is dropped rather than trusted. The survivors are
 * canonicalised with `canon()`, deduplicated and sorted, and a folder
 * inside another excluded folder is dropped: the parent already excludes
 * everything under it, so carrying the child would only say the same
 * thing twice.
 */
export function normalizeExcludedFolders(paths: readonly string[]): string[] {
  const canonical: string[] = []
  for (const entry of paths) {
    const forward = entry.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (forward.length === 0) continue
    let usable = true
    for (const segment of forward.split('/')) {
      if (segment === '' || segment === '.' || segment === '..') {
        usable = false
        break
      }
      if (ILLEGAL_SEGMENT_CHARS.test(segment)) {
        usable = false
        break
      }
      if (CONTROL_CHARS.test(segment)) {
        usable = false
        break
      }
      if (segment.endsWith(' ') || segment.endsWith('.')) {
        usable = false
        break
      }
    }
    if (!usable) continue
    canonical.push(canon(forward))
  }
  const unique = [...new Set(canonical)]
  unique.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return unique.filter(
    (path) => !unique.some((parent) => parent !== path && path.startsWith(parent + '/')),
  )
}

/**
 * True when `relPath` is an excluded folder or sits inside one.
 *
 * The mirror root itself is never excluded - `''` names the whole mirror,
 * and excluding it would exclude the mirror. Both sides are canonicalised
 * before they are compared, so the check does not depend on how either
 * path was spelled. A sibling whose name merely begins with an excluded
 * folder's name (`cache2` beside `cache`) is not inside it: the descendant
 * test requires the separator after the excluded path.
 */
export function isExcludedPath(
  relPath: string,
  excludedFolders: readonly string[],
): boolean {
  const rel = canon(relPath).replace(/^\/+|\/+$/g, '')
  if (rel === '' || excludedFolders.length === 0) return false
  for (const ex of excludedFolders) {
    const c = canon(ex).replace(/^\/+|\/+$/g, '')
    if (c === '') continue
    if (rel === c || rel.startsWith(c + '/')) return true
  }
  return false
}

/**
 * The problems with a candidate mirror. An empty list means it is good.
 *
 * The candidate is checked on its own - a name that cannot be a folder
 * name, a root that is not a folder on this machine, a Drive path that is
 * not a path - and against the mirrors that exist already: the name must
 * be free, and the root must not overlap a root that is already mirrored.
 * The checks on the candidate itself are apart, so a candidate that is
 * wrong in two ways is told about both. Against one mirror, though, a
 * name that is taken is reported on its own: the name problem already
 * says everything the user needs, so the overlap check is skipped for
 * that mirror.
 *
 * A mirror the user removed keeps its name and its folder. The same name
 * on the same folder puts it back and re-adopts the history the manifest
 * still holds; the same name on another folder would inherit that history
 * and read every old path as absent, so it is refused; and no other mirror
 * may take the folder while it is reserved, or the mirror the user
 * removed and the one they added would both be live on it.
 */
export function validateMirror(
  candidate: { name: string; root: string; drivePath: string },
  existing: MirrorConfig[],
): MirrorProblem[] {
  const problems: MirrorProblem[] = []

  if (!isValidMirrorName(candidate.name)) {
    problems.push({ field: 'name', message: 'That name cannot be used as a folder name.' })
  }
  if (!isUsableRoot(candidate.root)) {
    problems.push({ field: 'root', message: 'That is not a folder on this computer.' })
  }
  if (!isValidDrivePath(candidate.drivePath)) {
    problems.push({ field: 'drivePath', message: 'That is not a folder path.' })
  }

  for (const other of existing) {
    const sameName = other.name.toLowerCase() === candidate.name.toLowerCase()
    const sameRoot = normaliseRoot(other.root) === normaliseRoot(candidate.root)

    if (other.removedAt) {
      // The mirror is gone, but its name and its folder are still its own
      // until it is forgotten.
      if (sameName) {
        if (!sameRoot) {
          problems.push({
            field: 'root',
            message: `The removed mirror ${other.name} has the root ${other.root}, so it cannot be added with the root ${candidate.root}.`,
          })
        }
      } else if (overlaps(candidate.root, other.root)) {
        problems.push({ field: 'root', message: overlapMessage(candidate.root, other) })
      }
      continue
    }

    if (sameName) {
      problems.push({
        field: 'name',
        message: `There is already a mirror called ${other.name}.`,
      })
      continue
    }

    if (overlaps(candidate.root, other.root)) {
      problems.push({ field: 'root', message: overlapMessage(candidate.root, other) })
    }
  }

  return problems
}

/**
 * The Drive path to offer for a mirror with this name.
 *
 * The name is the suggestion, and a name that carries a character a Drive
 * folder cannot hold cannot be part of a Drive path either, so those
 * characters become `-`. The suggestion is shortened to what Drive can
 * hold - on a character boundary, so a character is never cut in half -
 * and stripped of the trailing space or dot Drive would not keep, so it is
 * a path `isValidDrivePath` accepts.
 *
 * The only names with nothing to suggest are the empty name and a name of
 * nothing but spaces, and `isValidMirrorName` refuses both.
 */
export function suggestDrivePath(name: string): string {
  return name
    .split('/')
    .map((segment) => driveSegment(segment))
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/')
}

/**
 * The mirrors the manifest already knows, as configurations.
 *
 * The manifest is the record of what the app has synced, so it holds the
 * names and the roots of the mirrors the user has set up. The list the app
 * works from is configuration and lives in the settings; this turns the
 * history back into a starting point for it, and a mirror the manifest
 * has no root for is not one the app can work with.
 */
export function mirrorConfigsFromManifest(manifest: Manifest): MirrorConfig[] {
  const configs: MirrorConfig[] = []
  for (const [name, mirror] of Object.entries(manifest.mirrors)) {
    if (!mirror.root) continue
    configs.push({
      name,
      root: mirror.root,
      drivePath: mirror.driveFolderName ?? name,
      enabled: true,
    })
  }
  return configs
}

/**
 * A Drive folder name: the characters Drive can hold, and no longer than
 * Drive allows.
 *
 * The spaces the validator would refuse are gone - the ASCII ones - and
 * the other spaces stay, so a name that is nothing but a non-breaking
 * space still suggests something. The cut to what Drive can hold is made
 * on a character boundary, so the result is always a string that can be
 * encoded as UTF-8.
 */
function driveSegment(segment: string): string {
  const cleaned = segment
    .replace(/[<>:"\\|?*]/g, '-')
    .replace(/[\u0000-\u001f]/g, '-')
    .replace(/^ +/, '')
  const characters = Array.from(cleaned)
  const shortened = characters.length > MAX_SEGMENT_LENGTH
    ? characters.slice(0, MAX_SEGMENT_LENGTH).join('')
    : cleaned
  return shortened.replace(/[ .]+$/, '')
}

/**
 * The number of characters in a string, counted the way Drive counts them.
 *
 * A character is a code point, so an emoji is one character and not two,
 * and a string cut at a character boundary is a string that can be encoded.
 */
function characterCount(text: string): number {
  return Array.from(text).length
}

/** A root in a form two roots can be compared in. */
function normaliseRoot(root: string): string {
  const forward = root.replace(/\\/g, '/')
  const trimmed = forward.length > 1 && forward.endsWith('/') ? forward.slice(0, -1) : forward
  return trimmed.toLowerCase()
}

/** True when the root is a folder on this machine. */
function isUsableRoot(root: string): boolean {
  if (root.trim().length === 0) return false
  const isDrive = DRIVE_ROOT.test(root)
  if (!isDrive && !UNC_ROOT.test(root)) return false
  // The drive letter carries the one colon a path may have; the rest of
  // the path may not carry a character Windows forbids.
  const rest = isDrive ? root.slice(2) : root
  if (ILLEGAL_SEGMENT_CHARS.test(rest)) return false
  if (CONTROL_CHARS.test(rest)) return false
  return true
}

/** Why the candidate's root cannot be mirrored beside this mirror. */
function overlapMessage(candidateRoot: string, other: MirrorConfig): string {
  const candidate = normaliseRoot(candidateRoot)
  const existing = normaliseRoot(other.root)
  if (other.removedAt) {
    // The mirror is gone, but its folder is reserved until it is
    // forgotten, and the user has to be told it is gone.
    if (candidate === existing) {
      return `The folder ${candidateRoot} belongs to the removed mirror ${other.name}, and stays reserved until that mirror is forgotten.`
    }
    if (existing.startsWith(candidate + '/')) {
      return `The folder of the removed mirror ${other.name} (${other.root}) is inside ${candidateRoot}, and stays reserved until that mirror is forgotten.`
    }
    return `${candidateRoot} is inside the folder of the removed mirror ${other.name} (${other.root}), which stays reserved until that mirror is forgotten.`
  }
  if (candidate === existing) {
    return `The folder ${candidateRoot} is already mirrored as ${other.name}.`
  }
  if (existing.startsWith(candidate + '/')) {
    return `The mirror ${other.name} (${other.root}) is inside ${candidateRoot}, so it would be synced twice.`
  }
  return `${candidateRoot} is inside the mirror ${other.name} (${other.root}), so it would be synced twice.`
}
