// LOOM App Intents: open the app through the scheme `apps/mobile/app.config.ts` publishes.
//
// Adapted for LOOM from rakazo@c9baf18b `apps/mobile/ios-intents/` (MIT; provenance and the
// divergences are recorded in `../THIRD_PARTY_NOTICES.md` §4). Rakazo's intents served a
// message recorder; LOOM's intent does one thing and touches nothing else: it opens the
// app, and the app's existing `loom://` routing decides where the user lands. No Host call,
// no message, no capture.
//
// This file reaches a build only when `LOOM_APP_INTENTS=1` makes
// `plugins/with-app-intents.js` copy it into the app target. Nothing in this repository
// compiles or runs it, so it makes no claim about App Intents registration succeeding.

import AppIntents
import UIKit

/// The scheme `apps/mobile/app.config.ts` publishes. One constant, so the intent cannot
/// drift from the URL type the config plugin writes into Info.plist.
enum LoomDeepLink {
    static let open = URL(string: "loom://")
}

/// Opens LOOM. Shortcuts and Siri get exactly this action, with no parameter to fill in.
@available(iOS 16.0, *)
struct OpenLoomIntent: AppIntent {
    static var title: LocalizedStringResource { "Open LOOM" }

    static var description: IntentDescription? {
        IntentDescription("Opens LOOM. Sends nothing to a Host and records nothing.")
    }

    /// The app must be frontmost for its own scheme to reach it.
    static var openAppWhenRun: Bool { true }

    func perform() async throws -> some IntentResult {
        if let url = LoomDeepLink.open {
            // `open(_:options:completionHandler:)` is the form that exists at this
            // deployment target; the call itself only needs to be started from the main actor.
            await MainActor.run {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }
        return .result()
    }
}

/// Publishes the intent as a Siri phrase and a Shortcuts action once it is compiled into
/// the app. The phrases must interpolate `\(.applicationName)`; Siri rejects a provider
/// whose phrases do not name the app.
@available(iOS 16.0, *)
struct LoomAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenLoomIntent(),
            phrases: [
                "Open \(.applicationName)",
                "Show \(.applicationName)"
            ],
            shortTitle: LocalizedStringResource("Open LOOM"),
            systemImageName: "bubble.left.and.bubble.right"
        )
    }
}
