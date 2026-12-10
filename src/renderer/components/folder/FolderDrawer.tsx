import type { JSX } from 'react'
import type { MirrorCard } from '../../../main/ipc'
import { rowStatus } from '../../status'
import { relativeTime } from '../../format'
import { CountGrid } from './CountGrid'
import { RecoveredFiles } from './RecoveredFiles'

/** The right-side folder drawer. Overlays the rest of the window with a
 * scrim; click outside or Escape closes. Focus is trapped and returns to
 * the row on close. */
interface FolderDrawerProps {
  mirror: MirrorCard
  /** Whether this folder's sync is in flight. */
  isSyncing: boolean
  /** Whether the account is signed out. */
  signedOut: boolean
  onClose: () => void
  onSync: (name: string) => void
  onPauseResume: (name: string, enabled: boolean) => void
  onChangeDrive: (name: string, drivePath: string) => void
  onEditExclusions: (name: string) => void
  onRemove: (name: string) => void
  onDownload: (mirrorName: string, fileId: string) => void
  /** Whether any sync is currently running across the account. */
  anySyncing?: boolean
  /** Approves tripped guards and syncs all enabled folders anyway. */
  onOverride?: (name?: string) => void
}

const disabledWhileSyncing = (isSyncing: boolean) => ({
  disabled: isSyncing,
  title: isSyncing ? 'Wait for this sync to finish.' : undefined,
})

export function FolderDrawer({
  mirror,
  isSyncing,
  anySyncing = false,
  signedOut,
  onClose,
  onPauseResume,
  onChangeDrive,
  onEditExclusions,
  onRemove,
  onDownload,
  onSync,
  onOverride,
}: FolderDrawerProps): JSX.Element {
  const status = rowStatus(mirror)
  const paused = !mirror.enabled
  const racingDisabled = isSyncing || signedOut
  /** What the last run stopped this folder for, when it did. */
  const stopped = mirror.status === 'skipped' && mirror.note ? mirror.note : null

  return (
    <div className="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
      <div className="drawer__scrim" aria-hidden="true" onClick={onClose} />
      <div className="drawer__panel">
        <div className="drawer__header">
          <div className="drawer__icon">
            <span className="icon icon--folder" aria-hidden="true" />
          </div>
          <div className="drawer__title-group">
            <h2 id="drawer-title" className="drawer__title">{mirror.name}</h2>
            <span className={`status-dot status-dot--${status === 'error' ? 'error' : status === 'syncing' ? 'syncing' : status === 'needs-you' ? 'attention' : 'safe'}`} aria-hidden="true" />
            <span className="drawer__status">
              {status === 'needs-you' ? 'Needs you' : status.charAt(0).toUpperCase() + status.slice(1)}
            </span>
          </div>
          <button type="button" className="button button--quiet" onClick={onClose} aria-label="Close drawer">
            ✕
          </button>
        </div>

        <div className="drawer__body">
          <div className="drawer__section">
            <div className="drawer__section__label">Paths</div>
            <div className="drawer__path-row">
              <span className="drawer__path__kind">On this computer</span>
              <span className="drawer__path__note">This stays the same.</span>
            </div>
            <div className="drawer__path__value">{mirror.localRoot}</div>
            <div className="drawer__path-row">
              <span className="drawer__path__kind">On Drive</span>
              <button
                type="button"
                className="button button--sage"
                {...disabledWhileSyncing(racingDisabled)}
                onClick={() =>
                  void onChangeDrive(mirror.name, mirror.drivePath.replace(/^My Drive\//, ''))
                }
              >
                Change
              </button>
            </div>
            <div className="drawer__path__value">{`My Drive/${mirror.drivePath.replace(/^My Drive\//, '')}`}</div>
            <p className="drawer__hint">
              Changing edits the Drive destination only. The folder on this
              computer stays the same.
            </p>
          </div>

          <div className="drawer__section">
            <div className="drawer__path-row">
              <div className="drawer__section__label">Excluded folders</div>
              <button
                type="button"
                className="button button--sage"
                {...disabledWhileSyncing(racingDisabled)}
                onClick={() => void onEditExclusions(mirror.name)}
              >
                Edit
              </button>
            </div>
            {(mirror.excludedFolders?.length ?? 0) > 0 ? (
              <div className="exclusion-chips">
                {mirror.excludedFolders!.map((path) => (
                  <span key={path} className="exclusion-chip">
                    <span>{path}</span>
                  </span>
                ))}
              </div>
            ) : (
              <p className="drawer__hint">None — all subfolders are backed up.</p>
            )}
          </div>

          <div className="drawer__section">
            <div className="drawer__section__label">Facts</div>
            <div className="drawer__fact-row">
              <span className="drawer__fact__label">File count</span>
              <span className="drawer__fact__value">{mirror.fileCount.toLocaleString()}</span>
            </div>
            <div className="drawer__fact-row">
              <span className="drawer__fact__label">Last synced</span>
              <span className="drawer__fact__value">
                {mirror.lastSyncedAt ? relativeTime(mirror.lastSyncedAt) : 'Not synced yet'}
              </span>
            </div>
            <div className="drawer__fact-row">
              <span className="drawer__fact__label">State</span>
              <span className="drawer__fact__value">
                {paused ? 'Paused' : isSyncing ? 'Syncing' : 'Active'}
              </span>
            </div>
          </div>

          {stopped && (
            <div className="drawer__section">
              <div className="drawer__section__label">What happened</div>
              <p className="drawer__hint">{stopped}</p>
              {mirror.canOverride && onOverride && !isSyncing && !anySyncing && !signedOut && (
                <button
                  type="button"
                  className="button button--danger"
                  onClick={() => void onOverride()}
                >
                  Sync anyway
                </button>
              )}
              {!mirror.canOverride && (
                <p className="drawer__hint">
                  The next sync will try this folder again on its own.
                </p>
              )}
            </div>
          )}

          {mirror.recovered.length > 0 && (
            <RecoveredFiles files={mirror.recovered} onBringBack={(id) => void onDownload(mirror.name, id)} />
          )}

          <div className="drawer__section">
            <div className="drawer__section__label">Last run</div>
            <CountGrid counts={mirror.counts} />
          </div>

          <div className="drawer__actions">
            {!paused ? (
              <button
                type="button"
                className="button button--primary"
                {...disabledWhileSyncing(racingDisabled)}
                onClick={() => void onSync(mirror.name)}
              >
                {isSyncing ? 'Syncing…' : 'Sync this folder'}
              </button>
            ) : (
              <button
                type="button"
                className="button button--primary"
                {...disabledWhileSyncing(racingDisabled)}
                onClick={() => void onPauseResume(mirror.name, true)}
              >
                Resume
              </button>
            )}
            {!paused && !isSyncing && !signedOut && (
              <button
                type="button"
                className="button button--sage"
                onClick={() => void onPauseResume(mirror.name, false)}
              >
                Pause
              </button>
            )}
            <button type="button" className="button button--danger" onClick={() => void onRemove(mirror.name)}>
              Remove folder
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
