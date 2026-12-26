// Bonjour (`_agents-anywhere._tcp`) LAN device discovery backed by `Network.NWBrowser`
// and `NetService` address resolution (never initiates a TCP connection during discovery).
//
// Consumed exclusively by `IOSLanDiscoveryService` to emit canonical `LanDiscoverySnapshot`
// values with explicit `LanDiscoveryAvailability` capability states.

import AAClientCore
import Darwin
import Foundation
import Network

@MainActor
final class LanBonjourBrowser: NSObject {
    private let serviceType: String
    private let onSnapshot: @Sendable (LanDiscoverySnapshot) -> Void

    nonisolated(unsafe) private var browser: NWBrowser?
    nonisolated(unsafe) private var activeResolvers: [String: NetService] = [:]
    private var resolverGenerations: [ObjectIdentifier: UInt64] = [:]
    private let tracker = LanDiscoverySessionTracker(deduplicateByDeviceOrAddress: false)

    init(
        serviceType: String = AppChannelConfig.current.lanBonjourServiceType,
        onSnapshot: @escaping @Sendable (LanDiscoverySnapshot) -> Void
    ) {
        let trimmed = serviceType.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty
            ? AppChannelConfig.current.lanBonjourServiceType
            : (trimmed.hasSuffix(".") ? String(trimmed.dropLast()) : trimmed)
        self.serviceType = normalized
        self.onSnapshot = onSnapshot
        super.init()
    }

    func start() {
        stop(emitIdle: false)
        let (generation, initialSnapshot) = tracker.beginSession()

        let descriptor = NWBrowser.Descriptor.bonjourWithTXTRecord(
            type: serviceType,
            domain: nil
        )
        let params = NWParameters()
        params.includePeerToPeer = false

        let next = NWBrowser(for: descriptor, using: params)
        next.stateUpdateHandler = { [weak self] state in
            Task { @MainActor [weak self] in
                guard let self, self.browser === next, self.tracker.isCurrent(generation) else { return }
                let snap: LanDiscoverySnapshot?
                switch state {
                case .ready:
                    snap = self.tracker.updateStatus(
                        generation: generation,
                        availability: .active,
                        errorMessage: nil
                    )
                case .waiting(let err):
                    if Self.isPolicyDenied(err) {
                        snap = self.tracker.updateStatus(
                            generation: generation,
                            availability: .permissionDenied,
                            errorMessage: "未获得本地网络权限，请在系统设置中允许访问本地网络，或改用扫码 / 手动输入地址连接。"
                        )
                    } else {
                        snap = self.tracker.updateStatus(
                            generation: generation,
                            availability: .unavailable,
                            errorMessage: err.localizedDescription
                        )
                    }
                case .failed(let err):
                    if Self.isPolicyDenied(err) {
                        snap = self.tracker.updateStatus(
                            generation: generation,
                            availability: .permissionDenied,
                            errorMessage: "未获得本地网络权限，请在系统设置中允许访问本地网络，或改用扫码 / 手动输入地址连接。"
                        )
                    } else {
                        snap = self.tracker.updateStatus(
                            generation: generation,
                            availability: .unavailable,
                            errorMessage: err.localizedDescription
                        )
                    }
                case .cancelled:
                    snap = self.tracker.updateStatus(
                        generation: generation,
                        availability: .idle,
                        errorMessage: nil
                    )
                default:
                    snap = nil
                }
                if let snap {
                    self.onSnapshot(snap)
                }
            }
        }

        next.browseResultsChangedHandler = { [weak self] results, _ in
            Task { @MainActor [weak self] in
                guard let self, self.browser === next, self.tracker.isCurrent(generation) else { return }
                self.reconcile(results: results, generation: generation)
            }
        }

        browser = next
        next.start(queue: .main)
        onSnapshot(initialSnapshot)
    }

    func stop(emitIdle: Bool = true) {
        browser?.stateUpdateHandler = nil
        browser?.browseResultsChangedHandler = nil
        browser?.cancel()
        browser = nil
        for resolver in activeResolvers.values {
            resolver.delegate = nil
            resolver.stop()
        }
        activeResolvers.removeAll()
        resolverGenerations.removeAll()
        // Always bump browseGeneration and clear cached peers so late callbacks cannot leak or pollute.
        if let idleSnapshot = tracker.endSession(emitIdle: emitIdle) {
            onSnapshot(idleSnapshot)
        }
    }

    deinit {
        browser?.cancel()
        for resolver in activeResolvers.values {
            resolver.delegate = nil
            resolver.stop()
        }
    }

    // MARK: - Result Reconciliation

    private func reconcile(results: Set<NWBrowser.Result>, generation: UInt64) {
        guard browser != nil, tracker.isCurrent(generation) else { return }
        var nextPeers: [String: LanDiscoveredPeer] = [:]
        var toResolve: [(key: String, name: String, type: String, domain: String)] = []

        for result in results {
            guard case .service(let name, let type, let domain, _) = result.endpoint else {
                continue
            }
            let key = "\(name)|\(type)|\(domain)"

            let txt = Self.parseTXTRecord(result.metadata)
            let deviceID = txt["id"].flatMap { $0.isEmpty ? nil : $0 }
            let cloudDeviceID = txt["cid"].flatMap { $0.isEmpty ? nil : $0 }
            let displayName = txt["name"].flatMap { $0.isEmpty ? nil : $0 } ?? name
            let port = txt["p"].flatMap(Int.init).flatMap { (1...65535).contains($0) ? $0 : nil } ?? LanConstants.defaultPort
            let platform = txt["plat"].flatMap { $0.isEmpty ? nil : $0 }
            let color = txt["c"].flatMap { $0.isEmpty ? nil : $0 }

            let existingEndpoints = tracker.existingEndpoints(generation: generation, key: key)
            nextPeers[key] = LanDiscoveredPeer(
                serviceKey: key,
                serviceName: name,
                deviceID: deviceID,
                displayName: displayName,
                platform: platform,
                color: color,
                port: port,
                endpoints: existingEndpoints,
                cloudDeviceID: cloudDeviceID
            )

            if activeResolvers[key] == nil && existingEndpoints.isEmpty {
                toResolve.append((key: key, name: name, type: type, domain: domain))
            }
        }

        guard let (removedKeys, snapshot) = tracker.reconcilePeers(generation: generation, nextPeers: nextPeers) else {
            return
        }
        for removed in removedKeys {
            if let resolver = activeResolvers.removeValue(forKey: removed) {
                resolverGenerations.removeValue(forKey: ObjectIdentifier(resolver))
                resolver.delegate = nil
                resolver.stop()
            }
        }
        for item in toResolve {
            resolveService(key: item.key, name: item.name, type: item.type, domain: item.domain, generation: generation)
        }
        onSnapshot(snapshot)
    }

