import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private actor FakePushRegistrar: PushTokenRegistrar {
    var configResult: Result<PushConfigResponse, Error>
    var uploadedTokens: [(clientID: String, token: String, label: String?)] = []
    var deletedClientIDs: [String] = []

    init(config: Result<PushConfigResponse, Error>) {
        self.configResult = config
    }

    func setConfig(_ result: Result<PushConfigResponse, Error>) {
        self.configResult = result
    }

    func fetchPushConfig() async throws -> PushConfigResponse {
        try configResult.get()
    }

    func putPushToken(clientID: String, token: String, label: String?) async throws {
        uploadedTokens.append((clientID, token, label))
    }

    func deletePushToken(clientID: String) async throws {
        deletedClientIDs.append(clientID)
    }
}

@Test func pushCoordinatorRoutesBetweenAPNsAndJPushDynamically() async {
    let registrar = FakePushRegistrar(config: .success(PushConfigResponse(iosRoute: .apns)))
    let coordinator = PushCoordinator(registrar: registrar, fallbackRoute: .apns, deviceLabel: "iPhone 18")

    await coordinator.setAPNsDeviceToken(Data([0xDE, 0xAD, 0xBE, 0xEF]))
    await coordinator.setJPushRegistrationID("jpush_reg_ios_999")

    // Server chooses APNs -> uploads hex APNs token and enables Live Activity push.
    let state1 = await coordinator.syncRegistration(clientID: "cli_ios_1")
    #expect(state1.activeRoute == .apns)
    #expect(state1.liveActivityPushEnabled == true)
    #expect(state1.registeredToken == "deadbeef")
    #expect(await registrar.uploadedTokens.count == 1)

    // Duplicate sync with same token is a no-op.
    _ = await coordinator.syncRegistration(clientID: "cli_ios_1")
    #expect(await registrar.uploadedTokens.count == 1)

    // Server switches to JPush without APNs -> uploads JPush registration_id and reports Live Activity push unavailable.
    await registrar.setConfig(.success(PushConfigResponse(iosRoute: .jpush, apnsLiveActivityEnabled: false)))
    let state2 = await coordinator.syncRegistration(clientID: "cli_ios_1")
    #expect(state2.activeRoute == .jpush)
    #expect(state2.liveActivityPushEnabled == false)
    #expect(state2.registeredToken == "jpush_reg_ios_999")
    #expect(await registrar.uploadedTokens.count == 2)

    // Server with push disabled -> clears registered token and marks both push and Live Activity push disabled.
    await registrar.setConfig(.success(PushConfigResponse(iosRoute: .disabled, apnsLiveActivityEnabled: false)))
    let stateDisabled = await coordinator.syncRegistration(clientID: "cli_ios_1")
    #expect(stateDisabled.activeRoute == .disabled)
    #expect(stateDisabled.liveActivityPushEnabled == false)
    #expect(stateDisabled.registeredToken == nil)

    // Older server returning 404 falls back to injected fallbackRoute (.apns here).
    await registrar.setConfig(.failure(ControlHTTPError.notFound("")))
    let state3 = await coordinator.syncRegistration(clientID: "cli_ios_1")
    #expect(state3.activeRoute == .apns)
    #expect(state3.liveActivityPushEnabled == true)
    #expect(state3.registeredToken == "deadbeef")

    // Disabling push deletes token on server.
    let state4 = await coordinator.syncRegistration(clientID: "cli_ios_1", enabledByUser: false)
    #expect(state4.registeredToken == nil)
    #expect(await registrar.deletedClientIDs == ["cli_ios_1"])
}

@Test func pushNotificationDestinationStripsSessionOnEncryptedDevice() {
    let normal = PushNotificationDestination.parse(userInfo: [
        "device_id": "dev-1",
        "session_id": "claude:s1",
        "event_type": "approval",
        "encrypted_device": false,
    ])
    #expect(normal?.deviceID == "dev-1")
    #expect(normal?.sessionID == "claude:s1")
    #expect(normal?.encryptedDevice == false)

    let encrypted = PushNotificationDestination.parse(userInfo: [
        "aa": [
            "device_id": "dev-enc",
            "session_id": "should-never-leak",
            "event_type": "approval",
            "encrypted_device": true,
        ]
    ])
    #expect(encrypted?.deviceID == "dev-enc")
    #expect(encrypted?.sessionID == nil)
    #expect(encrypted?.encryptedDevice == true)
}

