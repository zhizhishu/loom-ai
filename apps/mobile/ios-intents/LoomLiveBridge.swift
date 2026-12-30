// LOOM optional Live Activity native bridge (iOS 16.2+, app target only).
//
// Original LOOM implementation; no third-party source was copied. Only two verified
// counts and local verification timestamps cross into ActivityKit: no thread id,
// title, message, prompt, token or server text; no shared app group, no push, no
// background mode and no stored preference. Every ActivityKit operation runs through
// one serial queue, so a start retired by stop can never land afterwards.
//
// Exported to React Native as `NativeModules.LoomLive` by `LoomLiveBridge.m`:
//   start(active, pending, verifiedAt)  -> true when the system created the activity
//   update(active, pending, verifiedAt) -> false when no activity exists (never creates)
//   stop()                              -> ends every LOOM activity immediately

import ActivityKit
import Foundation
import React

private enum LoomLiveFailure: Error, Sendable {
    case unavailable
    case disabled
    case input
    case rejected
}

/// Actor-isolated serial chain: each operation awaits the previous result before it
/// runs, so start -> update -> stop order holds without any blocking lock in a Task.
private actor LoomLiveSerial {
    private var tail: Task<Void, Never>?

    func run<T: Sendable>(_ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        let previous = tail
        let task = Task { () -> T in
            _ = await previous?.result
            return try await operation()
        }
        tail = Task { _ = await task.result }
        return try await task.value
    }
}

private struct LoomVerifiedState: Sendable {
    let active: Int
    let pending: Int
    let verifiedAt: Date
    let expiresAt: Date
}

/// Pure ActivityKit calls, invoked only from the serial actor chain.
private enum LoomLiveActivities {
    /// Local staleness window: counts older than this are never shown as current.
    static let staleInterval: TimeInterval = 60
    /// Upper bound for the two counts; anything larger is not a verified count.
    static let maxCount = 1_000_000

    static func verified(_ active: Double, _ pending: Double, _ verifiedAtMs: Double) -> LoomVerifiedState? {
        guard active.isFinite, pending.isFinite, verifiedAtMs.isFinite else { return nil }
        guard active >= 0, pending >= 0, active <= Double(maxCount), pending <= Double(maxCount) else {
            return nil
        }
        guard active.rounded() == active, pending.rounded() == pending else { return nil }
        guard verifiedAtMs > 0, verifiedAtMs.rounded() == verifiedAtMs else { return nil }
        let verifiedAt = Date(timeIntervalSince1970: verifiedAtMs / 1000)
        let now = Date()
        // Accept only a fresh local verification: not in the future, not already stale.
        guard verifiedAt <= now, verifiedAt > now.addingTimeInterval(-staleInterval) else { return nil }
        return LoomVerifiedState(
            active: Int(active),
            pending: Int(pending),
            verifiedAt: verifiedAt,
            expiresAt: verifiedAt.addingTimeInterval(staleInterval)
        )
    }

    @available(iOS 16.2, *)
    static func content(_ input: LoomVerifiedState) -> ActivityContent<LoomCounts.ContentState> {
        ActivityContent(
            state: LoomCounts.ContentState(
                active: input.active,
                pending: input.pending,
                verifiedAt: input.verifiedAt,
                expiresAt: input.expiresAt
            ),
            staleDate: input.expiresAt
        )
    }

    static func endAll() async {
        guard #available(iOS 16.2, *) else { return }
        for activity in Activity<LoomCounts>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    static func start(_ input: LoomVerifiedState) async throws -> Bool {
        guard #available(iOS 16.2, *) else { throw LoomLiveFailure.unavailable }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { throw LoomLiveFailure.disabled }
        // A serial queue wait must not create a card whose counts already expired.
        guard Date() < input.expiresAt else { throw LoomLiveFailure.input }
        // Never stack duplicates: any leftover LOOM activity from an earlier session ends first.
        await endAll()
        // Ending previous cards can suspend past the deadline or an iOS opt-out.
        guard Date() < input.expiresAt else { throw LoomLiveFailure.input }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { throw LoomLiveFailure.disabled }
        let activityContent = content(input)
        do {
            _ = try Activity<LoomCounts>.request(
                attributes: LoomCounts(),
                content: activityContent,
                pushType: nil
            )
            return true
        } catch {
            throw LoomLiveFailure.rejected
        }
    }

    static func update(_ input: LoomVerifiedState) async -> Bool {
        guard #available(iOS 16.2, *) else { return false }
        // Never write counts that expired while this update waited in the serial queue.
        guard Date() < input.expiresAt else { return false }
        let activities = Activity<LoomCounts>.activities
        // Update existing only. No activity means the user, the system or a prior stop ended it.
        guard let current = activities.first else { return false }
        for extra in activities.dropFirst() {
            await extra.end(nil, dismissalPolicy: .immediate)
        }
        guard Date() < input.expiresAt, ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
        await current.update(content(input))
        let remaining = Activity<LoomCounts>.activities
        return Date() < input.expiresAt && remaining.contains { $0.id == current.id }
    }

    static func stop() async {
        await endAll()
    }
}

@objc(LoomLiveBridge)
final class LoomLiveBridge: NSObject, @unchecked Sendable {
    private let serial = LoomLiveSerial()

    @objc static func requiresMainQueueSetup() -> Bool { false }

    // MARK: - Exported promise methods

    @objc(start:pending:verifiedAt:resolver:rejecter:)
    func start(
        _ active: Double,
        pending: Double,
        verifiedAt: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let input = LoomLiveActivities.verified(active, pending, verifiedAt) else {
            reject("E_LOOM_LIVE_INPUT", "Only verified counts and a fresh verification time may be shown.", nil)
            return
        }
        Task {
            do {
                let created = try await self.serial.run {
                    try await LoomLiveActivities.start(input)
                }
                resolve(created)
            } catch LoomLiveFailure.unavailable {
                reject("E_LOOM_LIVE_UNAVAILABLE", "Live Activities need iOS 16.2 or later.", nil)
            } catch LoomLiveFailure.disabled {
                reject("E_LOOM_LIVE_DISABLED", "Live Activities are off in iOS Settings.", nil)
            } catch LoomLiveFailure.input {
                reject("E_LOOM_LIVE_INPUT", "Only verified counts may be shown.", nil)
            } catch {
                reject("E_LOOM_LIVE_REJECTED", "iOS did not allow the Live Activity.", nil)
            }
        }
    }

    @objc(update:pending:verifiedAt:resolver:rejecter:)
    func update(
        _ active: Double,
        pending: Double,
        verifiedAt: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let input = LoomLiveActivities.verified(active, pending, verifiedAt) else {
            reject("E_LOOM_LIVE_INPUT", "Only verified counts and a fresh verification time may be shown.", nil)
            return
        }
        Task {
            let updated = (try? await self.serial.run {
                await LoomLiveActivities.update(input)
            }) ?? false
            resolve(updated)
        }
    }

    @objc(stop:rejecter:)
    func stop(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Task {
            _ = try? await self.serial.run {
                await LoomLiveActivities.stop()
            }
            resolve(true)
        }
    }
}
