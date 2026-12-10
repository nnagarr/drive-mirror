import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { normalizeExcludedFolders, suggestDrivePath } from '../../core/mirrorConfig'
import { FolderTreePicker } from './folder/FolderTreePicker'

export interface AddMirrorDialogProps {
  mode: 'add' | 'edit'
  initial: {
    name: string
    root: string
    drivePath: string
    excludedFolders: string[]
    hasSynced?: boolean
  }
  onClose: () => void
  onSave: (config: {
    name: string
    root: string
    drivePath: string
    excludedFolders: string[]
  }) => Promise<{ ok: true } | { ok: false; message: string }>
}

function autoMirrorName(folderPath: string): string {
  const segment = folderPath.split(/[\\/]/).filter(Boolean).pop() ?? ''
  if (/^[A-Za-z]:$/.test(segment)) {
    return `Drive ${segment[0]?.toUpperCase()}`
  }
  return segment.replace(/[<>:"/\\|?*]/g, '-').trim()
}

/**
 * Add a folder to mirror, or change where an existing one lives on Drive.
 */
export function AddMirrorDialog({
  mode,
  initial,
  onClose,
  onSave,
}: AddMirrorDialogProps): JSX.Element {
  const [root, setRoot] = useState(initial.root)
  const [name, setName] = useState(initial.name)
  const [drivePath, setDrivePath] = useState(initial.drivePath)
  const [excludedFolders, setExcludedFolders] = useState<string[]>(
    normalizeExcludedFolders(initial.excludedFolders),
  )
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)

  const initialExcluded = normalizeExcludedFolders(initial.excludedFolders)
  const showTrashWarning =
    mode === 'edit' &&
    Boolean(initial.hasSynced) &&
    excludedFolders.some((ex) => !initialExcluded.includes(ex))

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function choose(): Promise<void> {
    try {
      const chosen = await window.driveMirror.chooseFolder()
      if (!chosen) return
      if (chosen !== root) {
        setExcludedFolders([])
      }
      setRoot(chosen)
      const base = autoMirrorName(chosen)
      setName(base)
      setDrivePath(suggestDrivePath(base))
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'The folder could not be chosen.')
    }
  }

  async function save(): Promise<void> {
    setBusy(true)
    setStatus('')
    try {
      const result = await onSave({
        name: name.trim(),
        root,
        drivePath: drivePath.trim(),
        excludedFolders: normalizeExcludedFolders(excludedFolders),
      })
      if (!result.ok) {
        setStatus(result.message)
        return
      }
      onClose()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'The mirror could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="dialog"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'edit' ? 'Change this mirror' : 'Add a folder'}
    >
      <div className="dialog__panel">
        <header className="dialog__head">
          <h2>{mode === 'edit' ? 'Change this mirror' : 'Mirror a folder'}</h2>
          <button type="button" className="button button--quiet" onClick={onClose}>
            Close
          </button>
        </header>

        <section className="dialog__section">
          <h3>The folder on this computer</h3>
          <div className="dialog__row">
            <button
              type="button"
              className="button button--quiet"
              disabled={busy || mode === 'edit'}
              onClick={() => void choose()}
            >
              {mode === 'edit'
                ? 'The folder on this computer stays the same'
                : root
                  ? 'Choose a different folder'
                  : 'Choose a folder'}
            </button>
            <span className="field__hint">
              {mode === 'edit'
                ? 'The local root is fixed when changing a mirror; only the Drive destination can change.'
                : root || 'No folder chosen yet.'}
            </span>
          </div>
          {mode === 'edit' && root && <span className="field__hint">{root}</span>}
        </section>

        <section className="dialog__section">
          <h3>Folder in your Drive</h3>
          <label className="field">
            <input
              className="field__input"
              value={drivePath}
              spellCheck={false}
              onChange={(event) => setDrivePath(event.target.value)}
              placeholder="Photos"
            />
            <span className="field__hint">
              {mode === 'edit'
                ? 'Where it lives in your Drive, under My Drive. Changing this moves the folder on Drive.'
                : 'Where it lives in your Drive, under My Drive. It will be created if it does not exist.'}
            </span>
          </label>
        </section>

        <section className="dialog__section">
          <h3>Excluded subfolders</h3>
          <FolderTreePicker
            root={root}
            excludedFolders={excludedFolders}
            onChange={setExcludedFolders}
            disabled={busy}
          />
          {showTrashWarning && (
            <p className="dialog__hint--attention">
              Already backed-up folders you exclude will be moved to Google Drive Trash on the
              next sync. Your local files stay untouched.
            </p>
          )}
        </section>

        {status && <p className="dialog__status">{status}</p>}

        <div className="dialog__row">
          <button
            type="button"
            className="button button--primary"
            disabled={busy || !root || !name.trim() || !drivePath.trim()}
            onClick={() => void save()}
          >
            {busy ? 'Saving...' : mode === 'edit' ? 'Save the change' : 'Add this folder'}
          </button>
          <button type="button" className="button button--quiet" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
