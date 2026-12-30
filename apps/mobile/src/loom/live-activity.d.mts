/** Type declarations for live-activity.mjs (optional iOS Live Activity bridge). */

import type { ActivitySummary } from './activity-summary.mjs'

export const LIVE_STALE_MS: number

export type LiveActivityError = 'unverified' | 'rejected' | 'update-failed' | 'stale'

export type LiveActivityPhase = 'unavailable' | 'off' | 'starting' | 'on'

export interface LoomLiveBridge {
  start(active: number, pending: number, verifiedAt: number): Promise<unknown> | unknown
  update(active: number, pending: number, verifiedAt: number): Promise<unknown> | unknown
  stop(): Promise<unknown> | unknown
}

export interface VerifiedLiveCounts {
  active: number
  pending: number
}

export interface LiveActivityState {
  available: boolean
  phase: LiveActivityPhase
  enabled: boolean
  active: number | null
  pending: number | null
  verifiedAt: number | null
  expiresAt: number | null
  error: LiveActivityError | null
}

export interface LiveActivityVerifiedInput {
  generation: number | null
  live: boolean
  summary: unknown
  verifiedAt?: number
}

export interface LiveActivityController {
  subscribe(listener: (state: LiveActivityState) => void): () => void
  getState(): LiveActivityState
  setSession(generation: number | null, live: boolean): Promise<unknown>
  reset(): Promise<unknown>
  invalidateSnapshot(): void
  applyVerified(input: LiveActivityVerifiedInput): void
  enable(): Promise<boolean>
  disable(): Promise<unknown>
  dispose(): Promise<unknown>
}

export function verifiedLiveCounts(summary: ActivitySummary | unknown): VerifiedLiveCounts | null

export function resolveLiveBridge(nativeModules: unknown): LoomLiveBridge | null

export function describeLiveActivityError(code: LiveActivityError | string | null): string

export function createLiveActivityController(options?: {
  bridge?: LoomLiveBridge | null
  now?: () => number
  staleMs?: number
}): LiveActivityController
