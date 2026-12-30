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

    private var statusText: String {
        if state.pending > 0 { return "Waiting for approval · 等待审批" }
        if state.active > 0 { return "Running · 运行中" }
        return "Idle · 空闲"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 2 : 6) {
            Text("LOOM")
                .font(compact ? .caption2 : .headline)
            if hidesCounts {
                Text("Expired — open LOOM and refresh. · 需刷新，请打开 LOOM 刷新。")
                    .font(compact ? .caption2 : .subheadline)
                    .fontWeight(compact ? .regular : .semibold)
                    .foregroundStyle(.secondary)
            } else {
                Text(statusText)
                    .font(compact ? .caption2 : .subheadline)
                    .fontWeight(.semibold)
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
                ? "LOOM counts expired. Open LOOM and refresh. · 计数已过期，请打开 LOOM 刷新。"
                : "LOOM: \(statusText), \(state.active) active, \(state.pending) pending approvals."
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
                    .widgetURL(LoomWidgetLink.open)
                }
            } compactLeading: {
                Text("LOOM")
                    .font(.caption2)
            } compactTrailing: {
                if context.isStale || Date() >= context.state.expiresAt {
                    Text("Refresh")
                        .font(.caption2)
                        .accessibilityLabel("LOOM needs refresh. Open LOOM to refresh. · 需刷新，请打开 LOOM 刷新。")
                } else {
                    Text("\(context.state.active)/\(context.state.pending)")
                        .font(.caption2)
                        .accessibilityLabel("\(context.state.active) active, \(context.state.pending) pending")
                }
            } minimal: {
                if context.isStale || Date() >= context.state.expiresAt {
                    Text("Refresh")
                        .font(.caption2)
                        .accessibilityLabel("LOOM needs refresh. Open LOOM to refresh. · 需刷新，请打开 LOOM 刷新。")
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