@Test func nativeWebBridgeQueuesUntilReadyAndBatchesWithNativeOverlays() throws {
    let queue = BridgeOutboundQueue()
    queue.enqueue(.chromeTheme(BridgeTheme(scheme: "dark", insets: BridgeInsets(top: 98, bottom: 84))))
    queue.enqueue(.chromeLocale("zh-CN"))

    // Held until web sends `ready`.
    #expect(queue.flushIfReady() == nil)

    let readyPayload = queue.markReady()
    #expect(readyPayload?["type"]?.stringValue == "batch")
    #expect(readyPayload?["messages"]?.arrayValue?.count == 2)

    // Single message after ready sends unwrapped.
    queue.enqueue(.chromeActionTrigger(actionID: "upload"))
    let single = queue.flushIfReady()
    #expect(single?["type"]?.stringValue == "chrome.action_trigger")
    let js = try BridgeOutboundQueue.javaScriptDispatchCall(for: single!)
    #expect(js.contains("window.aa && window.aa.receive("))

    // Inbound parsing for declarative top-bar actions and native confirmation overlay.
    let actionsMsg = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("chrome.actions"),
        "title": .string("云盘"),
        "actions": .array([
            .object(["id": .string("upload"), "label": .string("上传"), "symbol": .string("arrow.up.doc")]),
        ]),
    ]))
    if case .chromeActions(let title, _, let actions) = actionsMsg {
        #expect(title == "云盘")
        #expect(actions.count == 1)
        #expect(actions[0].id == "upload")
    } else {
        Issue.record("Failed to parse chrome.actions")
    }

    let confirmMsg = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("ui.confirm"),
        "req_id": .string("req_1"),
        "title": .string("删除设备"),
        "confirm_label": .string("删除"),
        "destructive": .bool(true),
    ]))
    if case .uiConfirm(let reqID, let title, _, let confirmLabel, _, let destructive, _) = confirmMsg {
        #expect(reqID == "req_1")
        #expect(title == "删除设备")
        #expect(confirmLabel == "删除")
        #expect(destructive == true)
    } else {
        Issue.record("Failed to parse ui.confirm")
    }
}

