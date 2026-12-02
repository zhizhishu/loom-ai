import { Redirect, Stack, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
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
      <Stack.Screen name="thread/[id]" />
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
