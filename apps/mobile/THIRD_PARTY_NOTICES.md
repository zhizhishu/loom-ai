# Loom Mobile Third-Party Notices

This file covers `apps/mobile/` only. Repository-wide notices live in the root
`THIRD_PARTY_NOTICES.md`; nothing here replaces them.

## 1. Rakazo mobile API layer (adapted)

Parts of `apps/mobile/src/loom/` are adapted from the Rakazo mobile API layer:

- Upstream: `rakazo`, repository `_artifacts/reference-repos/rakazo`, commit
  `c9baf18b122e77267a5b970ab318935c54ef50ad` (2026-12-01).
- Upstream paths: `apps/mobile/lib/api/endpoint.ts`, `apps/mobile/lib/api/saved-servers.ts`.
- License: MIT, Copyright (c) 2026 Rakazo contributors. The upstream license text
  is retained verbatim at `apps/mobile/THIRD_PARTY_LICENSES/rakazo/LICENSE`, and
  the upstream notice file at `apps/mobile/THIRD_PARTY_LICENSES/rakazo/NOTICE`.
  Both files are unmodified; this document does not replace them.

| Local file | Upstream source | Nature of use |
| --- | --- | --- |
| `src/loom/endpoint.mjs` | `endpoint.ts` | Adapted: `normalizeApiBase`, `displayApiHost`, `displaySavedServer`, `apiBaseWarning` logic, plus the origin-only canonicalization idea. |
| `src/loom/saved-servers.mjs` | `saved-servers.ts` | Adapted: the serialization and write-ordering discipline (unread list is not an empty list, serialized writes, list changes only when the write lands, damaged entries dropped, bounded list, most-recent-first de-duplication). |

Both files were rewritten as dependency-free ES modules; no upstream code is
vendored, and no upstream dependency is pulled in (the reference imported
`@rakazo/contracts`, `@lingui/core` and `expo-secure-store`; this port imports
nothing outside these modules and reaches SecureStore only through an injected
object).

### Deliberate divergences from the adapted sources

1. **Plaintext is loopback-only.** Upstream admitted plaintext HTTP for any
   private-network host. This port admits it only for `127.0.0.0/8`, `localhost`
   and `::1`, and warns on the loopback case. A phone that roams onto another
   network must not carry a Session over plaintext because an address once looked
   private.
2. **A non-origin URL is refused, not truncated.** Upstream silently reduced
   `https://host/api`, `…?x=1` and `…user:pass@host` to an origin. Here the returned
   string is a trust anchor that stored servers are compared against, so a rewrite
   would be a silent re-target. Such inputs are rejected instead.
3. **No custom HTTP headers and no credentials in the saved-server document.**
   Upstream stored per-server headers. Host Web v5 authenticates with a Bearer
   Session, so this store holds only `{ apiBase, label }` under a versioned
   envelope. A synced or backed-up copy carries no access material.
4. **Different storage key and envelope.** `loom.saved_servers` (versioned
   envelope) instead of `rakazo.saved_servers` (bare array); the bare array is
   still read for forward migration but never written.
5. **No "default server" exclusion and no Lingui macros.** A phone bound to one
   Host has no default entry to hide, and translation belongs to the UI layer.

## 2. First-party protocol sources (same repository, not third-party)

The transport itself is a port of this repository's own Host Web v5 authority,
which is first-party code under the root `LICENSE`:

- `apps/web/src/client.ts` — `HOST_WEB_PROTOCOL_VERSION`, `#login`, `#authorized`,
  `#rpc`, `#acceptSession`, `#forgetDevice`, `readCursor`, `InvalidationDecoder`,
  `subscribe`.
- `apps/web/src/login-ticket.ts` — `takeLoginTicket` (fragment-only, single value,
  64 lowercase hex).
- `apps/desktop/src/shared/command-id.ts` — UUID v4 command id shape.
- `apps/desktop/src/renderer/src/loom-native/service.ts` —
  `threadMessageSendParams` (send payload) and its `deliveryMode`/`steerTargets`
  request fields.
- `apps/desktop/src/renderer/src/loom-native/room-service.ts` —
  `roomPermissionParams` (approval payload).

`src/loom/login-ticket.mjs`, `src/loom/sse.mjs` and `src/loom/client.mjs` have no
Rakazo ancestor; they derive from the first-party sources above. `sse.mjs`
additionally bounds frames at 64 KiB, the same bound the web decoder applies.

## 3. Transport and UI dependencies

The transport modules in `src/loom/` are plain ES modules with no package dependencies. Their Node contract tests use `node:test` and an owned loopback HTTP server. The native UI is a separate Expo/React Native application; its dependencies are declared in the mobile `package.json`.

