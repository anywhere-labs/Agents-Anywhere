// Compliant iOS Picture-in-Picture (PiP) real-time conversation monitor and background keep-alive coordinator.
//
// Design & App Store Compliance Principles:
// 1. Public AVKit / AVFoundation APIs only (`AVPictureInPictureController` + `AVSampleBufferDisplayLayer` +
//    `AVPictureInPictureSampleBufferPlaybackDelegate`). Zero private KVC hacks, zero hidden silent audio tracks.
// 2. Audio session uses `.playback` + `.moviePlayback` with `[.mixWithOthers]` strictly, activated only while PiP
//    is actively running (or armed for auto-background PiP when tasks are running), and deactivated immediately
//    when stopped (`.notifyOthersOnDeactivation`) so user music/podcasts are never interrupted.
// 3. Strict 2.5.4 background invariant: background MeshCall/WebSocket watchers stay alive ONLY while PiP is
//    actively displayed and unpaused (`shouldKeepBackgroundWatchersAlive`). Closing PiP (`×`) or pausing it
//    immediately releases background watchers.
// 4. Runtime `UIBackgroundModes` gate (`isSupportedByAppConfiguration`): if `audio` is ever omitted from
//    `Info.plist`, all PiP UI hides cleanly with zero runtime issues.

import AAClientCore
import AVFoundation
import AVKit
import CoreMedia
import CoreVideo
import Foundation
import Observation
import os
import UIKit

@MainActor
@Observable
final class PictureInPictureCoordinator {
    /// Checks both hardware/OS PiP support and presence of `UIBackgroundModes: audio` in the app bundle.
    static var isSupportedByAppConfiguration: Bool {
        guard AVPictureInPictureController.isPictureInPictureSupported() else { return false }
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        return modes.contains("audio")
    }

    private(set) var isActive: Bool = false
    private(set) var isStarting: Bool = false
    private(set) var isPaused: Bool = false
    private(set) var isArmedForBackground: Bool = false
    private(set) var lastSnapshot: PiPMonitorSnapshot = PiPMonitorSnapshot(
        rows: [],
        waitingApprovalCount: 0,
        runningCount: 0,
        unreadCount: 0,
        overflowCount: 0,
        onlineDeviceCount: 0,
        isLanOnlyMode: false,
        primaryTarget: nil
    )

    @ObservationIgnored var onRestoreTarget: ((PiPMonitorTarget?) -> Void)?
    @ObservationIgnored var onKeepAliveStateChanged: ((Bool) -> Void)?
    @ObservationIgnored var onErrorToast: ((String) -> Void)?

    @ObservationIgnored private var stateMachine = PiPLifecycleStateMachine(isFeatureEnabled: false)
    @ObservationIgnored private var autoStartInBackground = true
    @ObservationIgnored private var isAppInForeground = true
    @ObservationIgnored private var preferredColorScheme: PiPCardColorScheme = .dark
    @ObservationIgnored private var pulsePhase: Int = 0
    @ObservationIgnored private var restoredUserInterfaceThisStop = false
    @ObservationIgnored private var lastReportedKeepAlive = false

    @ObservationIgnored private var hostView: PiPSampleBufferHostView?
    @ObservationIgnored private var pipController: AVPictureInPictureController?
    @ObservationIgnored private var delegateProxy: PiPDelegateProxy?
    @ObservationIgnored private var possibleObservation: NSKeyValueObservation?
    @ObservationIgnored private var pixelBufferPool: CVPixelBufferPool?
    @ObservationIgnored private var frameTimer: DispatchSourceTimer?
    @ObservationIgnored private var startWaitTask: Task<Void, Never>?
    @ObservationIgnored private var backgroundTransitionGuardTask: Task<Void, Never>?
    @ObservationIgnored private var isAudioSessionActive = false
    @ObservationIgnored private var notificationObservers: [NSObjectProtocol] = []

    /// Strict App Store 2.5.4 gate: true ONLY while PiP is actively floating and unpaused.
    var shouldKeepBackgroundWatchersAlive: Bool {
        stateMachine.shouldKeepBackgroundWatchersAlive
    }