    private func resolveService(key: String, name: String, type: String, domain: String, generation: UInt64) {
        guard browser != nil, tracker.isCurrent(generation) else { return }
        let service = NetService(domain: domain, type: type, name: name)
        service.delegate = self
        activeResolvers[key] = service
        resolverGenerations[ObjectIdentifier(service)] = generation
        service.resolve(withTimeout: 3.5)
    }

    private static func parseTXTRecord(_ metadata: NWBrowser.Result.Metadata) -> [String: String] {
        guard case .bonjour(let record) = metadata else { return [:] }
        return record.dictionary
    }

    private static func isPolicyDenied(_ error: NWError) -> Bool {
        if case .dns(let code) = error {
            return code == DNSServiceErrorType(kDNSServiceErr_PolicyDenied)
        }
        return false
    }

    private nonisolated static func extractEndpoints(from service: NetService, fallbackPort: Int) -> [LanEndpointSpec] {
        let port = service.port > 0 ? service.port : fallbackPort
        var ipv4Specs: [LanEndpointSpec] = []
        var ipv6Specs: [LanEndpointSpec] = []
        var seen = Set<String>()

        for addressData in service.addresses ?? [] {
            guard let host = numericHost(from: addressData) else { continue }
            let trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed != "127.0.0.1", trimmed != "::1" else { continue }
            if trimmed.contains("%") || trimmed.lowercased().hasPrefix("fe80:") {
                continue
            }
            let dedupe = "\(trimmed.lowercased()):\(port)"
            guard seen.insert(dedupe).inserted else { continue }
            let spec = LanEndpointSpec(
                host: trimmed,
                port: port,
                kind: LanCrypto.inferKind(forHost: trimmed, fallback: .lan).rawValue
            )
            if trimmed.contains(":") {
                ipv6Specs.append(spec)
            } else {
                ipv4Specs.append(spec)
            }
        }

        var result = ipv4Specs + ipv6Specs
        if let rawHost = service.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: ". \t\r\n")),
           !rawHost.isEmpty {
            let dedupe = "\(rawHost.lowercased()):\(port)"
            if seen.insert(dedupe).inserted {
                result.append(LanEndpointSpec(host: rawHost, port: port, kind: "mdns"))
            }
        }
        return result
    }

    private nonisolated static func numericHost(from data: Data) -> String? {
        data.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.baseAddress else { return nil }
            let sockaddrPtr = base.assumingMemoryBound(to: sockaddr.self)
            let family = Int32(sockaddrPtr.pointee.sa_family)
            guard family == AF_INET || family == AF_INET6 else { return nil }

            var hostBuffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let err = getnameinfo(
                sockaddrPtr,
                socklen_t(data.count),
                &hostBuffer,
                socklen_t(hostBuffer.count),
                nil,
                0,
                NI_NUMERICHOST
            )
            guard err == 0 else { return nil }
            return String(cString: hostBuffer)
        }
    }
}

extension LanBonjourBrowser: NetServiceDelegate {
    nonisolated func netServiceDidResolveAddress(_ sender: NetService) {
        let key = "\(sender.name)|\(sender.type)|\(sender.domain)"
        let resolvedPort = sender.port > 0 ? sender.port : LanConstants.defaultPort
        let resolved = Self.extractEndpoints(from: sender, fallbackPort: resolvedPort)
        let senderID = ObjectIdentifier(sender)
        sender.delegate = nil
        sender.stop()
        Task { @MainActor [weak self] in
            guard let self else { return }
            let resolverGen = self.resolverGenerations.removeValue(forKey: senderID)
            guard self.browser != nil,
                  let resolverGen,
                  self.tracker.isCurrent(resolverGen),
                  self.activeResolvers[key].map(ObjectIdentifier.init) == senderID else {
                return
            }
            self.activeResolvers.removeValue(forKey: key)
            if let snap = self.tracker.updatePeerEndpoints(
                generation: resolverGen,
                key: key,
                endpoints: resolved
            ) {
                self.onSnapshot(snap)
            }
        }
    }

    nonisolated func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
        let key = "\(sender.name)|\(sender.type)|\(sender.domain)"
        let senderID = ObjectIdentifier(sender)
        sender.delegate = nil
        sender.stop()
        Task { @MainActor [weak self] in
            guard let self else { return }
            let resolverGen = self.resolverGenerations.removeValue(forKey: senderID)
            guard self.browser != nil,
                  let resolverGen,
                  self.tracker.isCurrent(resolverGen),
                  self.activeResolvers[key].map(ObjectIdentifier.init) == senderID else {
                return
            }
            self.activeResolvers.removeValue(forKey: key)
        }
    }
}
