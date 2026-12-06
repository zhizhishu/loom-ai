/**
 * Haptic feedback seam for the LOOM mobile UI.
 *
 * No haptic driver is installed. `expo-haptics` is not a dependency of this
 * application and nothing here reaches the platform, so a device cannot vibrate
 * yet: `createNoopHaptics().available` is `false` and `play` does nothing. When a
 * driver is chosen it implements `LoomHaptics` and arrives through `resolveHaptics`,
 * which keeps every caller free of that dependency.
 *
 * The vocabulary is the UI's, not the driver's: a driver may ignore a kind it cannot
 * express, and a call must never throw.
 */

/** The feedback the UI may ask for. */
export type LoomHapticKind =
  | 'selection'
  | 'impact-light'
  | 'impact-medium'
  | 'success'
  | 'warning'
  | 'error'

/** A haptic driver. Implementations must be safe to call on any device. */
export interface LoomHaptics {
  /** Whether this driver can produce feedback here and now. */
  readonly available: boolean
  /** Requests one feedback event. An unsupported kind is ignored, not thrown. */
  play(kind: LoomHapticKind): void
}

/** The driver used when none is installed: it touches nothing. */
export function createNoopHaptics(): LoomHaptics {
  return {
    available: false,
    play() {}
  }
}

/** A driver that records what was asked for. Test and development use only. */
export interface LoomRecordingHaptics extends LoomHaptics {
  /** The kinds requested so far, in order. */
  readonly played: readonly LoomHapticKind[]
}

/** Builds a recording driver. It produces no feedback of its own. */
export function createRecordingHaptics(): LoomRecordingHaptics {
  const played: LoomHapticKind[] = []
  return {
    available: false,
    played,
    play(kind: LoomHapticKind) {
      played.push(kind)
    }
  }
}

/**
 * The driver the UI should use: `preferred` once a real one is supplied, the no-op
 * driver otherwise. Never returns `undefined`, so no caller needs a guard.
 */
export function resolveHaptics(preferred?: LoomHaptics | null): LoomHaptics {
  return preferred ?? createNoopHaptics()
}
