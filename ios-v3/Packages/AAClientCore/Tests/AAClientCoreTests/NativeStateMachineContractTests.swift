import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private final class ContractNoopRPC: MeshCallRPC, @unchecked Sendable {
    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC { self }
    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String, _ method: String, _ request: Request, as responseType: Response.Type, options: CallOptions
    ) async throws -> Response {
        try JSONValue.object([:]).decode(as: responseType)
    }
    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String, _ method: String, _ request: Request, of itemType: Item.Type, options: CallOptions
    ) async throws -> ServerStream<Item> {
        throw MeshCallError(.methodNotFound, "unused")
    }
    func clientStream<Request: Encodable & Sendable, Items: AsyncSequence & Sendable, Response: Decodable & Sendable>(
        _ service: String, _ method: String, _ request: Request, items: Items, as responseType: Response.Type, options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        throw MeshCallError(.methodNotFound, "unused")
    }
    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String, _ method: String, _ request: Request, input: Input.Type, output: Output.Type, options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        throw MeshCallError(.methodNotFound, "unused")
    }
}

private final class ContractCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var raw = 0
    func increment() { lock.withLock { raw += 1 } }
    var value: Int { lock.withLock { raw } }
}

/// Golden contract tests locking iOS `AAClientCore` Layer 4 state machines 1:1 against
/// `alpha/contracts/aa-v3/native-state-machines.json` (mirrored by Android `NativeStateMachineContractTest.kt`).
@Suite("Native State Machine Golden Contract")
struct NativeStateMachineContractTests {

