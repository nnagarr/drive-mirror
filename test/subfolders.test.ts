import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listSubfolders } from '../src/main/subfolders'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dm-subfolders-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('listSubfolders', () => {
  it('lists only subdirectories, ignoring files', async () => {
    await mkdir(join(root, 'Photos'), { recursive: true })
    await mkdir(join(root, 'Documents'), { recursive: true })
    await writeFile(join(root, 'notes.txt'), 'x')
    await writeFile(join(root, 'Photos', 'photo.jpg'), 'x')

    const result = await listSubfolders(root)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.folders.map((f) => f.name).sort()).toEqual(['Documents', 'Photos'])
    expect(result.folders.every((f) => f.relPath === f.name.toLowerCase())).toBe(true)
  })

  it('reports hasChildren accurately', async () => {
    await mkdir(join(root, 'with-sub', 'child'), { recursive: true })
    await mkdir(join(root, 'empty'), { recursive: true })
    await mkdir(join(root, 'files-only'), { recursive: true })
    await writeFile(join(root, 'files-only', 'a.txt'), 'x')

    const result = await listSubfolders(root)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const byName = new Map(result.folders.map((f) => [f.name, f]))
    expect(byName.get('with-sub')?.hasChildren).toBe(true)
    expect(byName.get('empty')?.hasChildren).toBe(false)
    // A folder holding only files has no subfolder to expand into.
    expect(byName.get('files-only')?.hasChildren).toBe(false)
  })

  it('sorts alphabetically, case-insensitively', async () => {
    await mkdir(join(root, 'beta'), { recursive: true })
    await mkdir(join(root, 'Alpha'), { recursive: true })
    await mkdir(join(root, 'gamma'), { recursive: true })

    const result = await listSubfolders(root)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.folders.map((f) => f.name)).toEqual(['Alpha', 'beta', 'gamma'])
    expect(result.folders.map((f) => f.relPath)).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('lists the children of a nested relative path', async () => {
    await mkdir(join(root, 'parent', 'child'), { recursive: true })
    await mkdir(join(root, 'parent', 'other'), { recursive: true })

    const result = await listSubfolders(root, 'parent')

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.folders.map((f) => f.relPath)).toEqual(['parent/child', 'parent/other'])
  })

  it('skips Windows junctions pointing inside the mirror', async () => {
    await mkdir(join(root, 'realDir'), { recursive: true })
    await writeFile(join(root, 'realDir', 'inner.txt'), 'x')
    // A directory junction is creatable without elevation on Windows.
    await symlink(join(root, 'realDir'), join(root, 'link'), 'junction')

    const result = await listSubfolders(root)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.folders.map((f) => f.name)).toEqual(['realDir'])
  })

  it('does not count a junction as a child folder', async () => {
    await mkdir(join(root, 'realDir'), { recursive: true })
    await mkdir(join(root, 'holder'), { recursive: true })
    await symlink(join(root, 'realDir'), join(root, 'holder', 'link'), 'junction')

    const result = await listSubfolders(root)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.folders.find((f) => f.name === 'holder')?.hasChildren).toBe(false)
  })

  it('rejects ../ traversal', async () => {
    await mkdir(join(root, 'sub'), { recursive: true })

    expect(await listSubfolders(root, '../outside')).toEqual({
      ok: false,
      message: 'That path is outside the mirrored folder.',
    })
    expect(await listSubfolders(root, '..\\outside')).toEqual({
      ok: false,
      message: 'That path is outside the mirrored folder.',
    })
    expect(await listSubfolders(root, 'sub/../../outside')).toEqual({
      ok: false,
      message: 'That path is outside the mirrored folder.',
    })
  })

  it('rejects an absolute relPath', async () => {
    await mkdir(join(root, 'sub'), { recursive: true })

    expect(await listSubfolders(root, resolve(root))).toEqual({
      ok: false,
      message: 'That path is outside the mirrored folder.',
    })
  })

  it('refuses a relPath that is a junction', async () => {
    await mkdir(join(root, 'realDir'), { recursive: true })
    await symlink(join(root, 'realDir'), join(root, 'link'), 'junction')

    const result = await listSubfolders(root, 'link')

    expect(result.ok).toBe(false)
  })

  it('returns an error when mirrorRoot does not exist', async () => {
    expect(await listSubfolders(join(root, 'missing'))).toEqual({
      ok: false,
      message: 'The folder could not be read.',
    })
  })

  it('returns an error when mirrorRoot is not a directory', async () => {
    const file = join(root, 'a-file.txt')
    await writeFile(file, 'x')

    expect(await listSubfolders(file)).toEqual({
      ok: false,
      message: 'The folder could not be read.',
    })
    expect(await listSubfolders('')).toEqual({
      ok: false,
      message: 'The folder could not be read.',
    })
  })

  it('returns an error when relPath names a file', async () => {
    await writeFile(join(root, 'a-file.txt'), 'x')

    expect(await listSubfolders(root, 'a-file.txt')).toEqual({
      ok: false,
      message: 'The folder could not be read.',
    })
  })
})
