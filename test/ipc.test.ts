import { describe, expect, it, vi } from 'vitest'

type IpcHandler = (...args: unknown[]) => unknown
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, IpcHandler>() }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: unknown): void => {
      handlers.set(channel, handler as IpcHandler)
    },
  },
  shell: { openExternal: async (): Promise<void> => undefined },
}))

import { registerIpc } from '../src/main/ipc'
import { defaultAppSettings } from '../src/main/settings'
import { defaultAccountSettings } from '../src/main/accountSettings'
import type { IpcDeps } from '../src/main/ipc'
import type { AccountSettings } from '../src/main/accountSettings'

/**
 * Every channel the preload script exposes.
 *
 * The preload script is the only thing the interface can reach, so a
 * channel that is registered but not exposed is dead code, and a channel
 * that is exposed but not registered is a promise that rejects for no
 * reason. The two lists have to agree.
 */
const PRELOAD_CHANNELS = [
  'drive-mirror:get-state',
  'drive-mirror:sync-now',
  'drive-mirror:override-guard',
  'drive-mirror:rebase',
  'drive-mirror:get-app-settings',
  'drive-mirror:save-app-settings',
  'drive-mirror:switch-account',
  'drive-mirror:remove-account',
  'drive-mirror:get-account-settings',
  'drive-mirror:save-account-settings',
  'drive-mirror:set-credentials',
  'drive-mirror:authenticate',
  'drive-mirror:sign-out',
  'drive-mirror:open-log-folder',
  'drive-mirror:show-manifest',
  'drive-mirror:choose-folder',
  'drive-mirror:list-subfolders',
  'drive-mirror:app-icon',
  'drive-mirror:add-mirror',
  'drive-mirror:update-mirror',
  'drive-mirror:remove-mirror',
  'drive-mirror:set-mirror-enabled',
  'drive-mirror:get-schedule',
  'drive-mirror:save-schedule',
  'drive-mirror:reset-connection',
  'drive-mirror:reset-account-history',
  'drive-mirror:download-restored',
  'drive-mirror:open-external',
  'drive-mirror:get-update-status',
  'drive-mirror:check-for-updates',
  'drive-mirror:download-update',
  'drive-mirror:install-update',
]

/** A set of dependencies that do nothing but answer. */
function stubDeps(): IpcDeps {
  return {
    runner: {
      syncNow: async (_accountId: string, _mirrorName?: string) => ({
        startedAt: '',
        finishedAt: '',
        uploaded: 0,
        updated: 0,
        downloaded: 0,
        trashed: 0,
        errors: 0,
        mirrors: [],
        changed: [],
        reports: [],
      }),
      state: async (_accountId: string) => ({
        accountId: _accountId,
        mirrors: [],
        running: false,
        phase: 'idle',
        lastRun: null,
        accountEmail: null,
        needsAuth: false,
      }),
      whenIdle: async (_accountId: string) => undefined,
      prime: async (_accountId: string) => undefined,
      rebase: async (_accountId: string, _mirrorName: string) => undefined,
      moveMirrorDestination: async (
        _accountId: string,
        _mirrorName: string,
        _drivePath: string,
      ) => ({ ok: true }),
      pruneRemovedMirrors: async (_accountId: string) => 0,
      downloadRestored: async (
        _accountId: string,
        _mirrorName: string,
        _driveFileId: string,
      ) => ({ ok: true, path: 'a.txt' }),
    },
    getSettings: async () => ({
      ...defaultAppSettings(),
      accounts: [
        {
          id: 'acc_test',
          email: 'user@example.com',
          addedAt: '2026-10-22T00:00:00.000Z',
          signedIn: true,
          mirrorCount: 1,
          hasNotice: false,
        },
      ],
      currentAccountId: 'acc_test',
    }),
    saveSettings: async () => defaultAppSettings(),
    getAccountSettings: async (_accountId: string) => defaultAccountSettings(),
    saveAccountSettings: async (_accountId: string, _patch: unknown) => defaultAccountSettings(),
    currentAccountId: async () => 'acc_test',
    switchAccount: async (_accountId: string) => undefined,
    removeAccount: async (_accountId: string) => undefined,
    setCredentials: async () => ({ ok: true }),
    authenticate: async () => ({ ok: true }),
    signOut: async () => undefined,
    openLogFolder: async () => undefined,
    showManifest: async () => undefined,
    chooseFolder: async () => null,
    listSubfolders: async (_mirrorRoot: string, _relPath?: string) => ({
      ok: true,
      folders: [],
    }),
    appIcon: async () => '',
    resetConnection: async () => undefined,
    startFreshManifest: async () => undefined,
    applySchedule: async () => undefined,
    applyAutoLaunch: () => undefined,
    updater: {
      getStatus: () => ({ status: 'idle', currentVersion: '1.0.0' }),
      checkForUpdates: async () => ({ status: 'idle', currentVersion: '1.0.0' }),
      downloadUpdate: async () => undefined,
      installUpdate: () => undefined,
      onChange: () => () => {},
    },
  }
}

