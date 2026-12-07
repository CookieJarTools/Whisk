import { useState } from 'react'
import type { FileReplacements, ReplaceMatch } from '../lib/ipc'
import { baseName, relativePath } from '../lib/paths'
import { useStore } from '../store/store'
import { useDiskConflicts, type Conflict } from '../editor/diskState'
import { jumpTo } from '../editor/navigation'
import { applyReplace, blockedBy, closeReplacePreview, setFilePicked, setMatchPicked, showReplaceDiff, useReplace } from '../editor/replaceInFiles'
import { counted, filePick, isPicked, pickedCount, pickedIndices, type LeftOut } from '../editor/replacePicks'
import { Icon } from './Icon'
import { fileIcon } from './Sidebar'

/** A match's line with the matched text struck through and what replaces it after. */
export function ReplacedLine({ match }: { match: ReplaceMatch }) {
  return (
    <span className="replaced-line">
      {match.before}
      <del>{match.found}</del>
      {match.replacement && <ins>{match.replacement}</ins>}
      {match.after}
    </span>
  )
}

const BLOCKED: Record<Conflict, string> = {
  changed: 'Left out: it changed on disk while it had unsaved changes here',
  deleted: 'Left out: it was deleted on disk'
}

function FileGroup({ file, leftOut, root, blocked }: { file: FileReplacements; leftOut: LeftOut; root: string | null; blocked: Conflict | null }) {
  const [open, setOpen] = useState(true)
  const pick = filePick(leftOut, file)
  const { icon, colour } = fileIcon(file.path)
  const relative = relativePath(root, file.path)
  const dir = relative.slice(0, Math.max(0, relative.length - baseName(file.path).length - 1))
  return (
    <div className={`replace-file${blocked ? ' blocked' : ''}`}>
      <div className="replace-file-row" onClick={() => setOpen(!open)} title={file.path}>
        <span className={`tree-chev${open ? ' open' : ''}`}>
          <Icon name="chevron" size={10} strokeWidth={2.4} />
        </span>
        <input
          type="checkbox"
          checked={pick === 'all'}
          ref={(el) => {
            if (el) el.indeterminate = pick === 'some'
          }}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setFilePicked(file, e.target.checked)}
        />
        <Icon name={icon} size={14} style={{ color: colour }} />
        <span className="replace-file-name">{baseName(file.path)}</span>
        {dir && <span className="replace-file-dir">{dir}</span>}
        <span className="replace-file-count">
          {pick === 'all' ? file.matches.length : `${pickedIndices(leftOut, file).length} of ${file.matches.length}`}
        </span>
        {blocked && <span className="replace-blocked">{BLOCKED[blocked]}</span>}
        <div className="term-tabs-spacer" />
        <button
          className="icon-btn"
          title="Show the whole file before and after"
          onClick={(e) => {
            e.stopPropagation()
            void showReplaceDiff(file)
          }}
        >
          <Icon name="diff" size={13} />
        </button>
      </div>
      {open &&
        file.matches.map((m, i) => (
          <div key={i} className="replace-match" onClick={() => void jumpTo(file.path, m.line, m.col, m.len)} title="Go to it">
            <input
              type="checkbox"
              checked={isPicked(leftOut, file.path, i)}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setMatchPicked(file.path, i, e.target.checked)}
            />
            <span className="replace-line-no">{m.line}</span>
            <ReplacedLine match={m} />
          </div>
        ))}
    </div>
  )
}

/**
 * The Replace in Files preview in the bottom panel: every match grouped by
 * file, the matched text struck through and its replacement after, with a box
 * to tick per match and per file. Nothing changes until Replace.
 */
export function ReplacePreviewView() {
  const session = useReplace((s) => s.session)
  const conflicts = useDiskConflicts()
  const root = useStore((s) => s.root)
  if (!session) return <div className="panel-empty">Nothing to replace.</div>
  const { matches, files } = pickedCount(session.leftOut, session.files, (f) => !!blockedBy(f, conflicts))
  return (
    <div className="replace-view">
      <div className="term-tabs">
        <span className="replace-what">
          Replace <code>{session.options.query}</code> with {session.replacement ? <code>{session.replacement}</code> : 'nothing'}
        </span>
        <div className="term-tabs-spacer" />
        <span className="tests-summary">
          {matches ? `${counted(matches, 'match', 'matches')} in ${counted(files, 'file')} will change` : 'Nothing picked to replace'}
        </span>
        <button className="btn btn-primary replace-go" disabled={!matches || session.applying} onClick={() => void applyReplace()}>
          Replace
        </button>
        <button className="icon-btn" title="Close the preview without replacing" onClick={closeReplacePreview}>
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="replace-list">
        {session.files.length === 0 && <div className="panel-empty">Nothing found.</div>}
        {session.files.map((file) => (
          <FileGroup key={file.path} file={file} leftOut={session.leftOut} root={root} blocked={blockedBy(file, conflicts)} />
        ))}
        {session.truncated && (
          <div className="replace-more">
            Whisk stopped looking after {counted(session.options.maxResults, 'match', 'matches')}. Only these are replaced; narrow the search to
            get the rest.
          </div>
        )}
      </div>
    </div>
  )
}