    /// True during the brief (~300ms) inline-to-PiP handoff when swiping home while auto-PiP is armed,
    /// guarded by a strict 1.2s timeout so watchers & audio tear down immediately if PiP does not activate.
    var isKeepAliveOrTransitioningInBackground: Bool {
        if shouldKeepBackgroundWatchersAlive { return true }
        if isStarting { return true }
        return isArmedForBackground && (pipController?.isPictureInPicturePossible == true)
    }

    init() {
        installSystemObservers()
    }

    // MARK: - Public Configuration & State Sync

    func configure(
        enabled: Bool,
        autoStartInBackground: Bool,
        colorScheme: PiPCardColorScheme
    ) {
        self.autoStartInBackground = autoStartInBackground
        let schemeChanged = self.preferredColorScheme != colorScheme
        self.preferredColorScheme = colorScheme

        let wasEnabled = stateMachine.isFeatureEnabled
        stateMachine.setFeatureEnabled(enabled)
        if !enabled {
            stopAndTearDown(notifyStop: wasEnabled)
            return
        }

        if isActive && schemeChanged {
            pushFrame(incrementPulse: false)
        } else {
            reconcileInlineAutoArm()
        }
    }

    func updateSnapshot(_ snapshot: PiPMonitorSnapshot, colorScheme: PiPCardColorScheme) {
        let changed = (snapshot != lastSnapshot) || (colorScheme != preferredColorScheme)
        lastSnapshot = snapshot
        preferredColorScheme = colorScheme

        if isActive {
            if changed && !isPaused {
                pushFrame(incrementPulse: false)
            }
            return
        }

        reconcileInlineAutoArm()
        if isArmedForBackground && changed {
            pushFrame(incrementPulse: false)
        }
    }