The secure-random seam is the one place a Web-standard global is supplied by a native package: `src/ui/ensure-crypto.mjs` writes `crypto.getRandomValues` and `crypto.randomUUID` onto the runtime only when Hermes lacks them, taking both functions from `expo-crypto 58.0.9` (MIT, The Expo Authors, <https://github.com/expo/expo>), declared in that `package.json`. No upstream source is vendored or modified; the package's own license text ships inside it, and the repository-wide npm dependency records are the root notices (section 6).

## 4. Rakazo iOS config plugins and native inputs (adapted)

`apps/mobile/plugins/pbx-group.js`, `apps/mobile/plugins/with-app-intents.js`,
`apps/mobile/ios-intents/LoomIntents.swift` and `apps/mobile/ios-widgets/` are adapted
from the same upstream repository and commit as section 1:

- Upstream: `rakazo`, repository `_artifacts/reference-repos/rakazo`, commit
  `c9baf18b122e77267a5b970ab318935c54ef50ad` (2026-12-01).
- Upstream paths: `apps/mobile/plugins/pbx-group.js`, `apps/mobile/plugins/with-app-intents.js`,
  `apps/mobile/ios-intents/`, `apps/mobile/ios-widgets/`.
- License: MIT, Copyright (c) 2026 Rakazo contributors. The upstream license text and
  notice are retained verbatim at `apps/mobile/THIRD_PARTY_LICENSES/rakazo/LICENSE`
  and `apps/mobile/THIRD_PARTY_LICENSES/rakazo/NOTICE`; they are unmodified and this
  document does not replace them.

| Local file | Upstream source | Nature of use |
| --- | --- | --- |
| `plugins/pbx-group.js` | `pbx-group.js` | Adapted: `giveGroupOwnFiles` and `addPbxGroupWithOwnFiles`, the rule that one pbxproj file reference may belong to only one group, extended with no-ops for a missing group and for children that are groups or have no reference. |
| `plugins/with-app-intents.js` | `with-app-intents.js` | Adapted: the Info.plist mod shape, the widget-extension target creation, the per-target build settings, and the sourcing of app-intent Swift files into the app target. |
| `ios-intents/LoomIntents.swift` | `ios-intents/*.swift` | Adapted: an `AppIntent` plus an `AppShortcutsProvider`, reduced to one action that opens the app through the published scheme. |
| `ios-widgets/LoomWidgets.swift` | `ios-widgets/*.swift` | Adapted: the `WidgetBundle` + `Widget` + `TimelineProvider` skeleton, with a static card and a `.never` policy instead of the reference's live cards. |
| `ios-widgets/Info.plist` | `ios-widgets/Info.plist` | Adapted: the `com.apple.widgetkit-extension` extension point and the build-setting substitutions the target needs. |
| `ios-widgets/Assets.xcassets/Contents.json` | `ios-widgets/Assets.xcassets/` | New: an empty catalogue. The reference shipped a rendered widget background; this port draws none. |
| `plugins/plugins.test.mjs` | `with-app-intents.test.js`, `pbx-group.js` (no test upstream) | New, dependency-free: exercises the ported pure helpers and a full opt-in wiring run against stub projects, and asserts the properties of the native inputs. Nothing upstream is executed. |

Both plugins are plain CommonJS with no package dependency beyond `expo/config-plugins`,
which is required inside function bodies so the test can load the modules with nothing
installed. The mobile `package.json` gains no dependency from this port.

### Deliberate divergences from the adapted sources

1. **The native inputs exist; compiling them is still opt-in.** The reference always
   copied Swift out of `ios-intents/`, `ios-widgets/` and a notifications module. The two
   files here are the ones this app actually needs, and they are wired only with
   `LOOM_APP_INTENTS=1`; with the gate on, a missing input raises
   `LoomAppIntentsIncomplete` naming every absent path instead of producing a project that
   points at files nobody wrote.
2. **No audio background mode and no Live Activity.** The `NSSupportsLiveActivities` and
   `UIBackgroundModes: audio` keys the reference wrote for its record-message feature are
   not written here, no activity attributes are compiled, and no recording code exists. A
   Swift parser is not part of any check in this repository, so these files are asserted by
   text only: nothing here claims they compile, link or register a Shortcut.
3. **The widget shows no Host data.** The reference's widgets drew live work state out of a
   shared module. This port has no App Group container, no Host subscription inside the
   extension and no writer in the app, so the widget's timeline entry carries a date and
   nothing else, its policy is `.never`, and its only action is opening `loom://`. A real
   widget needs a shared container, an app-side writer and a `NSSupportsLiveActivities`
   decision — all deliberately absent.
4. **No default server is compiled into the binary.** The reference wrote
   `RakazoDefaultApiBase` (defaulting to `http://127.0.0.1:3100`) into Info.plist. A
   build-time URL would become a trust anchor, so this port writes no such key; the
   endpoint stays a runtime choice (`src/loom/endpoint.mjs`).
5. **Transport security is never relaxed.** The plugin writes no
   `NSAppTransportSecurity` key and throws if it finds
   `NSAllowsArbitraryLoads: true`; the widget's Info.plist carries no transport policy at
   all; `app.config.ts` keeps the restricted policy and a test asserts all three.
6. **The URL scheme is the only default path.** With the gate off, the plugin adds the
   `loom` URL type (once) and nothing else; the reference's copy-and-target work is
   opt-in. The intents and the widget open `loom://` and nothing else, which a test checks
   against the scheme `app.config.ts` publishes.
7. **The extension's deployment target and identity are LOOM's.** `16.1` (App Intents
   need 16, Live Activities 16.1) instead of the reference's `18.0`, and
   `com.loom.mobile.widgets` behind the target name `LoomWidgets`.
