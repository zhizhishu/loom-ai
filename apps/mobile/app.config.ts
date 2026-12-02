import type { ConfigContext, ExpoConfig } from 'expo/config'

/**
 * Static facts live in `app.json`; this file only adds what needs code.
 *
 * Transport security: arbitrary cleartext is explicitly OFF
 * (`NSAllowsArbitraryLoads: false`), and there is no cleartext allowance for
 * public hosts. The only other key is the narrow local-network exception the
 * Rakazo native lane ships (`NSAllowsLocalNetworking`), kept only because
 * `src/loom/endpoint.mjs` admits plain http for loopback alone
 * (127.0.0.0/8, localhost, ::1) so a developer can point the simulator at a Host
 * on the same machine. Every other origin must be https, and credentials are
 * never sent anywhere else.
 *
 * iOS config plugin: `./plugins/with-app-intents` is registered below. By default it
 * only guarantees the `loom` URL scheme and refuses to build a config whose ATS
 * allows arbitrary loads; it never writes `NSAppTransportSecurity`. The App Intents
 * and widget-extension project wiring stays off until `ios-intents/` and
 * `ios-widgets/` exist and `LOOM_APP_INTENTS=1` is set, so this app has no working
 * Siri/Shortcuts intent today.
 */

const APP_INTENTS_PLUGIN = './plugins/with-app-intents'

/** A plugin entry may carry options; only the name is compared here. */
const pluginName = (entry: unknown): string => {
  if (Array.isArray(entry)) return String(entry[0])
  return typeof entry === 'string' ? entry : ''
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const plugins: NonNullable<ExpoConfig['plugins']> = [...(config.plugins ?? [])]
  if (!plugins.some((entry: unknown) => pluginName(entry) === APP_INTENTS_PLUGIN)) {
    plugins.push(APP_INTENTS_PLUGIN)
  }

  return {
    ...config,
    name: config.name ?? 'LOOM',
    slug: config.slug ?? 'loom',
    scheme: 'loom',
    icon: config.icon ?? './assets/icon.png',
    plugins,
    ios: {
      ...config.ios,
      bundleIdentifier: config.ios?.bundleIdentifier ?? 'com.loom.mobile',
      infoPlist: {
        ...config.ios?.infoPlist,
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: false,
          NSAllowsLocalNetworking: true
        }
      }
    },
    android: {
      ...config.android,
      package: config.android?.package ?? 'com.loom.mobile'
    }
  }
}