    func handleAppForegroundChanged(_ foreground: Bool) {
        isAppInForeground = foreground
        backgroundTransitionGuardTask?.cancel()
        backgroundTransitionGuardTask = nil
        if foreground {
            _ = stateMachine.consumeSystemInterruptionFlag()
            if isActive {
                pushFrame(incrementPulse: false)
            } else {
                reconcileInlineAutoArm()
            }
        } else {
            if isActive {
                return
            }
            if isStarting || isArmedForBackground {
                // Allow AVKit's inline-to-PiP handoff animation (~300ms) to complete without dropping
                // MeshCall watchers prematurely; if PiP did not actually activate within 1.2s (e.g., screen locked
                // directly or system declined PiP), strictly tear down audio session & notify AppModel.
                backgroundTransitionGuardTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(1200))
                    guard let self, !Task.isCancelled, !self.isAppInForeground, !self.isActive else { return }
                    self.isStarting = false
                    self.disarmInlinePipeline()
                    self.onKeepAliveStateChanged?(false)
                }
            } else {
                deactivateAudioSessionIfNeeded()
            }
        }
    }

    /// Explicitly toggles floating Picture-in-Picture from Settings or a conversation menu.
    func togglePictureInPicture() {
        if isActive || isStarting {
            stopPictureInPicture()
        } else {
            startPictureInPicture()
        }
    }

    func startPictureInPicture() {
        guard Self.isSupportedByAppConfiguration else {
            onErrorToast?("当前设备暂不支持画中画。")
            return
        }
        guard stateMachine.isFeatureEnabled else {
            onErrorToast?("请先在「设置 › 通知」中开启画中画悬浮窗。")
            return
        }
        if isActive {
            pushFrame(incrementPulse: false)
            return
        }
        guard !isStarting else { return }

        guard preparePipeline(allowAutoInline: autoStartInBackground && lastSnapshot.hasRunningWork) else {
            onErrorToast?("暂时无法启动画中画，请稍后重试。")
            return
        }

        isStarting = true
        pushFrame(incrementPulse: false)
        pipController?.invalidatePlaybackState()

        startWaitTask?.cancel()
        startWaitTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let deadline = Date().addingTimeInterval(1.5)
            while Date() < deadline {
                if Task.isCancelled { return }
                if let pip = self.pipController, pip.isPictureInPicturePossible {
                    pip.startPictureInPicture()
                    return
                }
                self.pushFrame(incrementPulse: false)
                try? await Task.sleep(for: .milliseconds(60))
            }

            guard !Task.isCancelled, self.isStarting, !self.isActive else { return }
            self.isStarting = false
            self.reconcileInlineAutoArm()
            self.onErrorToast?("当前无法开启画中画，请检查系统「设置 › 通用 › 画中画」是否已开启。")
        }
    }

    func stopPictureInPicture() {
        startWaitTask?.cancel()
        startWaitTask = nil
        isStarting = false

        if let pip = pipController, pip.isPictureInPictureActive {
            pip.stopPictureInPicture()
        } else {
            stopAndTearDown(notifyStop: true)
        }
    }

    func teardownForWorkspaceExit() {
        stateMachine.setFeatureEnabled(false)
        stopAndTearDown(notifyStop: true)
    }

    // MARK: - Pipeline & Auto-Arm Management

    private func reconcileInlineAutoArm() {
        guard Self.isSupportedByAppConfiguration else {
            disarmInlinePipeline()
            return
        }
        let shouldArm = stateMachine.isFeatureEnabled
            && autoStartInBackground
            && isAppInForeground
            && lastSnapshot.hasRunningWork

        if shouldArm {
            if !isArmedForBackground {
                if preparePipeline(allowAutoInline: true) {
                    isArmedForBackground = true
                    pushFrame(incrementPulse: false)
                    pipController?.invalidatePlaybackState()
                }
            } else {
                pipController?.canStartPictureInPictureAutomaticallyFromInline = true
            }
        } else if !isActive && !isStarting {
            disarmInlinePipeline()
        } else if let pip = pipController {
            pip.canStartPictureInPictureAutomaticallyFromInline = false
            isArmedForBackground = false
        }
    }

    private func disarmInlinePipeline() {
        isArmedForBackground = false
        guard !isActive && !isStarting else { return }
        tearDownPipeline()
    }

    private func preparePipeline(allowAutoInline: Bool) -> Bool {
        guard let window = activeHostWindow() else { return false }
        guard activateAudioSessionIfNeeded() else { return false }

        if pixelBufferPool == nil {
            pixelBufferPool = PiPStatusCardRenderer.makePixelBufferPool()
        }
        guard pixelBufferPool != nil else { return false }

        let view: PiPSampleBufferHostView
        if let existing = hostView {
            view = existing
            if view.superview !== window {
                view.removeFromSuperview()
                window.insertSubview(view, at: 0)
            }
        } else {
            view = PiPSampleBufferHostView(frame: CGRect(x: 0, y: 0, width: 16, height: 9))
            view.alpha = 0.01
            view.isUserInteractionEnabled = false
            view.isAccessibilityElement = false
            view.clipsToBounds = true
            view.displayLayer.videoGravity = .resizeAspect
            window.insertSubview(view, at: 0)
            hostView = view
        }

        if pipController == nil {
            let proxy = PiPDelegateProxy(coordinator: self)
            proxy.setPlaybackState(isActiveOrArmed: true, isPaused: false)
            let contentSource = AVPictureInPictureController.ContentSource(
                sampleBufferDisplayLayer: view.displayLayer,
                playbackDelegate: proxy
            )
            let controller = AVPictureInPictureController(contentSource: contentSource)
            controller.delegate = proxy
            controller.canStartPictureInPictureAutomaticallyFromInline = allowAutoInline
            self.delegateProxy = proxy
            self.pipController = controller
            self.possibleObservation = controller.observe(\.isPictureInPicturePossible, options: [.new]) { [weak self] controller, _ in
                let possible = controller.isPictureInPicturePossible
                Task { @MainActor [weak self] in
                    guard let self, possible, self.isStarting, !self.isActive else { return }
                    self.startWaitTask?.cancel()
                    self.startWaitTask = nil
                    self.pipController?.startPictureInPicture()
                }
            }
        } else {
            delegateProxy?.setPlaybackState(isActiveOrArmed: true, isPaused: isPaused)
            pipController?.canStartPictureInPictureAutomaticallyFromInline = allowAutoInline
        }

        return true
    }

    private func stopAndTearDown(notifyStop: Bool) {
        startWaitTask?.cancel()
        startWaitTask = nil
        backgroundTransitionGuardTask?.cancel()
        backgroundTransitionGuardTask = nil
        stopFrameTimer()

        if let pip = pipController, pip.isPictureInPictureActive {
            pip.stopPictureInPicture()
        }

        let wasActive = isActive
        isStarting = false
        isActive = false
        isPaused = false
        isArmedForBackground = false
        if wasActive {
            stateMachine.didStopPiP(restoredUserInterface: false)
        }
        tearDownPipeline()
        if notifyStop {
            emitKeepAliveStateIfChanged()
        }
    }

    private func tearDownPipeline() {
        stopFrameTimer()
        possibleObservation?.invalidate()
        possibleObservation = nil
        delegateProxy?.setPlaybackState(isActiveOrArmed: false, isPaused: false)
        pipController?.canStartPictureInPictureAutomaticallyFromInline = false
        pipController?.delegate = nil
        pipController = nil
        delegateProxy = nil
        hostView?.displayLayer.sampleBufferRenderer.flush()
        hostView?.removeFromSuperview()
        hostView = nil
        pixelBufferPool = nil
        deactivateAudioSessionIfNeeded()
    }

    // MARK: - Audio Session (.mixWithOthers Only)

    @discardableResult
    private func activateAudioSessionIfNeeded() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
            try session.setActive(true, options: [])
            isAudioSessionActive = true
            return true
        } catch {
            return false
        }
    }

    private func deactivateAudioSessionIfNeeded() {
        guard isAudioSessionActive else { return }
        isAudioSessionActive = false
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    // MARK: - Frame Rendering & 1 FPS Heartbeat

    private func startFrameTimer() {
        stopFrameTimer()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1), leeway: .milliseconds(150))
        timer.setEventHandler { [weak self] in
            guard let self, self.isActive, !self.isPaused else { return }
            self.pushFrame(incrementPulse: true)
        }
        frameTimer = timer
        timer.resume()
    }

    private func stopFrameTimer() {
        frameTimer?.cancel()
        frameTimer = nil
    }

    private func pushFrame(incrementPulse: Bool) {
        guard let displayLayer = hostView?.displayLayer else { return }
        let renderer = displayLayer.sampleBufferRenderer
        if renderer.status == .failed || renderer.requiresFlushToResumeDecoding {
            renderer.flush()
        }

        if incrementPulse {
            pulsePhase &+= 1
        }
        guard let pixelBuffer = PiPStatusCardRenderer.renderPixelBuffer(
            snapshot: lastSnapshot,
            scheme: preferredColorScheme,
            pulsePhase: pulsePhase,
            pool: pixelBufferPool
        ) else {
            return
        }
        guard let sampleBuffer = makeImmediateSampleBuffer(from: pixelBuffer) else {
            return
        }
        renderer.enqueue(sampleBuffer)
    }

    private func makeImmediateSampleBuffer(from pixelBuffer: CVPixelBuffer) -> CMSampleBuffer? {
        var formatDesc: CMVideoFormatDescription?
        let fmtStatus = CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &formatDesc
        )
        guard fmtStatus == noErr, let formatDesc else { return nil }

        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: 1),
            presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()),
            decodeTimeStamp: .invalid
        )
        var sampleBuffer: CMSampleBuffer?
        let sbStatus = CMSampleBufferCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            dataReady: true,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: formatDesc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBuffer
        )
        guard sbStatus == noErr, let sampleBuffer else { return nil }

        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true),
           CFArrayGetCount(attachments) > 0
        {
            let rawDict = CFArrayGetValueAtIndex(attachments, 0)
            let dict = unsafeBitCast(rawDict, to: CFMutableDictionary.self)
            CFDictionarySetValue(
                dict,
                Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
            )
        }
        return sampleBuffer
    }

    // MARK: - Delegate Event Handlers (MainActor)

    fileprivate func handleWillStartPiP() {
        isStarting = true
        restoredUserInterfaceThisStop = false
        pushFrame(incrementPulse: false)
    }

    fileprivate func handleDidStartPiP() {
        startWaitTask?.cancel()
        startWaitTask = nil
        backgroundTransitionGuardTask?.cancel()
        backgroundTransitionGuardTask = nil
        isStarting = false
        isActive = true
        isPaused = false
        stateMachine.didStartPiP()
        delegateProxy?.setPlaybackState(isActiveOrArmed: true, isPaused: false)
        pipController?.invalidatePlaybackState()
        pushFrame(incrementPulse: false)
        startFrameTimer()
        emitKeepAliveStateIfChanged()
    }

    fileprivate func handleFailedToStartPiP(_ error: Error) {
        startWaitTask?.cancel()
        startWaitTask = nil
        isStarting = false
        isActive = false
        isPaused = false
        reconcileInlineAutoArm()
        emitKeepAliveStateIfChanged()
        onErrorToast?("开启画中画失败，请确认系统已允许画中画。")
    }

    fileprivate func handleDidStopPiP() {
        startWaitTask?.cancel()
        startWaitTask = nil
        stopFrameTimer()
        isStarting = false
        isActive = false
        isPaused = false

        let restored = restoredUserInterfaceThisStop
        restoredUserInterfaceThisStop = false
        stateMachine.didStopPiP(restoredUserInterface: restored)
        emitKeepAliveStateIfChanged()

        // Immediately release audio session unless foreground auto-arm is explicitly active.
        reconcileInlineAutoArm()
        if !isArmedForBackground {
            tearDownPipeline()
        }
    }

    fileprivate func handleRestoreUserInterface(completion: @escaping @MainActor (Bool) -> Void) {
        restoredUserInterfaceThisStop = true
        onRestoreTarget?(lastSnapshot.primaryTarget)
        completion(true)
    }

    fileprivate func handleSetPlaying(_ playing: Bool) {
        stateMachine.setPlaybackPaused(!playing)
        isPaused = !playing
        delegateProxy?.setPlaybackState(isActiveOrArmed: isActive || isArmedForBackground, isPaused: isPaused)
        pipController?.invalidatePlaybackState()

        if playing {
            _ = activateAudioSessionIfNeeded()
            pushFrame(incrementPulse: false)
            startFrameTimer()
        } else {
            stopFrameTimer()
        }
        emitKeepAliveStateIfChanged()
    }

    fileprivate func handleDidTransitionToRenderSize() {
        if isActive && !isPaused {
            pushFrame(incrementPulse: false)
        }
    }

    // MARK: - Lock Screen & Audio Interruption Recovery

    private func installSystemObservers() {
        let center = NotificationCenter.default

        notificationObservers.append(
            center.addObserver(
                forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.stateMachine.didLockScreen()
                }
            }
        )

        notificationObservers.append(
            center.addObserver(
                forName: UIApplication.protectedDataDidBecomeAvailableNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if self.stateMachine.didUnlockScreen() {
                        self.resumeAfterInterruptionOrUnlock()
                    }
                }
            }
        )

        notificationObservers.append(
            center.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: AVAudioSession.sharedInstance(),
                queue: .main
            ) { [weak self] notification in
                let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                Task { @MainActor [weak self] in
                    guard let self, let rawType,
                          let type = AVAudioSession.InterruptionType(rawValue: rawType)
                    else { return }
                    switch type {
                    case .began:
                        self.stateMachine.audioInterruptionBegan()
                    case .ended:
                        let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
                        if self.stateMachine.audioInterruptionEnded(shouldResume: options.contains(.shouldResume)) {
                            self.resumeAfterInterruptionOrUnlock()
                        }
                    @unknown default:
                        break
                    }
                }
            }
        )

        notificationObservers.append(
            center.addObserver(
                forName: .AVSampleBufferDisplayLayerFailedToDecode,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.isActive else { return }
                    self.hostView?.displayLayer.sampleBufferRenderer.flush()
                    self.pushFrame(incrementPulse: false)
                }
            }
        )
    }

    private func resumeAfterInterruptionOrUnlock() {
        guard isActive else { return }
        _ = activateAudioSessionIfNeeded()
        hostView?.displayLayer.sampleBufferRenderer.flush()
        isPaused = stateMachine.isPlaybackPaused
        delegateProxy?.setPlaybackState(isActiveOrArmed: true, isPaused: isPaused)
        pipController?.invalidatePlaybackState()
        pushFrame(incrementPulse: false)
        if !isPaused {
            startFrameTimer()
        }
        emitKeepAliveStateIfChanged()
    }

    private func emitKeepAliveStateIfChanged() {
        let next = stateMachine.shouldKeepBackgroundWatchersAlive
        guard next != lastReportedKeepAlive else { return }
        lastReportedKeepAlive = next
        onKeepAliveStateChanged?(next)
    }

    private func activeHostWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let activeScenes = scenes.filter { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive }
        for scene in activeScenes + scenes {
            if let key = scene.windows.first(where: { $0.isKeyWindow && !$0.isHidden }) {
                return key
            }
            if let first = scene.windows.first(where: { !$0.isHidden }) {
                return first
            }
        }
        return nil
    }
}

