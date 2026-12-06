import { useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { apiBaseWarning } from '../src/loom/endpoint.mjs'
import { describeError, isSessionLost, useLoomSession } from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

/**
 * Settings: the server this session is bound to, its state, and the ways out of it.
 *
 * Reconnect is exactly one real Host request — `listThreads`, the read the thread list
 * itself lives on — and only its answer is reported; no renewal is attempted, so an
 * entry press can never be a silent no-op or claim a connection the Host did not prove.
 * With one Session held at a time, switching server is a sign-out first; the address
 * shown is the origin the live client was built from.
 */
export default function SettingsScreen() {
  const session = useLoomSession()
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const [busy, setBusy] = useState<'reconnect' | 'switch' | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const client = session.client
  const server = session.origin
  const warning = server === null ? null : apiBaseWarning(server)
  const connection = session.connectionState
  const connectionColor =
    connection === 'live' ? theme.colors.accent : connection === 'offline' ? theme.colors.danger : theme.colors.muted
  const account =
    session.status === 'signed-in' ? 'Signed in' : session.status === 'booting' ? 'Restoring…' : 'Signed out'

  // An answer that belongs to an older session or an unmounted screen is dropped.
  const mountedRef = useRef(true)
  const generationRef = useRef(session.generation)
  generationRef.current = session.generation
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const stale = (generation: number) => !mountedRef.current || generation !== generationRef.current

  function start(next: 'reconnect' | 'switch') {
    setBusy(next)
    setNote(null)
    setError(null)
  }

  async function reconnect() {
    if (client === null || busy !== null) return
    const generation = generationRef.current
    start('reconnect')
    try {
      // The Host's own answer: one thread-list read. Nothing is claimed from a stale one.
      await client.listThreads({})
      if (!stale(generation)) setNote('The Host answered a thread-list request just now.')
    } catch (failure) {
      // A stale answer belongs to an older session: it may not report anything at all.
      if (stale(generation)) return
      if (isSessionLost(failure)) {
        session.reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
      } else {
        setError(describeError(failure, 'The Host did not answer the request.'))
      }
    } finally {
      setBusy(null)
    }
  }

  async function switchServer() {
    if (busy !== null) return
    start('switch')
    try {
      await session.signOut()
    } finally {
      setBusy(null)
    }
    if (mountedRef.current) router.replace('/sign-in')
  }

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + theme.spacing.sm, borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={() => router.back()} accessibilityRole="button" accessibilityLabel="Back" hitSlop={8} style={styles.back}>
          <Text style={{ color: theme.colors.accent, fontSize: theme.text.body }}>Back</Text>
        </Pressable>
        <Text style={[styles.strong, styles.title, { color: theme.colors.text, fontSize: theme.text.body }]}>Settings</Text>
        <Text style={[styles.trailing, { color: connectionColor, fontSize: theme.text.meta }]}>{connection}</Text>
      </View>

      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + theme.spacing.xl }]}>
        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>SERVER</Text>
        <View style={[styles.panel, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}>
          <Text testID="settings-server" style={[styles.strong, { color: theme.colors.text, fontSize: theme.text.body }]}>
            {server ?? 'No server address is held for this session.'}
          </Text>
          {warning === null ? null : <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>{warning}</Text>}
        </View>

        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>STATUS</Text>
        <View style={[styles.panel, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>CONNECTION</Text>
            <Text style={{ color: connectionColor, fontSize: theme.text.body }}>{connection}</Text>
          </View>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>ACCOUNT</Text>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>{account}</Text>
          </View>
        </View>

        <Pressable
          testID="settings-reconnect" accessibilityRole="button" accessibilityLabel="Reconnect to this server"
          disabled={busy !== null || client === null} onPress={() => void reconnect()}
          style={[styles.primary, { backgroundColor: theme.colors.accent, borderRadius: theme.radius.control, opacity: busy !== null || client === null ? 0.5 : 1 }]}
        >
          {busy === 'reconnect' ? <ActivityIndicator color={theme.colors.onAccent} /> : <Text style={[styles.strong, { color: theme.colors.onAccent, fontSize: theme.text.body }]}>Reconnect</Text>}
        </Pressable>

        <Pressable
          testID="settings-switch-server" accessibilityRole="button" accessibilityLabel="Switch server"
          disabled={busy !== null} onPress={() => void switchServer()}
          style={[styles.secondary, { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: busy === null ? 1 : 0.5 }]}
        >
          <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>{busy === 'switch' ? 'Switching server…' : 'Switch server…'}</Text>
        </Pressable>

        <Pressable
          testID="settings-sign-out" accessibilityRole="button" accessibilityLabel="Sign out"
          disabled={busy !== null} onPress={() => void session.signOut()}
          style={[styles.secondary, { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: busy === null ? 1 : 0.5 }]}
        >
          <Text style={{ color: theme.colors.danger, fontSize: theme.text.body }}>Sign out</Text>
        </Pressable>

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
  content: { paddingHorizontal: 16, paddingTop: 16, gap: 10 },
  label: { letterSpacing: 0.8, fontWeight: '600', marginTop: 6 },
  panel: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 6 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  strong: { fontWeight: '600' },
  primary: { paddingVertical: 14, alignItems: 'center', marginTop: 6 },
  secondary: { paddingVertical: 13, alignItems: 'center', borderWidth: StyleSheet.hairlineWidth },
  message: { borderWidth: StyleSheet.hairlineWidth, padding: 12 }
})