describe('the IPC surface', () => {
  it('registers every channel the preload exposes', () => {
    handlers.clear()
    registerIpc(stubDeps())
    for (const channel of PRELOAD_CHANNELS) {
      expect(handlers.has(channel)).toBe(true)
    }
  })

  it('routes an account-scoped call to the account it names', async () => {
    const seen: string[] = []
    const deps = stubDeps()
    deps.runner.state = async (accountId: string) => {
      seen.push(accountId)
      return {
        accountId: 'acc_test',
        mirrors: [],
        running: false,
        phase: 'idle',
        lastRun: null,
        accountEmail: null,
        needsAuth: false,
      }
    }
    registerIpc(deps)
    await handlers.get('drive-mirror:get-state')!(null, 'acc_test')
    expect(seen).toEqual(['acc_test'])
  })

  it('refuses an account-scoped call that names no account', async () => {
    const deps = stubDeps()
    deps.currentAccountId = async () => null
    registerIpc(deps)
    const result = await handlers.get('drive-mirror:remove-mirror')!(null, undefined, 'Medicine')
    expect(result).toEqual({ ok: false, message: 'no account is selected' })
  })

  it('refuses an account-scoped call that names an account it does not know', async () => {
    registerIpc(stubDeps())
    const forgotten = await handlers.get('drive-mirror:remove-account')!(null, 'acc_missing')
    expect(forgotten).toEqual({ ok: false, message: 'no account is selected' })
  })

  it('registers no channel twice', () => {
    handlers.clear()
    registerIpc(stubDeps())
    expect(handlers.size).toBe(PRELOAD_CHANNELS.length)
  })
  it('routes update requests to UpdateManager', async () => {
    const deps = stubDeps()
    const checkSpy = vi.fn().mockResolvedValue({ status: 'available', currentVersion: '1.0.0' })
    deps.updater.checkForUpdates = checkSpy
    registerIpc(deps)

    const res = await handlers.get('drive-mirror:check-for-updates')!(null)
    expect(checkSpy).toHaveBeenCalled()
    expect(res).toEqual({ status: 'available', currentVersion: '1.0.0' })
  })
  it('refuses install-update when sync is running', async () => {
    const deps = stubDeps()
    deps.runner.state = async () => ({
      accountId: 'acc_test',
      mirrors: [],
      running: true,
      phase: 'syncing',
      lastRun: null,
      accountEmail: null,
      needsAuth: false,
    })
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:install-update')!(null)
    expect(result).toEqual({ ok: false, message: 'cannot install update while sync is in progress' })
  })

  it('delegates list-subfolders to the subfolder service', async () => {
    const seen: Array<[string, string | undefined]> = []
    const deps = stubDeps()
    deps.listSubfolders = async (mirrorRoot: string, relPath?: string) => {
      seen.push([mirrorRoot, relPath])
      return {
        ok: true,
        folders: [{ name: 'Photos', relPath: 'photos', hasChildren: true }],
      }
    }
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:list-subfolders')!(
      null,
      'D:\\Docs',
      'Photos',
    )

    expect(seen).toEqual([['D:\\Docs', 'Photos']])
    expect(result).toEqual({
      ok: true,
      folders: [{ name: 'Photos', relPath: 'photos', hasChildren: true }],
    })
  })

  it('normalizes and saves excludedFolders on add-mirror and primes the runner', async () => {
    const saved: Array<Partial<AccountSettings>> = []
    const primed: string[] = []
    const deps = stubDeps()
    deps.saveAccountSettings = async (
      _accountId: string,
      patch: Partial<AccountSettings>,
    ) => {
      saved.push(patch)
      return defaultAccountSettings()
    }
    deps.runner.prime = async (accountId: string) => {
      primed.push(accountId)
    }
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:add-mirror')!(null, 'acc_test', {
      name: 'Docs',
      root: 'D:\\Docs',
      drivePath: 'Docs',
      excludedFolders: ['Node_Modules', 'build\\cache', 'BUILD\\CACHE'],
    })

    expect(result).toEqual({ ok: true })
    expect(saved).toHaveLength(1)
    expect(saved[0]?.mirrors).toEqual([
      {
        name: 'Docs',
        root: 'D:\\Docs',
        drivePath: 'Docs',
        enabled: true,
        excludedFolders: ['build/cache', 'node_modules'],
      },
    ])
    expect(primed).toEqual(['acc_test'])
  })

  it('omits excludedFolders on add-mirror when none are given', async () => {
    const saved: Array<Partial<AccountSettings>> = []
    const deps = stubDeps()
    deps.saveAccountSettings = async (
      _accountId: string,
      patch: Partial<AccountSettings>,
    ) => {
      saved.push(patch)
      return defaultAccountSettings()
    }
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:add-mirror')!(null, 'acc_test', {
      name: 'Docs',
      root: 'D:\\Docs',
      drivePath: 'Docs',
    })

    expect(result).toEqual({ ok: true })
    expect(saved[0]?.mirrors?.[0]).not.toHaveProperty('excludedFolders')
  })

  it('updates excludedFolders without moving the Drive destination when drivePath is unchanged', async () => {
    const saved: Array<Partial<AccountSettings>> = []
    const moves: Array<[string, string, string]> = []
    const primed: string[] = []
    const deps = stubDeps()
    deps.getAccountSettings = async () => ({
      ...defaultAccountSettings(),
      mirrors: [{ name: 'Docs', root: 'D:\\Docs', drivePath: 'Docs', enabled: true }],
    })
    deps.saveAccountSettings = async (
      _accountId: string,
      patch: Partial<AccountSettings>,
    ) => {
      saved.push(patch)
      return defaultAccountSettings()
    }
    deps.runner.moveMirrorDestination = async (
      accountId: string,
      mirrorName: string,
      drivePath: string,
    ) => {
      moves.push([accountId, mirrorName, drivePath])
      return { ok: true }
    }
    deps.runner.prime = async (accountId: string) => {
      primed.push(accountId)
    }
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:update-mirror')!(null, 'acc_test', {
      name: 'Docs',
      excludedFolders: ['Cache'],
    })

    expect(result).toEqual({ ok: true })
    expect(moves).toEqual([])
    expect(primed).toEqual(['acc_test'])
    expect(saved[0]?.mirrors).toEqual([
      {
        name: 'Docs',
        root: 'D:\\Docs',
        drivePath: 'Docs',
        enabled: true,
        excludedFolders: ['cache'],
      },
    ])
  })

  it('omits excludedFolders on update-mirror when the new list is empty', async () => {
    const saved: Array<Partial<AccountSettings>> = []
    const deps = stubDeps()
    deps.getAccountSettings = async () => ({
      ...defaultAccountSettings(),
      mirrors: [
        {
          name: 'Docs',
          root: 'D:\\Docs',
          drivePath: 'Docs',
          enabled: true,
          excludedFolders: ['cache'],
        },
      ],
    })
    deps.saveAccountSettings = async (
      _accountId: string,
      patch: Partial<AccountSettings>,
    ) => {
      saved.push(patch)
      return defaultAccountSettings()
    }
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:update-mirror')!(null, 'acc_test', {
      name: 'Docs',
      excludedFolders: [],
    })

    expect(result).toEqual({ ok: true })
    expect(saved[0]?.mirrors?.[0]).not.toHaveProperty('excludedFolders')
    expect(saved[0]?.mirrors?.[0]?.drivePath).toBe('Docs')
  })

  it('moves the Drive destination on update-mirror when drivePath changes', async () => {
    const saved: Array<Partial<AccountSettings>> = []
    const moves: Array<[string, string, string]> = []
    const primed: string[] = []
    const deps = stubDeps()
    deps.getAccountSettings = async () => ({
      ...defaultAccountSettings(),
      mirrors: [{ name: 'Docs', root: 'D:\\Docs', drivePath: 'Docs', enabled: true }],
    })
    deps.saveAccountSettings = async (
      _accountId: string,
      patch: Partial<AccountSettings>,
    ) => {
      saved.push(patch)
      return defaultAccountSettings()
    }
    deps.runner.moveMirrorDestination = async (
      accountId: string,
      mirrorName: string,
      drivePath: string,
    ) => {
      moves.push([accountId, mirrorName, drivePath])
      return { ok: true }
    }
    deps.runner.prime = async (accountId: string) => {
      primed.push(accountId)
    }
    registerIpc(deps)

    const result = await handlers.get('drive-mirror:update-mirror')!(null, 'acc_test', {
      name: 'Docs',
      drivePath: 'Documents',
    })

    expect(result).toEqual({ ok: true })
    expect(moves).toEqual([['acc_test', 'Docs', 'Documents']])
    expect(primed).toEqual(['acc_test'])
    expect(saved[0]?.mirrors?.[0]?.drivePath).toBe('Documents')
  })

  it('forwards override-guard without a mirror name to sync all mirrors with overrideGuard', async () => {
    const seen: Array<[string, string | undefined, { overrideGuard?: boolean } | undefined]> = []
    const deps = stubDeps()
    deps.runner.syncNow = async (
      accountId: string,
      mirrorName?: string,
      options?: { overrideGuard?: boolean },
    ) => {
      seen.push([accountId, mirrorName, options])
      return {
        startedAt: '',
        finishedAt: '',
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
    registerIpc(deps)

    await handlers.get('drive-mirror:override-guard')!(null, 'acc_test')

    expect(seen).toEqual([['acc_test', undefined, { overrideGuard: true }]])
  })
})
