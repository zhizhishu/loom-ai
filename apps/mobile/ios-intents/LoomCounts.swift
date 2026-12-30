// LOOM optional Live Activity attributes, shared by the app and widget targets.
//
// Compiled into the app target and (under LOOM_LIVE_ACTIVITY) the LoomWidgets extension
// only when both gates are on. The state carries the two verified counts and the local
// verification/expiry timestamps, and nothing else: no thread id, title, message, prompt,
// token or server-supplied text can cross into the lock screen.

import ActivityKit
import Foundation

@available(iOS 16.2, *)
struct LoomCounts: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// Threads with verified active work at the last verification.
        let active: Int
        /// Threads with verified pending approvals at the last verification.
        let pending: Int
        /// Local time at which the app verified these counts.
        let verifiedAt: Date
        /// Local time after which these counts must be presented as expired.
        let expiresAt: Date
    }
}