@Test func aapRawWatchEnvelopeExtractsMetadataAndCachesRoundTrip() async throws {
    let rawEvent: JSONValue = .object([
        "type": .string("snapshot"),
        "snapshot": .object([
            "session": .object([
                "id": .string("claude:s1"),
                "agent": .object(["id": .string("claude"), "title": .string("Claude Code")]),
                "title": .string("重构 iOS 架构"),
                "cwd": .string("/work/aa"),
                "status": .string("waiting_interaction"),
                "created_at": .string("2026-12-10T10:00:00Z"),
                "updated_at": .string("2026-12-10T10:05:00Z"),
                "capabilities": .object(["send": .object(["supported": .bool(true), "available": .bool(true)])]),
                "selections": .array([]),
                "commands": .array([]),
                "actions": .array([]),
                "ext": .object(["aa/pinned": .bool(true), "aa/unread": .bool(true)]),
            ]),
            "load": .object(["state": .string("ready")]),
            "epoch": .string("ep_1"),
            "turns": .array([]),
            "has_more": .bool(false),
            "queued": .array([]),
            "interactions": .array([
                .object([
                    "id": .string("int_1"),
                    "role": .string("permission"),
                    "blocking": .bool(true),
                    "title": .string("允许运行 swift test？"),
                    "actions": .array([
                        .object(["id": .string("allow"), "kind": .string("button"), "label": .string("允许")]),
                    ]),
                    "created_at": .string("2026-12-10T10:05:00Z"),
                ]),
            ]),
            "slots": .array([]),
        ]),
    ])

    let envelope = AAPRawWatchEnvelope(raw: rawEvent)
    #expect(envelope.type == "snapshot")
    #expect(envelope.session?.id == "claude:s1")
    #expect(envelope.session?.isPinned == true)
    #expect(envelope.session?.isUnread == true)
    #expect(envelope.interactions?.count == 1)
    #expect(envelope.interactions?.first?.title == "允许运行 swift test？")
    #expect(envelope.load?.state == "ready")

    // LocalCache round-trip
    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("aa-cache-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let cache = LocalCache(directory: tmpDir)
    let cached = CachedAAPSnapshot(
        deviceID: "dev-1",
        sessionID: "claude:s1",
        snapshot: rawEvent["snapshot"]!,
        savedAt: Date(timeIntervalSince1970: 1_800_000_000)
    )
    await cache.saveConversationSnapshot(cached)
    let loaded = await cache.conversationSnapshot(deviceID: "dev-1", sessionID: "claude:s1")
    #expect(loaded?.metadata?.session.title == "重构 iOS 架构")
}

@Test func bridgeErrorMapperPreservesExactWireErrorCodes() {
    let notPaired = BridgeErrorMapper.wireError(for: PairingError(.e2eNotPaired, "unpaired"))
    #expect(notPaired.code == "e2e_not_paired")

    let mismatch = BridgeErrorMapper.wireError(for: PairingError(.devicePubMismatch, "mismatch"))
    #expect(mismatch.code == "device_pub_mismatch")

    let denied = BridgeErrorMapper.wireError(for: MeshCallError(.permissionDenied, "denied"))
    #expect(denied.code == "permission_denied")

    let exhausted = BridgeErrorMapper.wireError(for: MeshCallError(.resourceExhausted, "behind"))
    #expect(exhausted.code == "resource_exhausted")

    let unauth = BridgeErrorMapper.wireError(for: ControlHTTPError.unauthorized("expired"))
    #expect(unauth.code == "unauthenticated")

    let badPath = BridgeErrorMapper.wireError(for: ControlHTTPError.invalidRelativePath("//evil"))
    #expect(badPath.code == "invalid_argument")

    let cancelled = BridgeErrorMapper.wireError(for: CancellationError())
    #expect(cancelled.code == "cancelled")
}

@Test func nativeWebBridgeParsesDeviceAndSessionNavigationMessages() {
    let openSession = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.open_session"),
        "device_id": .string("dev_1"),
        "session_id": .string("claude:s1"),
    ]))
    #expect(openSession == .navOpenSession(deviceID: "dev_1", sessionID: "claude:s1"))

    let openNew = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.open_new_session"),
        "device_id": .string("dev_1"),
        "cwd": .string("/work/repo"),
    ]))
    #expect(openNew == .navOpenNewSession(deviceID: "dev_1", agentID: nil, cwd: "/work/repo"))

    let openDevSettings = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.open_device_settings"),
        "device_id": .string("dev_1"),
        "section": .string("encryption"),
    ]))
    #expect(openDevSettings == .navOpenDeviceSettings(deviceID: "dev_1", section: "encryption"))

    let pairDev = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.pair_device"),
        "device_id": .string("dev_enc"),
    ]))
    #expect(pairDev == .navPairDevice(deviceID: "dev_enc"))

    let openRoute = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.open_route"),
        "kind": .string("device"),
        "device_id": .string("dev_1"),
        "tab": .string("previews"),
        "canonical_url": .string("aa://devices/dev_1?tab=previews"),
    ]))
    #expect(openRoute == .navOpenRoute(
        kind: "device",
        deviceID: "dev_1",
        tab: "previews",
        section: nil,
        slug: nil,
        canonicalURL: "aa://devices/dev_1?tab=previews"
    ))

    let openOrchesRoute = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.open_route"),
        "kind": .string("orches"),
    ]))
    #expect(openOrchesRoute == .navOpenRoute(
        kind: "orches",
        deviceID: nil,
        tab: nil,
        section: nil,
        slug: nil,
        canonicalURL: nil
    ))

    let missingKindRoute = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.open_route"),
    ]))
    #expect(missingKindRoute == nil)

    let route = NativeToWebMessage.chromeRoute(BridgeRoute(
        kind: "device",
        deviceID: "dev_enc",
        encrypted: true,
        paired: false
    )).toJSONValue()
    #expect(route["paired"]?.boolValue == false)

    let providersRoute = NativeToWebMessage.chromeRoute(BridgeRoute(
        kind: "providers",
        userID: "usr_123"
    )).toJSONValue()
    #expect(providersRoute["kind"]?.stringValue == "providers")
    #expect(providersRoute["user_id"]?.stringValue == "usr_123")
    #expect(providersRoute["is_shared"] == nil)
    #expect(providersRoute["paired_device_ids"] == nil)

    let orchesRoute = NativeToWebMessage.chromeRoute(BridgeRoute(
        kind: "orches",
        userID: "usr_123",
        pairedDeviceIDs: ["dev_enc_1", "dev_enc_2"]
    )).toJSONValue()
    #expect(orchesRoute["kind"]?.stringValue == "orches")
    #expect(orchesRoute["paired_device_ids"] == .array([.string("dev_enc_1"), .string("dev_enc_2")]))

    // Backward compatibility: older BridgeRoute payloads lacking `paired_device_ids` still decode cleanly.
    let legacyData = Data(#"{"kind":"drive","path":"/"}"#.utf8)
    let legacyDecoded = try? JSONDecoder().decode(BridgeRoute.self, from: legacyData)
    #expect(legacyDecoded?.kind == "drive")
    #expect(legacyDecoded?.pairedDeviceIDs == nil)

    let sharedChatRoute = NativeToWebMessage.chromeRoute(BridgeRoute(
        kind: "chat",
        deviceID: "dev_shared",
        sessionID: "claude:s1",
        userID: "usr_collab",
        isShared: true,
        sharedOwnerName: "Alice"
    )).toJSONValue()
    #expect(sharedChatRoute["is_shared"]?.boolValue == true)
    #expect(sharedChatRoute["shared_owner_name"]?.stringValue == "Alice")

    // Backward-compatibility: legacy BridgeRoute JSON without `is_shared` / `shared_owner_name` decodes cleanly.
    let legacyRouteData = Data(#"{"kind":"chat","device_id":"dev_1","session_id":"s1","user_id":"usr_1"}"#.utf8)
    let decodedLegacy = try? JSONDecoder().decode(BridgeRoute.self, from: legacyRouteData)
    #expect(decodedLegacy?.kind == "chat")
    #expect(decodedLegacy?.isShared == nil)
    #expect(decodedLegacy?.sharedOwnerName == nil)

    let prefsMsg = NativeToWebMessage.chromePrefs([
        "detail": .string("normal"),
        "subagent_detail": .string("verbose"),
        "send_while_running": .string("steer"),
    ]).toJSONValue()
    #expect(prefsMsg["type"]?.stringValue == "chrome.prefs")
    #expect(prefsMsg["detail"]?.stringValue == "normal")
    #expect(prefsMsg["subagent_detail"]?.stringValue == "verbose")
    #expect(prefsMsg["send_while_running"]?.stringValue == "steer")
}

@Test("NativeWebBridge decodes chrome.gesture_lock and keeps backward compatibility with legacy/unknown messages")
func nativeWebBridgeParsesChromeGestureLockAndKeepsLegacyCompatibility() {
    let lockOn = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("chrome.gesture_lock"),
        "horizontal": .bool(true),
    ]))
    #expect(lockOn == .chromeGestureLock(horizontal: true))

    let lockOff = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("chrome.gesture_lock"),
        "horizontal": .bool(false),
    ]))
    #expect(lockOff == .chromeGestureLock(horizontal: false))

    // Missing `horizontal` field safely defaults to false (unlocked).
    let lockMissingField = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("chrome.gesture_lock"),
    ]))
    #expect(lockMissingField == .chromeGestureLock(horizontal: false))

    // Mismatched protocol version is ignored.
    let wrongVersion = WebToNativeMessage.parse(.object([
        "v": .int(2),
        "type": .string("chrome.gesture_lock"),
        "horizontal": .bool(true),
    ]))
    #expect(wrongVersion == nil)

    // Unknown future message types remain gracefully routed to `.unknown`.
    let futureMsg = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("chrome.future_lock_v4"),
        "active": .bool(true),
    ]))
    if case .unknown(let type, _) = futureMsg {
        #expect(type == "chrome.future_lock_v4")
    } else {
        Issue.record("Expected unknown fallback for unrecognized message type")
    }
}

