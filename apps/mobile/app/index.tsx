import { useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { scanPendingApprovals } from '../src/loom/approval-scan.mjs'
import { newCommandId } from '../src/loom/client.mjs'
import {
  describeError,
  isSessionLost,
  readNavigationSnapshot,
  readThreadView,
  useLoomSession,
  type ThreadRow
} from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

/** What one bounded approval scan reported for the list it ran over. */
type ApprovalScan = Awaited<ReturnType<typeof scanPendingApprovals>>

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
 * A pending approval is never inferred from the snapshot (it has no approval field;
 * `marker: 'loading'` also covers Runs waiting for recovery), so every listed row is
 * read through the existing `client.openThread` + `readThreadView` path and marked
 * only when its projection really lists a `status: 'pending'` approval. A row that
 * cannot be read stays unknown, not clear.
 */
export default function ThreadListScreen() {
  const session = useLoomSession()
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const [rows, setRows] = useState<ThreadRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [approvalScan, setApprovalScan] = useState<ApprovalScan | null>(null)

  const { client, reportSessionLost, revision } = session
  // A scan that began under an older list, session or mount never publishes.
  const mountedRef = useRef(true)
  const generationRef = useRef(session.generation)
  generationRef.current = session.generation
  const scanTokenRef = useRef(0)
  const loadTokenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  /**
   * Every listed id is read, one at a time, and only under the token of the list that
   * asked: a newer list — or a failed load — retires it, stops its remaining reads and
   * drops its answer. A failed read is unknown, never "no approvals".
   */
  const scanApprovals = useCallback(
    async (listed: ThreadRow[], token: number) => {
      if (client === null) return
      const generation = generationRef.current
      const result = await scanPendingApprovals(
        listed.map(row => row.id),
        async (threadId: string) => {
          // A newer list or a sign-out makes the remaining reads pointless.
          if (!mountedRef.current || token !== scanTokenRef.current || generation !== generationRef.current) {
            return { ok: false as const }
          }
          try {
            // `threads.open` needs the trace id the Host logs; `newCommandId` is the UUID v4 source.
            const raw = await client.openThread({ threadId, traceId: newCommandId() })
            const read = readThreadView(raw)
            return read.ok ? { ok: true as const, pendingApprovals: read.value.approvals.length } : { ok: false as const }
          } catch (failure) {
            // A lost session is reported once, under the generation that is still live.
            if (isSessionLost(failure) && generation === generationRef.current) {
              reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
            }
            return { ok: false as const }
          }
        }
      )
      if (!mountedRef.current || token !== scanTokenRef.current || generation !== generationRef.current) return
      setApprovalScan(result)
    },
    [client, reportSessionLost]
  )

  const load = useCallback(
    async (mode: 'initial' | 'refresh') => {
      if (client === null) return
      if (mode === 'refresh') setRefreshing(true)
      const token = ++loadTokenRef.current
      const generation = generationRef.current
      // A new load owns the newest list and retires the scan that belonged to the last one.
      scanTokenRef.current += 1
      const current = () => mountedRef.current && token === loadTokenRef.current && generation === generationRef.current
      try {
        const raw = await client.listThreads({})
        if (!current()) return
        const read = readNavigationSnapshot(raw)
        if (read.ok) {
          setRows(read.value.threads)
          setError(null)
          // The rows just adopted own the newest scan token, and the old scan's marks go with the old list.
          setApprovalScan(null)
          void scanApprovals(read.value.threads, ++scanTokenRef.current)
        } else {
          setRows(null)
          setError(read.error)
          setApprovalScan(null)
        }
      } catch (failure) {
        if (!current()) return
        if (isSessionLost(failure)) {
          reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
          return
        }
        setRows(null)
        setError(describeError(failure, 'The thread list could not be read.'))
        setApprovalScan(null)
      } finally {
        if (current()) setRefreshing(false)
      }
    },
    [client, scanApprovals, reportSessionLost]
  )

  useEffect(() => {
    void load('initial')
  }, [load, revision])

  const connection = session.connectionState
  const connectionColor =
    connection === 'live' ? theme.colors.accent : connection === 'offline' ? theme.colors.danger : theme.colors.muted

  const pendingIds = useMemo(
    () => new Set<string>(approvalScan === null ? [] : (approvalScan.pending as string[])),
    [approvalScan]
  )
  // The leading thread is simply the first pending row in list order.
  const leadingPending = approvalScan === null ? null : ((approvalScan.pending[0] as string | undefined) ?? null)
  const leadingTitle =
    leadingPending === null || rows === null ? null : (rows.find(row => row.id === leadingPending)?.title ?? null)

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

        {approvalScan !== null && approvalScan.pending.length > 0 ? (
          <Pressable
            testID="pending-approvals"
            onPress={() => {
              if (leadingPending !== null) router.push({ pathname: '/thread/[id]', params: { id: leadingPending } })
            }}
            accessibilityRole="button"
            accessibilityLabel={leadingTitle === null ? 'Pending approvals' : `Pending approvals: open ${leadingTitle}`}
            style={[
              styles.approvalBanner,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.accent, borderRadius: theme.radius.surface }
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta, letterSpacing: 0.6, fontWeight: '600' }}>
              PENDING APPROVALS
            </Text>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>
              {approvalScan.pending.length === 1
                ? 'One thread is waiting for your decision.'
                : `${approvalScan.pending.length} threads are waiting for your decision.`}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              {leadingTitle === null ? 'Open it to answer.' : `Open ${leadingTitle} to answer.`}
            </Text>
          </Pressable>
        ) : null}

        {approvalScan !== null && approvalScan.failed > 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
            {`${approvalScan.failed} of ${approvalScan.scanned} checked threads could not be read, so their approvals are unknown — not absent.`}
          </Text>
        ) : null}

        {rows !== null && rows.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>This Host has no conversations for this device yet.</Text>
        ) : null}

        {rows !== null
          ? rows.map(row => (
              <Pressable
                key={row.id}
                onPress={() => router.push({ pathname: '/thread/[id]', params: { id: row.id } })}
                accessibilityRole="button"
                accessibilityLabel={pendingIds.has(row.id) ? `Open ${row.title}, pending approval` : `Open ${row.title}`}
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
                {pendingIds.has(row.id) ? (
                  <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta, fontWeight: '600', letterSpacing: 0.4 }}>
                    PENDING APPROVAL
                  </Text>
                ) : null}
              </Pressable>
            ))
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
