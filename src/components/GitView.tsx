import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useStore, type MenuItem } from '../store/store'
import { absolutePath, shortDate, type ChangedFile, type Commit, type Ref, type Stash } from '../git/git'
import { layoutGraph, newGraph, type GraphRow } from '../git/graph'
import {
  askApplyStash,
  askDropStash,
  closeHistoryTab,
  commitMenuItems,
  commitMessage,
  copyHash,
  listRefs,
  loadChanges,
  loadCommits,
  loadStashChanges,
  openCommitChange,
  openHistoryChange,
  openStashChange,
  openStashDialog,
  PAGE,
  refreshStashes,
  short,
  stashMenuItems,
  tabTitle,
  useHistory,
  type GitDialog,
  type HistoryTab,
  type LogSource
} from '../git/history'
import { useGit } from '../git/store'
import { baseName } from '../lib/paths'
import { Icon } from './Icon'
import { fileIcon } from './Sidebar'
import { LETTER } from './CommitPanel'

/**
 * The Git view in the bottom panel, after Rider's Git tool window: the log
 * with its graph, a file's or a selection's history, and the stashes. Pick a
 * commit to see what it changed; click a file to see the change side by side.
 */

const ROW = 24
const LANE = 12
/** Wider graphs are cut off; their commits still show. */
const MAX_LANES = 14

const fullDate = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/** True once `on` has stayed true for `ms`, so quick loads don't flash a message. */
function useDelayed(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!on) return setLate(false)
    const timer = setTimeout(() => setLate(true), ms)
    return () => clearTimeout(timer)
  }, [on, ms])
  return late
}

interface LogPage {
  commits: Commit[]
  rows: GraphRow[]
  loading: boolean
  done: boolean
  error: string | null
}

/** Commits a page at a time. Re-reads, keeping as many as were loaded, when HEAD or the branches move. */
function useLog(source: LogSource, graphed: boolean) {
  const repo = useGit((s) => s.repo)
  const noCommits = useGit((s) => !!s.status && !s.status.oid)
  const version = useGit((s) => `${s.headVersion}:${s.refsVersion}`)
  const key = JSON.stringify(source)
  const [page, setPage] = useState<LogPage>({ commits: [], rows: [], loading: true, done: false, error: null })
  const latest = useRef(page)
  latest.current = page
  const run = useRef(0)
  const graph = useRef(newGraph())
  const lastKey = useRef(key)

  useEffect(() => {
    if (!repo) return
    const id = ++run.current
    if (noCommits) return setPage({ commits: [], rows: [], loading: false, done: true, error: null })
    const same = lastKey.current === key
    lastKey.current = key
    const count = same ? Math.max(PAGE, latest.current.commits.length) : PAGE
    setPage((p) => (same ? { ...p, loading: true } : { commits: [], rows: [], loading: true, done: false, error: null }))
    loadCommits(repo, JSON.parse(key) as LogSource, 0, count).then(
      (commits) => {
        if (run.current !== id) return
        graph.current = newGraph()
        setPage({ commits, rows: graphed ? layoutGraph(graph.current, commits) : [], loading: false, done: commits.length < count, error: null })
      },
      (e) => run.current === id && setPage({ commits: [], rows: [], loading: false, done: true, error: e instanceof Error ? e.message : String(e) })
    )
  }, [repo, key, version, noCommits, graphed])

  const more = useCallback(() => {
    const p = latest.current
    if (!repo || p.loading || p.done) return
    const id = run.current
    setPage({ ...p, loading: true })
    loadCommits(repo, JSON.parse(key) as LogSource, p.commits.length).then(
      (next) => {
        if (run.current !== id) return
        const known = new Set(p.commits.map((c) => c.hash))
        const fresh = next.filter((c) => !known.has(c.hash))
        const rows = graphed ? [...p.rows, ...layoutGraph(graph.current, fresh)] : []
        setPage({ commits: [...p.commits, ...fresh], rows, loading: false, done: next.length < PAGE, error: null })
      },
      () => run.current === id && setPage({ ...p, loading: false, done: true })
    )
  }, [repo, key, graphed])

  return { ...page, more }
}

