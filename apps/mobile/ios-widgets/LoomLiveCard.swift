// LOOM optional Live Activity card (iOS 16.2+).
//
// Layout reference only: reviewed rokbot@018a2183
// `ios/WidgetExtension/RokBotLiveActivityWidget.swift` (MIT; see
// ../THIRD_PARTY_NOTICES.md §4) for ActivityKit's ActivityConfiguration / DynamicIsland
// structure. This is an independent LOOM rewrite: only the two verified counts and
// local verification/expiry times exist in LoomCounts.ContentState; none of RokBot's
// attributes, intents, deep links, avatars, colours or action code is used. Whenever
// ActivityKit marks the context stale or the local expiry has passed, the Lock Screen,
// expanded, compact and minimal surfaces all show a neutral refresh hint and no counts.
// Tap opens only the app's own `loom://` URL.

#if LOOM_LIVE_ACTIVITY
import ActivityKit
import SwiftUI
import WidgetKit

/// Lock-screen and Dynamic Island body: counts plus "updated", or a neutral stale hint.
@available(iOS 16.2, *)
struct LoomLiveCountsView: View {
    let state: LoomCounts.ContentState
    var compact: Bool = false
    var stale: Bool = false

    private var hidesCounts: Bool {
        stale || Date() >= state.expiresAt
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 2 : 6) {
            Text("LOOM")
                .font(compact ? .caption2 : .headline)
            if hidesCounts {
                Text("Expired — open LOOM and refresh.")
                    .font(compact ? .caption2 : .subheadline)
                    .fontWeight(compact ? .regular : .semibold)
                    .foregroundStyle(.secondary)
            } else {
                Text("Active \(state.active) · Pending \(state.pending)")
                    .font(compact ? .caption : .subheadline)
                    .fontWeight(.semibold)
                Text("Updated \(state.verifiedAt, style: .time)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            hidesCounts
                ? "LOOM counts expired. Open LOOM and refresh."
                : "LOOM: \(state.active) active, \(state.pending) pending approvals."
        )
    }
}

@available(iOS 16.2, *)
struct LoomLiveCard: Widget {
    let kind = "LoomLiveCard"

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: LoomCounts.self) { context in
            LoomLiveCountsView(state: context.state, stale: context.isStale)
                .padding(12)
                .widgetURL(LoomWidgetLink.open)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) {
                    LoomLiveCountsView(
                        state: context.state,
                        compact: true,
                        stale: context.isStale
                    )
                    .padding(4)
                }
            } compactLeading: {
                Text("LOOM")
                    .font(.caption2)
            } compactTrailing: {
                if context.isStale || Date() >= context.state.expiresAt {
                    Text("Refresh")
                        .font(.caption2)
                        .accessibilityLabel("LOOM counts expired. Open LOOM and refresh.")
                } else {
                    Text("\(context.state.active)/\(context.state.pending)")
                        .font(.caption2)
                        .accessibilityLabel("\(context.state.active) active, \(context.state.pending) pending")
                }
            } minimal: {
                if context.isStale || Date() >= context.state.expiresAt {
                    Text("Refresh")
                        .font(.caption2)
                        .accessibilityLabel("LOOM counts expired. Open LOOM and refresh.")
                } else {
                    Text("\(context.state.active)")
                        .font(.caption2)
                        .accessibilityLabel("\(context.state.active) active")
                }
            }
        }
    }
}
#endif
