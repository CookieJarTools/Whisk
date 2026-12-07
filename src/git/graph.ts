/**
 * The log's commit graph: which lane (column) each commit sits in and the
 * lines to draw through its row, worked out top to bottom from each commit's
 * parents. The log loads a page at a time, so the state carries on from one
 * page to the next.
 */

/** A line through one row, from lane `from` to lane `to`. */
export interface Edge {
  from: number
  to: number
  colour: number
  /** Starts at the top of the row, rather than at the commit's dot. */
  top: boolean
  /** Ends at the bottom of the row, rather than at the commit's dot. */
  bottom: boolean
}

export interface GraphRow {
  lane: number
  colour: number
  edges: Edge[]
  /** Lanes in use through this row. */
  width: number
}

export interface GraphState {
  /** What each lane is waiting to reach: a parent not shown yet. */
  lanes: ({ hash: string; colour: number } | null)[]
  nextColour: number
  seen: Set<string>
}

export const LANE_COLOURS = 12

export function newGraph(): GraphState {
  return { lanes: [], nextColour: 0, seen: new Set() }
}

export function layoutGraph(state: GraphState, commits: { hash: string; parents: string[] }[]): GraphRow[] {
  const { lanes, seen } = state
  const free = () => {
    const i = lanes.indexOf(null)
    return i < 0 ? lanes.length : i
  }
  const colour = () => state.nextColour++ % LANE_COLOURS
  const rows: GraphRow[] = []
  for (const commit of commits) {
    seen.add(commit.hash)
    const edges: Edge[] = []
    const arriving = lanes.flatMap((l, i) => (l?.hash === commit.hash ? [i] : []))
    // A branch tip nothing above leads to starts a lane of its own.
    const lane = arriving.length ? arriving[0] : free()
    const own = arriving.length ? lanes[lane]!.colour : colour()
    lanes.forEach((l, i) => {
      if (!l) return
      if (arriving.includes(i)) edges.push({ from: i, to: lane, colour: l.colour, top: true, bottom: false })
      else edges.push({ from: i, to: i, colour: l.colour, top: true, bottom: true })
    })
    for (const i of arriving) lanes[i] = null

    // The first parent carries on down this lane; any others branch off to lanes of their own.
    commit.parents.forEach((parent, p) => {
      if (seen.has(parent)) return
      const waiting = lanes.findIndex((l) => l?.hash === parent)
      let to = waiting
      if (to < 0) {
        to = p === 0 ? lane : free()
        lanes[to] = { hash: parent, colour: p === 0 ? own : colour() }
      }
      edges.push({ from: lane, to, colour: lanes[to]!.colour, top: false, bottom: true })
    })
    while (lanes.length && !lanes[lanes.length - 1]) lanes.pop()
    const width = Math.max(lane, ...edges.map((e) => Math.max(e.from, e.to))) + 1
    rows.push({ lane, colour: own, edges, width })
  }
  return rows
}