@Test("NativeWebBridge parses nav.download_file with and without optional filename")
func nativeWebBridgeParsesNavDownloadFile() {
    let withName = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.download_file"),
        "device_id": .string("dev_1"),
        "path": .string("/work/report.pdf"),
        "filename": .string("report.pdf"),
    ]))
    #expect(withName == .navDownloadFile(deviceID: "dev_1", path: "/work/report.pdf", filename: "report.pdf"))

    // Backward-compatible minimal payload omitting optional `filename`.
    let withoutName = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.download_file"),
        "device_id": .string("dev_1"),
        "path": .string("/work/notes.txt"),
    ]))
    #expect(withoutName == .navDownloadFile(deviceID: "dev_1", path: "/work/notes.txt", filename: nil))

    // Missing required `path` is rejected cleanly.
    let missingPath = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.download_file"),
        "device_id": .string("dev_1"),
    ]))
    #expect(missingPath == nil)
}

@Test("NativeWebBridge advertises nav.export_context and parses valid requests while rejecting empty IDs")
func nativeWebBridgeSupportsNavExportContext() {
    let theme = NativeToWebMessage.chromeTheme(
        BridgeTheme(scheme: "dark", insets: BridgeInsets(top: 44, bottom: 34))
    ).toJSONValue()
    let caps = theme["host_capabilities"]?.arrayValue?.compactMap(\.stringValue) ?? []
    #expect(caps.contains("nav.export_context"))

    let valid = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.export_context"),
        "device_id": .string("dev_1"),
        "session_id": .string("claude:s1"),
    ]))
    #expect(valid == .navExportContext(deviceID: "dev_1", sessionID: "claude:s1"))

    let missingSession = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.export_context"),
        "device_id": .string("dev_1"),
    ]))
    #expect(missingSession == nil)

    let emptyDevice = WebToNativeMessage.parse(.object([
        "v": .int(3),
        "type": .string("nav.export_context"),
        "device_id": .string(""),
        "session_id": .string("claude:s1"),
    ]))
    #expect(emptyDevice == nil)
}

