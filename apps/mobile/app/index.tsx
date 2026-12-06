import { useRouter } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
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
import { describeError, isSessionLost, readNavigationSnapshot, useLoomSession, type ThreadRow } from '../src/ui/session-context'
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
 */
export default function ThreadListScreen() {
  const session = useLoomSession()
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const [rows, setRows] = useState<ThreadRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const client = session.client

  const load = useCallback(
    async (mode: 'initial' | 'refresh') => {
      if (client === null) return
      if (mode === 'refresh') setRefreshing(true)
      try {
        const raw = await client.listThreads({})
        const read = readNavigationSnapshot(raw)
        if (read.ok) {
          setRows(read.value.threads)
          setError(null)
        } else {
          setRows(null)
          setError(read.error)
        }
      } catch (failure) {
        if (isSessionLost(failure)) {
          session.reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
          return
        }
        setRows(null)
        setError(describeError(failure, 'The thread list could not be read.'))
      } finally {
        setRefreshing(false)
      }
    },
    [client, session]
  )

  useEffect(() => {
    void load('initial')
  }, [load, session.revision])

  const connection = session.connectionState
  const connectionColor =
    connection === 'live' ? theme.colors.accent : connection === 'offline' ? theme.colors.danger : theme.colors.muted

  const header = (
    <View style={[styles.header, { paddingTop: insets.top + theme.spacing.sm, borderBottomColor: theme.colors.border }]}>
      <View style={styles.headerText}>
        <Text style={{ color: theme.colors.text, fontSize: theme.text.title, fontWeight: '700', letterSpacing: 1 }}>LOOM</Text>
        <Text style={{ color: connectionColor, fontSize: theme.text.meta }}>{connection}</Text>
      </View>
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

        {rows !== null && rows.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>This Host has no conversations for this device yet.</Text>
        ) : null}

        {rows !== null
          ? rows.map(row => (
              <Pressable
                key={row.id}
                onPress={() => router.push({ pathname: '/thread/[id]', params: { id: row.id } })}
                accessibilityRole="button"
                accessibilityLabel={`Open ${row.title}`}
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
  content: { padding: 16, gap: 10 },
  center: { paddingVertical: 32, alignItems: 'center' },
  panel: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 8 },
  panelBody: { lineHeight: 18 },
  retry: { alignSelf: 'flex-start', borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 9, marginTop: 4 },
  row: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 12, gap: 6 },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 7, height: 7, borderRadius: 4 }
})
