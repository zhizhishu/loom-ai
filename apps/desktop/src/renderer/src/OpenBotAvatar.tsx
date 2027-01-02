import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { stableAvatarHash } from './default-bot-avatar'
import { useInterfaceLanguage } from './interface-language'
import { APPEARANCE_READING_CHANGED } from './reduced-motion'
import { ORGANIC_AVATAR_PATHS, type OrganicAvatar } from './open-bot-avatar-catalog'
import { mountAvatar, type AvatarOptions, type MountedAvatar } from 'open-bot-avatar/dom'
import type { AvatarDefinition, AvatarMotion } from 'open-bot-avatar'
import './living-avatar.css'

/** Only an explicit user choice is stored; nothing is written by default. */
const MOTION_STORAGE_KEY = 'loom.member-avatar.motion'
const MOTION_EVENT = 'loom:member-avatar-motion'
const REDUCED_QUERY = '(prefers-reduced-motion: reduce)'

function storedPreference(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const value = window.localStorage.getItem(MOTION_STORAGE_KEY)
    return value === 'enable' || value === 'disable' ? value : null
  } catch {
    return null
  }
}

function systemPrefersReduced(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return true
  return window.matchMedia(REDUCED_QUERY).matches || document.documentElement.dataset.motionPreference === 'reduce'
}

function motionSnapshot(): string {
  return `${storedPreference() ?? 'system'}|${systemPrefersReduced() ? 'reduce' : 'no-preference'}`
}

/** Without a window there is no store and no media query: stay still. */
function serverMotionSnapshot(): string {
  return 'system|reduce'
}

function animateFromSnapshot(snapshot: string): boolean {
  const [stored, media] = snapshot.split('|')
  return stored !== 'disable' && media === 'no-preference'
}

function subscribeMotion(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const onStorage = (event: StorageEvent): void => {
    if (event.key === MOTION_STORAGE_KEY || event.key === null) listener()
  }
  const media = window.matchMedia?.(REDUCED_QUERY)
  const onMedia = (): void => listener()
  window.addEventListener('storage', onStorage)
  window.addEventListener(MOTION_EVENT, listener)
  document.addEventListener(APPEARANCE_READING_CHANGED, listener)
  media?.addEventListener?.('change', onMedia)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(MOTION_EVENT, listener)
    document.removeEventListener(APPEARANCE_READING_CHANGED, listener)
    media?.removeEventListener?.('change', onMedia)
  }
}

/**
 * System and app reduced motion are hard stops, including for blink timers
 * and the catalog canvas. The avatar preference can additionally opt out.
 */
export function useAvatarMotionEnabled(): boolean {
  const snapshot = useSyncExternalStore(
    subscribeMotion,
    motionSnapshot,
    serverMotionSnapshot
  )
  return animateFromSnapshot(snapshot)
}

/** Persists an explicit per-browser choice and notifies this tab. */
export function setAvatarMotionEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(MOTION_STORAGE_KEY, enabled ? 'enable' : 'disable')
  } catch {
    // Storage refused: still notify, so the current tab reflects the choice.
  }
  window.dispatchEvent(new Event(MOTION_EVENT))
}

export interface OpenBotAvatarOptions {
  definition: AvatarDefinition
  /** Body color, `#rrggbb` or any CSS color. */
  color: string
  /** Legacy catalog animation, independent of the organic face states. */
  motion?: AvatarMotion
  /** Accessible name; empty string marks the avatar decorative. */
  label: string
  /** Eyes and body follow the real pointer. Defaults to on in the component. */
  followPointer?: boolean
  /** Use the engine's static SVG for thumbnails instead of a live canvas. */
  still?: boolean
  /** Effective motion permission, resolved by the caller from the hook above. */
  reducedMotion?: boolean
}

export interface OpenBotAvatarHandle {
  mount(host: HTMLElement, options: OpenBotAvatarOptions): void
  update(options: OpenBotAvatarOptions): void
  destroy(): void
}

function avatarOptions(options: OpenBotAvatarOptions): AvatarOptions {
  const reducedMotion = options.reducedMotion ?? true
  return {
    definition: options.definition,
    color: options.color,
    mood: options.motion ?? 'idle',
    label: options.label,
    still: options.still ?? false,
    followPointer: !options.still && !reducedMotion && (options.followPointer ?? false),
    reducedMotion
  }
}