@Test("SidebarDrawerGesturePolicy yields closed-state left-edge right-swipe to right-scrolled horizontal regions and resumes at scrollLeft == 0")
func sidebarDrawerGesturePolicyYieldsToNestedHorizontalScroll() {
    // `canScrollLeft` overflow & offset boundaries.
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 390, boundsWidth: 390, contentOffsetX: 120, leadingInset: 0) == false)
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 391, boundsWidth: 390, contentOffsetX: 120, leadingInset: 0) == false)
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 720, boundsWidth: 390, contentOffsetX: 0, leadingInset: 0) == false)
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 720, boundsWidth: 390, contentOffsetX: 0.5, leadingInset: 0) == false)
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 720, boundsWidth: 390, contentOffsetX: 0.6, leadingInset: 0) == true)
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 720, boundsWidth: 390, contentOffsetX: -15.0, leadingInset: 16) == true)
    #expect(SidebarDrawerGesturePolicy.canScrollLeft(contentWidth: 720, boundsWidth: 390, contentOffsetX: -16.0, leadingInset: 16) == false)

    // Closed drawer + left edge + right swipe + scrolled right table (native hitTest probe): yields.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 0,
        initialX: 20,
        edgeActivationWidth: 44,
        velocityX: 420,
        velocityY: 20,
        hasScrollableLeftAncestor: true,
        isHorizontalGestureLocked: false
    ) == false)

    // Closed drawer + left edge + right swipe + bridge chrome.gesture_lock fallback: yields.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 0,
        initialX: 20,
        edgeActivationWidth: 44,
        velocityX: 420,
        velocityY: 20,
        hasScrollableLeftAncestor: false,
        isHorizontalGestureLocked: true
    ) == false)

    // After table scrolls all the way back to column 1 (scrollLeft == 0, lock cleared): opens drawer.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 0,
        initialX: 20,
        edgeActivationWidth: 44,
        velocityX: 420,
        velocityY: 20,
        hasScrollableLeftAncestor: false,
        isHorizontalGestureLocked: false
    ) == true)

    // Left swipe from left edge (scrolling table right into columns 2+) never opens closed drawer.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 0,
        initialX: 20,
        edgeActivationWidth: 44,
        velocityX: -420,
        velocityY: 10,
        hasScrollableLeftAncestor: false,
        isHorizontalGestureLocked: false
    ) == false)

    // Outside left edge band never opens closed drawer.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 0,
        initialX: 80,
        edgeActivationWidth: 44,
        velocityX: 420,
        velocityY: 10,
        hasScrollableLeftAncestor: false,
        isHorizontalGestureLocked: false
    ) == false)

    // Vertical drag never triggers horizontal drawer pan.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 0,
        initialX: 20,
        edgeActivationWidth: 44,
        velocityX: 120,
        velocityY: 400,
        hasScrollableLeftAncestor: false,
        isHorizontalGestureLocked: false
    ) == false)

    // Open drawer closing left swipe is never blocked even if a horizontal lock flag were present.
    #expect(SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
        progress: 1.0,
        initialX: 280,
        edgeActivationWidth: 44,
        velocityX: -360,
        velocityY: 15,
        hasScrollableLeftAncestor: true,
        isHorizontalGestureLocked: true
    ) == true)
}

