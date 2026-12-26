import Foundation
import MeshCall
import Observation

public enum AppAppearance: String, CaseIterable, Identifiable, Sendable {
    case system
    case light
    case dark

    public var id: String { rawValue }
    public static let storageKey = "aa.v3.appearance"

    public var title: String {
        switch self {
        case .system: "跟随系统"
        case .light: "浅色"
        case .dark: "深色"
        }
    }
}

public enum ChatFontSize: String, CaseIterable, Identifiable, Sendable {
    case small
    case standard
    case large
    case extraLarge
    case huge

    public var id: String { rawValue }
    public static let storageKey = "aa.v3.chatFontSize"

    public var title: String {
        switch self {
        case .small: "偏小"
        case .standard: "标准"
        case .large: "偏大"
        case .extraLarge: "较大"
        case .huge: "特大"
        }
    }

    public var scaleMultiplier: Double {
        switch self {
        case .small: 0.88
        case .standard: 1.0
        case .large: 1.12
        case .extraLarge: 1.24
        case .huge: 1.38
        }
    }

    public var percentageLabel: String {
        "\(Int((scaleMultiplier * 100).rounded()))%"
    }

    public var stepIndex: Int {
        Self.allCases.firstIndex(of: self) ?? 1
    }

    public static func from(stepIndex: Int) -> ChatFontSize {
        let clamped = max(0, min(allCases.count - 1, stepIndex))
        return allCases[clamped]
    }
}

public enum ChatStepDetail: String, CaseIterable, Identifiable, Sendable {
    case minimal
    case compact
    case normal
    case verbose

    public var id: String { rawValue }
    public static let storageKey = "aa.v3.chatDetail"
    public static let subagentStorageKey = "aa.v3.subagentDetail"

    public var title: String {
        switch self {
        case .minimal: "精简"
        case .compact: "紧凑"
        case .normal: "标准"
        case .verbose: "详细"
        }
    }
}

public enum SendWhileRunningMode: String, CaseIterable, Identifiable, Sendable {
    case queue
    case steer

    public var id: String { rawValue }
    public static let storageKey = "aa.v3.sendWhileRunning"

    public var title: String {
        switch self {
        case .queue: "排队发送"
        case .steer: "立即插话"
        }
    }
}

public enum NewSessionComposerPlacement: String, CaseIterable, Identifiable, Sendable {
    case automatic
    case centered
    case bottom

    public var id: String { rawValue }
    public static let storageKey = "aa.v3.newSessionComposerPlacement"

    public init(canonicalValue: String) {
        switch canonicalValue.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "center", "centered": self = .centered
        case "bottom": self = .bottom
        default: self = .automatic
        }
    }

    public var canonicalValue: String {
        switch self {
        case .automatic: "auto"
        case .centered: "center"
        case .bottom: "bottom"
        }
    }

    public var title: String {
        switch self {
        case .automatic: "自动"
        case .centered: "跟随内容居中"
        case .bottom: "固定在底部"
        }
    }

    public var detail: String {
        switch self {
        case .automatic: "手机、折叠屏与 iPad 窄窗口固定在底部，iPad 宽屏居中"
        case .centered: "与网页版一致，输入框紧随胶囊选择器居中展开"
        case .bottom: "胶囊选择器居中，输入框停靠在屏幕底部拇指区"
        }
    }
}

/// Pure UI reactive Store for appearance, composer/display preferences, notification policy
/// projections, telemetry toggle, and in-app update state.
///
/// 1:1 symmetric with Android `stores/SettingsStore.kt`.
///
/// Invariants:
/// - Zero business state machines: subscribes to `AppKernel.localConfig.watchGroup(...)` and
///   `AppKernel.notificationEngine.watch(appScope)` with automatic `appScope` teardown.
/// - Pure Foundation + Observation (zero UIKit/SwiftUI coupling, zero raw `Task {`, zero `Date()`).
@MainActor
@Observable
public final class SettingsStore {
    @ObservationIgnored public let kernel: AppKernel
    @ObservationIgnored private var attached = false
    @ObservationIgnored private var isSyncingFromConfig = false
    @ObservationIgnored public let updateScheduleSlot = ScopedTaskSlot()
    @ObservationIgnored public var hasStartedUpdateChecks = false
    #if DEBUG
    @ObservationIgnored public var debugPinnedUpdatePreview = false
    #endif