// MARK: - Dedicated Sample Buffer Host View

private final class PiPSampleBufferHostView: UIView {
    override class var layerClass: AnyClass {
        AVSampleBufferDisplayLayer.self
    }

    var displayLayer: AVSampleBufferDisplayLayer {
        layer as! AVSampleBufferDisplayLayer
    }
}

// MARK: - Nonisolated Objective-C Delegate Proxy (Swift 6 Concurrency Safe)

private final class PiPDelegateProxy: NSObject,
    AVPictureInPictureControllerDelegate,
    AVPictureInPictureSampleBufferPlaybackDelegate,
    @unchecked Sendable
{
    private struct PlaybackMirror: Sendable {
        var isActiveOrArmed: Bool = false
        var isPaused: Bool = false
    }

    private let mirror = OSAllocatedUnfairLock(initialState: PlaybackMirror())
    private weak var coordinator: PictureInPictureCoordinator?

    nonisolated init(coordinator: PictureInPictureCoordinator) {
        self.coordinator = coordinator
        super.init()
    }

    nonisolated func setPlaybackState(isActiveOrArmed: Bool, isPaused: Bool) {
        mirror.withLock {
            $0.isActiveOrArmed = isActiveOrArmed
            $0.isPaused = isPaused
        }
    }

    // MARK: AVPictureInPictureControllerDelegate

    nonisolated func pictureInPictureControllerWillStartPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            self?.coordinator?.handleWillStartPiP()
        }
    }

    nonisolated func pictureInPictureControllerDidStartPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            self?.coordinator?.handleDidStartPiP()
        }
    }

    nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        failedToStartPictureInPictureWithError error: Error
    ) {
        Task { @MainActor [weak self] in
            self?.coordinator?.handleFailedToStartPiP(error)
        }
    }

    nonisolated func pictureInPictureControllerDidStopPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            self?.coordinator?.handleDidStopPiP()
        }
    }

    nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
    ) {
        nonisolated(unsafe) let box = completionHandler
        Task { @MainActor [weak self] in
            guard let coordinator = self?.coordinator else {
                box(true)
                return
            }
            coordinator.handleRestoreUserInterface { restored in
                box(restored)
            }
        }
    }

    // MARK: AVPictureInPictureSampleBufferPlaybackDelegate

    nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        setPlaying playing: Bool
    ) {
        Task { @MainActor [weak self] in
            self?.coordinator?.handleSetPlaying(playing)
        }
    }

    nonisolated func pictureInPictureControllerTimeRangeForPlayback(
        _ pictureInPictureController: AVPictureInPictureController
    ) -> CMTimeRange {
        let active = mirror.withLock { $0.isActiveOrArmed }
        guard active else { return .invalid }
        // Infinite duration signals live content so iOS hides seek scrubbing / ±15s skip controls.
        return CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity)
    }

    nonisolated func pictureInPictureControllerIsPlaybackPaused(
        _ pictureInPictureController: AVPictureInPictureController
    ) -> Bool {
        mirror.withLock { $0.isPaused }
    }

    nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        didTransitionToRenderSize newRenderSize: CMVideoDimensions
    ) {
        Task { @MainActor [weak self] in
            self?.coordinator?.handleDidTransitionToRenderSize()
        }
    }

    nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        skipByInterval skipInterval: CMTime,
        completion completionHandler: @escaping () -> Void
    ) {
        completionHandler()
    }
}
