// Secure random first: `newCommandId()` in src/loom/client.mjs needs it before any
// screen can mint a command id. Nothing else uses this import.
import '../src/ui/install-secure-crypto'
import { Redirect, Stack, usePathname, useRouter, useSegments } from 'expo-router'
import { useEffect, useRef } from 'react'
import { isAuthCallbackLink, parseLoomDeepLink } from '../src/loom/deep-link.mjs'
import { StatusBar } from 'expo-status-bar'
import { ActivityIndicator, Linking, StyleSheet, Text, View } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { LoomSessionProvider, useLoomSession } from '../src/ui/session-context'
import { useLoomTheme } from '../src/ui/theme'

/**
 * One native stack, two states: signed out only ever shows `sign-in`, signed in
 * never does. The gate is declarative (`<Redirect>`) so a deep link into
 * `/thread/<id>` while signed out lands on sign-in instead of a half-empty screen.
 */
function Gate() {
  const session = useLoomSession()
  const segments = useSegments()
  const theme = useLoomTheme()
  const onSignIn = segments[0] === 'sign-in'
  const router = useRouter()
  const pathname = usePathname()
  const location = useRef(pathname)
  location.current = pathname
  const consumedInitial = useRef(false)
  useEffect(() => {
    if (session.status === 'booting') return
    let active = true
    const visit = (url: string) => {
      if (!active) return
      // Consume credentials out-of-band. Never pass the raw URL to the router.
      if (isAuthCallbackLink(url)) {
        if (session.status === 'signed-out') void session.handleAuthCallback(url)
        return
      }
      const route = parseLoomDeepLink(url)
      if (route.kind === 'invalid' && !/^loom:\/\//i.test(url)) return
      const target = session.status !== 'signed-in' ? '/sign-in'
        : route.kind === 'thread' ? `/thread/${route.threadId}` as const : '/'
      if (location.current !== target) {
        location.current = target
        if (session.status === 'signed-in' && route.kind === 'thread' && route.threadId) {
          router.replace({ pathname: '/thread/[id]', params: { id: route.threadId } })
        } else router.replace(target === '/sign-in' ? '/sign-in' : '/')
      }
    }
    const sub = Linking.addEventListener('url', ({ url }) => { consumedInitial.current = true; visit(url) })
    if (!consumedInitial.current) void Linking.getInitialURL().then(url => {
      if (!active || consumedInitial.current) return
      consumedInitial.current = true
      if (url) visit(url)
    }).catch(() => {})
    return () => { active = false; sub.remove() }
  }, [router, session.status, session.handleAuthCallback])

  if (session.status === 'booting') {
    return (
      <View style={[styles.boot, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator color={theme.colors.muted} />
        <Text style={[styles.bootText, { color: theme.colors.muted, fontSize: theme.text.meta }]}>Restoring this device…</Text>
      </View>
    )
  }
  if (session.status === 'signed-out' && !onSignIn) return <Redirect href="/sign-in" />
  if (session.status === 'signed-in' && onSignIn) return <Redirect href="/" />

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: theme.colors.background }
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="sign-in" />
      <Stack.Screen name="settings" />
      <Stack.Screen name="computer" />
      <Stack.Screen name="thread/[id]" />
      <Stack.Screen name="+not-found" />
    </Stack>
  )
}

export default function RootLayout() {
  const theme = useLoomTheme()
  return (
    <SafeAreaProvider>
      <LoomSessionProvider>
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
        <Gate />
      </LoomSessionProvider>
    </SafeAreaProvider>
  )
}

const styles = StyleSheet.create({
  boot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12
  },
  bootText: {
    letterSpacing: 0.2
  }
})
