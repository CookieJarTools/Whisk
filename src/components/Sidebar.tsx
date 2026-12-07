import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ipc, type DirEntry } from '../lib/ipc'
import { baseName, joinPath, relativePath, samePath } from '../lib/paths'
import { isWindows } from '../lib/platform'
import { createEntry, deleteEntry, isInside, moveInto, parentOf, renameEntry } from '../explorer/fileOps'
import { languageFor } from '../lib/languages'
import { useStore } from '../store/store'
import { Icon, type IconName } from './Icon'
import { CommitPanel } from './CommitPanel'
import { useGit } from '../git/store'
import { repoRelative } from '../git/git'
import { explorerHistoryItems } from '../git/history'
import { shortcutLabel } from '../keymap/keymap'

const INDENT = 14
const BASE_PAD = 10
const MIN_WIDTH = 180
const MAX_WIDTH = 520

/** Project noise hidden unless "Show hidden files" is on: Unity meta files, generated solution files, logs. */
const HIDDEN = [/\.meta$/i, /\.(csproj|sln)$/i, /\.DotSettings(\.user)?$/i, /^replay_pid.*\.log$/i, /^\.DS_Store$/]

export function isHiddenFile(name: string): boolean {
  return HIDDEN.some((re) => re.test(name))
}

const CODE_LANES = new Set(['csharp', 'typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'rust', 'python', 'java', 'cpp', 'hlsl'])

interface Row {
  entry: DirEntry
  depth: number
  /** Folders above this row, outermost first. */
  ancestors: string[]
}

export function fileIcon(path: string): { icon: IconName; colour: string } {
  const lang = languageFor(path)
  if (CODE_LANES.has(lang.lspId)) return { icon: 'fileCode', colour: `var(--lane-${lang.lane})` }
  if (lang.lspId === 'markdown' || lang.lspId === 'plaintext') return { icon: 'fileText', colour: 'var(--text-faint)' }
  return { icon: 'file', colour: `var(--lane-${lang.lane})` }
}

function flatten(root: string, listings: Record<string, DirEntry[]>, expanded: Record<string, boolean>, showHidden: boolean): Row[] {
  const rows: Row[] = []
  const walk = (dir: string, depth: number, ancestors: string[]) => {
    for (const entry of listings[dir] ?? []) {
      if (!showHidden && !entry.is_dir && HIDDEN.some((re) => re.test(entry.name))) continue
      rows.push({ entry, depth, ancestors })
      if (entry.is_dir && expanded[entry.path]) walk(entry.path, depth + 1, [...ancestors, entry.path])
    }
  }
  walk(root, 0, [])
  return rows
}

/** Paths of every folder between the root and `file`, so the tree can open down to it. */
function foldersTo(root: string, file: string): string[] {
  const parts = relativePath(root, file).split(/[\\/]/).slice(0, -1)
  const out: string[] = []
  let dir = root
  for (const part of parts) {
    dir = joinPath(dir, part)
    out.push(dir)
  }
  return out
}

function Section({
  title,
  count,
  open,
  onToggle,
  children
}: {
  title: string
  count?: number
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div className={`side-section${open ? ' open' : ''}`}>
      <button className="side-section-head" onClick={onToggle}>
        <span className="side-section-chev">
          <Icon name="chevronDown" size={11} strokeWidth={2.2} />
        </span>
        <span>{title}</span>
        {count !== undefined && <span className="side-count">{count}</span>}
      </button>
      {open && children}
    </div>
  )
}

function OpenEditors() {
  const tabs = useStore((s) => s.tabs)
  const active = useStore((s) => s.active)
  const dirty = useStore((s) => s.dirty)
  const setActive = useStore((s) => s.setActive)
  const closeTab = useStore((s) => s.closeTab)
  if (tabs.length === 0) return <div className="side-empty">No files open</div>
  return (
    <div className="side-list">
      {tabs.map((t) => {
        const { icon, colour } = fileIcon(t.path)
        return (
          <div
            key={t.path}
            className={`tree-row${t.path === active ? ' active' : ''}`}
            style={{ paddingLeft: BASE_PAD }}
            onClick={() => setActive(t.path)}
            title={t.path}
          >
            <Icon name={icon} size={14} style={{ color: colour }} className="tree-icon" />
            <span className="tree-name">{t.name}</span>
            {dirty[t.path] ? (
              <span className="tree-dirty" />
            ) : (
              <button
                className="tree-close"
                title="Close"
                onClick={(e) => {
                  e.stopPropagation()
                  closeTab(t.path)
                }}
              >
                <Icon name="close" size={11} />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

type Edit = { kind: 'file' | 'folder'; dir: string } | { kind: 'rename'; path: string }

/** The box a new or renamed file's name is typed into, in place in the tree. */
function NameBox({ initial, onCommit, onClose }: { initial: string; onCommit: (name: string) => Promise<string | null>; onClose: () => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const busy = useRef(false)

  useEffect(() => {
    const input = ref.current!
    input.focus()
    // The name before its extension, as Rider and VS Code select it.
    const dot = initial.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [initial])

  const commit = async () => {
    if (busy.current) return
    if (initial && value.trim() === initial) return onClose()
    busy.current = true
    const problem = await onCommit(value)
    busy.current = false
    // An empty reason was already shown in a toast.
    if (problem) {
      setError(problem)
      ref.current?.focus()
    } else onClose()
  }

  return (
    <span className="tree-edit">
      <input
        ref={ref}
        className="tree-input"
        value={value}
        spellCheck={false}
        aria-label={initial ? `New name for ${initial}` : 'Name'}
        aria-invalid={!!error}
        onChange={(e) => {
          setValue(e.target.value)
          setError(null)
        }}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') void commit()
          else if (e.key === 'Escape') onClose()
        }}
        onBlur={() => {
          if (busy.current) return
          if (value.trim() && !error) void commit()
          else onClose()
        }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      />
      {error && <span className="tree-input-error">{error}</span>}
    </span>
  )
}

function FileTree({ root }: { root: string }) {
  const expanded = useStore((s) => s.expanded)
  const toggleDir = useStore((s) => s.toggleDir)
  const expandTo = useStore((s) => s.expandTo)
  const openFile = useStore((s) => s.openFile)
  const active = useStore((s) => s.active)
  const showHidden = useStore((s) => s.showHidden)
  const treeVersion = useStore((s) => s.treeVersion)
  const [listings, setListings] = useState<Record<string, DirEntry[]>>({})
  const [focus, setFocus] = useState<string | null>(null)
  const [edit, setEdit] = useState<Edit | null>(null)
  const [dropDir, setDropDir] = useState<string | null>(null)
  const [ghost, setGhost] = useState<{ x: number; y: number; name: string } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listingsRef = useRef(listings)
  listingsRef.current = listings
  const shownRoot = useRef(root)
  const swallowClick = useRef(false)

  // A new folder starts afresh; a refresh lists again what's shown, in place, so the tree doesn't blink.
  useEffect(() => {
    if (shownRoot.current !== root) {
      shownRoot.current = root
      setListings({})
      setEdit(null)
      return
    }
    for (const dir of Object.keys(listingsRef.current)) {
      ipc
        .listDir(dir)
        .then((entries) => setListings((l) => ({ ...l, [dir]: entries })))
        .catch(() =>
          setListings((l) => {
            const { [dir]: _gone, ...rest } = l
            return rest
          })
        )
    }
  }, [root, treeVersion])

  // Load any open folder that hasn't been listed yet.
  useEffect(() => {
    const wanted = [root, ...Object.keys(expanded).filter((p) => expanded[p])].filter((p) => !listings[p])
    for (const dir of wanted) {
      ipc
        .listDir(dir)
        .then((entries) => setListings((l) => ({ ...l, [dir]: entries })))
        .catch(() => setListings((l) => ({ ...l, [dir]: [] })))
    }
  }, [root, expanded, listings])

  // Follow the active editor: open the folders down to it and scroll it into view.
  useEffect(() => {
    if (!active || relativePath(root, active) === active) return
    expandTo(foldersTo(root, active))
    setFocus(active)
  }, [active, root, expandTo])

  const rows = useMemo(() => flatten(root, listings, expanded, showHidden), [root, listings, expanded, showHidden])

  // Changed files take their git colour, and folders holding changes a softer one, as in Rider.
  const repo = useGit((s) => s.repo)
  const gitFiles = useGit((s) => s.status?.files)
  const gitMarks = useMemo(() => {
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    for (const f of gitFiles ?? []) {
      const rel = f.path.toLowerCase()
      files.set(rel, f.status)
      for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) dirs.add(rel.slice(0, i))
    }
    return { files, dirs }
  }, [gitFiles])
  const gitClass = (path: string, isDir: boolean) => {
    const rel = repo ? repoRelative(repo, path)?.toLowerCase() : null
    if (!rel) return ''
    if (isDir) return gitMarks.dirs.has(rel) ? ' git-dir' : ''
    const status = gitMarks.files.get(rel)
    return status ? ` git-${status}` : ''
  }
  const activeParent = active ? active.replace(/[\\/][^\\/]*$/, '') : null

  useEffect(() => {
    if (!focus) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(focus)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [focus, rows])

  const activate = useCallback(
    (row: Row) => {
      setFocus(row.entry.path)
      if (row.entry.is_dir) toggleDir(row.entry.path)
      else openFile(row.entry.path)
    },
    [toggleDir, openFile]
  )

  const startNew = (kind: 'file' | 'folder', dir: string) => {
    if (dir !== root) expandTo([dir])
    setEdit({ kind, dir })
  }
  const closeEdit = () => {
    setEdit(null)
    listRef.current?.focus()
  }

  const menu = (e: React.MouseEvent, row: Row | null) => {
    e.preventDefault()
    e.stopPropagation()
    const path = row?.entry.path ?? root
    const dir = !row || row.entry.is_dir ? path : parentOf(path)
    if (row) setFocus(path)
    const reveal = isWindows ? 'Show in Explorer' : 'Open containing folder'
    useStore.getState().openMenu(e.clientX, e.clientY, [
      { label: 'New file…', hint: 'Alt+Insert', onSelect: () => startNew('file', dir) },
      { label: 'New folder…', onSelect: () => startNew('folder', dir) },
      ...(row
        ? [
            { type: 'divider' as const },
            { label: 'Rename…', hint: 'F2', onSelect: () => setEdit({ kind: 'rename', path }) },
            { label: isWindows ? 'Delete to Recycle Bin' : 'Move to trash', hint: 'Delete', onSelect: () => void deleteEntry(path, row.entry.is_dir) }
          ]
        : []),
      { type: 'divider' },
      ...(row ? explorerHistoryItems(path, row.entry.is_dir) : []),
      { label: 'Copy path', onSelect: () => void ipc.copyText(path) },
      ...(row ? [{ label: 'Copy relative path', onSelect: () => void ipc.copyText(relativePath(root, path)) }] : []),
      { label: reveal, onSelect: () => void ipc.revealPath(path).catch((err) => useStore.getState().toast(String(err), 'error')) }
    ])
  }

  /** Dragging a row onto a folder (or a file in it, or the empty part of the tree for the top) moves it there. */
  const startDrag = (e: React.MouseEvent, row: Row) => {
    if (e.button !== 0 || edit) return
    const from = row.entry.path
    const start = { x: e.clientX, y: e.clientY }
    let dragging = false
    let hover: { path: string; timer: number } | null = null
    const target = (ev: MouseEvent): string | null => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-path], .tree')
      if (!el || !listRef.current?.contains(el)) return null
      const path = el.dataset.path
      const dir = !path ? root : el.dataset.dir === 'true' ? path : parentOf(path)
      return isInside(dir, from) || samePath(parentOf(from), dir) ? null : dir
    }
    const stopHover = () => {
      if (hover) clearTimeout(hover.timer)
      hover = null
    }
    const finish = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('keydown', key, true)
      stopHover()
      document.body.classList.remove('tree-dragging')
      setDropDir(null)
      setGhost(null)
    }
    const move = (ev: MouseEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 5) return
        dragging = true
        document.body.classList.add('tree-dragging')
      }
      const dir = target(ev)
      setDropDir(dir)
      setGhost({ x: ev.clientX, y: ev.clientY, name: baseName(from) })
      // Held over a closed folder for a moment, it opens, to drop deeper.
      if (dir && dir !== root && !useStore.getState().expanded[dir]) {
        if (hover?.path !== dir) {
          stopHover()
          hover = { path: dir, timer: window.setTimeout(() => expandTo([dir]), 700) }
        }
      } else stopHover()
    }
    const up = (ev: MouseEvent) => {
      finish()
      if (!dragging) return
      // The click that follows a drop isn't a click on a row.
      swallowClick.current = true
      setTimeout(() => (swallowClick.current = false))
      const dir = target(ev)
      if (dir) void moveInto(from, dir)
    }
    const key = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      ev.stopPropagation()
      finish()
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    window.addEventListener('keydown', key, true)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    const index = rows.findIndex((r) => r.entry.path === focus)
    const row = rows[index]
    const move = (i: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, i))]
      if (next) setFocus(next.entry.path)
    }
    if (e.key === 'ArrowDown') move(index + 1)
    else if (e.key === 'ArrowUp') move(index < 0 ? 0 : index - 1)
    else if (e.key === 'Home') move(0)
    else if (e.key === 'End') move(rows.length - 1)
    else if (e.key === 'ArrowRight' && row?.entry.is_dir) {
      if (!expanded[row.entry.path]) toggleDir(row.entry.path)
      else move(index + 1)
    } else if (e.key === 'ArrowLeft' && row) {
      if (row.entry.is_dir && expanded[row.entry.path]) toggleDir(row.entry.path)
      else if (row.ancestors.length) setFocus(row.ancestors[row.ancestors.length - 1])
    } else if ((e.key === 'Enter' || e.key === ' ') && row) activate(row)
    else if ((e.key === 'F2' || (e.key === 'F6' && e.shiftKey)) && row) setEdit({ kind: 'rename', path: row.entry.path })
    else if (e.key === 'Delete' && row) void deleteEntry(row.entry.path, row.entry.is_dir)
    else if (e.key === 'Insert' && e.altKey) startNew('file', !row ? root : row.entry.is_dir ? row.entry.path : parentOf(row.entry.path))
    else return
    e.preventDefault()
  }

  const newRow = (depth: number, ancestors: string[]) =>
    edit && edit.kind !== 'rename' ? (
      <div key="new-entry" className="tree-row editing" style={{ paddingLeft: BASE_PAD + depth * INDENT }}>
        {ancestors.map((dir, level) => (
          <span key={dir} className="tree-guide" style={{ left: BASE_PAD + level * INDENT + 6 }} />
        ))}
        <span className="tree-chev" />
        <Icon name={edit.kind === 'folder' ? 'folder' : 'file'} size={14} style={{ color: 'var(--text-faint)' }} className="tree-icon" />
        <NameBox initial="" onCommit={(name) => createEntry(edit.dir, name, edit.kind === 'folder')} onClose={closeEdit} />
      </div>
    ) : null

  return (
    <div
      className={`tree${dropDir && samePath(dropDir, root) ? ' drop-target' : ''}`}
      ref={listRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => menu(e, null)}
    >
      {edit && edit.kind !== 'rename' && samePath(edit.dir, root) && newRow(0, [])}
      {rows.map((row) => {
        const { entry, depth, ancestors } = row
        const open = entry.is_dir && !!expanded[entry.path]
        const isActive = !!active && samePath(active, entry.path)
        const renaming = edit?.kind === 'rename' && samePath(edit.path, entry.path)
        const { icon, colour } = entry.is_dir
          ? { icon: (open ? 'folderOpen' : 'folder') as IconName, colour: 'var(--text-faint)' }
          : fileIcon(entry.path)
        return (
          <Fragment key={entry.path}>
            <div
              data-path={entry.path}
              data-dir={entry.is_dir}
              className={`tree-row${entry.is_dir ? ' dir' : ''}${isActive ? ' active' : ''}${focus === entry.path ? ' focused' : ''}${dropDir && entry.is_dir && samePath(dropDir, entry.path) ? ' drop-target' : ''}${renaming ? ' editing' : ''}${gitClass(entry.path, entry.is_dir)}`}
              style={{ paddingLeft: BASE_PAD + depth * INDENT }}
              onMouseDown={(e) => startDrag(e, row)}
              onClick={() => {
                if (swallowClick.current || renaming) return
                activate(row)
              }}
              onContextMenu={(e) => menu(e, row)}
              title={entry.path}
            >
              {ancestors.map((dir, level) => (
                <span
                  key={dir}
                  className={`tree-guide${activeParent && samePath(dir, activeParent) ? ' lit' : ''}`}
                  style={{ left: BASE_PAD + level * INDENT + 6 }}
                />
              ))}
              <span className={`tree-chev${open ? ' open' : ''}`}>
                {entry.is_dir && <Icon name="chevron" size={10} strokeWidth={2.4} />}
              </span>
              <Icon name={icon} size={14} style={{ color: colour }} className="tree-icon" />
              {renaming ? (
                <NameBox initial={entry.name} onCommit={(name) => renameEntry(entry.path, name)} onClose={closeEdit} />
              ) : (
                <span className="tree-name">{entry.name}</span>
              )}
            </div>
            {edit && edit.kind !== 'rename' && entry.is_dir && samePath(edit.dir, entry.path) && newRow(depth + 1, [...ancestors, entry.path])}
          </Fragment>
        )
      })}
      {ghost && (
        <div className="tree-ghost" style={{ left: ghost.x + 12, top: ghost.y + 8 }}>
          {ghost.name}
        </div>
      )}
    </div>
  )
}

function Resizer() {
  const setWidth = useStore((s) => s.setSidebarWidth)
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    const move = (ev: MouseEvent) => setWidth(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, ev.clientX)))
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.classList.remove('resizing')
    }
    document.body.classList.add('resizing')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  return <div className="sidebar-resizer" onMouseDown={onMouseDown} />
}

