import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type AppStateStatus
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  containFit,
  createFramePump,
  describeComputerError,
  frameAgeSeconds,
  frameAgeText,
  frameIntervalMs,
  latchSwipe,
  MIN_FRAME_INTERVAL_MS,
  readComputerLease,
  readComputerStatus,
  readComputerView,
  readNodeRows,
  screenPoint,
  scrollWheelEvent,
  toPngDataUrl
} from '../src/loom/computer.mjs'
import { createControlSeat } from '../src/loom/computer-seat.mjs'
import { describeError, isSessionLost, useLoomSession } from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

/**
 * The light computer screen: one paired node's desktop, seen — and, after an explicit
 * takeover button, tapped.
 *
 * The Host is the only authority here: node rows, frame bounds, capture time and lease
 * deadlines all come from it, and nothing is inferred from a neighbouring field. Only this
 * Session's own paired nodes are offered, so a Member never reaches the Host's own desktop.
 *
 * Safety boundary: viewing needs one consent and control a second one, and every way out —
 * the button, the App backgrounding, a blur, an unmount, or the connection going away —
 * funnels into one `seat.leave()`. That sends exactly one `control/release` and one
 * `view/stop`; a release the Host does not confirm is said out loud rather than reported as
 * success. A tap never takes control by itself.
 */

interface NodeRow {
  nodeId: string
  displayName: string
  status: string
  os: string | null
  revoked: boolean
  computer: boolean
  online: boolean
}

interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

interface StatusView {
  ready: boolean
  configured: boolean
  reason: string | null
  deviceId: string | null
  platform: string | null
  bounds: Bounds | null
  limits: { minFrameIntervalMs: number; maxTextCodepoints: number; controlTotalSeconds: number }
}

interface ViewSession {
  viewId: string
  deviceId: string
  bounds: Bounds
  serverTime: number | null
}

interface Lease {
  viewId: string
  controlId: string
  generation: number
  expiresAt: number
  totalDeadline: number
  seq: number
  serverTime: number | null
}

interface Picture {
  dataUrl: string
  bounds: Bounds
  width: number
  height: number
  capturedAt: number
  receivedAt: number
}

/** The keys this screen offers: a bounded subset of the Host's closed `WireKey` set, the
 * same six the desktop's takeover row shows plus the two horizontal arrows. */
const TAKEOVER_KEYS: { label: string; key: string }[] = [
  { label: 'Enter', key: 'enter' },
  { label: 'Tab', key: 'tab' },
  { label: 'Esc', key: 'escape' },
  { label: '⌫', key: 'backspace' },
  { label: '↑', key: 'up' },
  { label: '↓', key: 'down' },
  { label: '←', key: 'left' },
  { label: '→', key: 'right' }
]