    @ObservationIgnored public var onChromePrefsChanged: (([String: JSONValue]) -> Void)?
    @ObservationIgnored public var onNotificationPolicyEvent: ((NotificationPolicyEvent) -> Void)?
    @ObservationIgnored public var onEnsurePushPermissionIfSupported: ((IosPushRoute) -> Void)?
    @ObservationIgnored public var onEnsureLocalNotificationPermission: (() -> Void)?
    @ObservationIgnored public var onShowToast: ((_ message: String, _ tone: String) -> Void)?

    public var notificationPolicySnapshot: NotificationPolicySnapshot
    public var updateState: AppUpdateState
    public var installChannel: AppInstallChannel = .direct
    public var telemetryEnabled: Bool

    public var appearance: AppAppearance {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.uiAppearance, appearance.rawValue)
        }
    }
    public var chatFontSize: ChatFontSize {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.uiChatFontSize, chatFontSize.rawValue)
        }
    }
    public var chatDetail: ChatStepDetail {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.chatDetail, chatDetail.rawValue)
        }
    }
    public var subagentDetail: ChatStepDetail {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.chatSubagentDetail, subagentDetail.rawValue)
        }
    }
    public var sendWhileRunning: SendWhileRunningMode {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.chatSendWhileRunning, sendWhileRunning.rawValue)
        }
    }
    public var newSessionComposerPlacement: NewSessionComposerPlacement {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.composerPlacement, newSessionComposerPlacement.canonicalValue)
        }
    }
    public var autoReorderSessionOnSend: Bool {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.chatAutoReorderSessionOnSend, autoReorderSessionOnSend)
        }
    }
    public var autoReorderProjectOnSend: Bool {
        didSet {
            guard !isSyncingFromConfig else { return }
            kernel.localConfig.set(ClientConfigKeys.chatAutoReorderProjectOnSend, autoReorderProjectOnSend)
        }
    }

    public init(kernel: AppKernel, initialUpdateState: AppUpdateState? = nil) {
        self.kernel = kernel
        let cfg = kernel.localConfig
        self.notificationPolicySnapshot = kernel.notificationEngine.snapshot
        self.telemetryEnabled = cfg.get(ClientConfigKeys.telemetryEnabled)
        self.appearance = AppAppearance(rawValue: cfg.get(ClientConfigKeys.uiAppearance)) ?? .system
        self.chatFontSize = ChatFontSize(rawValue: cfg.get(ClientConfigKeys.uiChatFontSize)) ?? .standard
        self.chatDetail = ChatStepDetail(rawValue: cfg.get(ClientConfigKeys.chatDetail)) ?? .normal
        self.subagentDetail = ChatStepDetail(rawValue: cfg.get(ClientConfigKeys.chatSubagentDetail)) ?? .verbose
        self.sendWhileRunning = SendWhileRunningMode(rawValue: cfg.get(ClientConfigKeys.chatSendWhileRunning)) ?? .queue
        self.newSessionComposerPlacement = NewSessionComposerPlacement(canonicalValue: cfg.get(ClientConfigKeys.composerPlacement))
        self.autoReorderSessionOnSend = cfg.get(ClientConfigKeys.chatAutoReorderSessionOnSend)
        self.autoReorderProjectOnSend = cfg.get(ClientConfigKeys.chatAutoReorderProjectOnSend)
        self.updateState = initialUpdateState ?? AppUpdateState(
            currentVersion: "3.0.0",
            status: .idle,
            latestRelease: nil,
            allowPrerelease: false,
            ignoredVersions: [],
            isIgnored: false,
            lastCheckedAt: nil,
            errorMessage: nil
        )
    }

    public func attach(chromePrefKeys: [AnyConfigKey] = ClientConfigKeys.chromePrefKeys) {
        guard !attached, !kernel.appScope.isDisposed else { return }
        attached = true
        let weakBox = WeakMainActorBox(self)
        let rootScope = kernel.appScope

        let dispatchMain: @Sendable (@escaping @MainActor (SettingsStore) -> Void) -> Void = { body in
            if Thread.isMainThread {
                MainActor.assumeIsolated { if let s = weakBox.value, !s.kernel.appScope.isDisposed { body(s) } }
            } else {
                _ = try? rootScope.launchMainActor { if let s = weakBox.value, !s.kernel.appScope.isDisposed { body(s) } }
            }
        }

        _ = kernel.notificationEngine.watch(scope: rootScope, emitCurrent: true) { snap in
            dispatchMain { $0.applyNotificationPolicySnapshot(snap) }
        }
        _ = kernel.notificationEngine.watchEvents(scope: rootScope) { event in
            dispatchMain { $0.handleNotificationPolicyEvent(event) }
        }
        _ = kernel.localConfig.watchGroup(chromePrefKeys, scope: rootScope) { _ in
            dispatchMain {
                $0.syncLocalConfigSnapshot()
                $0.broadcastChromePrefs()
            }
        }
        _ = rootScope.effect {
            await MainActor.run {
                weakBox.value?.clearCallbacksOnDispose()
            }
        }
    }

    private func clearCallbacksOnDispose() {
        onChromePrefsChanged = nil
        onNotificationPolicyEvent = nil
        onEnsurePushPermissionIfSupported = nil
        onEnsureLocalNotificationPermission = nil
        onShowToast = nil
    }

    public func applyNotificationPolicySnapshot(_ snap: NotificationPolicySnapshot) {
        guard snap.revision >= notificationPolicySnapshot.revision else { return }
        notificationPolicySnapshot = snap
    }

    private func handleNotificationPolicyEvent(_ event: NotificationPolicyEvent) {
        switch event {
        case .toastMessage(let message, let tone):
            onShowToast?(message, tone)
        case .ensurePushPermission(let route):
            onEnsurePushPermissionIfSupported?(route)
        case .ensureLocalPermission:
            onEnsureLocalNotificationPermission?()
        case .syncPushToStart, .featureUsed, .clientError:
            break
        }
        onNotificationPolicyEvent?(event)
    }

    private func syncLocalConfigSnapshot() {
        isSyncingFromConfig = true
        defer { isSyncingFromConfig = false }
        let cfg = kernel.localConfig
        let nextAppearance = AppAppearance(rawValue: cfg.get(ClientConfigKeys.uiAppearance)) ?? .system
        if appearance != nextAppearance { appearance = nextAppearance }
        let nextFont = ChatFontSize(rawValue: cfg.get(ClientConfigKeys.uiChatFontSize)) ?? .standard
        if chatFontSize != nextFont { chatFontSize = nextFont }
        let nextDetail = ChatStepDetail(rawValue: cfg.get(ClientConfigKeys.chatDetail)) ?? .normal
        if chatDetail != nextDetail { chatDetail = nextDetail }
        let nextSub = ChatStepDetail(rawValue: cfg.get(ClientConfigKeys.chatSubagentDetail)) ?? .verbose
        if subagentDetail != nextSub { subagentDetail = nextSub }
        let nextSend = SendWhileRunningMode(rawValue: cfg.get(ClientConfigKeys.chatSendWhileRunning)) ?? .queue
        if sendWhileRunning != nextSend { sendWhileRunning = nextSend }
        let nextPlacement = NewSessionComposerPlacement(canonicalValue: cfg.get(ClientConfigKeys.composerPlacement))
        if newSessionComposerPlacement != nextPlacement { newSessionComposerPlacement = nextPlacement }
        let nextReorderSession = cfg.get(ClientConfigKeys.chatAutoReorderSessionOnSend)
        if autoReorderSessionOnSend != nextReorderSession { autoReorderSessionOnSend = nextReorderSession }
        let nextReorderProject = cfg.get(ClientConfigKeys.chatAutoReorderProjectOnSend)
        if autoReorderProjectOnSend != nextReorderProject { autoReorderProjectOnSend = nextReorderProject }
    }

    // MARK: - Notification Policy Projections & Forwarders

    public var pushState: PushSyncState { notificationPolicySnapshot.pushState }
    public var isSavingNotifySharedActivity: Bool { notificationPolicySnapshot.prefsSaving }
    public var pushEnabledByUser: Bool {
        get { notificationPolicySnapshot.pushEnabled }
        set { kernel.notificationEngine.updatePushEnabledLocal(newValue) }
    }
    public var notifyOnlyWhenBackground: Bool {
        get { notificationPolicySnapshot.onlyWhenBackground }
        set { kernel.notificationEngine.updateOnlyWhenBackground(newValue) }
    }
    public var notifySound: Bool {
        get { notificationPolicySnapshot.notifySound }
        set { kernel.notificationEngine.updateNotifySound(newValue) }
    }
    public var notifyOnApproval: Bool {
        get { notificationPolicySnapshot.notifyOnApproval }
        set { kernel.notificationEngine.updateNotifyOnApproval(newValue) }
    }
    public var notifyOnQuestion: Bool {
        get { notificationPolicySnapshot.notifyOnQuestion }
        set { kernel.notificationEngine.updateNotifyOnQuestion(newValue) }
    }
    public var notifyQuestionSound: Bool {
        get { notificationPolicySnapshot.notifyQuestionSound }
        set { kernel.notificationEngine.updateNotifyQuestionSound(newValue) }
    }
    public var notifyOnComplete: Bool {
        get { notificationPolicySnapshot.notifyOnComplete }
        set { kernel.notificationEngine.updateNotifyOnComplete(newValue) }
    }
    public var notifyOnError: Bool {
        get { notificationPolicySnapshot.notifyOnError }
        set { kernel.notificationEngine.updateNotifyOnError(newValue) }
    }
    public var notifySharedActivity: Bool { notificationPolicySnapshot.notifySharedActivity }
    public var liveActivitiesEnabled: Bool {
        get { notificationPolicySnapshot.liveActivitiesEnabled }
        set { kernel.notificationEngine.updateLiveActivitiesEnabled(newValue) }
    }
    public var liveActivityPushToStartEnabled: Bool {
        get { notificationPolicySnapshot.liveActivityPushToStartEnabled }
        set { kernel.notificationEngine.updateLiveActivityPushToStartEnabled(newValue) }
    }
    public var liveActivityExpandOnProgress: Bool {
        get { notificationPolicySnapshot.liveActivityExpandOnProgress }
        set { kernel.notificationEngine.updateLiveActivityExpandOnProgress(newValue) }
    }

    public var apnsBuildEnvironment: String { kernel.notificationEngine.apnsBuildEnvironment }
    public func isLanDirectOrLanOnly(_ deviceID: String) -> Bool { kernel.notificationEngine.isLanDirectOrLanOnly(deviceID) }
    public func shouldRedactLocalNotification(for deviceID: String) -> Bool { kernel.notificationEngine.shouldRedactLocalNotification(for: deviceID) }
    public func isViewingTarget(deviceID: String, sessionID: String?, encrypted: Bool) -> Bool { kernel.notificationEngine.isViewingTarget(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted) }
    public func currentLiveActivityAlertPreferences() -> LiveActivityAlertPreferences { kernel.notificationEngine.currentLiveActivityAlertPreferences() }
    public func currentMobilePushTokenPreferences() -> MobilePushTokenPreferences { kernel.notificationEngine.currentMobilePushTokenPreferences() }
    public func handleAPNsDeviceToken(_ tokenData: Data) async { await kernel.notificationEngine.handleAPNsDeviceToken(tokenData) }
    public func handleAPNsHexToken(_ hexToken: String) async { await kernel.notificationEngine.handleAPNsHexToken(hexToken) }
    public func handleJPushRegistrationID(_ registrationID: String) async { await kernel.notificationEngine.handleJPushRegistrationID(registrationID) }
    public func handlePushTokenUpdate(_ update: PushTokenUpdate) async { await kernel.notificationEngine.handlePushTokenUpdate(update) }
    public func setPushEnabled(_ enabled: Bool) async { await kernel.notificationEngine.setPushEnabled(enabled) }
    public func syncPushRegistration(ensureSystemPermission: Bool = false) async { await kernel.notificationEngine.syncPushRegistration(ensureSystemPermission: ensureSystemPermission) }
    public func syncPushToStartRegistration(force: Bool = false) async { kernel.notificationEngine.emitPushToStartSync(force: force) }
    public func hydratePushPreferences() async { await kernel.notificationEngine.hydratePushPreferences() }
    public func setNotifySharedActivity(_ enabled: Bool) async { await kernel.notificationEngine.setNotifySharedActivity(enabled) }

    public var updateSidebarAccessibilityLabel: String {
        if let version = updateState.latestRelease?.version { return "发现新版本 v\(version)，点击查看更新详情" }
        return "发现新版本，点击查看更新详情"
    }

    public func chromePrefsPayload() -> [String: JSONValue] {
        [
            "detail": .string(chatDetail.rawValue),
            "subagent_detail": .string(subagentDetail.rawValue),
            "send_while_running": .string(sendWhileRunning.rawValue),
            "auto_reorder_session_on_send": .bool(autoReorderSessionOnSend),
            "auto_reorder_project_on_send": .bool(autoReorderProjectOnSend),
            "notifications_enabled": .bool(pushEnabledByUser),
            "notify_only_when_background": .bool(notifyOnlyWhenBackground),
            "notify_sound": .bool(notifySound),
            "notify_on_approval": .bool(notifyOnApproval),
            "notify_on_question": .bool(notifyOnQuestion),
            "notify_question_sound": .bool(notifyQuestionSound),
            "notify_on_complete": .bool(notifyOnComplete),
            "notify_on_error": .bool(notifyOnError),
            "notify_shared_activity": .bool(notifySharedActivity),
        ]
    }

    public func broadcastChromePrefs() {
        onChromePrefsChanged?(chromePrefsPayload())
    }
}