function GraphCell({ row, width, head }: { row: GraphRow; width: number; head: boolean }) {
  const x = (lane: number) => lane * LANE + LANE / 2 + 4
  const mid = ROW / 2
  return (
    <svg className="git-graph" width={width} height={ROW} aria-hidden>
      {row.edges.map((e, i) => {
        const [x1, y1, x2, y2] = [x(e.from), e.top ? 0 : mid, x(e.to), e.bottom ? ROW : mid]
        const bend = (y1 + y2) / 2
        const d = x1 === x2 ? `M${x1} ${y1}L${x2} ${y2}` : `M${x1} ${y1}C${x1} ${bend} ${x2} ${bend} ${x2} ${y2}`
        return <path key={i} d={d} fill="none" stroke={`var(--lane-${e.colour})`} strokeWidth={1.5} />
      })}
      {head ? (
        // Where you are: a ring rather than a dot.
        <circle cx={x(row.lane)} cy={mid} r={4} fill="var(--bg)" stroke={`var(--lane-${row.colour})`} strokeWidth={2} />
      ) : (
        <circle cx={x(row.lane)} cy={mid} r={3.5} fill={`var(--lane-${row.colour})`} stroke="var(--bg)" strokeWidth={1.5} />
      )}
    </svg>
  )
}

const REF_TITLE: Record<Ref['kind'], string> = { branch: 'Branch', remote: 'Remote branch', tag: 'Tag', head: 'Not on a branch' }

function RefLabel({ label }: { label: Ref }) {
  return (
    <span className={`git-ref ${label.kind}${label.current ? ' current' : ''}`} title={label.current ? `${label.name}: the branch you’re on` : `${REF_TITLE[label.kind]} ${label.name}`}>
      {label.name}
    </span>
  )
}

