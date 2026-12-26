import AAAppleNotificationSupport
import AAClientCore
import Foundation
import UserNotifications

/// Intercepts remote APNs (`aps["mutable-content"] = 1`, `aa.*`) and JPush (`notification.ios["mutable-content"] = true`,
/// `aa_*` / `extras.aa_*`) notifications to render and attach the 1:1 sidebar-matching Agent mark + device color dot icon.
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        guard let mutable = (request.content.mutableCopy() as? UNMutableNotificationContent) else {
            contentHandler(request.content)
            return
        }

        lock.lock()
        self.contentHandler = contentHandler
        self.bestAttemptContent = mutable
        lock.unlock()

        let decorated = NotificationContentDecorator.decorateFromPushPayload(mutable)
        deliver(decorated)
    }

    override func serviceExtensionTimeWillExpire() {
        lock.lock()
        let fallback = bestAttemptContent
        lock.unlock()
        if let fallback {
            deliver(fallback)
        }
    }

    private func deliver(_ content: UNNotificationContent) {
        lock.lock()
        let handler = contentHandler
        contentHandler = nil
        bestAttemptContent = nil
        lock.unlock()
        handler?(content)
    }
}
