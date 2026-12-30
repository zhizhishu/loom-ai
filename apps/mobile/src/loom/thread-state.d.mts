/** Type declarations for thread-state.mjs. */

export interface ThreadTimelineMessage {
  id: string
  sequence?: number
  createdAt?: string
}

export function mergeThreadMessages<T extends ThreadTimelineMessage = ThreadTimelineMessage>(
  existing: unknown,
  incoming: unknown
): T[]

export function applySseMessageFrame<T extends ThreadTimelineMessage = ThreadTimelineMessage>(
  existing: T[] | unknown,
  frame: unknown
): T[]