function CommitList({
  log,
  graphed,
  selected,
  onSelect,
  onOpen,
  empty
}: {
  log: ReturnType<typeof useLog>
  graphed: boolean
  selected: string | null
  onSelect: (commit: Commit) => void
  onOpen?: (commit: Commit) => void
  empty: ReactNode
}) {
  const head = useGit((s) => s.status?.oid ?? null)
  const ref = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState(0)
  const [height, setHeight] = useState(300)
  const { commits, rows, more } = log

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(() => setHeight(el.clientHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Only the rows in view are drawn; nearing the end loads the next page. A shorter
  // list (a new filter) pulls the scroll position back with it.
  const top = Math.min(scroll, Math.max(0, commits.length * ROW - height))
  const first = Math.max(0, Math.floor(top / ROW) - 10)
  const last = Math.min(commits.length, Math.ceil((top + height) / ROW) + 10)
  useEffect(() => {
    if (last >= commits.length - 40) more()
  }, [last, commits.length, more])

  const lanes = useMemo(() => Math.min(MAX_LANES, rows.reduce((n, r) => Math.max(n, r.width), 1)), [rows])
  const graphWidth = lanes * LANE + 8

  const reveal = (i: number) => {
    const el = ref.current
    if (!el) return
    if (i * ROW < el.scrollTop) el.scrollTop = i * ROW
    else if ((i + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (i + 1) * ROW - el.clientHeight
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const index = commits.findIndex((c) => c.hash === selected)
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key]
    if (step) {
      const i = Math.max(0, Math.min(commits.length - 1, index + step))
      if (commits[i]) onSelect(commits[i])
      reveal(i)
    } else if (e.key === 'Enter' && commits[index]) onOpen?.(commits[index])
    else return
    e.preventDefault()
  }
  const menu = (e: React.MouseEvent, commit: Commit) => {
    e.preventDefault()
    onSelect(commit)
    const extra: MenuItem[] = onOpen ? [{ label: 'Show diff', onSelect: () => onOpen(commit) }] : []
    useStore.getState().openMenu(e.clientX, e.clientY, commitMenuItems(commit, extra))
  }

  return (
    <div className="git-list" ref={ref} tabIndex={0} onKeyDown={onKeyDown} onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
      {commits.length === 0 && <div className="panel-empty">{empty}</div>}
      <div style={{ height: commits.length * ROW, position: 'relative', flexShrink: 0 }}>
        {commits.slice(first, last).map((c, n) => {
          const i = first + n
          return (
            <div
              key={c.hash}
              className={`git-row${c.hash === selected ? ' on' : ''}`}
              style={{ position: 'absolute', top: i * ROW, left: 0, right: 0 }}
              onClick={() => onSelect(c)}
              onDoubleClick={() => onOpen?.(c)}
              onContextMenu={(e) => menu(e, c)}
            >
              {graphed && rows[i] && <GraphCell row={rows[i]} width={graphWidth} head={c.hash === head} />}
              <span className="git-subject">
                {c.refs.map((r) => (
                  <RefLabel key={`${r.kind}:${r.name}`} label={r} />
                ))}
                <span className="git-subject-text">{c.subject}</span>
              </span>
              <span className="git-author" title={c.email}>
                {c.author}
              </span>
              <span className="git-date" title={fullDate(c.time)}>
                {shortDate(c.time)}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function ChangeRow({ file, on, onOpen }: { file: ChangedFile; on?: boolean; onOpen: () => void }) {
  const repo = useGit((s) => s.repo)
  const { icon, colour } = fileIcon(file.path)
  const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : ''
  const menu = (e: React.MouseEvent) => {
    e.preventDefault()
    const items: MenuItem[] = [{ label: 'Show diff', onSelect: onOpen }]
    if (repo && file.status !== 'deleted') items.push({ label: 'Open your copy', onSelect: () => void useStore.getState().openFile(absolutePath(repo, file.path)) })
    useStore.getState().openMenu(e.clientX, e.clientY, items)
  }
  return (
    <div
      className={`change-row git-${file.status}${on ? ' on' : ''}`}
      title={file.from ? `${file.from} → ${file.path}` : file.path}
      onClick={onOpen}
      onContextMenu={menu}
    >
      <Icon name={icon} size={14} style={{ color: colour }} className="tree-icon" />
      <span className="change-name">{baseName(file.path)}</span>
      {dir && <span className="change-dir">{dir}</span>}
      <span className="change-letter">{LETTER[file.status]}</span>
    </div>
  )
}

/** A selection's history shows each commit's change to those lines. */
function Patch({ text }: { text: string }) {
  const lines = text.split('\n')
  const start = Math.max(0, lines.findIndex((l) => l.startsWith('@@')))
  return (
    <pre className="git-patch">
      {lines.slice(start).map((l, i) => (
        <div key={i} className={l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : undefined}>
          {l || ' '}
        </div>
      ))}
    </pre>
  )
}

const MAX_FILES = 1000

function FileList({ files, followed, open }: { files: ChangedFile[] | null; followed?: string; open: (file: ChangedFile) => void }) {
  if (!files) return null
  // In a file's history, that file comes first.
  const sorted = followed ? [...files.filter((f) => f.path === followed), ...files.filter((f) => f.path !== followed)] : files
  return (
    <>
      <div className="git-detail-head">
        {files.length === 0 ? 'No files changed' : `${files.length} file${files.length === 1 ? '' : 's'} changed`}
      </div>
      {sorted.slice(0, MAX_FILES).map((f) => (
        <ChangeRow key={f.path} file={f} on={f.path === followed} onOpen={() => open(f)} />
      ))}
      {files.length > MAX_FILES && <div className="git-detail-more">and {files.length - MAX_FILES} more</div>}
    </>
  )
}

function CommitDetails({ commit, tab }: { commit: Commit | null; tab: HistoryTab | null }) {
  const repo = useGit((s) => s.repo)
  const [info, setInfo] = useState<{ hash: string; message: string; files: ChangedFile[] } | null>(null)

  useEffect(() => {
    if (!repo || !commit) return
    let live = true
    Promise.all([commitMessage(repo, commit.hash).catch(() => commit.subject), loadChanges(repo, commit).catch(() => [])]).then(([message, files]) => {
      if (live) setInfo({ hash: commit.hash, message, files })
    })
    return () => {
      live = false
    }
    // The log re-reads its commits when it reloads; the same hash needs no second look.
  }, [repo, commit?.hash])

  if (!commit) return <div className="git-detail"><div className="panel-empty">Pick a commit to see what it changed.</div></div>
  const ready = info?.hash === commit.hash ? info : null
  const [subject, ...rest] = (ready?.message ?? commit.subject).split('\n')
  const body = rest.join('\n').trim()
  return (
    <div className="git-detail">
      <div className="git-detail-subject">{subject}</div>
      {body && <div className="git-detail-body">{body}</div>}
      <div className="git-detail-meta">
        <button className="git-hash" title="Copy the full hash" onClick={() => copyHash(commit.hash)}>
          {short(commit.hash)}
        </button>
        <span title={commit.email}>{commit.author}</span>
        <span>{fullDate(commit.time)}</span>
        {commit.parents.length > 1 && <span>Merge</span>}
      </div>
      {commit.refs.length > 0 && (
        <div className="git-detail-refs">
          {commit.refs.map((r) => (
            <RefLabel key={`${r.kind}:${r.name}`} label={r} />
          ))}
        </div>
      )}
      {tab?.kind === 'lines' && commit.patch && <Patch text={commit.patch} />}
      <FileList files={ready?.files ?? null} followed={tab ? (commit.path ?? tab.path) : undefined} open={(f) => void openCommitChange(commit, f)} />
    </div>
  )
}

function emptyText(tab: HistoryTab | null, filter: string): string {
  if (!tab) return filter ? `No commits match “${filter}”.` : 'No commits yet.'
  if (tab.kind === 'lines') return 'No commits have changed these lines.'
  return tab.dir ? 'No commits have changed this folder yet.' : 'No commits have changed this file yet.'
}

/** The log, or one history: commits on the left, the picked one's changes on the right. */
function CommitsTab({ tab }: { tab: HistoryTab | null }) {
  const filter = useHistory((s) => s.filter)
  const branch = useHistory((s) => s.branch)
  const source: LogSource = tab ?? { kind: 'log', filter, branch }
  // Filtered lists skip commits, so their lines wouldn't join up.
  const graphed = !tab && !filter
  const log = useLog(source, graphed)
  const [selected, setSelected] = useState<string | null>(null)
  const commit = log.commits.find((c) => c.hash === selected) ?? null
  const slow = useDelayed(log.loading && log.commits.length === 0, 200)

  // A history starts on its newest commit, so a selection's history shows a change straight away.
  useEffect(() => {
    if (tab && !selected && log.commits[0]) setSelected(log.commits[0].hash)
  }, [tab, selected, log.commits])

  const select = (c: Commit) => {
    setSelected(c.hash)
    if (tab) void openHistoryChange(tab, c)
  }
  const open = tab && !(tab.kind === 'file' && tab.dir) ? (c: Commit) => void openHistoryChange(tab, c) : undefined
  const empty = log.error ?? (log.loading ? (slow ? (tab?.kind === 'lines' ? 'Looking through the history…' : 'Loading…') : null) : emptyText(tab, filter))
  return (
    <div className="git-main">
      <CommitList log={log} graphed={graphed} selected={selected} onSelect={select} onOpen={open} empty={empty} />
      <CommitDetails commit={commit} tab={tab} />
    </div>
  )
}

function StashDetails({ stash }: { stash: Stash }) {
  const repo = useGit((s) => s.repo)
  const busy = useGit((s) => !!s.busy)
  const [files, setFiles] = useState<{ hash: string; files: ChangedFile[] } | null>(null)

  useEffect(() => {
    if (!repo) return
    let live = true
    loadStashChanges(repo, stash)
      .catch(() => [])
      .then((list) => live && setFiles({ hash: stash.hash, files: list }))
    return () => {
      live = false
    }
  }, [repo, stash.hash])

  return (
    <div className="git-detail">
      <div className="git-detail-subject">{stash.wip ? `WIP on ${stash.branch}` : stash.message}</div>
      <div className="git-detail-meta">
        <span>{stash.wip ? `Made on ${stash.message}` : `On ${stash.branch}`}</span>
        <span>{fullDate(stash.time)}</span>
      </div>
      <div className="git-stash-actions">
        <button className="btn" disabled={busy} onClick={() => askApplyStash(stash, false)} title="Apply its changes to your files and keep it">
          Apply
        </button>
        <button className="btn" disabled={busy} onClick={() => askApplyStash(stash, true)} title="Apply its changes to your files and drop it">
          Pop
        </button>
        <button className="btn" disabled={busy} onClick={() => askDropStash(stash)} title="Throw it away">
          Drop
        </button>
      </div>
      <FileList files={files?.hash === stash.hash ? files.files : null} open={(f) => void openStashChange(stash, f)} />
    </div>
  )
}

function StashesTab() {
  const stashes = useHistory((s) => s.stashes)
  const [selected, setSelected] = useState<string | null>(null)
  const stash = stashes.find((s) => s.hash === selected) ?? stashes[0] ?? null

  if (!stash) {
    return (
      <div className="panel-empty">
        No stashes. Stash your changes to set them aside and come back to them later.
        <div>
          <button className="btn" onClick={openStashDialog}>
            Stash changes…
          </button>
        </div>
      </div>
    )
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]
    if (!step) return
    e.preventDefault()
    const next = stashes[Math.max(0, Math.min(stashes.length - 1, stash.index + step))]
    if (next) setSelected(next.hash)
  }
  return (
    <div className="git-main">
      <div className="git-list" tabIndex={0} onKeyDown={onKeyDown}>
        {stashes.map((s) => (
          <div
            key={s.hash}
            className={`git-row${s.hash === stash.hash ? ' on' : ''}`}
            onClick={() => setSelected(s.hash)}
            onContextMenu={(e) => {
              e.preventDefault()
              setSelected(s.hash)
              useStore.getState().openMenu(e.clientX, e.clientY, stashMenuItems(s))
            }}
          >
            <span className="git-subject">
              <span className="git-subject-text">{s.wip ? `WIP: ${s.message}` : s.message}</span>
            </span>
            <span className="git-author">{s.branch}</span>
            <span className="git-date" title={fullDate(s.time)}>
              {shortDate(s.time)}
            </span>
          </div>
        ))}
      </div>
      <StashDetails stash={stash} />
    </div>
  )
}

function LogFilters() {
  const repo = useGit((s) => s.repo)
  const filter = useHistory((s) => s.filter)
  const branch = useHistory((s) => s.branch)
  const [text, setText] = useState(filter)

  useEffect(() => {
    const timer = setTimeout(() => useHistory.setState({ filter: text.trim() }), 250)
    return () => clearTimeout(timer)
  }, [text])

  const label = branch === null ? 'All branches' : branch === 'HEAD' ? 'Current branch' : branch.replace(/^refs\/(heads|remotes)\//, '')
  const pickBranch = async (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const refs = repo ? await listRefs(repo) : []
    const item = (ref: string | null, name: string): MenuItem => ({
      label: ref === branch ? `● ${name}` : name,
      onSelect: () => useHistory.setState({ branch: ref })
    })
    const local = refs.filter((ref) => ref.startsWith('refs/heads/'))
    const remote = refs.filter((ref) => ref.startsWith('refs/remotes/'))
    useStore.getState().openMenu(r.left, r.bottom + 4, [
      item(null, 'All branches'),
      item('HEAD', 'Current branch'),
      ...(local.length ? [{ type: 'header' as const, label: 'Local' }, ...local.map((ref) => item(ref, ref.slice(11)))] : []),
      ...(remote.length ? [{ type: 'header' as const, label: 'Remote' }, ...remote.map((ref) => item(ref, ref.slice(13)))] : [])
    ])
  }

  return (
    <>
      <label className="git-filter" title="Commits whose message has this in it, or this hash">
        <Icon name="search" size={12} />
        <input
          value={text}
          placeholder="Filter by message or hash"
          aria-label="Filter commits"
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setText('')}
        />
      </label>
      <button className="git-pick" title="Show one branch’s history" onClick={(e) => void pickBranch(e)}>
        <Icon name="branch" size={12} />
        {label}
        <Icon name="chevronDown" size={11} />
      </button>
      <button className="icon-btn" title="Refresh" onClick={() => useGit.setState((s) => ({ refsVersion: s.refsVersion + 1 }))}>
        <Icon name="refresh" size={12} />
      </button>
    </>
  )
}

export function GitView() {
  const repo = useGit((s) => s.repo)
  const refsVersion = useGit((s) => s.refsVersion)
  const active = useHistory((s) => s.active)
  const tabs = useHistory((s) => s.tabs)
  const stashCount = useHistory((s) => s.stashes.length)
  const tab = tabs.find((t) => t.id === active) ?? null
  const current = active === 'stashes' ? 'stashes' : (tab?.id ?? 'log')

  useEffect(() => {
    void refreshStashes()
  }, [repo, refsVersion])
  useEffect(() => {
    const onFocus = () => void refreshStashes()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  if (!repo) return <div className="panel-empty">This folder isn’t in a git repository.</div>
  const tabButton = (id: string, content: ReactNode, title?: string, close?: () => void) => (
    <div
      key={id}
      className={`term-tab${current === id ? ' active' : ''}`}
      title={title}
      onMouseDown={(e) => {
        if (e.button === 1 && close) close()
        else if (e.button === 0) useHistory.setState({ active: id })
      }}
    >
      {content}
      {close && (
        <button className="tab-close" title="Close" onMouseDown={(e) => e.stopPropagation()} onClick={close}>
          <Icon name="close" size={10} />
        </button>
      )}
    </div>
  )

  return (
    <div className="git-view">
      <div className="term-tabs">
        {tabButton('log', <span>Log</span>)}
        {tabButton(
          'stashes',
          <>
            <span>Stashes</span>
            {stashCount > 0 && <span className="side-count">{stashCount}</span>}
          </>
        )}
        {tabs.map((t) =>
          tabButton(
            t.id,
            <span>History: {tabTitle(t)}</span>,
            t.kind === 'lines' ? `${t.path}, lines ${t.from}–${t.to} as of the last commit` : t.path || 'The whole project',
            () => closeHistoryTab(t.id)
          )
        )}
        <div className="term-tabs-spacer" />
        {current === 'log' && <LogFilters />}
        {current === 'stashes' && (
          <button className="btn git-small-btn" onClick={openStashDialog}>
            Stash changes…
          </button>
        )}
      </div>
      {current === 'stashes' ? <StashesTab /> : <CommitsTab key={current} tab={tab} />}
    </div>
  )
}

function DialogBox({ dialog }: { dialog: GitDialog }) {
  const [text, setText] = useState(dialog.value)
  const [checked, setChecked] = useState(dialog.check?.on ?? false)
  const close = () => useHistory.setState({ dialog: null })
  const ready = !dialog.required || text.trim().length > 0
  const submit = () => {
    if (!ready) return
    close()
    dialog.run(text, checked)
  }

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && useHistory.setState({ dialog: null })
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="palette-backdrop" onMouseDown={close}>
      <div className="config-dialog git-dialog" role="dialog" aria-label={dialog.title} onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-body-head">
          <span>{dialog.title}</span>
          <button className="icon-btn" title="Close (Esc)" onClick={close}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <form
          className="config-form"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <label>
            {dialog.label}
            <input autoFocus value={text} placeholder={dialog.placeholder} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          </label>
          {dialog.check && (
            <label className="git-dialog-check">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              {dialog.check.label}
            </label>
          )}
        </form>
        <div className="config-foot">
          <span className="config-hint" />
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={!ready} onClick={submit}>
            {dialog.confirm}
          </button>
        </div>
      </div>
    </div>
  )
}

/** The stash and new-branch forms, wherever they were opened from. */
export function GitDialogs() {
  const dialog = useHistory((s) => s.dialog)
  return dialog ? <DialogBox key={dialog.title} dialog={dialog} /> : null
}
