import Foundation
import Observation

public enum MainDestination: Hashable, Sendable {
    case newSession(deviceID: String? = nil, agentID: String? = nil, cwd: String? = nil)
    case conversation(deviceID: String, sessionID: String)
    case device(deviceID: String)
    case drive(path: String)
    case orches
}

public struct SidebarProjectGroup: Identifiable, Hashable, Sendable {
    public let id: String
    public let projectID: String?
    public let deviceID: String
    public let name: String
    public let cwd: String
    public let pinned: Bool

    public init(id: String, projectID: String?, deviceID: String, name: String, cwd: String, pinned: Bool) {
        self.id = id
        self.projectID = projectID
        self.deviceID = deviceID
        self.name = name
        self.cwd = cwd
        self.pinned = pinned
    }
}

public struct RevokedRepairPrompt: Identifiable, Hashable, Sendable {
    public let id: String
    public let deviceName: String

    public init(id: String, deviceName: String) {
        self.id = id
        self.deviceName = deviceName
    }
}

/// Thread-safe weak box allowing `@Sendable` Core watcher closures to dispatch safely back to
/// `@MainActor` UI Stores without retaining them or violating Swift 6 concurrency checks.
nonisolated final class WeakMainActorBox<T: AnyObject>: @unchecked Sendable {
    @MainActor weak var value: T?
    @MainActor init(_ value: T) { self.value = value }
}

/// Pure UI navigation, sheet/modal/prompt, toast, and deep-link routing Store for SwiftUI/UIKit.
///
/// 1:1 symmetric with Android `stores/NavigationStore.kt`.
///
/// Invariants:
/// - Zero domain state machines or network sync loops; owns only UI routing & transient overlay state.
/// - Independent `@MainActor @Observable` state so toggling sheets/modals/prompts never invalidates
///   `WorkspaceStore` or `SettingsStore` SwiftUI observers.
/// - Pure Foundation + Observation (zero UIKit/SwiftUI coupling) so it mounts headlessly against a
///   Fake-backed `AppKernel` in `swift test`.
@MainActor
@Observable
public final class NavigationStore {
    @ObservationIgnored public let kernel: AppKernel

    public var destination: MainDestination = .newSession() {
        didSet {
            if case .conversation(let devID, let sessID) = destination {
                kernel.notificationEngine.setViewingConversation(deviceID: devID, sessionID: sessID)
            } else {
                kernel.notificationEngine.setViewingConversation(deviceID: nil, sessionID: nil)
            }
            onDestinationChanged?(oldValue, destination)
        }
    }

    public var showingSettings = false
    /// Optional target section when opening Settings via an `aa://settings/<section>` navigation link.
    public var pendingSettingsSection: String? = nil
    public var showingAddDevice = false
    public var showingUpdateSheet = false
    public var showingLanConnectSheet = false
    public var pendingLanPairingURI: String?
    public var pairingDeviceTarget: ListDevicesResponseDeviceRecord?
    /// Pure value backing for `AgentsAnywhere`'s typed `DeviceSettingsRequest?` sheet binding.
    public var deviceSettingsDeviceID: String?
    public var deviceSettingsSectionWire: String?
    /// Pending Device Share invite opened via Universal Link, custom URL scheme, or pasted link.
    public var pendingShareInvite: ShareInviteDeepLink?
    /// Populated when a remote encrypted device revokes this client's pairing.
    public var revokedRepairPrompt: RevokedRepairPrompt?
    /// Explicit user-requested normal-mode downgrade confirmation target.
    public var normalModeFallbackPromptDeviceID: String?
    /// Devices the user chose "保持拦截" for during the current session.
    public var dismissedNormalFallbackDeviceIDs: Set<String> = []
    public var isConfirmingNormalFallback = false

    /// Pending initial tab requested for `.device(deviceID:)` via `aa://devices/<id>?tab=<tab>`.
    @ObservationIgnored public var pendingDeviceTab: (deviceID: String, tab: String)?

    @ObservationIgnored public var onDestinationChanged: ((_ previous: MainDestination, _ current: MainDestination) -> Void)?
    @ObservationIgnored public var onPresentToast: ((_ message: String, _ tone: String, _ actionTitle: String?, _ onAction: (() -> Void)?) -> Void)?

