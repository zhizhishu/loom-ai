// LOOM widget extension: a static home card and an iOS 17+ thread card.
//
// Adapted for LOOM from rakazo@c9baf18b `apps/mobile/ios-widgets/` (MIT; provenance and the
// divergences are recorded in `../THIRD_PARTY_NOTICES.md` §4). Rakazo's widgets drew live
// work and recording state out of a shared module. LOOM's static widgets have no shared
// container, no Host subscription and no Host data at all: the home card opens
// `loom://`, and the configurable thread card opens an existing `loom://thread/<id>`
// route whose id the user typed into the widget settings. Both timelines use `.never`
// because nothing here can observe a change worth redrawing for. The optional Live
// Activity card lives in LoomLiveCard.swift behind the LOOM_LIVE_ACTIVITY condition.
//
// This file reaches a build only when `LOOM_APP_INTENTS=1` makes
// `plugins/with-app-intents.js` copy it into the `LoomWidgets` extension target (extension
// deployment target 16.1, so iOS 16 APIs need no availability check and the iOS 17 widget
// is availability-gated). Nothing in this repository compiles or runs it.

import AppIntents
import Foundation
import SwiftUI
import WidgetKit

/// The scheme `apps/mobile/app.config.ts` publishes. One constant, so a tap cannot open
/// anything the app does not handle.
enum LoomWidgetLink {
    static let scheme = "loom://"
    static let open = URL(string: "loom://")

    /// Builds the only non-home route this widget may open: `loom://thread/<id>`.
    /// The rules mirror `src/loom/deep-link.mjs`; nothing is decoded or repaired.
    static func thread(_ rawId: String?) -> URL? {
        guard let id = LoomThreadId.valid(rawId) else { return nil }
        return URL(string: scheme + "thread/" + id)
    }
}

/// The closed thread-id grammar of `src/loom/deep-link.mjs`: one ASCII alphanumeric,
/// then up to 127 ASCII alphanumerics, dots, underscores or hyphens.
enum LoomThreadId {
    static let maxLength = 128

    static func valid(_ raw: String?) -> String? {
        guard let id = raw else { return nil }
        let scalars = Array(id.unicodeScalars)
        guard !scalars.isEmpty, scalars.count <= maxLength else { return nil }
        guard isAlphanumeric(scalars[0]) else { return nil }
        for scalar in scalars.dropFirst() {
            if isAlphanumeric(scalar) { continue }
            let value = scalar.value
            if value != 46 && value != 95 && value != 45 { return nil }
        }
        return id
    }

    private static func isAlphanumeric(_ scalar: UnicodeScalar) -> Bool {
        switch scalar.value {
        case 48...57, 65...90, 97...122: return true
        default: return false
        }
    }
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

/// iOS 17+ configurable card. The user supplies one thread id in the widget settings;
/// the card stores nothing, shows no Host value, and falls back to the home link when the
/// id is empty or outside the closed grammar.
@available(iOS 17.0, *)
struct LoomThreadWidgetIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource { "Open a LOOM thread" }

    static var description: IntentDescription? {
        IntentDescription("Opens one LOOM thread by its ID. Shows no Host data.")
    }

    @Parameter(title: "Thread ID")
    var threadId: String?

    init() {}

    init(threadId: String?) {
        self.threadId = threadId
    }
}

@available(iOS 17.0, *)
struct LoomThreadEntry: TimelineEntry {
    let date: Date
    let url: URL?
    let isThread: Bool

    init(date: Date, threadId: String?) {
        self.date = date
        let threadURL = LoomWidgetLink.thread(threadId)
        self.url = threadURL ?? LoomWidgetLink.open
        self.isThread = threadURL != nil
    }
}

@available(iOS 17.0, *)
struct LoomThreadProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> LoomThreadEntry {
        LoomThreadEntry(date: Date(), threadId: nil)
    }

    func snapshot(for configuration: LoomThreadWidgetIntent, in context: Context) async -> LoomThreadEntry {
        LoomThreadEntry(date: Date(), threadId: configuration.threadId)
    }

    func timeline(for configuration: LoomThreadWidgetIntent, in context: Context) async -> Timeline<LoomThreadEntry> {
        let entry = LoomThreadEntry(date: Date(), threadId: configuration.threadId)
        return Timeline(entries: [entry], policy: .never)
    }
}

@available(iOS 17.0, *)
struct LoomThreadWidgetView: View {
    var entry: LoomThreadEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("LOOM")
                .font(.headline)
            if entry.isThread {
                Text("Open this thread in LOOM.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Text("Set a thread ID in the widget settings.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .modifier(LoomWidgetBackdrop())
        .widgetURL(entry.url)
    }
}

@available(iOS 17.0, *)
struct LoomThreadWidget: Widget {
    let kind = "LoomThreadWidget"

    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: kind, intent: LoomThreadWidgetIntent.self, provider: LoomThreadProvider()) { entry in
            LoomThreadWidgetView(entry: entry)
        }
        .configurationDisplayName("LOOM Thread")
        .description("Opens one LOOM thread by its ID. Shows no Host data.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

@main
struct LoomWidgetsBundle: WidgetBundle {
    var body: some Widget {
        LoomWidget()
        if #available(iOS 17.0, *) {
            LoomThreadWidget()
        }
        #if LOOM_LIVE_ACTIVITY
        if #available(iOS 16.2, *) {
            LoomLiveCard()
        }
        #endif
    }
}