/**
 * The one lifetime the engine allows: `mountAvatar` once per host, option
 * changes through `update`, and exactly one `destroy`. Kept free of React so it
 * can be driven directly in tests.
 */
export function createOpenBotAvatarHandle(): OpenBotAvatarHandle {
  let mounted: MountedAvatar | null = null
  return {
    mount(host, options) {
      mounted?.destroy()
      mounted = mountAvatar(host, avatarOptions(options))
    },
    update(options) {
      mounted?.update(avatarOptions(options))
    },
    destroy() {
      mounted?.destroy()
      mounted = null
    }
  }
}

// Adapted from RokBot LivingAvatar.tsx (MIT), Copyright (c) 2026 rokbot contributors.
// See THIRD_PARTY_NOTICES.md. The local catalog and saved image choices stay authoritative.
export type BotLivingState = 'idle' | 'listening' | 'thinking' | 'working' | 'streaming' | 'searching'
  | 'waiting' | 'spawning' | 'blocked' | 'drowsy' | 'finished' | 'failed'

export interface LivingAvatarProps {
  livingState?: BotLivingState
  thinking?: boolean
  showRunningDot?: boolean
  showPendingDot?: boolean
  idleAnimated?: boolean
  pokeable?: boolean
}

export interface OpenBotAvatarProps extends OpenBotAvatarOptions, LivingAvatarProps {
  agentId?: string
  className?: string
  /** Display-only default. Persisted catalog choices still use their exact engine definition. */
  organic?: OrganicAvatar
}

const SHAPE_EYE_CALIBRATION: Record<OrganicAvatar['shape'], { cx: number; cy: number; gap: number; scale: number }> = {
  loom: { cx: 50, cy: 48, gap: 29, scale: .98 },
  blob: { cx: 50, cy: 45, gap: 29, scale: .98 },
  squircle: { cx: 50, cy: 45, gap: 29, scale: .98 },
  pebble: { cx: 49, cy: 45, gap: 29, scale: .96 },
  cloud: { cx: 50, cy: 48, gap: 28, scale: .88 },
  flower: { cx: 50, cy: 48, gap: 28, scale: .88 },
  clover: { cx: 50, cy: 48, gap: 28, scale: .88 },
  sparkle: { cx: 50, cy: 48, gap: 25, scale: .78 },
  tile: { cx: 50, cy: 45, gap: 29, scale: .96 }
}

const WIGGLE = new Set<BotLivingState>(['thinking', 'working', 'searching', 'spawning'])
const BLINK = new Set<BotLivingState>(['idle', 'listening', 'working', 'streaming', 'blocked'])
const POKES = ['spin', 'bounce', 'nod'] as const

/** Delays between blink onsets. A short follow-up never starts another pair. */
export function createBlinkSchedule(agentId: string): () => number {
  let seed = stableAvatarHash(agentId) || 1
  const unit = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 0x100000000
  }
  let second = false
  return () => {
    if (second) {
      second = false
      return 340 + Math.round(unit() * 180)
    }
    second = unit() < .18
    return 2200 + Math.round(unit() * 3400)
  }
}

function useIrregularBlink(agentId: string, enabled: boolean) {
  const [closed, setClosed] = useState(false)
  useEffect(() => {
    if (!enabled) return
    const next = createBlinkSchedule(agentId)
    let wait: number, reopen: number
    const schedule = () => {
      wait = window.setTimeout(() => {
        if (document.hidden) return
        setClosed(true)
        reopen = window.setTimeout(() => setClosed(false), 130)
        schedule()
      }, next())
    }
    const stop = () => { window.clearTimeout(wait); window.clearTimeout(reopen) }
    const resume = () => {
      stop()
      setClosed(false)
      if (!document.hidden) schedule()
    }
    resume()
    document.addEventListener('visibilitychange', resume)
    return () => { stop(); document.removeEventListener('visibilitychange', resume) }
  }, [agentId, enabled])
  return enabled && closed
}

