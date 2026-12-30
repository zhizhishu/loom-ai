import { useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  NativeModules,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type AppStateStatus
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { scanPendingApprovals } from '../src/loom/approval-scan.mjs'
import {
  readThreadActivity,
  summarizeActivity,
  type ActivityRead,
  type ActivitySummary
} from '../src/loom/activity-summary.mjs'
import { newCommandId } from '../src/loom/client.mjs'
import {
  createLiveActivityController,
  describeLiveActivityError,
  LIVE_STALE_MS,
  resolveLiveBridge,
  type LiveActivityController,
  type LiveActivityState
} from '../src/loom/live-activity.mjs'
import {
  describeError,
  isSessionLost,
  readNavigationSnapshot,
  readThreadView,
  useLoomSession,
  type ThreadRow
} from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

function shortTime(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  try {
    return at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    return at.toISOString().slice(0, 16).replace('T', ' ')
  }
}

/**
 * Thread list.
 *
 * `listThreads` answers `navigation.snapshot`; `readNavigationSnapshot` flattens
 * quick chat plus every project group into one row per thread, newest activity
 * first, and refuses any snapshot whose version or rows it cannot verify. A
 * failure and a genuinely empty Host are shown as different states, and pull to
 * refresh re-reads the whole snapshot.
 *
 * The snapshot carries neither active work nor approvals (`marker: 'loading'`
 * also covers Runs waiting for recovery), so every listed row is read once
 * through the existing `client.openThread` path. That one projection feeds
 * `readThreadView` (pending approvals) and `readThreadActivity` (active runs)
 * independently: a missing/old `agentRuns` never hides approvals or turns
 * active work into zero. No second scan, focus reload or timer is added. A row
 * that cannot be read stays unknown, not clear. Every answer is bound to the
 * list, account generation and live connection that asked for it, and a new
 * list, sign-out, account switch or disconnect retires it.
 */
export default function ThreadListScreen() {
  const session = useLoomSession()
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const [rows, setRows] = useState<ThreadRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [summary, setSummary] = useState<ActivitySummary | null>(null)
  // Optional Lock Screen counts: off until the user explicitly turns them on with a
  // fresh, fully verified snapshot for the current account generation and live link.
  const live = useMemo(
    () => createLiveActivityController({ bridge: resolveLiveBridge(NativeModules) }),
    []
  )
  const liveRef = useRef<LiveActivityController>(live)
  liveRef.current = live
  const [liveState, setLiveState] = useState<LiveActivityState>(() => live.getState())

  const { client, reportSessionLost, revision, generation, connectionState } = session
  const connection = connectionState
  // A scan that began under an older list, session, connection or mount never publishes.
  const mountedRef = useRef(true)
  const generationRef = useRef(generation)
  generationRef.current = generation
  const connectionRef = useRef(connection)
  connectionRef.current = connection
  const linkEpochRef = useRef(0)
  const scanTokenRef = useRef(0)
  const loadTokenRef = useRef(0)
  const loadInFlightRef = useRef(false)
  const foregroundPendingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => live.subscribe(setLiveState), [live])

  // Cleanup ends any LOOM activity and retires every pending native call. `reset` is
  // reusable, so StrictMode's setup -> cleanup -> setup keeps the same controller usable;
  // a real unmount still stops native work and a late start cannot publish.
  useEffect(() => () => { void live.reset() }, [live])

  // Sign-in, account switch, sign-out or leaving `live` drops the verified snapshot
  // and ends the activity immediately, including a start that is still in flight.
  useEffect(() => {
    void live.setSession(generation, connection === 'live')
  }, [live, generation, connection])

  // A new account or session never inherits rows or activity read under the old one.
  useEffect(() => {
    loadTokenRef.current += 1
    scanTokenRef.current += 1
    foregroundPendingRef.current = false
    setRows(null)
    setSummary(null)
    setError(null)
    setRefreshing(false)
  }, [generation])

  // Disconnected is not live: drop the summary and retire any scan in flight.
  useEffect(() => {
    if (connection === 'live') return
    linkEpochRef.current += 1
    scanTokenRef.current += 1
    setSummary(null)
  }, [connection])

  /**
   * Every listed id is read, one at a time, and only under the token of the list that
   * asked: a newer list, disconnect, sign-out or account switch retires it, stops its
   * remaining reads and drops its answer. A failed read is unknown, never "clear".
   * The same `threads.open` reply supplies both pending approvals and active work.
   */
  const scanActivity = useCallback(
    async (listed: ThreadRow[], token: number, verifiedAt: number) => {
      if (client === null || connectionRef.current !== 'live') return
      const startedGeneration = generationRef.current
      const reads = new Map<string, ActivityRead>()
      const stillCurrent = () =>
        mountedRef.current &&
        token === scanTokenRef.current &&
        startedGeneration === generationRef.current &&
        connectionRef.current === 'live'
      await scanPendingApprovals(
        listed.map(row => row.id),
        async (threadId: string) => {
          // A newer list, session or disconnect makes the remaining reads pointless.
          if (!stillCurrent()) return { ok: false as const }
          try {
            // `threads.open` needs the trace id the Host logs; `newCommandId` is the UUID v4 source.
            const raw = await client.openThread({ threadId, traceId: newCommandId() })
            if (!stillCurrent()) return { ok: false as const }
            const view = readThreadView(raw)
            if (!view.ok || view.value.id !== threadId) {
              // Unreadable or another thread's reply: both facts stay unknown.
              reads.set(threadId, { threadId, pendingApprovals: null, activeRuns: null })
              return { ok: false as const }
            }
            // Activity is independent of the view: a missing/old agentRuns field
            // leaves pending approvals usable and active work unknown, never zero.
            const activity = readThreadActivity(raw)
            const activeRuns = activity.ok && activity.value.threadId === threadId ? activity.value.activeRuns : null
            reads.set(threadId, { threadId, pendingApprovals: view.value.approvals.length, activeRuns })
            return { ok: true as const, pendingApprovals: view.value.approvals.length }
          } catch (failure) {
            reads.set(threadId, { threadId, pendingApprovals: null, activeRuns: null })
            // A lost session is reported once, only while this scan still owns the live generation.
            if (isSessionLost(failure) && stillCurrent()) {
              scanTokenRef.current += 1
              void liveRef.current.reset()
              reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
            }
            return { ok: false as const }
          }
        }
      )
      if (!stillCurrent()) return
      const s = summarizeActivity(listed, Array.from(reads.values()))
      setSummary(s)
      liveRef.current.applyVerified({
        generation: startedGeneration,
        live: connectionRef.current === 'live',
        summary: s,
        verifiedAt
      })
    },
    [client, reportSessionLost]
  )

  const load = useCallback(
    async (mode: 'initial' | 'refresh'): Promise<void> => {
      if (client === null) {
        // Client teardown can precede the generation change. Fence both old reads now.
        loadTokenRef.current += 1
        scanTokenRef.current += 1
        foregroundPendingRef.current = false
        loadInFlightRef.current = false
        setRows(null)
        setSummary(null)
        setError(null)
        setRefreshing(false)
        // No verified list for this generation: withdraw the old snapshot and Lock Screen.
        liveRef.current.reset()
        return
      }
      if (mode === 'refresh') {
        // Old verified data may not start a new card once a refresh is in flight. An
        // already enabled card keeps running; only the next verified scan updates it.
        liveRef.current.invalidateSnapshot()
        setRefreshing(true)
      }
      const token = ++loadTokenRef.current
      loadInFlightRef.current = true
      const startedGeneration = generationRef.current
      const linkEpoch = linkEpochRef.current
      const startedLive = connectionRef.current === 'live'
      if (startedLive) foregroundPendingRef.current = false
      // A new load owns the newest list and retires the scan that belonged to the last one.
      scanTokenRef.current += 1
      const current = () =>
        mountedRef.current && token === loadTokenRef.current && startedGeneration === generationRef.current
      try {
        // The list is part of verification too, even when there are no rows to scan.
        const verifiedAt = Date.now()
        const raw = await client.listThreads({})
        if (!current()) return
        if (foregroundPendingRef.current && connectionRef.current === 'live') {
          // Coalesce with a current load, but never re-stamp a pre-suspension list.
          if (!startedLive || Date.now() - verifiedAt >= LIVE_STALE_MS || linkEpoch !== linkEpochRef.current) {
            void loadRef.current('refresh')
            return
          }
          foregroundPendingRef.current = false
        }
        const read = readNavigationSnapshot(raw)
        if (read.ok) {
          setRows(read.value.threads)
          setError(null)
          // The rows just adopted own the newest scan token, and the old scan's marks go with the old list.
          setSummary(null)
          // A reconnect can keep the same account generation. A pre-disconnect list
          // must not be the source of counts on the new live connection.
          if (connectionRef.current === 'live' && linkEpoch === linkEpochRef.current) {
            void scanActivity(read.value.threads, ++scanTokenRef.current, verifiedAt)
          }
        } else {
          setRows(null)
          setError(read.error)
          setSummary(null)
          // Current-generation list verification failed: withdraw at once.
          liveRef.current.reset()
        }
      } catch (failure) {
        if (!current()) return
        if (isSessionLost(failure)) {
          foregroundPendingRef.current = false
          liveRef.current.reset()
          reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
          return
        }
        setRows(null)
        setError(describeError(failure, 'The thread list could not be read.'))
        setSummary(null)
        liveRef.current.reset()
        // A failed pre-suspension read did not satisfy the pending foreground check.
        if (foregroundPendingRef.current && connectionRef.current === 'live') {
          void loadRef.current('refresh')
        }
      } finally {
        if (current()) {
          setRefreshing(false)
          loadInFlightRef.current = false
        }
      }
    },
    [client, scanActivity, reportSessionLost]
  )

  const loadRef = useRef(load)
  loadRef.current = load
  const revisionRef = useRef(revision)

  useEffect(() => {
    void load('initial')
  }, [load, generation])

  // Host revisions and a return from OS suspension share one list reader.
  // Plain connection-state transitions and route focus never add a second scan.
  useEffect(() => {
    if (revision === revisionRef.current) return
    revisionRef.current = revision
    void loadRef.current('refresh')
  }, [revision])

  // A foreground event may precede the live connection. Only that pending event,
  // not an ordinary reconnect, may request one compensating refresh.
  useEffect(() => {
    if (connection === 'live' && foregroundPendingRef.current && !loadInFlightRef.current) {
      void loadRef.current('refresh')
    }
  }, [connection])

  // Do not add extra network work to builds without the optional native bridge.
  useEffect(() => {
    if (!liveState.available) return
    let previous = AppState.currentState
    const subscription = AppState.addEventListener('change', (next: AppStateStatus) => {
      const wasActive = previous === 'active'
      previous = next
      if (next !== 'active') foregroundPendingRef.current = false
      if (next !== 'active' || wasActive) return
      foregroundPendingRef.current = true
      if (loadInFlightRef.current) liveRef.current.invalidateSnapshot()
      if (connectionRef.current !== 'live' || loadInFlightRef.current) return
      void loadRef.current('refresh')
    })
    return () => subscription.remove()
  }, [liveState.available])

  const connectionColor =
    connection === 'live' ? theme.colors.accent : connection === 'offline' ? theme.colors.danger : theme.colors.muted

  const liveSummary = connection === 'live' ? summary : null
  const activeById = useMemo(() => {
    const map = new Map<string, ActivitySummary['active'][number]>()
    if (liveSummary !== null) {
      for (const entry of liveSummary.active) map.set(entry.threadId, entry)
    }
    return map
  }, [liveSummary])
  const pendingIds = useMemo(
    () => new Set<string>(liveSummary === null ? [] : liveSummary.pending.map(entry => entry.threadId)),
    [liveSummary]
  )
  // The leading thread is simply the first active/pending row in list order.
  const leadingActive = liveSummary === null ? null : (liveSummary.active[0] ?? null)
  const leadingPending = liveSummary === null ? null : (liveSummary.pending[0] ?? null)

  const header = (
    <View style={[styles.header, { paddingTop: insets.top + theme.spacing.sm, borderBottomColor: theme.colors.border }]}>
      <View style={styles.headerText}>
        <Text style={{ color: theme.colors.text, fontSize: theme.text.title, fontWeight: '700', letterSpacing: 1 }}>LOOM</Text>
        <Text style={{ color: connectionColor, fontSize: theme.text.meta }}>{connection}</Text>
      </View>
      <View style={styles.headerActions}>
        <Pressable
          testID="open-screens"
          onPress={() => router.push('/computer')}
          accessibilityRole="button"
          accessibilityLabel="Open the computers of this account"
          hitSlop={8}
        >
          <Text style={{ color: theme.colors.text, fontSize: theme.text.meta, letterSpacing: 0.6 }}>SCREENS</Text>
        </Pressable>
        <Pressable
          onPress={() => router.push('/settings')}
          accessibilityRole="button"
          accessibilityLabel="Open settings"
          hitSlop={8}
        >
          <Text style={{ color: theme.colors.text, fontSize: theme.text.meta, letterSpacing: 0.6 }}>SETTINGS</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            void session.signOut()
          }}
          accessibilityRole="button"
          accessibilityLabel="Sign out"
          hitSlop={8}
        >
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>SIGN OUT</Text>
        </Pressable>
      </View>
    </View>
  )

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.background }]}>
      {header}
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + theme.spacing.xl }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void load('refresh')
            }}
            tintColor={theme.colors.muted}
          />
        }
      >
        {rows === null && error === null ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.colors.muted} />
          </View>
        ) : null}

        {error !== null ? (
          <View style={[styles.panel, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.title, fontWeight: '600' }}>Thread list unavailable</Text>
            <Text style={[styles.panelBody, { color: theme.colors.muted, fontSize: theme.text.meta }]}>{error}</Text>
            <Pressable
              onPress={() => {
                void load('refresh')
              }}
              accessibilityRole="button"
              style={[styles.retry, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>Retry</Text>
            </Pressable>
          </View>
        ) : null}

        {liveState.available ? (
          <View style={[styles.panel, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>Live Activity</Text>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              Optional Lock Screen card. Shows only the verified active and pending counts from this account, plus when they were last updated or expired. Off by default.
            </Text>
            <Pressable
              testID="live-activity-toggle"
              disabled={liveState.phase === 'starting'}
              onPress={() => {
                if (liveState.enabled) void live.disable()
                else void live.enable()
              }}
              accessibilityRole="button"
              accessibilityLabel={liveState.enabled ? 'Turn off Live Activity' : 'Turn on Live Activity'}
              accessibilityState={{ checked: liveState.enabled, disabled: liveState.phase === 'starting' }}
              style={[styles.retry, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>
                {liveState.phase === 'starting'
                  ? 'Starting Live Activity…'
                  : liveState.enabled
                    ? 'Turn off Live Activity'
                    : 'Turn on Live Activity'}
              </Text>
            </Pressable>
            {liveState.error !== null ? (
              <Text accessibilityRole="alert" style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
                {describeLiveActivityError(liveState.error)}
              </Text>
            ) : null}
          </View>
        ) : null}

        {connection !== 'live' && rows !== null ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            Offline — active work and approvals are hidden until the Host reconnects.
          </Text>
        ) : null}

        {liveSummary !== null && liveSummary.active.length > 0 ? (
          <Pressable
            testID="active-work"
            onPress={() => {
              if (leadingActive !== null) router.push({ pathname: '/thread/[id]', params: { id: leadingActive.threadId } })
            }}
            accessibilityRole="button"
            accessibilityLabel={leadingActive === null ? 'Active work' : `Active work: open ${leadingActive.title}`}
            style={[
              styles.approvalBanner,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta, letterSpacing: 0.6, fontWeight: '600' }}>
              ACTIVE WORK
            </Text>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>
              {liveSummary.active.length === 1
                ? 'One thread has work in progress.'
                : `${liveSummary.active.length} threads have work in progress.`}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              {leadingActive === null ? 'Open it to follow it.' : `Open ${leadingActive.title} to follow it.`}
            </Text>
          </Pressable>
        ) : null}

        {liveSummary !== null && liveSummary.pending.length > 0 ? (
          <Pressable
            testID="pending-approvals"
            onPress={() => {
              if (leadingPending !== null) router.push({ pathname: '/thread/[id]', params: { id: leadingPending.threadId } })
            }}
            accessibilityRole="button"
            accessibilityLabel={leadingPending === null ? 'Pending approvals' : `Pending approvals: open ${leadingPending.title}`}
            style={[
              styles.approvalBanner,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.accent, borderRadius: theme.radius.surface }
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta, letterSpacing: 0.6, fontWeight: '600' }}>
              PENDING APPROVALS
            </Text>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>
              {liveSummary.pending.length === 1
                ? 'One thread is waiting for your decision.'
                : `${liveSummary.pending.length} threads are waiting for your decision.`}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              {leadingPending === null ? 'Open it to answer.' : `Open ${leadingPending.title} to answer.`}
            </Text>
          </Pressable>
        ) : null}

        {liveSummary !== null && liveSummary.unknownActive.length > 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            {`${liveSummary.unknownActive.length} of ${liveSummary.total} threads could not report active work; it is unknown, not zero.`}
          </Text>
        ) : null}

        {liveSummary !== null && liveSummary.unknownPending.length > 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            {`${liveSummary.unknownPending.length} of ${liveSummary.total} threads could not be checked for pending approvals; their approvals are unknown.`}
          </Text>
        ) : null}

        {rows !== null && rows.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>This Host has no conversations for this device yet.</Text>
        ) : null}

        {rows !== null
          ? rows.map(row => {
              const active = activeById.get(row.id) ?? null
              const pending = pendingIds.has(row.id)
              const flags: string[] = []
              if (active !== null) flags.push('active work')
              if (pending) flags.push('pending approval')
              return (
                <Pressable
                  key={row.id}
                  onPress={() => router.push({ pathname: '/thread/[id]', params: { id: row.id } })}
                  accessibilityRole="button"
                  accessibilityLabel={flags.length === 0 ? `Open ${row.title}` : `Open ${row.title}, ${flags.join(', ')}`}
                  style={({ pressed }: { pressed: boolean }) => [
                    styles.row,
                    {
                      backgroundColor: pressed ? theme.colors.hover : theme.colors.card,
                      borderColor: theme.colors.border,
                      borderRadius: theme.radius.surface
                    }
                  ]}
                >
                  <View style={styles.rowHead}>
                    <Text numberOfLines={1} style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600', flex: 1 }}>
                      {row.title}
                    </Text>
                    {row.marker === 'unread_completed' ? (
                      <View style={[styles.dot, { backgroundColor: theme.colors.accent }]} />
                    ) : null}
                  </View>
                  <Text numberOfLines={1} style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
                    {row.lead === null ? 'No lead assigned' : row.lead.displayName}
                    {'  ·  '}
                    {shortTime(row.lastActivityAt)}
                  </Text>
                  {active !== null ? (
                    <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta, fontWeight: '600', letterSpacing: 0.4 }}>
                      {active.activeCount === 1 ? 'ACTIVE WORK · 1 RUN' : `ACTIVE WORK · ${active.activeCount} RUNS`}
                    </Text>
                  ) : null}
                  {pending ? (
                    <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta, fontWeight: '600', letterSpacing: 0.4 }}>
                      PENDING APPROVAL
                    </Text>
                  ) : null}
                </Pressable>
              )
            })
          : null}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  headerText: { gap: 2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  content: { padding: 16, gap: 10 },
  approvalBanner: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 4 },
  center: { paddingVertical: 32, alignItems: 'center' },
  panel: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 8 },
  panelBody: { lineHeight: 18 },
  retry: { alignSelf: 'flex-start', borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 9, marginTop: 4 },
  row: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 7, height: 7, borderRadius: 4 }
})
