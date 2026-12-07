import { useDebug } from '../debug/session'
import type { LinkName } from './voxear'

/**
 * The Voxear program the debugger has paused, if any. Its link answers only between frames, so while it's paused
 * the Profiler and the log say so rather than wait on it.
 */
export function pausedProgram(): LinkName | null {
  const { state, config } = useDebug.getState()
  if (state !== 'paused') return null
  const type = config?.debug?.type
  if (type === 'voxear-game' || type === 'voxear-native') return 'Game'
  return type === 'voxear-editor' ? 'Editor' : null
}

export const pausedText = (name: LinkName) => `The ${name === 'Game' ? 'game' : 'editor'} is paused in the debugger. Resume it to see more.`
