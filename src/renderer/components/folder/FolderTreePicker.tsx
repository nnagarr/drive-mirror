import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { isExcludedPath, normalizeExcludedFolders } from '../../../core/mirrorConfig'
import type { SubfolderNode } from '../../../main/subfolders'

export interface FolderTreePickerProps {
  root: string
  excludedFolders: string[]
  onChange: (next: string[]) => void
  disabled?: boolean
}

/**
 * Pick subfolders of a mirror root to exclude from syncing.
 *
 * Subfolders are loaded one level at a time and cached, so a large tree
 * is never listed all at once. Checking a folder excludes everything
 * under it; a folder with only some descendants excluded shows an
 * indeterminate checkbox.
 */
export function FolderTreePicker({
  root,
  excludedFolders,
  onChange,
  disabled,
}: FolderTreePickerProps): JSX.Element {
  const normalized = normalizeExcludedFolders(excludedFolders)
  const [topLevel, setTopLevel] = useState<SubfolderNode[]>([])
  const [loading, setLoading] = useState(Boolean(root))
  const [error, setError] = useState<string | null>(null)
  const [childrenByPath, setChildrenByPath] = useState<Record<string, SubfolderNode[]>>({})
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set())
  const [childErrors, setChildErrors] = useState<Record<string, string>>({})

  useEffect(() => {
    let cancelled = false
    setTopLevel([])
    setChildrenByPath({})
    setExpandedPaths(new Set())
    setLoadingPaths(new Set())
    setChildErrors({})
    setError(null)

    if (!root) {
      setLoading(false)
      return () => {
        cancelled = true
      }
    }

    setLoading(true)
    void (async () => {
      try {
        const res = await window.driveMirror.listSubfolders(root, '')
        if (cancelled) return
        if (res.ok === false) {
          setError(res.message)
          setTopLevel([])
        } else {
          setTopLevel(res.folders)
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'The folder could not be read.')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [root])

  function toggleExcluded(node: SubfolderNode): void {
    const directExcluded = normalized.includes(node.relPath)
    const next = directExcluded
      ? normalized.filter((path) => path !== node.relPath)
      : [...normalized, node.relPath]
    onChange(normalizeExcludedFolders(next))
  }

  async function toggleExpanded(node: SubfolderNode): Promise<void> {
    const isExpanded = expandedPaths.has(node.relPath)
    if (isExpanded) {
      setExpandedPaths((current) => {
        const next = new Set(current)
        next.delete(node.relPath)
        return next
      })
      return
    }

    setExpandedPaths((current) => new Set(current).add(node.relPath))

    if (childrenByPath[node.relPath] !== undefined || loadingPaths.has(node.relPath)) {
      return
    }

    setLoadingPaths((current) => new Set(current).add(node.relPath))
    try {
      const res = await window.driveMirror.listSubfolders(root, node.relPath)
      if (res.ok === false) {
        setChildErrors((current) => ({ ...current, [node.relPath]: res.message }))
      } else {
        setChildrenByPath((current) => ({ ...current, [node.relPath]: res.folders }))
        setChildErrors((current) => {
          const next = { ...current }
          delete next[node.relPath]
          return next
        })
      }
    } catch (err) {
      setChildErrors((current) => ({
        ...current,
        [node.relPath]: err instanceof Error ? err.message : 'The folder could not be read.',
      }))
    } finally {
      setLoadingPaths((current) => {
        const next = new Set(current)
        next.delete(node.relPath)
        return next
      })
    }
  }

  function renderNode(node: SubfolderNode, depth: number): JSX.Element {
    const directExcluded = normalized.includes(node.relPath)
    const ancestorExcluded = !directExcluded && isExcludedPath(node.relPath, normalized)
    const partialExcluded =
      !directExcluded &&
      !ancestorExcluded &&
      normalized.some((ex) => ex.startsWith(node.relPath + '/'))
    const isExpanded = expandedPaths.has(node.relPath)
    const children = childrenByPath[node.relPath]
    const childError = childErrors[node.relPath]

    return (
      <div
        key={node.relPath}
        role="treeitem"
        aria-expanded={node.hasChildren ? isExpanded : undefined}
        aria-selected={directExcluded || ancestorExcluded}
      >
        <div
          className="folder-tree__row"
          style={{ paddingLeft: `${depth * 18}px` }}
        >
          {node.hasChildren ? (
            <button
              type="button"
              className="folder-tree__toggle"
              aria-label={isExpanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
              aria-expanded={isExpanded}
              disabled={disabled}
              onClick={() => void toggleExpanded(node)}
            >
              {isExpanded ? '▾' : '▸'}
            </button>
          ) : (
            <span className="folder-tree__toggle" aria-hidden="true" />
          )}
          <label className="folder-tree__label">
            <input
              type="checkbox"
              checked={directExcluded || ancestorExcluded}
              disabled={disabled || ancestorExcluded}
              ref={(input) => {
                if (input) input.indeterminate = partialExcluded
              }}
              onChange={() => toggleExcluded(node)}
            />
            <span>{node.name}</span>
          </label>
          {ancestorExcluded && (
            <span className="folder-tree__badge">Excluded via parent</span>
          )}
        </div>
        {isExpanded && loadingPaths.has(node.relPath) && (
          <div className="folder-tree__status" style={{ paddingLeft: `${(depth + 1) * 18}px` }}>
            Loading…
          </div>
        )}
        {isExpanded && childError && (
          <div
            className="folder-tree__status"
            role="alert"
            style={{ paddingLeft: `${(depth + 1) * 18}px` }}
          >
            {childError}
          </div>
        )}
        {isExpanded && children && children.map((child) => renderNode(child, depth + 1))}
      </div>
    )
  }

  return (
    <div>
      {normalized.length > 0 && (
        <div className="exclusion-chips">
          {normalized.map((path) => (
            <span key={path} className="exclusion-chip">
              <span>{path}</span>
              <button
                type="button"
                className="exclusion-chip__remove"
                aria-label={`Include ${path}`}
                disabled={disabled}
                onClick={() =>
                  onChange(normalizeExcludedFolders(normalized.filter((ex) => ex !== path)))
                }
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="folder-tree" role="tree" aria-label="Subfolders to exclude">
        {loading ? (
          <div className="folder-tree__status">Loading…</div>
        ) : error ? (
          <div className="folder-tree__status" role="alert">
            {error}
          </div>
        ) : topLevel.length === 0 ? (
          <div className="folder-tree__status">No subfolders inside this folder.</div>
        ) : (
          topLevel.map((node) => renderNode(node, 0))
        )}
      </div>
    </div>
  )
}