@Test("PendingPushDestinationQueue buffers cold-start notification taps until workspace is ready")
func pendingPushDestinationQueueBuffersColdStartTaps() {
    var queue = PendingPushDestinationQueue()
    let tap1 = PushNotificationDestination(
        deviceID: "dev-1",
        sessionID: "claude:s1",
        eventType: "activity",
        encryptedDevice: false
    )
    let tap2 = PushNotificationDestination(
        deviceID: "dev-2",
        sessionID: "codex:s2",
        eventType: "approval",
        encryptedDevice: false
    )

    // Cold launch: AppModel not yet attached/authenticated -> buffers tap without dropping it.
    #expect(queue.enqueue(tap1, isWorkspaceReady: false) == nil)
    #expect(queue.pending == tap1)
    #expect(queue.consumeIfReady(isWorkspaceReady: false) == nil)

    // Latest tap overwrites earlier buffered tap while still booting.
    #expect(queue.enqueue(tap2, isWorkspaceReady: false) == nil)
    #expect(queue.pending == tap2)

    // Workspace becomes ready -> consumed exactly once.
    #expect(queue.consumeIfReady(isWorkspaceReady: true) == tap2)
    #expect(queue.pending == nil)
    #expect(queue.consumeIfReady(isWorkspaceReady: true) == nil)

    // Warm start: workspace already ready -> returns immediately without buffering.
    #expect(queue.enqueue(tap1, isWorkspaceReady: true) == tap1)
    #expect(queue.pending == nil)

    // Clear on sign-out drops stale pending destination.
    _ = queue.enqueue(tap1, isWorkspaceReady: false)
    queue.clear()
    #expect(queue.pending == nil)
}

@Test("PushPermissionPolicy prompts only when signed in, enabled, server supports push, and status is notDetermined")
func pushPermissionPolicyGatesPromptByServerCapability() {
    // Signed out or disabled by user -> never prompt.
    #expect(PushPermissionPolicy.action(
        isSignedIn: false,
        pushEnabledByUser: true,
        activeRoute: .apns,
        authorizationStatus: .notDetermined
    ) == .none)
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: false,
        activeRoute: .apns,
        authorizationStatus: .notDetermined
    ) == .none)

    // Server has push disabled -> never prompt.
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: true,
        activeRoute: .disabled,
        authorizationStatus: .notDetermined
    ) == .none)

    // Server supports APNs / JPush & OS permission not yet asked -> request authorization.
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: true,
        activeRoute: .apns,
        authorizationStatus: .notDetermined
    ) == .requestAuthorizationAndRegister)
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: true,
        activeRoute: .jpush,
        authorizationStatus: .notDetermined
    ) == .requestAuthorizationAndRegister)

    // Already authorized / provisional -> silently register for remote notifications without re-prompting.
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: true,
        activeRoute: .apns,
        authorizationStatus: .authorized
    ) == .registerForRemoteNotificationsSilently)
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: true,
        activeRoute: .apns,
        authorizationStatus: .provisional
    ) == .registerForRemoteNotificationsSilently)

    // Denied -> do not spam prompts.
    #expect(PushPermissionPolicy.action(
        isSignedIn: true,
        pushEnabledByUser: true,
        activeRoute: .apns,
        authorizationStatus: .denied
    ) == .none)
}