export function Sidebar({
  floating = false,
  peek = false,
  onMouseEnter,
  onMouseLeave
}: {
  /** Hidden off the left edge, sliding in over the editor when `peek` is set (Zen-style). */
  floating?: boolean
  peek?: boolean
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}) {
  const root = useStore((s) => s.root)!
  const width = useStore((s) => s.sidebarWidth)
  const tabCount = useStore((s) => s.tabs.length)
  const openPalette = useStore((s) => s.openPalette)
  const [openEditors, setOpenEditors] = useState(true)
  const [files, setFiles] = useState(true)
  const sideView = useStore((s) => s.sideView)
  const setSideView = useStore((s) => s.setSideView)
  const changeCount = useGit((s) => s.status?.files.length ?? 0)
  const hasRepo = useGit((s) => !!s.repo)

  return (
    <aside
      className={`sidebar${floating ? ' floating' : ''}${floating && peek ? ' peek' : ''}`}
      style={{ width }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <button className="side-search" onClick={() => openPalette('files')}>
        <Icon name="search" size={13} />
        <span>Go to file…</span>
        <span className="kbd">Ctrl P</span>
      </button>
      <div className="side-views">
        <button className={sideView === 'files' ? 'on' : ''} onClick={() => setSideView('files')}>
          Files
        </button>
        <button className={sideView === 'commit' ? 'on' : ''} onClick={() => setSideView('commit')} title={shortcutLabel('git.commit')}>
          Commit
          {hasRepo && changeCount > 0 && <span className="side-count">{changeCount}</span>}
        </button>
      </div>
      {sideView === 'commit' ? (
        <CommitPanel />
      ) : (
      <div className="side-scroll">
        <Section title="Open editors" count={tabCount} open={openEditors} onToggle={() => setOpenEditors((o) => !o)}>
          <OpenEditors />
        </Section>
        <Section title="Files" open={files} onToggle={() => setFiles((o) => !o)}>
          <FileTree root={root} />
        </Section>
      </div>
      )}
      <Resizer />
    </aside>
  )
}
