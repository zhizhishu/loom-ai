// LOOM widget extension: one static card that opens the app.
//
// Adapted for LOOM from rakazo@c9baf18b `apps/mobile/ios-widgets/` (MIT; provenance and the
// divergences are recorded in `../THIRD_PARTY_NOTICES.md` §4). Rakazo's widgets drew live
// work and recording state out of a shared module. LOOM has no shared container, no Host
// subscription and no Live Activity, so this widget draws no Host data at all: it says what
// it is, and tapping it opens `loom://`. The timeline policy is `.never` because nothing
// here can observe a change worth redrawing for.
//
// This file reaches a build only when `LOOM_APP_INTENTS=1` makes
// `plugins/with-app-intents.js` copy it into the `LoomWidgets` extension target (extension
// deployment target 16.1, so iOS 16 APIs need no availability check). Nothing in this
// repository compiles or runs it.

import SwiftUI
import WidgetKit

/// The scheme `apps/mobile/app.config.ts` publishes. One constant, so a tap cannot open
/// anything the app does not handle.
enum LoomWidgetLink {
    static let open = URL(string: "loom://")
}

/// The widget's only state. It carries a date because `TimelineEntry` requires one, and
/// nothing else, because this widget has no data to show.
struct LoomWidgetEntry: TimelineEntry {
    let date: Date
}

struct LoomWidgetProvider: TimelineProvider {
    func placeholder(in context: Context) -> LoomWidgetEntry {
        LoomWidgetEntry(date: Date())
    }

    func getSnapshot(in context: Context, completion: @escaping (LoomWidgetEntry) -> Void) {
        completion(LoomWidgetEntry(date: Date()))
    }

    func getTimeline(
        in context: Context,
        completion: @escaping (Timeline<LoomWidgetEntry>) -> Void
    ) {
        // `.never`: there is no source of change, and a reload would redraw the same card.
        completion(Timeline(entries: [LoomWidgetEntry(date: Date())], policy: .never))
    }
}

/// Keeps the card legible on iOS 17 and later, where a widget without a container
/// background is replaced by a system placeholder. On iOS 16 the content stands alone.
private struct LoomWidgetBackdrop: ViewModifier {
    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 17.0, *) {
            content.containerBackground(.fill.tertiary, for: .widget)
        } else {
            content
        }
    }
}

struct LoomWidgetView: View {
    var entry: LoomWidgetEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("LOOM")
                .font(.headline)
            Text("Open LOOM to read your threads.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .modifier(LoomWidgetBackdrop())
        .widgetURL(LoomWidgetLink.open)
    }
}

struct LoomWidget: Widget {
    let kind = "LoomWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: LoomWidgetProvider()) { entry in
            LoomWidgetView(entry: entry)
        }
        .configurationDisplayName("LOOM")
        .description("Opens LOOM. Shows no Host data.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

@main
struct LoomWidgetsBundle: WidgetBundle {
    var body: some Widget {
        LoomWidget()
    }
}