@Test("SessionInterruptTracker non-consuming peek preserves subsequent consumeIfRecent")
func sessionInterruptTrackerPeekPreservesConsume() {
    var tracker = SessionInterruptTracker(clock: FakeClockService())
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    tracker.markInterrupted(deviceID: "dev-1", sessionID: "s1", now: t0)

    #expect(tracker.isRecentlyInterrupted(deviceID: "dev-1", sessionID: "s1", now: t0.addingTimeInterval(3)) == true)
    #expect(tracker.consumeIfRecent(deviceID: "dev-1", sessionID: "s1", now: t0.addingTimeInterval(4)) == true)
    #expect(tracker.isRecentlyInterrupted(deviceID: "dev-1", sessionID: "s1", now: t0.addingTimeInterval(5)) == false)
}

@Test("MobileLoginPayload, OIDC AuthConfigResponse, and UserView decode v3 contracts")
func mobileLoginAndAuthContractDecoding() throws {
    let v3QR = Data("""
    {
      "type": "agents-anywhere.mobile-login",
      "version": 3,
      "serverUrl": "https://v3.agents-anywhere.com/api/control",
      "userId": "usr_42",
      "userLabel": "Alice · alice@example.com",
      "loginToken": "aaml_0123456789abcdef0123456789abcdef",
      "expiresAt": "2026-12-11T04:00:00Z"
    }
    """.utf8)
    let decodedV3 = try JSONDecoder().decode(MobileLoginPayload.self, from: v3QR)
    #expect(decodedV3.isSupportedMobileLoginCode)
    #expect(decodedV3.serverURL == "https://v3.agents-anywhere.com/api/control")
    #expect(decodedV3.userID == "usr_42")
    #expect(decodedV3.userLabel == "Alice · alice@example.com")

    let v1QR = Data("""
    {
      "type": "agents-anywhere.mobile-login",
      "version": 1,
      "webUrl": "https://web.example.com",
      "userId": "usr_legacy",
      "loginToken": "aaml_legacy_0123456789abcdef"
    }
    """.utf8)
    let decodedV1 = try JSONDecoder().decode(MobileLoginPayload.self, from: v1QR)
    #expect(decodedV1.isSupportedMobileLoginCode)
    #expect(decodedV1.serverURL == "https://web.example.com")
    #expect(decodedV1.userLabel == "usr_legacy")

    let oidcConfig = Data("""
    {
      "auth_mode": "oidc",
      "needs_bootstrap": false,
      "registration_open": false,
      "oauth_enabled": true,
      "oauth_provider_label": "Anywhere Account",
      "oidc": {
        "issuer": "https://account.agents-anywhere.com",
        "client_id": "aa-v3",
        "scopes": "openid profile email"
      },
      "server_time": "2026-12-11T03:00:00Z"
    }
    """.utf8)
    let cfg = try JSONDecoder().decode(AuthConfigResponse.self, from: oidcConfig)
    #expect(cfg.authMode == "oidc")
    #expect(cfg.oidc?.scopes == "openid profile email")

    let userJSON = Data("""
    {
      "id": "usr_admin",
      "email": null,
      "display_name": "Admin",
      "avatar": "https://example.com/a.png",
      "role": "admin",
      "created_at": "2026-12-11T00:00:00Z",
      "plan": "pro",
      "entitlements": { "aa.max_devices": 8 }
    }
    """.utf8)
    let user = try JSONDecoder().decode(UserView.self, from: userJSON)
    #expect(user.isAdmin == true)
    #expect(user.email == "")
    #expect(user.label == "Admin")
    #expect(user.plan == "pro")
    #expect(user.entitlements?["aa.max_devices"]?.intValue == 8)
}

