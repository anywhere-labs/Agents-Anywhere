// iOS production Layer 2 driver for `LanDiscoveryService`.
//
// Wraps `LanBonjourBrowser` behind the scope-bound `startBrowse` contract so SwiftUI views
// (`LanConnectSheet`) never touch `NWBrowser` or `LanBonjourBrowser` directly, and disposing
// either the returned `Disposable` or the sheet's child `Scope` immediately cancels Bonjour
// browsing and active `NetService` resolvers.

import AAClientCore
import Foundation

final class IOSLanDiscoveryService: LanDiscoveryService, @unchecked Sendable {
    private final class SessionBox: @unchecked Sendable {
        let lock = NSLock()
        var active = true
        var detachAbort: Disposable?
        var browser: LanBonjourBrowser?
    }

    @discardableResult
    func startBrowse(
        serviceType: String = LanConstants.mdnsServiceType,
        scope: Scope,
        onSnapshot: @escaping @Sendable (LanDiscoverySnapshot) -> Void
    ) -> Disposable {
        if scope.isDisposed { return {} }
        let box = SessionBox()

        let stopBrowser: @Sendable () -> Void = { [box] in
            let browserToStop: LanBonjourBrowser? = box.lock.withLock {
                let b = box.browser
                box.browser = nil
                return b
            }
            if let browserToStop {
                Task { @MainActor in
                    browserToStop.stop(emitIdle: false)
                }
            }
        }

        let abortHandle = scope.onAbort { [box, stopBrowser] in
            let shouldStop: Bool = box.lock.withLock {
                guard box.active else { return false }
                box.active = false
                box.detachAbort = nil
                return true
            }
            if shouldStop {
                stopBrowser()
            }
        }

        let disposedEarly: Bool = box.lock.withLock {
            if box.active && !scope.isDisposed {
                box.detachAbort = abortHandle
                return false
            } else {
                box.active = false
                return true
            }
        }
        if disposedEarly {
            abortHandle()
            return {}
        }

        Task { @MainActor [box] in
            let stillActive = box.lock.withLock { box.active && !scope.isDisposed }
            guard stillActive else { return }
            let browser = LanBonjourBrowser(serviceType: serviceType) { [box] snapshot in
                let live = box.lock.withLock { box.active }
                guard live, !scope.isDisposed else { return }
                onSnapshot(snapshot)
            }
            let stored: Bool = box.lock.withLock {
                guard box.active && !scope.isDisposed else { return false }
                box.browser = browser
                return true
            }
            if stored {
                browser.start()
            } else {
                browser.stop(emitIdle: false)
            }
        }

        return { [box, stopBrowser] in
            let (shouldStop, detach): (Bool, Disposable?) = box.lock.withLock {
                guard box.active else { return (false, nil) }
                box.active = false
                let d = box.detachAbort
                box.detachAbort = nil
                return (true, d)
            }
            detach?()
            if shouldStop {
                stopBrowser()
            }
        }
    }
}
