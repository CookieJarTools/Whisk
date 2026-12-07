import { describe, expect, it } from 'vitest'
import { layoutGraph, newGraph } from './graph'

const c = (hash: string, ...parents: string[]) => ({ hash, parents })

describe('layoutGraph', () => {
  it('keeps a straight history in one lane', () => {
    const rows = layoutGraph(newGraph(), [c('c', 'b'), c('b', 'a'), c('a')])
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0])
    expect(rows.map((r) => r.width)).toEqual([1, 1, 1])
    expect(new Set(rows.map((r) => r.colour)).size).toBe(1)
    // The root ends its lane: a line comes in from the top and none goes on down.
    expect(rows[2].edges).toEqual([{ from: 0, to: 0, colour: rows[2].colour, top: true, bottom: false }])
  })

  it('branches a merge’s second parent off to its own lane and brings it back', () => {
    // m merges f into x; both come from a.
    const rows = layoutGraph(newGraph(), [c('m', 'x', 'f'), c('x', 'a'), c('f', 'a'), c('a')])
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 1, 0])
    expect(rows[0].edges).toContainEqual(expect.objectContaining({ from: 0, to: 1, top: false, bottom: true }))
    expect(rows[1].edges).toContainEqual(expect.objectContaining({ from: 1, to: 1, top: true, bottom: true }))
    // f's line joins the lane already heading for a, which is then the only one left.
    expect(rows[2].edges).toContainEqual(expect.objectContaining({ from: 1, to: 0, top: false, bottom: true }))
    expect(rows[3].edges).toEqual([expect.objectContaining({ from: 0, to: 0, top: true, bottom: false })])
    expect(rows[3].width).toBe(1)
    expect(rows[0].colour).not.toBe(rows[2].colour)
  })

  it('gives a branch tip that nothing above leads to a lane of its own', () => {
    const rows = layoutGraph(newGraph(), [c('t', 'a'), c('m', 'a'), c('a')])
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0])
  })

  it('carries on across pages', () => {
    const state = newGraph()
    const first = layoutGraph(state, [c('m', 'x', 'f'), c('x', 'a')])
    const second = layoutGraph(state, [c('f', 'a'), c('a')])
    const whole = layoutGraph(newGraph(), [c('m', 'x', 'f'), c('x', 'a'), c('f', 'a'), c('a')])
    expect([...first, ...second]).toEqual(whole)
  })

  it('doesn’t wait for a parent that was already shown', () => {
    // Clock skew: the parent comes before one of its children.
    const rows = layoutGraph(newGraph(), [c('b', 'a'), c('a'), c('late', 'a')])
    expect(rows[2].edges.some((e) => !e.top && e.bottom)).toBe(false)
  })
})
