// Shared notification content decorator used by BOTH:
//   1. `AgentsAnywhereNotificationService` (`UNNotificationServiceExtension`) for APNs & JPush (`mutable-content: 1`)
//   2. Main app `LocalNotificationDispatcher` for local session notifications
//
// Supports iOS Communication Notifications (`INSendMessageIntent` + `INImage` replacing the leading avatar)
// and automatically falls back to `UNNotificationAttachment` PNG thumbnails when Communication Notifications
// are unavailable or disabled by code-signing / entitlements restrictions.

import AAClientCore
import Foundation
import UniformTypeIdentifiers
#if canImport(UserNotifications)
import UserNotifications
#endif
#if canImport(Intents) && os(iOS)
import Intents
#endif

public enum NotificationDecorationStyle: String, Sendable, Hashable {
    /// Left-side Communication Notification avatar (`INSendMessageIntent` + `INImage`).
    case communicationIntent
    /// Trailing `UNNotificationAttachment` rounded-square badge thumbnail.
    case attachmentThumbnail
    /// Automatically uses `.communicationIntent` when available & permitted, otherwise `.attachmentThumbnail`.
    case automatic
}

public enum NotificationContentDecorator {
    public static var appGroupIdentifier: String {
        AppChannelConfig.current.appGroupIdentifier
    }
    public static let communicationActivityType = "INSendMessageIntent"

    #if canImport(UserNotifications)
    /// Decorates a mutable notification payload (APNs / JPush `userInfo`) with the sidebar-matching Agent + device color icon.
    public static func decorateFromPushPayload(
        _ content: UNMutableNotificationContent,
        style: NotificationDecorationStyle = .automatic
    ) -> UNNotificationContent {
        guard let spec = NotificationIconSpec.fromPushUserInfo(content.userInfo) else {
            return content
        }
        return decorate(content, spec: spec, style: style)
    }

    /// Decorates any remote or local `UNMutableNotificationContent` with `spec`'s rendered Agent + device color badge.
    public static func decorate(
        _ content: UNMutableNotificationContent,
        spec: NotificationIconSpec,
        style: NotificationDecorationStyle = .automatic
    ) -> UNNotificationContent {
        guard spec.isRenderable else { return content }
        DynamicAgentMarkDiskStore.shared.loadIfNeeded(into: .shared)

        let shouldTryCommunication: Bool = {
            switch style {
            case .communicationIntent:
                return true
            case .attachmentThumbnail:
                return false
            case .automatic:
                return hostSupportsCommunicationNotifications()
            }
        }()

        if shouldTryCommunication, let updated = applyCommunicationIntent(to: content, spec: spec) {
            return updated
        }

        _ = attachThumbnail(to: content, spec: spec)
        return content
    }

    /// Checks whether the host app declares `INSendMessageIntent` in `NSUserActivityTypes` and is not running
    /// under an unsigned/personal-team environment that explicitly forces attachment fallback.
    public static func hostSupportsCommunicationNotifications() -> Bool {
        if ProcessInfo.processInfo.environment["AA_NOTIFICATION_FORCE_ATTACHMENT"] == "1" {
            return false
        }
        // Inside an app extension (`PlugIns/*.appex`), inspect the containing `.app`'s `Info.plist` if needed.
        let bundlesToCheck: [Bundle] = {
            var list = [Bundle.main]
            let url = Bundle.main.bundleURL
            if url.pathExtension == "appex" {
                let containerAppURL = url.deletingLastPathComponent().deletingLastPathComponent()
                if let hostBundle = Bundle(url: containerAppURL) {
                    list.insert(hostBundle, at: 0)
                }
            }
            return list
        }()

        for bundle in bundlesToCheck {
            if let activities = bundle.object(forInfoDictionaryKey: "NSUserActivityTypes") as? [String],
               activities.contains(communicationActivityType)
            {
                return true
            }
        }
        return false
    }

    private static func applyCommunicationIntent(
        to content: UNMutableNotificationContent,
        spec: NotificationIconSpec
    ) -> UNNotificationContent? {
        #if canImport(Intents) && os(iOS)
        guard let avatarPNG = NotificationIconRenderer.renderPNGData(spec, shape: .circularAvatar, scale: 2.0) else {
            return nil
        }

        let channelConfig = AppChannelConfig.current
        let titleText = content.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = titleText.isEmpty ? channelConfig.displayName : titleText
        let handleValue = [spec.deviceID, spec.agent].compactMap { $0 }.joined(separator: ":")
        let handle = INPersonHandle(
            value: handleValue.isEmpty ? channelConfig.urlScheme : handleValue,
            type: .unknown
        )
        let avatarImage = INImage(imageData: avatarPNG)
        let sender = INPerson(
            personHandle: handle,
            nameComponents: nil,
            displayName: displayName,
            image: avatarImage,
            contactIdentifier: nil,
            customIdentifier: handleValue.isEmpty ? "aa-agent" : handleValue,
            isMe: false,
            suggestionType: .none
        )

        let conversationID = content.threadIdentifier.isEmpty
            ? (spec.deviceID ?? channelConfig.urlScheme)
            : content.threadIdentifier

        let intent = INSendMessageIntent(
            recipients: nil,
            outgoingMessageType: .outgoingMessageText,
            content: content.body,
            speakableGroupName: nil,
            conversationIdentifier: conversationID,
            serviceName: channelConfig.displayName,
            sender: sender,
            attachments: nil
        )
        intent.setImage(avatarImage, forParameterNamed: \.sender)

        do {
            return try content.updating(from: intent)
        } catch {
            return nil
        }
        #else
        return nil
        #endif
    }

    @discardableResult
    public static func attachThumbnail(
        to content: UNMutableNotificationContent,
        spec: NotificationIconSpec
    ) -> Bool {
        guard let png = NotificationIconRenderer.renderPNGData(spec, shape: .roundedTile, scale: 2.0) else {
            return false
        }
        let candidateDirs = candidateIconCacheDirectories()
        let options: [AnyHashable: Any] = [
            UNNotificationAttachmentOptionsTypeHintKey: UTType.png.identifier,
        ]
        for dir in candidateDirs {
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                pruneStaleIcons(in: dir)
                let fileURL = dir.appendingPathComponent("aa-icon-\(UUID().uuidString).png")
                try png.write(to: fileURL, options: .atomic)
                let attachment = try UNNotificationAttachment(identifier: "aa-agent-icon", url: fileURL, options: options)
                content.attachments = [attachment]
                return true
            } catch {
                continue
            }
        }
        return false
    }

    private static func candidateIconCacheDirectories() -> [URL] {
        var dirs: [URL] = []
        // Note: `UNNotificationAttachment` moves/consumes the file URL supplied to it, so each notification gets its
        // own temporary file. Prefer the shared App Group Caches folder when writable, then fall back to temp dir.
        if let groupURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier) {
            dirs.append(
                groupURL
                    .appendingPathComponent("Library", isDirectory: true)
                    .appendingPathComponent("Caches", isDirectory: true)
                    .appendingPathComponent("NotificationIcons", isDirectory: true)
            )
        }
        dirs.append(
            FileManager.default.temporaryDirectory.appendingPathComponent("AANotificationIcons", isDirectory: true)
        )
        return dirs
    }

    private static func pruneStaleIcons(in dir: URL) {
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ), urls.count > 32 else {
            return
        }
        let cutoff = Date().addingTimeInterval(-3600)
        for url in urls {
            if let mod = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
               mod < cutoff
            {
                try? FileManager.default.removeItem(at: url)
            }
        }
    }
    #endif
}