// This is a real keyboard-accessible button only on standalone activity marks,
// never inside the identity/menu buttons. The effect and the wiggle use separate layers.
function PokeButton({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const en = useInterfaceLanguage() === 'en'
  const next = useRef(0)
  const [effect, setEffect] = useState<typeof POKES[number]>()
  return <button type="button" className="ln-living-poke" aria-label={en ? 'Poke assistant' : '戳一戳助手'}
    data-poke-effect={enabled ? effect : undefined}
    onAnimationEnd={event => { if (event.currentTarget === event.target) setEffect(undefined) }}
    onClick={() => { if (enabled) setEffect(POKES[next.current++ % POKES.length]) }}>{children}</button>
}

/** Saved artwork gets the same pulse and interaction without replacing the picture. */
export function LivingAvatarFrame({ livingState, thinking, showRunningDot, showPendingDot, idleAnimated, pokeable,
  still, reducedMotion, className, children }: LivingAvatarProps & {
    still?: boolean; reducedMotion?: boolean; className?: string
    children: ReactNode | ((state: BotLivingState, motion: boolean) => ReactNode)
  }) {
  const state = livingState ?? (thinking ? 'thinking' : showPendingDot ? 'blocked' : showRunningDot ? 'working' : 'idle')
  const motion = useAvatarMotionEnabled() && !reducedMotion && !still
  const animated = motion && (state !== 'idle' || idleAnimated || showRunningDot || showPendingDot)
  const pending = showPendingDot || state === 'waiting' || state === 'blocked'
  const art = <span className={WIGGLE.has(state) ? 'ln-living-art ln-avatar-wiggle' : 'ln-living-art'}>
    {typeof children === 'function' ? children(state, motion) : children}
  </span>
  return <span className={className} data-living-state={state} data-living-motion={animated || undefined}>
    {pokeable ? <PokeButton enabled={motion}>{art}</PokeButton> : art}
    {(showRunningDot || showPendingDot) && <span aria-hidden="true" className="ln-living-status-dot"
      data-testid={pending ? 'avatar-pending-dot' : 'avatar-running-dot'} data-pending={pending || undefined}/>}
  </span>
}

export function OpenBotAvatar(props: OpenBotAvatarProps): React.JSX.Element {
  const { organic, className, agentId, label, idleAnimated } = props
  return <LivingAvatarFrame {...props} className={className ? `open-bot-avatar ${className}` : 'open-bot-avatar'}>
    {(state, motion) => organic
      ? <OrganicFace face={organic} label={label} agentId={agentId ?? (label || String(organic.blinkDelay))}
          state={state} animate={motion && (state !== 'idle' || !!idleAnimated)}/>
      : <CatalogFace {...props} motion={props.motion ?? (state === 'thinking' ? 'thinking' : 'idle')} reducedMotion={!motion}/>}
  </LivingAvatarFrame>
}

function LivingEyes({ state, halfGap, closed }: { state: BotLivingState; halfGap: number; closed: boolean }) {
  switch (state) {
    case 'thinking': return <>
      <circle className="ln-living-dot-1" cx="-11" r="3.4"/>
      <circle className="ln-living-dot-2" r="3.4"/>
      <circle className="ln-living-dot-3" cx="11" r="3.4"/>
    </>
    case 'searching': return <>
      <circle r="13" stroke="white" strokeOpacity=".35" strokeWidth="2.2" fill="none"/>
      <circle r="3"/>
      <path className="ln-living-radar" d="M0 -13A13 13 0 0 1 11.2 -6.5" fill="none" stroke="white" strokeWidth="2.8" strokeLinecap="round"/>
    </>
    case 'waiting': return <>
      <circle r="12" stroke="white" strokeOpacity=".28" strokeWidth="2" fill="none"/>
      <g className="ln-living-orbit"><circle cy="-12" r="3.2"/><circle cy="12" r="2.2" opacity=".65"/></g>
    </>
    case 'spawning': return <g className="ln-living-gather">
      <circle cx="-10" cy="-6" r="2.8"/><circle cx="10" cy="-6" r="2.8"/>
      <circle cx="-10" cy="7" r="2.8"/><circle cx="10" cy="7" r="2.8"/>
    </g>
    case 'finished':
    case 'failed': return <g stroke="white" strokeLinecap="round" fill="none" strokeWidth={state === 'finished' ? 3.2 : 2.8}>
      {[-halfGap, halfGap].map(x => <path key={x} transform={`translate(${x} 0)`}
        d={state === 'finished' ? 'M-4.5 2Q0 -5.5 4.5 2' : 'M-4 -4L4 4M4 -4L-4 4'}/>)}
    </g>
    case 'drowsy': return <>{[-halfGap, halfGap].map(x => <rect key={x} x={x - 6} y="-2" width="12" height="4" rx="2" opacity=".88"/>)}</>
    default: return <g className="ln-living-blink" data-closed={closed || undefined} fill="#fffdf9">
      {[-halfGap, halfGap].map(x => <rect key={x} data-eye={x < 0 ? 'left' : 'right'} x={x - 6} y="-13.2" width="12" height="26.4" rx="6"/>)}
    </g>
  }
}

function OrganicFace({ face, label, agentId, state, animate }: {
  face: OrganicAvatar; label: string; agentId: string; state: BotLivingState; animate: boolean
}) {
  const closed = useIrregularBlink(agentId, animate && BLINK.has(state))
  const uid = `loom-face-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const { color, shape } = face
  const path = ORGANIC_AVATAR_PATHS[shape]
  const { cx, cy, gap, scale } = SHAPE_EYE_CALIBRATION[shape]
  const active = WIGGLE.has(state) || state === 'waiting'
  const bodyClass = state === 'streaming' ? 'ln-living-sway' : active ? 'ln-living-breathe' : 'ln-living-idle'
  const fastOrbit = active || state === 'streaming' || state === 'listening'
  return <svg data-organic-shape={shape} viewBox="0 0 100 100" width="100%" height="100%" role={label ? 'img' : undefined}
      aria-label={label || undefined} aria-hidden={!label || undefined} focusable="false">
      <defs>
        <radialGradient id={uid} cx="38%" cy="30%" r="72%">
          <stop offset="0%" stopColor={`color-mix(in srgb, ${color} 94%, #fffbf5)`}/>
          <stop offset="56%" stopColor={color}/>
          <stop offset="100%" stopColor={`color-mix(in srgb, ${color} 90%, #1d1815)`}/>
        </radialGradient>
        <radialGradient id={`${uid}-gloss`} cx="36%" cy="28%" r="58%">
          <stop stopColor="#fffdf9" stopOpacity="0.05"/><stop offset="100%" stopColor="#fffdf9" stopOpacity="0"/>
        </radialGradient>
      </defs>
      <g className={bodyClass}>
        <path d={path} fill={`url(#${uid})`}/>
        <path d={path} fill={`url(#${uid}-gloss)`} stroke="#000" strokeOpacity="0.06" strokeWidth="1.2" strokeLinejoin="round"/>
        <g data-testid={`living-face-${state}`} fill="white"
          transform={`translate(${cx} ${cy}) scale(${state === 'listening' ? scale * 1.06 : scale})`}>
          <LivingEyes state={state} halfGap={gap / 2} closed={closed}/>
        </g>
      </g>
      {shape === 'loom' && <g transform="translate(50 50) scale(1 .88)">
        <g className={fastOrbit ? 'rok-orb-satellite rok-orb-satellite-active' : 'rok-orb-satellite'}>
          <circle cx="44" r="4.6" fill={`color-mix(in srgb, ${color} 44%, white)`} stroke="#0f172a" strokeOpacity=".14" strokeWidth=".7"/>
        </g>
      </g>}
    </svg>
}

/** Upstream engine remains mounted only for an explicit catalog choice. */
function CatalogFace({
  definition,
  color,
  motion = 'idle',
  label,
  followPointer = true,
  still = false,
  reducedMotion
}: OpenBotAvatarProps): React.JSX.Element {
  const animate = !reducedMotion && !still
  const host = useRef<HTMLSpanElement>(null)
  const handle = useRef<OpenBotAvatarHandle | null>(null)
  const current = useCallback(
    () => (handle.current ??= createOpenBotAvatarHandle()),
    []
  )
  useEffect(() => {
    const element = host.current
    if (!element) return
    const avatar = current()
    avatar.mount(element, { definition, color, motion, label, followPointer, still, reducedMotion: !animate })
    return () => avatar.destroy()
    // Mount once per host: later option changes go through `update` below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    handle.current?.update({
      definition,
      color,
      motion,
      label,
      followPointer,
      still,
      reducedMotion: !animate
    })
  }, [definition, color, motion, label, followPointer, still, animate])
  return <span ref={host} className="ln-living-catalog"/>
}