    private static func loadContractRoot() throws -> [String: Any] {
        let alphaDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AAClientCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // AAClientCore
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // ios-alpha
            .deletingLastPathComponent() // alpha
        let contractURL = alphaDir.appendingPathComponent("contracts/aa-v3/native-state-machines.json")
        let data = try Data(contentsOf: contractURL)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NSError(domain: "NativeStateMachineContractTests", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Expected top-level JSON object in \(contractURL.path)"
            ])
        }
        return root
    }

    @Test("conversation_sync golden vectors match ConversationSyncStateMachine 1:1")
    func conversationSyncVectors() throws {
        let root = try Self.loadContractRoot()
        #expect(root["version"] as? Int == 1)
        let scenarios = try #require(root["conversation_sync"] as? [[String: Any]])
        #expect(scenarios.count >= 5)

        for scenario in scenarios {
            let name = try #require(scenario["name"] as? String)
            let steps = try #require(scenario["steps"] as? [[String: Any]])
            #expect(!steps.isEmpty, "Scenario \(name) must have steps")

            var sm = ConversationSyncStateMachine()
            for (index, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                let settled: Bool
                switch event {
                case "begin_foreground_resume":
                    sm.beginForegroundResume(
                        hasExistingSnapshot: try #require(step["has_existing_snapshot"] as? Bool),
                        streamAlive: try #require(step["stream_alive"] as? Bool)
                    )
                    settled = false
                case "begin_manual_reconnect":
                    sm.beginManualReconnect(
                        hasExistingSnapshot: try #require(step["has_existing_snapshot"] as? Bool)
                    )
                    settled = false
                case "handle_stream_opened":
                    sm.handleStreamOpened(
                        hasExistingSnapshot: try #require(step["has_existing_snapshot"] as? Bool)
                    )
                    settled = false
                case "handle_snapshot_received":
                    let loadState = step["load_state"] as? String
                    settled = sm.handleSnapshotReceived(loadState: loadState)
                case "handle_load_state_event":
                    let loadState = try #require(step["load_state"] as? String)
                    settled = sm.handleLoadStateEvent(loadState)
                case "handle_transport_dropped":
                    sm.handleTransportDropped(
                        deviceOnline: try #require(step["device_online"] as? Bool)
                    )
                    settled = false
                case "reset_to_live":
                    sm.resetToLive()
                    settled = false
                default:
                    Issue.record("Unknown conversation_sync event: \(event)")
                    return
                }

                let expect = try #require(step["expect"] as? [String: Any])
                let label = "conversation_sync[\(name)]#\(index)(\(event))"
                let (phaseWire, afterReconnect): (String, Bool) = switch sm.phase {
                case .live: ("live", false)
                case .reconnecting: ("reconnecting", false)
                case .syncing(let after): ("syncing", after)
                }
                #expect(phaseWire == (expect["phase"] as? String), "\(label) phase")
                #expect(afterReconnect == (expect["after_reconnect"] as? Bool), "\(label) after_reconnect")
                #expect(sm.awaitingFreshSnapshot == (expect["awaiting_fresh_snapshot"] as? Bool), "\(label) awaiting_fresh_snapshot")
                #expect(sm.phase.isVisibleBanner == (expect["is_visible_banner"] as? Bool), "\(label) is_visible_banner")
                #expect(sm.phase.showsRetryAction == (expect["shows_retry_action"] as? Bool), "\(label) shows_retry_action")
                #expect(settled == (expect["settled"] as? Bool), "\(label) settled")
            }
        }
    }

    @Test("device_topology_route golden vectors match DeviceTopologyStateMachine 1:1")
    func deviceTopologyRouteVectors() throws {
        let root = try Self.loadContractRoot()
        let scenarios = try #require(root["device_topology_route"] as? [[String: Any]])
        #expect(scenarios.count >= 3)

        for scenario in scenarios {
            let name = try #require(scenario["name"] as? String)
            let steps = try #require(scenario["steps"] as? [[String: Any]])
            #expect(!steps.isEmpty, "Scenario \(name) must have steps")

            var sm = DeviceTopologyStateMachine()
            for (index, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                let transition: TopologyTransition
                switch event {
                case "set_cloud_devices":
                    let rawDevices = try #require(step["devices"] as? [[String: Any]])
                    let inputs = try rawDevices.map { d in
                        CloudDeviceInput(
                            deviceID: try #require(d["device_id"] as? String),
                            online: try #require(d["online"] as? Bool)
                        )
                    }
                    transition = sm.setCloudDevices(inputs)
                case "set_direct_lan_devices":
                    let rawDevices = try #require(step["devices"] as? [[String: Any]])
                    let inputs = try rawDevices.map { d in
                        DirectLanDeviceInput(
                            deviceID: try #require(d["device_id"] as? String),
                            reachable: try #require(d["reachable"] as? Bool)
                        )
                    }
                    transition = sm.setDirectLanDevices(inputs)
                case "set_relayed_lan_peers":
                    let rawPeers = try #require(step["peers"] as? [[String: Any]])
                    let inputs = try rawPeers.map { p in
                        RelayedLanPeerInput(
                            deviceID: try #require(p["device_id"] as? String),
                            relayHostID: try #require(p["relay_host_id"] as? String),
                            reachable: try #require(p["reachable"] as? Bool)
                        )
                    }
                    transition = sm.setRelayedLanPeers(inputs)
                case "set_anti_detour_blocked":
                    transition = sm.setAntiDetourBlocked(
                        deviceID: try #require(step["device_id"] as? String),
                        blocked: try #require(step["blocked"] as? Bool)
                    )
                case "reset_account":
                    transition = sm.resetAccount()
                default:
                    Issue.record("Unknown device_topology_route event: \(event)")
                    return
                }

                let expect = try #require(step["expect"] as? [String: Any])
                let label = "device_topology_route[\(name)]#\(index)(\(event))"
                let expectedRoutes = try #require(expect["routes"] as? [String: String])
                let actualRoutes = transition.routes.mapValues(\.wireValue)
                #expect(actualRoutes == expectedRoutes, "\(label) routes")

                let expectedActive = try #require(expect["active_device_ids"] as? [String])
                #expect(transition.activeDeviceIDs == expectedActive, "\(label) active_device_ids")

                let expectedChanged = try #require(expect["changed_device_ids"] as? [String])
                #expect(transition.changedDeviceIDs == expectedChanged, "\(label) changed_device_ids")
            }
        }
    }

    @Test("account_session_lifecycle golden vectors match AccountSessionStateMachine 1:1")
    func accountSessionLifecycleVectors() throws {
        let root = try Self.loadContractRoot()
        let scenarios = try #require(root["account_session_lifecycle"] as? [[String: Any]])
        #expect(scenarios.count >= 5)

        for scenario in scenarios {
            let name = try #require(scenario["name"] as? String)
            let freshMarginMs = Int64(try #require(scenario["fresh_margin_ms"] as? NSNumber).int64Value)
            let steps = try #require(scenario["steps"] as? [[String: Any]])
            #expect(!steps.isEmpty, "Scenario \(name) must have steps")

            var sm = AccountSessionStateMachine(freshMarginMs: freshMarginMs)
            for (index, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                let decision: AccountLifecycleDecision
                switch event {
                case "request_access_token":
                    decision = sm.requestAccessToken(
                        nowMs: try #require(step["now_ms"] as? NSNumber).int64Value,
                        forceRefresh: try #require(step["force_refresh"] as? Bool)
                    )
                case "sign_in_succeeded":
                    let activateImmediately = (step["activate_immediately"] as? Bool) ?? true
                    decision = sm.signInSucceeded(
                        serverURL: try #require(step["server_url"] as? String),
                        userID: try #require(step["user_id"] as? String),
                        ttlMs: try #require(step["ttl_ms"] as? NSNumber).int64Value,
                        nowMs: try #require(step["now_ms"] as? NSNumber).int64Value,
                        activateImmediately: activateImmediately
                    )
                case "enter_signed_in_workspace":
                    decision = sm.enterSignedInWorkspace()
                case "enter_lan_mode":
                    decision = sm.enterLanMode()
                case "exit_lan_mode":
                    decision = sm.exitLanMode()
                case "rotate_scope":
                    decision = sm.rotateScope(try #require(step["label"] as? String))
                case "refresh_succeeded":
                    decision = sm.refreshSucceeded(
                        ttlMs: try #require(step["ttl_ms"] as? NSNumber).int64Value,
                        nowMs: try #require(step["now_ms"] as? NSNumber).int64Value
                    )
                case "refresh_failed":
                    let statusCode = (step["status_code"] as? NSNumber)?.intValue
                    decision = sm.refreshFailed(statusCode: statusCode)
                case "sign_out":
                    decision = sm.signOut()
                default:
                    Issue.record("Unknown account_session_lifecycle event: \(event)")
                    return
                }

                let expect = try #require(step["expect"] as? [String: Any])
                let label = "account_session_lifecycle[\(name)]#\(index)(\(event))"
                #expect(decision.action.wireValue == (expect["action"] as? String), "\(label) action")
                #expect(decision.snapshot.status.wireValue == (expect["status"] as? String), "\(label) status")
                #expect(decision.snapshot.accountEpoch == (expect["account_epoch"] as? NSNumber)?.int64Value, "\(label) account_epoch")
                let expectedKey = expect["account_scope_key"] as? String
                #expect(decision.snapshot.accountScopeKey == expectedKey, "\(label) account_scope_key")
                #expect(decision.snapshot.refreshInFlight == (expect["refresh_in_flight"] as? Bool), "\(label) refresh_in_flight")
            }
        }
    }

    @Test("device_trust_policy golden vectors match DeviceTrustEvaluator 1:1")
    func deviceTrustPolicyVectors() throws {
        let root = try Self.loadContractRoot()
        let cases = try #require(root["device_trust_policy"] as? [[String: Any]])
        #expect(cases.count >= 10)

        for item in cases {
            let name = try #require(item["name"] as? String)
            let inputObj = try #require(item["input"] as? [String: Any])
            let expect = try #require(item["expect"] as? [String: Any])

            let rawKind = try #require(inputObj["connection_kind"] as? String)
            let kind = try #require(DeviceTrustConnectionKind(rawValue: rawKind))
            let pinned: PinnedTrustSnapshot?
            if let pObj = inputObj["pinned_trust"] as? [String: Any] {
                pinned = PinnedTrustSnapshot(
                    devicePub: try #require(pObj["device_pub"] as? String),
                    requireE2EE: try #require(pObj["require_e2ee"] as? Bool)
                )
            } else {
                pinned = nil
            }

            let decision = DeviceTrustEvaluator.evaluate(
                DeviceTrustInput(
                    deviceID: try #require(inputObj["device_id"] as? String),
                    presence: try #require(inputObj["presence"] as? String),
                    modeHint: inputObj["mode_hint"] as? String,
                    e2ePublicKeyHint: inputObj["e2e_public_key_hint"] as? String,
                    connectionKind: kind,
                    lanDirectRevoked: try #require(inputObj["lan_direct_revoked"] as? Bool),
                    lanRelayHostAccessible: try #require(inputObj["lan_relay_host_accessible"] as? Bool),
                    pinnedTrust: pinned
                )
            )

            let label = "device_trust_policy[\(name)]"
            #expect(decision.paired == (expect["paired"] as? Bool), "\(label) paired")
            #expect(decision.normalDowngraded == (expect["normal_downgraded"] as? Bool), "\(label) normal_downgraded")
            #expect(decision.keyMismatch == (expect["key_mismatch"] as? Bool), "\(label) key_mismatch")
            #expect(decision.downgraded == (expect["downgraded"] as? Bool), "\(label) downgraded")
            #expect(decision.accessible == (expect["accessible"] as? Bool), "\(label) accessible")
            #expect(decision.needsPairing == (expect["needs_pairing"] as? Bool), "\(label) needs_pairing")
            #expect(decision.isolatedSidebar == (expect["isolated_sidebar"] as? Bool), "\(label) isolated_sidebar")
        }
    }

    @Test("conversation_session_scope golden vectors match ConversationSyncService 1:1")
    func conversationSessionScopeVectors() async throws {
        let root = try Self.loadContractRoot()
        let scenarios = try #require(root["conversation_session_scope"] as? [[String: Any]])
        #expect(scenarios.count >= 3)

        func phaseWire(_ phase: ConversationSyncPhase) -> String {
            switch phase {
            case .live: return "live"
            case .reconnecting: return "reconnecting"
            case .syncing: return "syncing"
            }
        }

        for scenario in scenarios {
            let name = try #require(scenario["name"] as? String)
            let steps = try #require(scenario["steps"] as? [[String: Any]])
            #expect(!steps.isEmpty, "Scenario \(name) must have steps")

            let appScope = Scope.root("contract-app-\(name)")
            let clock = FakeClockService()
            try mountPeripheralServices(appScope, http: MockHttpService(), secretStore: InMemorySecretStoreService(), clock: clock)
            let memSecrets = MemorySecretStore()
            let accountSession = try AccountSessionService.fromScope(
                appScope,
                identity: ClientIdentityStore(store: memSecrets),
                fallbackStore: memSecrets
            )
            let svc = ConversationSyncService(appScope: appScope, accountSession: accountSession, clock: clock)
            var refs: [String: ActiveConversationHandle?] = [:]

            for (index, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                let expect = try #require(step["expect"] as? [String: Any])
                let label = "conversation_session_scope[\(name)]#\(index)(\(event))"

                switch event {
                case "account_rotate":
                    _ = accountSession.rotateAccountScope(try #require(step["label"] as? String))
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "dispose_account_scope":
                    accountSession.currentAccountScope?.disposeAsync()
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "dispose_app_scope":
                    appScope.disposeAsync()
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "open_conversation":
                    let windowID = try #require(step["window_id"] as? String)
                    let handle = svc.openConversation(
                        deviceID: try #require(step["device_id"] as? String),
                        sessionID: try #require(step["session_id"] as? String),
                        windowID: windowID
                    )
                    if let ref = step["ref"] as? String {
                        refs[ref] = handle
                    }
                    #expect((handle != nil) == (expect["opened"] as? Bool), "\(label) opened")
                    #expect(phaseWire(handle?.currentPhase ?? .live) == (expect["phase"] as? String), "\(label) phase")
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "begin_manual_reconnect":
                    let windowID = try #require(step["window_id"] as? String)
                    let phase = svc.conversation(windowID: windowID)?
                        .beginManualReconnect(hasExistingSnapshot: try #require(step["has_existing_snapshot"] as? Bool))
                        ?? .live
                    #expect(phaseWire(phase) == (expect["phase"] as? String), "\(label) phase")
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "stale_handle_snapshot":
                    let ref = try #require(step["ref"] as? String)
                    let handle = try #require(refs[ref] ?? nil, "\(label) missing ref \(ref)")
                    let loadState = step["load_state"] as? String
                    let settled = handle.handleSnapshotReceived(loadState: loadState)
                    let scheduled = handle.scheduleSyncClear {} != nil
                    let checkWin = try #require(step["check_window_id"] as? String)
                    #expect(handle.isLive == (expect["handle_live"] as? Bool), "\(label) handle_live")
                    #expect(settled == (expect["settled"] as? Bool), "\(label) settled")
                    #expect(scheduled == (expect["scheduled_clear"] as? Bool), "\(label) scheduled_clear")
                    #expect(phaseWire(svc.conversation(windowID: checkWin)?.currentPhase ?? .live) == (expect["window_phase"] as? String), "\(label) window_phase")
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "close_conversation":
                    let windowID = try #require(step["window_id"] as? String)
                    let matchingRef = step["if_matching_ref"] as? String
                    let matchingHandle = matchingRef.flatMap { refs[$0] ?? nil }
                    svc.closeConversation(windowID: windowID, ifMatching: matchingHandle)
                    #expect(svc.activeConversationCount == (expect["active_count"] as? NSNumber)?.intValue, "\(label) active_count")
                    #expect(svc.activeWindowIDs.sorted() == (expect["live_windows"] as? [String]), "\(label) live_windows")
                case "check_handle":
                    let ref = try #require(step["ref"] as? String)
                    let handle = try #require(refs[ref] ?? nil, "\(label) missing ref \(ref)")
                    #expect(handle.isLive == (expect["handle_live"] as? Bool), "\(label) handle_live")
                    #expect(phaseWire(handle.currentPhase) == (expect["phase"] as? String), "\(label) phase")
                default:
                    Issue.record("Unknown conversation_session_scope event: \(event)")
                    return
                }
            }
            await appScope.dispose()
        }
    }

    @Test("device_scope_lifecycle golden vectors match DeviceTopologyService and WorkspaceSyncService 1:1")
    func deviceScopeLifecycleVectors() async throws {
        let root = try Self.loadContractRoot()
        let scenarios = try #require(root["device_scope_lifecycle"] as? [[String: Any]])
        #expect(scenarios.count >= 3)

        func awaitCondition(_ predicate: @Sendable () -> Bool) async {
            for _ in 0..<5_000 {
                if predicate() { return }
                await Task.yield()
                try? await Task.sleep(for: .milliseconds(1))
            }
        }

        for scenario in scenarios {
            let name = try #require(scenario["name"] as? String)
            let steps = try #require(scenario["steps"] as? [[String: Any]])
            #expect(!steps.isEmpty, "Scenario \(name) must have steps")

            let appScope = Scope.root("contract-dev-\(name)")
            let clock = FakeClockService()
            try mountPeripheralServices(appScope, http: MockHttpService(), secretStore: InMemorySecretStoreService(), clock: clock)
            let memSecrets = MemorySecretStore()
            let accountSession = try AccountSessionService.fromScope(
                appScope,
                identity: ClientIdentityStore(store: memSecrets),
                fallbackStore: memSecrets
            )
            let topology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { _ in ContractNoopRPC() }
            let workspaceSync = WorkspaceSyncService(
                appScope: appScope,
                accountSession: accountSession,
                deviceTopology: topology,
                clock: clock
            )
            var refs: [String: Scope] = [:]
            let cacheSaveCompleted = ContractCounter()

            for (index, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                let expect = try #require(step["expect"] as? [String: Any])
                let label = "device_scope_lifecycle[\(name)]#\(index)(\(event))"

                switch event {
                case "account_rotate":
                    _ = accountSession.rotateAccountScope(try #require(step["label"] as? String))
                case "reconcile_topology":
                    let cloud = try (try #require(step["cloud"] as? [[String: Any]])).map {
                        CloudDeviceInput(deviceID: try #require($0["device_id"] as? String), online: try #require($0["online"] as? Bool))
                    }
                    let directLan = try (try #require(step["direct_lan"] as? [[String: Any]])).map {
                        DirectLanDeviceInput(deviceID: try #require($0["device_id"] as? String), reachable: try #require($0["reachable"] as? Bool))
                    }
                    let relayedLan = try (try #require(step["relayed_lan"] as? [[String: Any]])).map {
                        RelayedLanPeerInput(
                            deviceID: try #require($0["device_id"] as? String),
                            relayHostID: try #require($0["relay_host_id"] as? String),
                            reachable: try #require($0["reachable"] as? Bool)
                        )
                    }
                    topology.reconcileTopology(cloud: cloud, directLan: directLan, relayedLan: relayedLan)
                    if let capture = step["capture_ref"] as? [String: String] {
                        for (devID, refName) in capture {
                            let scope = try #require(topology.deviceScope(for: devID), "\(label) missing deviceScope(\(devID))")
                            refs[refName] = scope
                        }
                    }
                case "attach_slots":
                    let devID = try #require(step["device_id"] as? String)
                    let (devScope, slots) = try #require(workspaceSync.ensureDeviceSlots(for: devID), "\(label) missing ensureDeviceSlots(\(devID))")
                    if step["session_watch"] as? Bool == true {
                        slots.sessionWatch.replace(under: devScope, name: "sessions-watch:\(devID)") { s in
                            try? await clock.sleep(ms: 60_000, scope: s)
                        }
                    }
                    if step["device_watch"] as? Bool == true {
                        slots.deviceWatch.replace(under: devScope, name: "device-watch:\(devID)") { s in
                            try? await clock.sleep(ms: 60_000, scope: s)
                        }
                    }
                    if let delayMs = (step["cache_save_delay_ms"] as? NSNumber)?.int64Value {
                        slots.cacheSave.replace(under: devScope, name: "cache-save:\(devID)") { s in
                            do {
                                try await clock.sleep(ms: delayMs, scope: s)
                                if !Task.isCancelled && !s.isDisposed && !devScope.isDisposed {
                                    cacheSaveCompleted.increment()
                                }
                            } catch {}
                        }
                    }
                case "pause_device_settings":
                    workspaceSync.pauseDeviceSettingsWatchers()
                case "pause_all_watch_loops":
                    workspaceSync.pauseAllWatchLoopsForBackground()
                case "advance_clock":
                    clock.advanceBy(try #require((step["ms"] as? NSNumber)?.int64Value))
                    await Task.yield()
                default:
                    Issue.record("Unknown device_scope_lifecycle event: \(event)")
                    return
                }

                if let expectedSleeps = (expect["pending_sleeps"] as? NSNumber)?.intValue {
                    await awaitCondition { clock.pendingSleepCount == expectedSleeps }
                    #expect(clock.pendingSleepCount == expectedSleeps, "\(label) pending_sleeps")
                }
                if let expectedCount = (expect["active_scope_count"] as? NSNumber)?.intValue {
                    #expect(topology.activeDeviceScopeCount == expectedCount, "\(label) active_scope_count")
                }
                if let expectedRoutes = expect["routes"] as? [String: String] {
                    for (devID, routeWire) in expectedRoutes {
                        #expect(topology.effectiveRoute(for: devID).wireValue == routeWire, "\(label) route[\(devID)]")
                    }
                }
                if let expectedLive = expect["scope_live"] as? [String: Bool] {
                    for (devID, isLive) in expectedLive {
                        #expect((topology.deviceScope(for: devID)?.isLive == true) == isLive, "\(label) scope_live[\(devID)]")
                    }
                }
                if let expectedRpc = expect["rpc_mounted"] as? [String: Bool] {
                    for (devID, mounted) in expectedRpc {
                        #expect((topology.deviceClient(for: devID) != nil) == mounted, "\(label) rpc_mounted[\(devID)]")
                    }
                }
                if let expectedRefLive = expect["ref_live"] as? [String: Bool] {
                    for (refName, isLive) in expectedRefLive {
                        let scope = try #require(refs[refName], "\(label) missing ref \(refName)")
                        #expect(scope.isLive == isLive, "\(label) ref_live[\(refName)]")
                        if !isLive {
                            #expect(scope.abortListenerCountForTest == 0, "\(label) ref abort leaks[\(refName)]")
                        }
                    }
                }
                if let expectedSame = expect["same_scope_as_ref"] as? [String: String] {
                    for (devID, refName) in expectedSame {
                        let expectedScope = try #require(refs[refName], "\(label) missing ref \(refName)")
                        #expect(topology.deviceScope(for: devID) === expectedScope, "\(label) same_scope_as_ref[\(devID)]")
                    }
                }
                if let expectedSess = expect["session_watch_active"] as? [String: Bool] {
                    for (devID, active) in expectedSess {
                        #expect(workspaceSync.isSessionWatchActive(for: devID) == active, "\(label) session_watch_active[\(devID)]")
                    }
                }
                if let expectedDev = expect["device_watch_active"] as? [String: Bool] {
                    for (devID, active) in expectedDev {
                        #expect(workspaceSync.isDeviceWatchActive(for: devID) == active, "\(label) device_watch_active[\(devID)]")
                    }
                }
                if let expectedCache = expect["cache_save_active"] as? [String: Bool] {
                    for (devID, active) in expectedCache {
                        #expect(workspaceSync.isCacheSaveActive(for: devID) == active, "\(label) cache_save_active[\(devID)]")
                    }
                }
                if let expectedCompleted = (expect["cache_save_completed"] as? NSNumber)?.intValue {
                    await awaitCondition { cacheSaveCompleted.value >= expectedCompleted }
                    #expect(cacheSaveCompleted.value == expectedCompleted, "\(label) cache_save_completed")
                }
            }
            await appScope.dispose()
            #expect(appScope.abortListenerCountForTest == 0, "device_scope_lifecycle[\(name)] appScope abort leak")
        }
    }

    @Test("bridge_transport_lifecycle golden vectors match BridgeTransportDispatcher 1:1")
    func bridgeTransportLifecycleVectors() async throws {
        let root = try Self.loadContractRoot()
        let scenarios = try #require(root["bridge_transport_lifecycle"] as? [[String: Any]])
        #expect(scenarios.count >= 3)

        final class MessageSink: @unchecked Sendable {
            private let lock = NSLock()
            private var items: [NativeToWebMessage] = []
            func append(_ msg: NativeToWebMessage) { lock.withLock { items.append(msg) } }
            var count: Int { lock.withLock { items.count } }
            var last: NativeToWebMessage? { lock.withLock { items.last } }
        }

        func awaitCondition(_ predicate: @Sendable () -> Bool) async {
            for _ in 0..<5_000 {
                if predicate() { return }
                await Task.yield()
                try? await Task.sleep(for: .milliseconds(1))
            }
        }

        for scenario in scenarios {
            let name = try #require(scenario["name"] as? String)
            let steps = try #require(scenario["steps"] as? [[String: Any]])
            #expect(!steps.isEmpty, "Scenario \(name) must have steps")

            let bridgeScope = Scope.root("contract-bridge-\(name)")
            let sink = MessageSink()
            let unaryStarted = ContractCounter()
            let unaryCancelled = ContractCounter()
            let streamStarted = ContractCounter()
            let streamCancelled = ContractCounter()
            let httpStarted = ContractCounter()
            let httpCancelled = ContractCounter()
            let terminalsDisposed = ContractCounter()

            let dispatcher = BridgeTransportDispatcher(
                bridgeScope: bridgeScope,
                sendToWeb: { sink.append($0) },
                invokeUnary: { _, _, _, payload in
                    unaryStarted.increment()
                    let mode: String
                    if case .object(let obj) = payload, let raw = obj["mode"]?.stringValue {
                        mode = raw
                    } else {
                        mode = "ok"
                    }
                    if mode == "hang" {
                        do {
                            try await Task.sleep(for: .seconds(60))
                        } catch {
                            unaryCancelled.increment()
                            throw error
                        }
                    }
                    return .object(["ok": .bool(true)])
                },
                openStream: { _, _, _, _ in
                    AsyncThrowingStream { continuation in
                        streamStarted.increment()
                        continuation.onTermination = { _ in
                            streamCancelled.increment()
                        }
                    }
                },
                proxyHTTP: { _, _, headers, _ in
                    httpStarted.increment()
                    if headers["x-mode"] == "hang" {
                        do {
                            try await Task.sleep(for: .seconds(60))
                        } catch {
                            httpCancelled.increment()
                            throw error
                        }
                    }
                    return ProxiedHTTPResponse(status: 200, headers: [:], body: Data())
                },
                onDisposeTerminals: {
                    terminalsDisposed.increment()
                }
            )

            for (index, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                let expect = try #require(step["expect"] as? [String: Any])
                let label = "bridge_transport_lifecycle[\(name)]#\(index)(\(event))"

                switch event {
                case "rpc_unary_start":
                    let mode = (step["mode"] as? String) ?? "ok"
                    dispatcher.handle(.rpcUnary(
                        reqID: try #require(step["id"] as? String),
                        deviceID: "dev-1",
                        service: try #require(step["service"] as? String),
                        method: try #require(step["method"] as? String),
                        payload: .object(["mode": .string(mode)])
                    ))
                case "rpc_unary_cancel":
                    dispatcher.handle(.rpcUnaryCancel(id: try #require(step["id"] as? String)))
                case "rpc_stream_open":
                    dispatcher.handle(.rpcStreamOpen(
                        streamID: try #require(step["id"] as? String),
                        deviceID: "dev-1",
                        service: try #require(step["service"] as? String),
                        method: try #require(step["method"] as? String),
                        payload: .object([:])
                    ))
                case "http_start":
                    let mode = (step["mode"] as? String) ?? "ok"
                    dispatcher.handle(.httpRequest(
                        reqID: try #require(step["id"] as? String),
                        method: "GET",
                        path: try #require(step["path"] as? String),
                        headers: ["x-mode": mode],
                        bodyBase64: nil
                    ))
                case "http_cancel":
                    dispatcher.handle(.httpCancel(id: try #require(step["id"] as? String)))
                case "reset_route_scope":
                    dispatcher.resetRouteScope()
                case "dispose_bridge_scope":
                    await bridgeScope.dispose()
                default:
                    Issue.record("Unknown bridge_transport_lifecycle event: \(event)")
                    return
                }

                if let want = (expect["in_flight_unary"] as? NSNumber)?.intValue {
                    if want > 0 { await awaitCondition { unaryStarted.value >= want } }
                    #expect(unaryStarted.value == want, "\(label) in_flight_unary")
                }
                if let want = (expect["cancelled_unary"] as? NSNumber)?.intValue {
                    await awaitCondition { unaryCancelled.value >= want }
                    #expect(unaryCancelled.value == want, "\(label) cancelled_unary")
                }
                if let want = (expect["in_flight_stream"] as? NSNumber)?.intValue {
                    if want > 0 { await awaitCondition { streamStarted.value >= want } }
                    #expect(streamStarted.value == want, "\(label) in_flight_stream")
                }
                if let want = (expect["cancelled_stream"] as? NSNumber)?.intValue {
                    await awaitCondition { streamCancelled.value >= want }
                    #expect(streamCancelled.value == want, "\(label) cancelled_stream")
                }
                if let want = (expect["in_flight_http"] as? NSNumber)?.intValue {
                    if want > 0 { await awaitCondition { httpStarted.value >= want } }
                    #expect(httpStarted.value == want, "\(label) in_flight_http")
                }
                if let want = (expect["cancelled_http"] as? NSNumber)?.intValue {
                    await awaitCondition { httpCancelled.value >= want }
                    #expect(httpCancelled.value == want, "\(label) cancelled_http")
                }
                if let want = (expect["emitted_count"] as? NSNumber)?.intValue {
                    if want > 0 { await awaitCondition { sink.count >= want } }
                    #expect(sink.count == want, "\(label) emitted_count")
                }
                if let want = (expect["terminals_disposed_count"] as? NSNumber)?.intValue {
                    if want > 0 { await awaitCondition { terminalsDisposed.value >= want } }
                    #expect(terminalsDisposed.value == want, "\(label) terminals_disposed_count")
                }
                if let want = expect["bridge_disposed"] as? Bool {
                    #expect(bridgeScope.isDisposed == want, "\(label) bridge_disposed")
                }
                if let want = (expect["abort_listener_leaks"] as? NSNumber)?.intValue {
                    #expect(bridgeScope.abortListenerCountForTest == want, "\(label) abort_listener_leaks")
                }
                if let want = expect["last_ok"] as? Bool {
                    if case .rpcUnaryResult(_, let ok, _, _, _) = sink.last {
                        #expect(ok == want, "\(label) last_ok")
                    } else {
                        Issue.record("\(label) expected rpcUnaryResult, got \(String(describing: sink.last))")
                    }
                }
                if let want = expect["last_error_code"] as? String {
                    let code: String? = switch sink.last {
                    case .rpcUnaryResult(_, _, _, let errCode, _): errCode
                    case .rpcStreamClose(_, let errCode, _): errCode
                    default: nil
                    }
                    #expect(code == want, "\(label) last_error_code")
                }
            }
            await bridgeScope.dispose()
            #expect(bridgeScope.abortListenerCountForTest == 0, "bridge_transport_lifecycle[\(name)] abort leak")
        }
    }

    @Test("watch_retry_and_error_classification golden vectors match WatchErrorClassifier and WatchBackoffController 1:1")
    func watchRetryAndErrorClassificationVectors() throws {
        let root = try Self.loadContractRoot()
        let section = try #require(root["watch_retry_and_error_classification"] as? [String: Any])
        let errorCases = try #require(section["error_classification"] as? [[String: Any]])
        #expect(errorCases.count >= 10)

        func kindWire(_ kind: WatchErrorKind) -> String {
            switch kind {
            case .unsupported: return "unsupported"
            case .terminal: return "terminal"
            case .retryable: return "retryable"
            }
        }

        for item in errorCases {
            let name = try #require(item["name"] as? String)
            let errorKind = try #require(item["error_kind"] as? String)
            let code = try #require(item["code"] as? String)
            let expected = try #require(item["expect"] as? String)
            let err: any Error
            switch errorKind {
            case "meshcall":
                switch code {
                case "method_not_found": err = MeshCallError(.methodNotFound, "watch")
                case "permission_denied": err = MeshCallError(.permissionDenied, "denied")
                case "unavailable": err = MeshCallError(.unavailable, "offline")
                default:
                    Issue.record("Unknown meshcall code: \(code)")
                    return
                }
            case "pairing":
                let pairingCode = try #require(PairingErrorCode(rawValue: code), "Unknown pairing code \(code)")
                err = PairingError(pairingCode, code)
            case "generic":
                err = NSError(domain: "ContractTest", code: 1, userInfo: [NSLocalizedDescriptionKey: code])
            default:
                Issue.record("Unknown error_kind: \(errorKind)")
                return
            }
            #expect(kindWire(WatchErrorClassifier.classify(err)) == expected, "error_classification[\(name)]")
        }

        let backoffSeqs = try #require(section["backoff_sequences"] as? [[String: Any]])
        #expect(backoffSeqs.count >= 2)
        for seq in backoffSeqs {
            let name = try #require(seq["name"] as? String)
            let pObj = try #require(seq["policy"] as? [String: Any])
            let fixedJitter = try #require(seq["fixed_jitter_ms"] as? NSNumber).int64Value
            let clock = FakeClockService()
            let controller = WatchBackoffController(
                clock: clock,
                policy: WatchRetryPolicy(
                    initialBackoffMs: try #require(pObj["initial_backoff_ms"] as? NSNumber).int64Value,
                    maxBackoffMs: try #require(pObj["max_backoff_ms"] as? NSNumber).int64Value,
                    healthyResetMs: try #require(pObj["healthy_reset_ms"] as? NSNumber).int64Value,
                    maxJitterMs: try #require(pObj["max_jitter_ms"] as? NSNumber).int64Value
                ),
                jitterProvider: { _ in fixedJitter }
            )
            let steps = try #require(seq["steps"] as? [[String: Any]])
            for (idx, step) in steps.enumerated() {
                let event = try #require(step["event"] as? String)
                switch event {
                case "mark_stream_started":
                    controller.markStreamStarted()
                case "advance_clock":
                    clock.advanceBy(try #require(step["ms"] as? NSNumber).int64Value)
                case "on_event_received":
                    controller.onEventReceived()
                case "reset":
                    controller.reset()
                case "next_delay_ms":
                    let want = try #require(step["expect"] as? NSNumber).int64Value
                    #expect(controller.nextDelayMs() == want, "backoff_sequences[\(name)]#\(idx)")
                default:
                    Issue.record("Unknown backoff event: \(event)")
                    return
                }
            }
        }
    }
}