    public init(kernel: AppKernel) {
        self.kernel = kernel
        let weakBox = WeakMainActorBox(self)
        _ = kernel.appScope.effect {
            await MainActor.run {
                weakBox.value?.clearCallbacksOnDispose()
            }
        }
    }

    private func clearCallbacksOnDispose() {
        onDestinationChanged = nil
        onPresentToast = nil
    }

    public static func validatedDeviceTab(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch key {
        case "overview", "conversations", "terminals", "files", "previews", "logs":
            return key
        case "sessions":
            return "conversations"
        default:
            return nil
        }
    }

    public func showToast(
        _ message: String,
        tone: String = "default",
        actionTitle: String? = nil,
        onAction: (() -> Void)? = nil
    ) {
        onPresentToast?(message, tone, actionTitle, onAction)
    }

    public func handlePushDestination(_ dest: PushNotificationDestination) {
        if let sessionID = dest.sessionID, !dest.encryptedDevice {
            destination = .conversation(deviceID: dest.deviceID, sessionID: sessionID)
        } else {
            destination = .device(deviceID: dest.deviceID)
        }
    }

    public func handleDeepLinkURL(
        _ url: URL,
        isSignedIn: Bool,
        isLanOnlyMode: Bool,
        primaryLanHostName: String?
    ) {
        if LanCrypto.parsePairingURI(url.absoluteString) != nil {
            if isSignedIn {
                showToast("当前已登录云端账号。若要在局域网内使用，请先退出当前账号。", tone: "info")
                return
            }
            if isLanOnlyMode {
                let name = primaryLanHostName ?? "当前设备"
                showToast("当前已连接到「\(name)」。若要连接其他设备，请先在设置中断开连接。", tone: "info")
                return
            }
            pendingLanPairingURI = url.absoluteString
            showingLanConnectSheet = true
            return
        }
        if let invite = ShareInviteDeepLink.parse(url) {
            pendingShareInvite = invite
            return
        }
        guard let target = LiveActivityDeepLink.parse(url) else { return }
        switch target {
        case .session(let deviceID, let sessionID):
            destination = .conversation(deviceID: deviceID, sessionID: sessionID)
        case .device(let deviceID):
            destination = .device(deviceID: deviceID)
        }
    }

    public func requestNormalModeFallbackPrompt(deviceID: String) {
        dismissedNormalFallbackDeviceIDs.remove(deviceID)
        normalModeFallbackPromptDeviceID = deviceID
    }

    public func dismissNormalModeFallbackPrompt(deviceID: String) {
        if normalModeFallbackPromptDeviceID == deviceID {
            normalModeFallbackPromptDeviceID = nil
        }
        dismissedNormalFallbackDeviceIDs.insert(deviceID)
    }

    public func clearNormalFallback(for deviceID: String) {
        if normalModeFallbackPromptDeviceID == deviceID {
            normalModeFallbackPromptDeviceID = nil
        }
        dismissedNormalFallbackDeviceIDs.remove(deviceID)
    }

    public func resetVaultPrompts() {
        normalModeFallbackPromptDeviceID = nil
        dismissedNormalFallbackDeviceIDs = []
        revokedRepairPrompt = nil
    }

    public func resetForSignOut() {
        resetVaultPrompts()
        showingSettings = false
        deviceSettingsDeviceID = nil
        deviceSettingsSectionWire = nil
        showingLanConnectSheet = false
        destination = .newSession()
    }

    public func clearDeviceDestinationIfMatching(_ deviceID: String, includeNewSession: Bool = false) {
        switch destination {
        case .device(let activeID) where activeID == deviceID,
             .conversation(let activeID, _) where activeID == deviceID:
            destination = .newSession()
        case .newSession(let activeID?, _, _) where includeNewSession && activeID == deviceID:
            destination = .newSession()
        default:
            break
        }
    }

    public func clearConversationDestinationIfMatching(deviceID: String, sessionID: String) {
        if destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
            destination = .newSession(deviceID: deviceID)
        }
    }
}