export default function ComputerScreen() {
  const session = useLoomSession()
  const { client, reportSessionLost, revision, generation, connectionState } = session
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const router = useRouter()

  const [nodes, setNodes] = useState<NodeRow[] | null>(null)
  const [nodesError, setNodesError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [status, setStatus] = useState<StatusView | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [view, setView] = useState<ViewSession | null>(null)
  const [picture, setPicture] = useState<Picture | null>(null)
  const [lease, setLease] = useState<Lease | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [tick, setTick] = useState(() => Date.now())

  // One generation per Session: a reply that began under another one publishes nothing.
  const mountedRef = useRef(true)
  const generationRef = useRef(generation)
  generationRef.current = generation
  // Everything below is read synchronously by an event handler or a timer, so it cannot
  // live in React state alone.
  const portRef = useRef<ReturnType<NonNullable<typeof client>['remoteComputer']> | null>(null)
  const seatRef = useRef<ReturnType<typeof createControlSeat> | null>(null)
  const pumpRef = useRef<ReturnType<typeof createFramePump> | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const viewRef = useRef<ViewSession | null>(null)
  const leaseRef = useRef<Lease | null>(null)
  const seqRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const skewRef = useRef(0)
  const activeRef = useRef(true)
  const boxRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 })
  const loadTokenRef = useRef(0)
  // A phone scrolls with the same finger that clicks: the gesture's start point and its
  // latched swipe state, consulted by the press itself (`latchSwipe`).
  const touchRef = useRef<{ x: number; y: number; swiped: boolean } | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const expire = useCallback((failure: unknown) => {
    if (isSessionLost(failure)) {
      reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
      return
    }
    setError(describeComputerError(failure))
  }, [reportSessionLost])

  /**
   * The one exit every path uses: abort the frame that is on the wire, stop the pump, hand
   * control back and close the view. The seat is taken out of the ref *before* awaiting, so
   * a second caller in the same tick gets `null` and cannot double-release; the seat itself
   * is also memoised, so even a caller holding the old reference cannot send a second one.
   */
  const leave = useCallback(async (reason: string) => {
    abortRef.current?.abort()
    abortRef.current = null
    pumpRef.current?.stop()
    pumpRef.current = null
    viewRef.current = null
    leaseRef.current = null
    seqRef.current = 0
    if (mountedRef.current) {
      setPicture(null)
      setView(null)
      setLease(null)
    }
    const seat = seatRef.current
    seatRef.current = null
    if (seat === null) return
    const result = await seat.leave(reason)
    if (!mountedRef.current) return
    // A release that failed because the Session died is a sign-out, not a note on a live screen.
    const failed = seat.lastFailure()
    if (failed !== null && isSessionLost(failed)) {
      expire(failed)
      return
    }
    if (result.released === 'unconfirmed' || result.stopped === 'unconfirmed') {
      // Honest: the Host still holds whatever it has. Its own TTL (30s) and input deadman
      // (15s) end it — this app could not confirm the hand-back, so it does not claim one.
      setNote('Input has stopped. The Host has not confirmed that control was handed back, so it will release it on its own within 30 seconds.')
    }
  }, [expire])

  // A different Session — sign-out, a replaced client, an unmount — ends this screen's
  // view through the port that opened it, not through whatever client exists afterwards.
  useEffect(() => () => { void leave('session_changed') }, [client, leave])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
      const active = state === 'active'
      activeRef.current = active
      if (!active) void leave('background')
    })
    return () => subscription.remove()
  }, [leave])

  // A pushed screen can keep this one mounted in the stack: losing focus is an exit too.
  useFocusEffect(useCallback(() => () => { void leave('blur') }, [leave]))

  useEffect(() => {
    if (connectionState === 'live') return
    // A seat exists from the moment `startView` is sent, before any view id is known: the
    // connection going away must end it too, or a late reply would be adopted after all.
    if (seatRef.current === null) return
    void leave('offline')
  }, [connectionState, leave])

  const port = useCallback(() => {
    // A port is bound to one node: a cached one for a different node is not reused.
    if (portRef.current !== null && portRef.current.nodeId === selected) return portRef.current
    portRef.current = null
    if (client === null || selected === null) return null
    try {
      portRef.current = client.remoteComputer(selected)
    } catch (failure) {
      setError(describeComputerError(failure))
      return null
    }
    return portRef.current
  }, [client, selected])

  const loadNodes = useCallback(async (mode: 'initial' | 'refresh') => {
    if (client === null) return
    // A live view owns this screen; re-reading the registry underneath it would only
    // invite a teardown the person did not ask for.
    if (mode === 'refresh' && viewRef.current !== null) return
    const token = ++loadTokenRef.current
    const generation = generationRef.current
    const current = () => mountedRef.current && token === loadTokenRef.current && generation === generationRef.current
    if (mode === 'refresh') setRefreshing(true)
    try {
      const read = readNodeRows(await client.listNodes())
      if (!current()) return
      if (!read.ok) {
        setNodes(null)
        setNodesError(read.error)
        return
      }
      // Revoked bindings stay listed (the Host lists them) but can never be opened.
      setNodes(read.value)
      setNodesError(null)
      setSelected(currentSelected => {
        if (currentSelected !== null && read.value.some(row => row.nodeId === currentSelected)) return currentSelected
        const first = read.value.find(row => row.online && row.computer && !row.revoked)
        return first === undefined ? null : first.nodeId
      })
    } catch (failure) {
      if (!current()) return
      if (isSessionLost(failure)) {
        reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      setNodes(null)
      setNodesError(describeError(failure, 'The node list could not be read.'))
    } finally {
      if (current()) setRefreshing(false)
    }
  }, [client, reportSessionLost])

  useEffect(() => {
    void loadNodes('initial')
  }, [loadNodes, revision])

  // A different node means a different port: the previous one must not be reused.
  useEffect(() => {
    portRef.current = null
    setStatus(null)
    setStatusError(null)
  }, [selected])

  const loadStatus = useCallback(async (nodeId: string) => {
    if (client === null) return
    const generation = generationRef.current
    let next
    try {
      next = client.remoteComputer(nodeId)
    } catch (failure) {
      setStatusError(describeComputerError(failure))
      return
    }
    try {
      const read = readComputerStatus(await next.status())
      if (!mountedRef.current || generation !== generationRef.current) return
      if (!read.ok) {
        setStatus(null)
        setStatusError(read.error)
        return
      }
      setStatus(read.value)
      setStatusError(null)
    } catch (failure) {
      if (!mountedRef.current || generation !== generationRef.current) return
      setStatus(null)
      if (isSessionLost(failure)) {
        reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      setStatusError(describeComputerError(failure))
    }
  }, [client, reportSessionLost])

  useEffect(() => {
    if (selected === null) return
    void loadStatus(selected)
  }, [selected, loadStatus])

  const startPump = useCallback((context: {
    seat: ReturnType<typeof createControlSeat>
    port: NonNullable<typeof portRef.current>
    session: ViewSession
    minIntervalMs: number
  }) => {
    const controller = new AbortController()
    abortRef.current = controller
    const pump = createFramePump({
      capture: async () => {
        const next = await context.port.frame(context.session.viewId, controller.signal)
        return { ...next, receivedAt: Date.now() }
      },
      onFrame: (next: Picture & { bytes?: Uint8Array }) => {
        // A reply that lands after this view ended is dropped, not painted.
        if (!mountedRef.current || controller.signal.aborted || context.seat.closed()) return
        setPicture({
          dataUrl: toPngDataUrl(next.bytes),
          bounds: next.bounds,
          width: next.width,
          height: next.height,
          capturedAt: next.capturedAt,
          receivedAt: next.receivedAt
        })
      },
      onError: (cause: unknown) => {
        // An aborted read is this screen's own doing, not a failure to report.
        if (controller.signal.aborted || !mountedRef.current) return
        expire(cause)
        void leave('frame_failed')
      },
      interval: () => frameIntervalMs(leaseRef.current !== null),
      minIntervalMs: context.minIntervalMs,
      active: () => mountedRef.current && activeRef.current && !controller.signal.aborted && !context.seat.closed(),
      clock: {
        now: () => Date.now(),
        setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
        clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
      }
    })
    pumpRef.current = pump
    pump.start()
  }, [expire, leave])

  const beginView = useCallback(async () => {
    if (busy) return
    const target = port()
    if (target === null) return
    const deviceId = status?.deviceId ?? null
    if (deviceId === null) return
    setBusy(true)
    setError(null)
    setNote(null)
    // One seat per view session; it is the only thing that can release this lease.
    const seat = createControlSeat({
      release: (identity: { viewId: string; controlId: string; generation: number }) => target.release(identity),
      stopView: (viewId: string) => target.stop(viewId)
    })
    seatRef.current = seat
    const generation = generationRef.current
    try {
      const read = readComputerView(await target.startView(deviceId))
      if (!read.ok) {
        setError(read.error)
        await seat.leave('stop_view')
        if (seatRef.current === seat) seatRef.current = null
        return
      }
      // A view that arrives after this screen already left is stopped by the seat itself.
      if (!seat.attachView(read.value.viewId, read.value.serverTime)) {
        if (seatRef.current === seat) seatRef.current = null
        return
      }
      if (!mountedRef.current || generation !== generationRef.current) {
        await seat.leave('session_changed')
        if (seatRef.current === seat) seatRef.current = null
        return
      }
      viewRef.current = read.value
      skewRef.current = (read.value.serverTime ?? Date.now()) - Date.now()
      setView(read.value)
      setPicture(null)
      startPump({
        seat,
        port: target,
        session: read.value,
        minIntervalMs: Math.max(MIN_FRAME_INTERVAL_MS, status?.limits.minFrameIntervalMs ?? MIN_FRAME_INTERVAL_MS)
      })
    } catch (failure) {
      await seat.leave('stop_view')
      if (seatRef.current === seat) seatRef.current = null
      if (mountedRef.current) expire(failure)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy, expire, port, startPump, status])

  const acquire = useCallback(async () => {
    if (busy) return
    const target = port()
    const seat = seatRef.current
    const current = viewRef.current
    if (target === null || seat === null || current === null) return
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const raw = await target.acquire(current.viewId, current.deviceId)
      const read = readComputerLease(raw)
      if (!read.ok) {
        setError(read.error)
        return
      }
      const next: Lease = read.value
      // Refused when this seat already ended: the seat hands that lease straight back, so a
      // takeover that was answered in the background leaves nothing behind.
      if (!seat.hold(next, next.serverTime)) {
        if (mountedRef.current) setNote('Control was offered after this screen had already stopped, so it was handed back immediately.')
        return
      }
      leaseRef.current = next
      seqRef.current = next.seq
      if (mountedRef.current) {
        setLease(next)
        pumpRef.current?.wake()
      }
    } catch (failure) {
      if (mountedRef.current) expire(failure)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy, expire, port])

  const handBack = useCallback(async () => {
    const seat = seatRef.current
    leaseRef.current = null
    if (mountedRef.current) setLease(null)
    if (seat === null) return
    const result = await seat.releaseHeld()
    if (!mountedRef.current) return
    const failed = seat.lastFailure()
    if (failed !== null && isSessionLost(failed)) {
      expire(failed)
      return
    }
    if (result === 'unconfirmed') {
      setNote('Input has stopped. The Host has not confirmed the hand-back, so it will release control on its own within 30 seconds.')
    }
  }, [expire])

  const send = useCallback((event: Record<string, unknown>) => {
    const target = portRef.current
    const seat = seatRef.current
    const held = leaseRef.current
    if (target === null || seat === null || held === null || seat.closed() || !activeRef.current) return
    const controlId = held.controlId
    // One input at a time, and only for the lease that is still the live one.
    queueRef.current = queueRef.current.then(async () => {
      const latest = leaseRef.current
      if (latest === null || latest.controlId !== controlId || seat.closed() || !activeRef.current) return
      // Never send against a lease whose deadline has already passed: the Host would refuse
      // it, and a silent refusal is worse than stopping here.
      if (seat.expired()) {
        if (mountedRef.current) setNote('The control lease expired, so that input was not sent.')
        void handBack()
        return
      }
      const seq = ++seqRef.current
      const result = await target.input(
        { viewId: latest.viewId, controlId: latest.controlId, generation: latest.generation },
        seq,
        event
      )
      if (!result || result.applied !== true || result.seq !== seq || result.generation !== latest.generation) {
        throw new Error('The Host did not confirm this input, so control has stopped.')
      }
      // The acknowledgement can land after the view closed or after control moved on.
      if (leaseRef.current?.controlId === controlId && activeRef.current) pumpRef.current?.wake()
    }).catch(async (failure: unknown) => {
      if (leaseRef.current?.controlId !== controlId) return
      expire(failure)
      await handBack()
    })
  }, [expire, handBack])

  const sendText = useCallback(() => {
    if (draft.trim() === '') return
    const limit = status?.limits.maxTextCodepoints ?? 2048
    if ([...draft].length > limit) {
      setError(`Text is limited to ${limit} characters.`)
      return
    }
    send({ kind: 'text', text: draft })
    setDraft('')
  }, [draft, send, status])

  // Heartbeat and deadline: a lease silently refreshed is what keeps a takeover alive, and a
  // lease past its deadline must stop input without waiting for the next tap.
  useEffect(() => {
    if (lease === null) return
    const seat = seatRef.current
    const target = portRef.current
    if (seat === null || target === null) return
    let ended = false
    const identity = { viewId: lease.viewId, controlId: lease.controlId, generation: lease.generation }
    const heartbeat = setInterval(() => {
      if (ended || leaseRef.current === null || !activeRef.current) return
      void target.heartbeat(identity).then((raw: unknown) => {
        if (ended || leaseRef.current?.controlId !== identity.controlId) return
        const read = readComputerLease({ ...(raw as Record<string, unknown>), ...identity })
        if (!read.ok || !mountedRef.current) return
        // The seat's deadlines move too: without this the local clock would release a lease
        // the Host has just extended, thirty seconds after the takeover began.
        if (!seat.extend(read.value, read.value.serverTime)) return
        const extended: Lease = { ...read.value, seq: leaseRef.current?.seq ?? 0 }
        leaseRef.current = extended
        setLease(extended)
      }).catch(async (failure: unknown) => {
        if (ended) return
        expire(failure)
        await handBack()
      })
    }, 4500)
    const clock = setInterval(() => {
      if (ended) return
      setTick(Date.now())
      if (!seat.expired()) return
      if (mountedRef.current) setNote('The control lease expired, so input has stopped.')
      void handBack()
    }, 1000)
    return () => {
      ended = true
      clearInterval(heartbeat)
      clearInterval(clock)
    }
  }, [lease?.controlId, handBack, expire])

  // Frame age is a live measurement: a still picture must never look like a live one.
  useEffect(() => {
    if (picture === null || lease !== null) return
    const timer = setInterval(() => setTick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [picture === null, lease !== null])

  const connection = connectionState
  const connectionColor =
    connection === 'live' ? theme.colors.accent : connection === 'offline' ? theme.colors.danger : theme.colors.muted
  const controlling = lease !== null
  const secondsLeft = lease === null
    ? 0
    : Math.max(0, Math.ceil((Math.min(lease.expiresAt, lease.totalDeadline) - (tick + skewRef.current)) / 1000))
  const age = picture === null ? null : frameAgeSeconds(picture.capturedAt, tick, skewRef.current)
  const canView = status !== null && status.ready && status.deviceId !== null
  const selectedRow = nodes === null || selected === null ? null : nodes.find(row => row.nodeId === selected) ?? null

  const tap = (locationX: number, locationY: number) => {
    const seat = seatRef.current
    // Explicit takeover only: without the lease a tap is not a click and never takes control.
    if (seat === null || seat.held() === null || picture === null) return
    const painted = containFit(boxRef.current, picture.width, picture.height)
    const point = painted === null ? null : screenPoint(painted, picture.bounds, locationX, locationY)
    // A tap on the letterbox is not a click at the picture's edge.
    if (point === null) return
    send({ kind: 'pointer', action: 'click', button: 'left', x: point.x, y: point.y })
  }

  /** One scroll notch for the phone's own buttons. The desktop sends a wheel notch at the
   * pointer; a button has none, so the notch is aimed at the middle of the picture — the
   * desktop's own detent convention (`deltaY > 0` is one notch toward the user). */
  const scroll = (direction: 'up' | 'down') => {
    const seat = seatRef.current
    if (seat === null || seat.held() === null || picture === null) return
    const painted = containFit(boxRef.current, picture.width, picture.height)
    const event = painted === null ? null : scrollWheelEvent(painted, picture.bounds, direction)
    // No usable picture rectangle means no notch: a scroll is never invented at a bar.
    if (event === null) return
    send(event)
  }

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + theme.spacing.sm, borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={() => router.back()} accessibilityRole="button" accessibilityLabel="Back" hitSlop={8} style={styles.back}>
          <Text style={{ color: theme.colors.accent, fontSize: theme.text.body }}>Back</Text>
        </Pressable>
        <Text style={[styles.strong, styles.title, { color: theme.colors.text, fontSize: theme.text.body }]}>Screens</Text>
        <Text style={[styles.trailing, { color: connectionColor, fontSize: theme.text.meta }]}>{connection}</Text>
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + theme.spacing.xl }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void loadNodes('refresh')
            }}
            tintColor={theme.colors.muted}
          />
        }
      >
        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>PAIRED NODES</Text>
        {nodes === null && nodesError === null ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.colors.muted} />
          </View>
        ) : null}
        {nodesError === null ? null : (
          <View style={[styles.panel, { backgroundColor: theme.colors.card, borderColor: theme.colors.danger, borderRadius: theme.radius.surface }]}>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>Node list unavailable</Text>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{nodesError}</Text>
          </View>
        )}
        {nodes !== null && nodes.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            This account has no paired computers yet. Pair one on the Host first.
          </Text>
        ) : null}
        {nodes === null
          ? null
          : nodes.map(row => {
              const usable = row.online && row.computer && !row.revoked
              const state = row.revoked ? 'REVOKED' : row.online ? 'ONLINE' : 'OFFLINE'
              return (
                <Pressable
                  key={row.nodeId}
                  testID={`node-${row.nodeId}`}
                  disabled={!usable || view !== null}
                  onPress={() => setSelected(row.nodeId)}
                  accessibilityRole="button"
                  accessibilityLabel={`${row.displayName}, ${state}${row.computer ? '' : ', no desktop'}`}
                  style={({ pressed }: { pressed: boolean }) => [
                    styles.row,
                    {
                      backgroundColor: pressed ? theme.colors.hover : selected === row.nodeId ? theme.colors.selected : theme.colors.card,
                      borderColor: theme.colors.border,
                      borderRadius: theme.radius.surface,
                      opacity: usable ? 1 : 0.6
                    }
                  ]}
                >
                  <View style={styles.rowHead}>
                    <Text numberOfLines={1} style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600', flex: 1 }}>
                      {row.displayName}
                    </Text>
                    <Text style={{ color: usable ? theme.colors.accent : theme.colors.muted, fontSize: theme.text.meta, letterSpacing: 0.6 }}>
                      {state}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
                    {row.os ?? 'unknown OS'}
                    {row.computer ? '' : '  ·  no desktop'}
                  </Text>
                </Pressable>
              )
            })}

        {selectedRow === null ? null : (
          <View style={[styles.panel, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>{selectedRow.displayName}</Text>
            {statusError !== null ? <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>{statusError}</Text> : null}
            {status === null ? (
              statusError === null ? <ActivityIndicator color={theme.colors.muted} /> : null
            ) : (
              <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
                {status.ready
                  ? `Desktop ready · ${status.platform ?? 'unknown platform'} · lease ${status.limits.controlTotalSeconds}s`
                  : status.reason ?? (status.configured ? 'No desktop is available on that computer.' : 'That computer has no desktop service.')}
              </Text>
            )}
          </View>
        )}

        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>SCREEN</Text>
        <View
          testID="computer-stage"
          onLayout={event => {
            const { width, height } = event.nativeEvent.layout
            boxRef.current = { width, height }
          }}
          style={[styles.stage, { borderColor: theme.colors.border, borderRadius: theme.radius.surface, backgroundColor: theme.colors.sidebar }]}
        >
          {picture === null ? (
            <Text style={[styles.stageHint, { color: theme.colors.muted, fontSize: theme.text.meta }]}>
              {view === null ? 'No screen is open.' : 'Waiting for the first picture…'}
            </Text>
          ) : controlling ? (
            <Pressable
              style={StyleSheet.absoluteFill}
              onTouchStart={event => {
                // A new gesture starts its own measurement; the previous latch is gone.
                touchRef.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY, swiped: false }
              }}
              onTouchMove={event => {
                // Any move beyond the slop latches this gesture as a scroll, and the latch
                // never clears: out-and-back is still a swipe, never a click.
                latchSwipe(touchRef.current, { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY })
              }}
              onPress={event => {
                // Consulted directly, so a click never depends on onPressOut running first.
                const swiped = touchRef.current !== null && touchRef.current.swiped === true
                touchRef.current = null
                // A swipe must never send a click, and no held pointer is ever faked:
                // the pointer events this screen sends are clicks only.
                if (swiped) return
                tap(event.nativeEvent.locationX, event.nativeEvent.locationY)
              }}
              accessibilityRole="imagebutton"
              accessibilityLabel="Remote screen. Tap to send a click."
            >
              <Image source={{ uri: picture.dataUrl }} style={StyleSheet.absoluteFill} resizeMode="contain" />
            </Pressable>
          ) : (
            // View only: nothing here is pressable, so a tap cannot take control by surprise.
            <Image
              accessible
              accessibilityRole="image"
              accessibilityLabel="Remote screen, view only. Take control to tap it."
              source={{ uri: picture.dataUrl }}
              style={StyleSheet.absoluteFill}
              resizeMode="contain"
            />
          )}
        </View>
        {picture === null || controlling ? null : (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            View only. Tap “Take control” below to send clicks, keys and text.
          </Text>
        )}
        {picture === null ? null : (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            {`${picture.width} × ${picture.height}  ·  ${frameAgeText(age)}  ·  ${controlling ? `you are in control · ${secondsLeft}s` : 'view only'}`}
          </Text>
        )}

        <View style={styles.actions}>
          {view === null ? (
            <Pressable
              testID="computer-view"
              accessibilityRole="button"
              disabled={busy || !canView}
              onPress={() => void beginView()}
              style={[styles.primary, { backgroundColor: theme.colors.accent, borderRadius: theme.radius.control, opacity: busy || !canView ? 0.5 : 1 }]}
            >
              {busy ? <ActivityIndicator color={theme.colors.onAccent} /> : <Text style={[styles.strong, { color: theme.colors.onAccent, fontSize: theme.text.body }]}>Let me see this screen</Text>}
            </Pressable>
          ) : (
            <>
              <Pressable
                testID="computer-stop"
                accessibilityRole="button"
                onPress={() => void leave('stop_view')}
                style={[styles.secondary, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>Stop viewing</Text>
              </Pressable>
              {controlling ? (
                <Pressable
                  testID="computer-hand-back"
                  accessibilityRole="button"
                  onPress={() => void handBack()}
                  style={[styles.secondary, { borderColor: theme.colors.danger, borderRadius: theme.radius.control }]}
                >
                  <Text style={{ color: theme.colors.danger, fontSize: theme.text.body }}>Hand control back</Text>
                </Pressable>
              ) : (
                <Pressable
                  testID="computer-take-control"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void acquire()}
                  style={[styles.secondary, { borderColor: theme.colors.accent, borderRadius: theme.radius.control, opacity: busy ? 0.5 : 1 }]}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: theme.text.body }}>Take control</Text>
                </Pressable>
              )}
            </>
          )}
        </View>

        {controlling ? (
          <>
            <View style={styles.keys}>
              {TAKEOVER_KEYS.map(item => (
                <Pressable
                  key={item.key}
                  testID={`computer-key-${item.key}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  onPress={() => send({ kind: 'key', key: item.key })}
                  style={[styles.key, { borderColor: theme.colors.border, borderRadius: theme.radius.control, backgroundColor: theme.colors.card }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>{item.label}</Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.keys}>
              <Pressable
                testID="computer-scroll-up"
                accessibilityRole="button"
                accessibilityLabel="Scroll up"
                onPress={() => scroll('up')}
                style={[styles.key, { borderColor: theme.colors.border, borderRadius: theme.radius.control, backgroundColor: theme.colors.card }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>Scroll up</Text>
              </Pressable>
              <Pressable
                testID="computer-scroll-down"
                accessibilityRole="button"
                accessibilityLabel="Scroll down"
                onPress={() => scroll('down')}
                style={[styles.key, { borderColor: theme.colors.border, borderRadius: theme.radius.control, backgroundColor: theme.colors.card }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>Scroll down</Text>
              </Pressable>
            </View>
            <View style={styles.composer}>
              <TextInput
                testID="computer-text"
                value={draft}
                onChangeText={setDraft}
                placeholder="Type text for the remote desktop"
                placeholderTextColor={theme.colors.muted}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.input, { color: theme.colors.text, borderColor: theme.colors.border, borderRadius: theme.radius.control, backgroundColor: theme.colors.card }]}
              />
              <Pressable
                testID="computer-send-text"
                accessibilityRole="button"
                accessibilityLabel="Send text"
                disabled={draft.trim() === ''}
                onPress={sendText}
                style={[styles.send, { backgroundColor: theme.colors.accent, borderRadius: theme.radius.control, opacity: draft.trim() === '' ? 0.5 : 1 }]}
              >
                <Text style={[styles.strong, { color: theme.colors.onAccent, fontSize: theme.text.body }]}>Send</Text>
              </Pressable>
            </View>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              Control ends by itself at the Host deadline, when this app goes to the background, or when you leave this screen.
            </Text>
          </>
        ) : null}

        {note === null ? null : (
          <View style={[styles.message, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{note}</Text>
          </View>
        )}
        {error === null ? null : (
          <View style={[styles.message, { borderColor: theme.colors.danger, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>{error}</Text>
          </View>
        )}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: 12, paddingBottom: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { width: 48 },
  title: { flex: 1, textAlign: 'center' },
  trailing: { minWidth: 48, textAlign: 'right' },
  content: { paddingHorizontal: 16, paddingTop: 12, gap: 10 },
  label: { letterSpacing: 0.8, fontWeight: '600', marginTop: 6 },
  center: { paddingVertical: 24, alignItems: 'center' },
  panel: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 6 },
  row: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  stage: { borderWidth: StyleSheet.hairlineWidth, aspectRatio: 16 / 10, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  stageHint: { letterSpacing: 0.3 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 4 },
  primary: { flex: 1, paddingVertical: 14, alignItems: 'center' },
  secondary: { flex: 1, paddingVertical: 13, alignItems: 'center', borderWidth: StyleSheet.hairlineWidth },
  keys: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  key: { minWidth: 56, paddingVertical: 10, alignItems: 'center', borderWidth: StyleSheet.hairlineWidth },
  composer: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  input: { flex: 1, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  send: { paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  message: { borderWidth: StyleSheet.hairlineWidth, padding: 12 },
  strong: { fontWeight: '600' }
})
