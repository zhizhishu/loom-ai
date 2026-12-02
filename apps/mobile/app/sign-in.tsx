import { useEffect, useState } from 'react'
import {
  ActivityIndicator,
  KeyboardAvoidingView,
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
import { useLoomSession } from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

/**
 * Sign-in screen.
 *
 * Two ways in, exactly as the transport offers them: the owner token typed here
 * (`login`) or the one-time ticket carried by the Host's QR link (`loginTicket`).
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
  const [busy, setBusy] = useState<'token' | 'ticket' | null>(null)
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

  async function submitToken() {
    if (busy !== null) return
    const credential = token.trim()
    if (credential === '') {
      setError('Enter the login token shown by the Host.')
      return
    }
    setBusy('token')
    setError(null)
    const failure = await session.signInWithToken(originInput, credential)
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
    setBusy('ticket')
    setError(null)
    const failure = await session.signInWithTicket(originInput, link)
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
      >
        <Text style={[styles.brand, { color: theme.colors.text, fontSize: theme.text.display }]}>LOOM</Text>
        <Text style={[styles.subtitle, { color: theme.colors.muted, fontSize: theme.text.body }]}>
          Sign in to your own Host. Nothing here is a hosted account.
        </Text>

        {session.savedServers.length > 0 ? (
          <View style={styles.savedBlock}>
            <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>SAVED SERVERS</Text>
            {session.savedServers.map(entry => (
              <View key={entry.apiBase} style={[styles.savedRow, { borderColor: theme.colors.border }]}>
                <Pressable
                  style={styles.savedFill}
                  onPress={() => setOriginInput(entry.apiBase)}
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
          value={originInput}
          onChangeText={setOriginInput}
          placeholder="https://host.example:8443"
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          inputMode="url"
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

        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>LOGIN TOKEN</Text>
        <TextInput
          value={token}
          onChangeText={setToken}
          placeholder="Token shown by the Host"
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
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

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <Text style={[styles.label, { color: theme.colors.muted, fontSize: theme.text.meta }]}>LOGIN LINK</Text>
        <TextInput
          value={ticketLink}
          onChangeText={setTicketLink}
          placeholder="Paste the link from the Host's QR code"
          placeholderTextColor={theme.colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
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