@Test("BridgeOutboundQueue coalesces consecutive item_upsert bursts without reordering across control events")
func bridgeQueueCoalescesItemUpserts() {
    let queue = BridgeOutboundQueue()
    _ = queue.markReady()

    func makeUpsert(itemID: String, text: String) -> NativeToWebMessage {
        .aapEvent(
            deviceID: "dev1",
            sessionID: "ses1",
            event: .object([
                "type": .string("item_upsert"),
                "turn_id": .string("turn1"),
                "item": .object([
                    "id": .string(itemID),
                    "type": .string("message"),
                    "text": .string(text),
                ]),
            ])
        )
    }

    // Three bursts for item A + one for item B in the same frame coalesce to 2 events (latest A + B).
    queue.enqueue(makeUpsert(itemID: "itemA", text: "hel"))
    queue.enqueue(makeUpsert(itemID: "itemA", text: "hello "))
    queue.enqueue(makeUpsert(itemID: "itemB", text: "tool"))
    queue.enqueue(makeUpsert(itemID: "itemA", text: "hello world"))

    let batch = queue.flushIfReady()
    let msgs = batch?["messages"]?.arrayValue
    #expect(msgs?.count == 2)
    #expect(msgs?[0]["event"]?["item"]?["text"]?.stringValue == "hello world")
    #expect(msgs?[1]["event"]?["item"]?["text"]?.stringValue == "tool")

    // A non-item_upsert event (e.g. session_upsert) acts as an ordering barrier.
    queue.enqueue(makeUpsert(itemID: "itemA", text: "before"))
    queue.enqueue(.aapEvent(
        deviceID: "dev1",
        sessionID: "ses1",
        event: .object(["type": .string("session_upsert")])
    ))
    queue.enqueue(makeUpsert(itemID: "itemA", text: "after"))
    let barrierBatch = queue.flushIfReady()
    #expect(barrierBatch?["messages"]?.arrayValue?.count == 3)
}

@Test func aapSessionDecodesCodexProviderLockAndLegacyPayloadsCleanly() throws {
    let lockedJSON = """
    {
      "id": "codex:t-1",
      "agent": { "id": "codex", "title": "Codex" },
      "title": "Old AA Thread",
      "cwd": "/tmp/repo",
      "status": "idle",
      "created_at": "2026-12-16T00:00:00Z",
      "updated_at": "2026-12-16T00:00:10Z",
      "capabilities": {
        "send": { "supported": true, "available": false, "reason": "model_provider_not_configured" },
        "fork": { "supported": true, "available": true }
      },
      "ext": {
        "codex/thread_model_provider": "aa",
        "codex/active_model_provider": "custom",
        "codex/available_model_providers": [
          { "id": "custom", "name": "custom" },
          { "id": "openai", "name": "OpenAI" }
        ]
      }
    }
    """
    let locked = try JSONDecoder().decode(AAPSession.self, from: Data(lockedJSON.utf8))
    #expect(locked.isProviderUnavailable == true)
    #expect(locked.providerLock?.threadProvider == "aa")
    #expect(locked.providerLock?.activeProvider == "custom")
    #expect(locked.providerLock?.availableProviders == [
        AAPProviderOption(id: "custom", name: "custom"),
        AAPProviderOption(id: "openai", name: "OpenAI"),
    ])

    // Backward-compat: older payloads missing ext decode without error.
    let legacyJSON = """
    {
      "id": "codex:t-2",
      "agent": { "id": "codex", "title": "Codex" },
      "title": "Legacy Locked",
      "status": "idle",
      "created_at": "2026-12-16T00:00:00Z",
      "updated_at": "2026-12-16T00:00:10Z",
      "capabilities": {
        "send": { "supported": true, "available": false, "reason": "model_provider_not_configured" }
      }
    }
    """
    let legacy = try JSONDecoder().decode(AAPSession.self, from: Data(legacyJSON.utf8))
    #expect(legacy.isProviderUnavailable == true)
    #expect(legacy.providerLock?.threadProvider == nil)
    #expect(legacy.providerLock?.availableProviders.isEmpty == true)
}
