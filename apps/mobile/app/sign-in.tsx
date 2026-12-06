import { useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { apiBaseWarning, displaySavedServer, normalizeApiBase } from '../src/loom/endpoint.mjs'
import type { AuthProbeResult } from '../src/loom/client.mjs'
import { useLoomSession } from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

/**
 * Sign-in screen.
 *
 * Server members exchange a password for a one-time ticket; personal Hosts keep
 * their owner-token flow. Browser callbacks and pasted links use `loginTicket`.
 * Neither credential is persisted: the token lives in this screen's state only
 * until the client has exchanged it for a Session, and the ticket is single-use
 * and cleared the moment it is redeemed.
 */
export default function SignInScreen() {
  const session = useLoomSession()
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const [originInput, setOriginInput] = useState('')
  const [token, setToken] = useState('')
  const [ticketLink, setTicketLink] = useState('')
  const [busy, setBusy] = useState<'token' | 'ticket' | 'password' | null>(null)
  const [identifier, setIdentifier] = useState('')
  const [password, setPassword] = useState('')
  const [probe, setProbe] = useState<AuthProbeResult | null>(null)
  const [manualHost, setManualHost] = useState(false)
  const screenAttempt = useRef(0)
  const { cancelSignIn, probeServerAuth } = session

  function changeOrigin(value: string) {
    cancelSignIn()
    screenAttempt.current += 1
    setBusy(null)
    setPassword('')
    setToken('')
    setTicketLink('')
    setIdentifier('')
    setProbe(null)
    setManualHost(false)
    setError(null)
    setOriginInput(value)
  }

  useEffect(() => {
    let active = true
    const timer = setTimeout(() => {
      if (!normalizeApiBase(originInput).ok) return
      const attempt = ++screenAttempt.current
      void probeServerAuth(originInput).then(result => { if (active && screenAttempt.current === attempt) setProbe(result) })
    }, 400)
    return () => { active = false; clearTimeout(timer); cancelSignIn(); screenAttempt.current += 1 }
  }, [originInput, probeServerAuth, cancelSignIn])

  useEffect(() => {
    if (session.authError) { setPassword(''); setError(session.authError) }
  }, [session.authError])
  const [error, setError] = useState<string | null>(session.authError)
  const [prefilled, setPrefilled] = useState(false)

  // The most recent saved origin is a suggestion, never a silent switch.
  useEffect(() => {
    if (prefilled) return
    const first = session.savedServers[0]
    if (first === undefined) return
    setOriginInput(current => (current === '' ? first.apiBase : current))
    setPrefilled(true)
  }, [prefilled, session.savedServers])

  const normalized = normalizeApiBase(originInput)
  const warning = normalized.ok ? apiBaseWarning(normalized.url) : null
  const target = normalized.ok ? displaySavedServer(normalized.url) : null

  async function submitPassword() {
    if (busy !== null) return
    const attempt = ++screenAttempt.current
    setBusy('password')
    setError(null)
    const credential = password
    setPassword('')
    const failure = await session.signInWithPassword(originInput, identifier, credential)
    if (screenAttempt.current !== attempt) return
    setPassword('')
    setBusy(null)
    if (failure !== null) setError(failure)
  }

  async function submitToken() {
    if (busy !== null) return
    const credential = token.trim()
    if (credential === '') {
      setError('Enter the login token shown by the Host.')
      return
    }
    const attempt = ++screenAttempt.current
    setBusy('token')
    setError(null)
    const failure = await session.signInWithToken(originInput, credential)
    if (screenAttempt.current !== attempt) return
    setBusy(null)
    if (failure === null) {
      // The client holds the Session; the typed credential is not kept anywhere.
      setToken('')
      setTicketLink('')
      return
    }
    setError(failure)
  }

  async function submitTicket() {
    if (busy !== null) return
    const link = ticketLink.trim()
    if (link === '') {
      setError('Paste the login link the Host showed you.')
      return
    }
    const attempt = ++screenAttempt.current
    setBusy('ticket')
    setError(null)
    setTicketLink('')
    const failure = await session.signInWithTicket(originInput, link)
    if (screenAttempt.current !== attempt) return
    setPassword('')
    setBusy(null)
    // A scan ticket is single use; it is dropped whether or not it was accepted.
    setTicketLink('')
    if (failure !== null) setError(failure)
  }

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: theme.colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + theme.spacing.xl, paddingBottom: insets.bottom + theme.spacing.xl }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <Text onPress={Keyboard.dismiss} style={[styles.brand, { color: theme.colors.text, fontSize: theme.text.display }]}>LOOM</Text>
        <Text style={[styles.subtitle, { color: theme.colors.muted, fontSize: theme.text.body }]}>
          Sign in to your Host or private cloud server. Credentials stay in memory only.
        </Text>

        {session.savedServers.length > 0 ? (
          <View style={styles.savedBlock}>
            <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>SAVED SERVERS</Text>
            {session.savedServers.map(entry => (
              <View key={entry.apiBase} style={[styles.savedRow, { borderColor: theme.colors.border }]}>
                <Pressable
                  style={styles.savedFill}
                  onPress={() => changeOrigin(entry.apiBase)}
                  accessibilityRole="button"
                  accessibilityLabel={`Use server ${displaySavedServer(entry.apiBase)}`}
                >
                  <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>{displaySavedServer(entry.apiBase)}</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    void session.forgetSavedServer(entry.apiBase)
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Forget ${displaySavedServer(entry.apiBase)}`}
                  hitSlop={8}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>FORGET</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>SERVER ADDRESS</Text>
        <TextInput
          testID="sign-in-server"
          value={originInput}
          onChangeText={changeOrigin}
          placeholder="https://host.example:8443"
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          inputMode="url"
          returnKeyType="done"
          submitBehavior="blurAndSubmit"
          onSubmitEditing={Keyboard.dismiss}
          editable={busy === null}
          style={[
            styles.input,
            {
              backgroundColor: theme.colors.card,
              borderColor: theme.colors.border,
              color: theme.colors.text,
              fontSize: theme.text.body,
              borderRadius: theme.radius.control
            }
          ]}
        />
        {warning !== null ? (
          <Text style={[styles.warning, { color: theme.colors.danger, fontSize: theme.text.meta }]}>{warning}</Text>
        ) : null}
        {!normalized.ok && originInput.trim() !== '' ? (
          <Text style={[styles.warning, { color: theme.colors.muted, fontSize: theme.text.meta }]}>{normalized.error}</Text>
        ) : null}

        <Pressable accessibilityRole="button" disabled={!normalized.ok || busy !== null} onPress={() => {
          const attempt = ++screenAttempt.current
          setPassword('')
          setProbe(null)
          void probeServerAuth(originInput).then(result => { if (screenAttempt.current === attempt) setProbe(result) })
        }}><Text style={{ color: theme.colors.accent }}>Check server authentication</Text></Pressable>
        {normalized.ok && probe === null ? <Text style={{ color: theme.colors.muted }}>Checking server authentication…</Text> : null}
        {probe?.kind === 'probe_error' ? <Text style={{ color: theme.colors.danger }}>{probe.message}</Text> : null}
        {probe?.kind === 'personal' || probe?.kind === 'legacy_host' ? <Text style={{ color: theme.colors.muted }}>Personal Host — token or one-time ticket sign-in.</Text> : null}
        {probe?.kind === 'server' ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.text }}>Private cloud Server</Text>
            <Text style={{ color: theme.colors.muted }}>
              {probe.status.lockdownActive ? 'Server lockdown is active. ' : ''}
              {probe.status.ownerClaimRequired ? 'Owner first binding is required. ' : ''}
              {probe.status.ownerGithubBound ? 'Owner GitHub is bound. ' : ''}
              {probe.status.allowMemberLogin ? 'Members need an invitation.' : 'Member login is disabled.'}
            </Text>
            {probe.status.allowMemberLogin && probe.status.memberLogin.password ? <>
              <Text style={{ color: theme.colors.text }}>ACCOUNT / EMAIL</Text>
              <TextInput testID="sign-in-identifier" value={identifier} onChangeText={setIdentifier} autoCapitalize="none" autoCorrect={false}
                returnKeyType="done" submitBehavior="blurAndSubmit" onSubmitEditing={Keyboard.dismiss}
                editable={busy === null} placeholder="Account or email" placeholderTextColor={theme.colors.muted}
                style={[styles.input, { color: theme.colors.text, borderColor: theme.colors.border }]} />
              <Text style={{ color: theme.colors.text }}>PASSWORD</Text>
              <TextInput testID="sign-in-password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoCorrect={false}
                returnKeyType="done" submitBehavior="blurAndSubmit" onSubmitEditing={Keyboard.dismiss}
                editable={busy === null} placeholder="Password" placeholderTextColor={theme.colors.muted}
                style={[styles.input, { color: theme.colors.text, borderColor: theme.colors.border }]} />
              <Pressable disabled={busy !== null} onPress={() => { void submitPassword() }} accessibilityRole="button"
                style={[styles.primary, { backgroundColor: theme.colors.accent, borderRadius: theme.radius.control }]}>
                <Text style={{ color: theme.colors.onAccent }}>{busy === 'password' ? 'Signing in…' : 'Sign in with password'}</Text>
              </Pressable>
            </> : null}
            <Pressable disabled={busy !== null} accessibilityRole="button" style={styles.secondary} onPress={() => {
              setPassword('')
              if (normalized.ok) void Linking.openURL(normalized.url as string).catch(() => setError('Cannot open the server login in your browser.'))
            }}>
              <Text style={{ color: theme.colors.text }}>Open server login in browser (GitHub / Google)</Text>
            </Pressable>
            <Text style={{ color: theme.colors.muted }}>Complete OAuth, invitation or Owner GitHub login there, then paste the server’s one-time ticket link below. A loom://auth-ticket link uses only the server selected here.</Text>
          </View>
        ) : null}
        {probe?.kind === 'server' || probe?.kind === 'probe_error' ? <Pressable accessibilityRole="button" onPress={() => { setManualHost(value => !value); setPassword('') }}>
          <Text style={{ color: theme.colors.accent }}>{manualHost ? 'Hide manual Host login' : 'Use manual Host token / ticket instead'}</Text>
        </Pressable> : null}

        {(probe?.kind === 'personal' || probe?.kind === 'legacy_host' || manualHost) ? <>
        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>LOGIN TOKEN</Text>
        <TextInput
          value={token}
          onChangeText={setToken}
          placeholder="Token shown by the Host"
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          returnKeyType="done"
          submitBehavior="blurAndSubmit"
          onSubmitEditing={Keyboard.dismiss}
          editable={busy === null}
          style={[
            styles.input,
            {
              backgroundColor: theme.colors.card,
              borderColor: theme.colors.border,
              color: theme.colors.text,
              fontSize: theme.text.body,
              borderRadius: theme.radius.control
            }
          ]}
        />
        <Pressable
          onPress={() => {
            void submitToken()
          }}
          disabled={busy !== null}
          accessibilityRole="button"
          style={[
            styles.primary,
            { backgroundColor: theme.colors.accent, borderRadius: theme.radius.control, opacity: busy === null ? 1 : 0.6 }
          ]}
        >
          {busy === 'token' ? (
            <ActivityIndicator color={theme.colors.onAccent} />
          ) : (
            <Text style={{ color: theme.colors.onAccent, fontSize: theme.text.body, fontWeight: '600' }}>
              {target === null ? 'Sign in' : `Sign in to ${target}`}
            </Text>
          )}
        </Pressable>

        </> : null}
        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>LOGIN LINK</Text>
        <TextInput
          testID="sign-in-ticket-link"
          value={ticketLink}
          onChangeText={setTicketLink}
          placeholder="Paste the link from the Host's QR code"
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          returnKeyType="done"
          submitBehavior="blurAndSubmit"
          onSubmitEditing={Keyboard.dismiss}
          editable={busy === null}
          style={[
            styles.input,
            styles.multiline,
            {
              backgroundColor: theme.colors.card,
              borderColor: theme.colors.border,
              color: theme.colors.text,
              fontSize: theme.text.body,
              borderRadius: theme.radius.control
            }
          ]}
        />
        <Pressable
          onPress={() => {
            void submitTicket()
          }}
          disabled={busy !== null}
          accessibilityRole="button"
          style={[
            styles.secondary,
            { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: busy === null ? 1 : 0.6 }
          ]}
        >
          {busy === 'ticket' ? (
            <ActivityIndicator color={theme.colors.muted} />
          ) : (
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>Sign in with the link</Text>
          )}
        </Pressable>

        {busy !== null || password !== '' ? <Pressable accessibilityRole="button" onPress={() => {
          cancelSignIn()
          screenAttempt.current += 1
          setBusy(null)
          setPassword('')
          setToken('')
          setTicketLink('')
          setError('Sign-in cancelled. Check the server address again before opening a browser callback.')
        }}><Text style={{ color: theme.colors.accent }}>Cancel sign-in</Text></Pressable> : null}

        {error !== null ? (
          <View style={[styles.errorBox, { borderColor: theme.colors.danger, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>{error}</Text>
          </View>
        ) : null}

        <Text style={[styles.footnote, { color: theme.colors.muted, fontSize: theme.text.meta }]}>
          Credentials are never written to this device. A saved server carries an address only, never a token. Public servers must be https.
        </Text>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 10 },
  brand: { fontWeight: '700', letterSpacing: 1 },
  subtitle: { marginBottom: 16, lineHeight: 21 },
  savedBlock: { gap: 8, marginBottom: 8 },
  savedRow: { flexDirection: 'row', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 10, gap: 12 },
  savedFill: { flex: 1 },
  label: { letterSpacing: 0.8, fontWeight: '600', marginTop: 8 },
  input: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 12 },
  multiline: { minHeight: 72, textAlignVertical: 'top' },
  primary: { paddingVertical: 14, alignItems: 'center', marginTop: 4 },
  secondary: { paddingVertical: 13, alignItems: 'center', borderWidth: StyleSheet.hairlineWidth },
  warning: { lineHeight: 17 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 18 },
  errorBox: { borderWidth: StyleSheet.hairlineWidth, padding: 12, marginTop: 4 },
  footnote: { marginTop: 20, lineHeight: 17 }
})
