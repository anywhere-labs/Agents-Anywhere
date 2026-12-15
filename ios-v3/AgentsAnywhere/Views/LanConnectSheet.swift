// Native LAN / VPN direct-connect & pairing sheet:
//   - Tab 1 (`扫码 / 链接`): QR scanner + paste `aa-lan://v1?...` multi-endpoint pairing URI
//   - Tab 2 (`附近设备`): Live Bonjour (`_agents-anywhere._tcp`) discovery with Anti-Detour greyout
//   - Tab 3 (`手动输入`): Manual `IP / 域名:端口` (LAN, Tailscale, ZeroTier, EasyTier, WireGuard)
//   - Handles both one-time `pair_token` fast pairing and full 8-char safety-code approval.

import AAClientCore
import SwiftUI
import UIKit

enum LanEntryCopy {
    private static var isEnglish: Bool {
        if let appLang = Bundle.main.preferredLocalizations.first?.lowercased() {
            if appLang.hasPrefix("zh") { return false }
            if appLang.hasPrefix("en") { return true }
        }
        return Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true
    }

    static var useOnLocalNetwork: String {
        isEnglish ? "Use on Local Network" : "在局域网内使用"
    }
}

struct LanConnectSheet: View {
    @Bindable var model: AppModel
    var fromSignIn: Bool = false

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    enum EntryTab: String, CaseIterable, Identifiable {
        case scan
        case nearby
        case manual

        var id: String { rawValue }

        var title: String {
            switch self {
            case .scan: return "扫码 / 链接"
            case .nearby: return "附近设备"
            case .manual: return "手动输入"
            }
        }
    }

    enum PairingPhase {
        case browse
        case connecting(label: String)
        case confirmSAS(LanSASChallenge)
        case verifying(deviceName: String, sasCode: String?)
        case connected(LanDirectDeviceRecord)
        case failed(String)
    }

    @State private var selectedTab: EntryTab = .nearby
    @State private var phase: PairingPhase = .browse
    @State private var uriInput = ""
    @State private var manualHostInput = ""
    @State private var showsCameraScanner = false
    @State private var scannerError: String?
    @State private var browser = LanBonjourBrowser()
    @State private var pairingTask: Task<Void, Never>?

    private var knownFirstLevelIDs: Set<String> {
        model.firstLevelKnownDeviceIDs()
    }

    var body: some View {
        NavigationStack {
            Group {
                switch phase {
                case .browse:
                    browseContent
                case .connecting(let label):
                    connectingStateView(label: label)
                case .confirmSAS(let challenge):
                    confirmSASView(challenge)
                case .verifying(let deviceName, let sasCode):
                    verifyingStateView(deviceName: deviceName, sasCode: sasCode)
                case .connected(let record):
                    connectedSuccessView(record)
                case .failed(let message):
                    failedStateView(message: message)
                }
            }
            .navigationTitle(fromSignIn ? LanEntryCopy.useOnLocalNetwork : "添加内网设备")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar {
                    pairingTask?.cancel()
                    browser.stop()
                    dismiss()
                }
            }
        }
        .appSheetPresentation(.expanded)
        .sheet(isPresented: $showsCameraScanner) {
            NavigationStack {
                QRCodeScannerView(
                    onCode: { raw in
                        showsCameraScanner = false
                        uriInput = raw
                        startPairingFromURIString(raw)
                    },
                    onError: { err in
                        showsCameraScanner = false
                        scannerError = err
                    },
                    onPasteRequested: {
                        showsCameraScanner = false
                        if let pasted = UIPasteboard.general.string, !pasted.isEmpty {
                            uriInput = pasted
                            startPairingFromURIString(pasted)
                        }
                    }
                )
                .ignoresSafeArea()
                .navigationTitle("扫描内网配对二维码")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    SheetCloseToolbar { showsCameraScanner = false }
                }
            }
            .preferredColorScheme(.dark)
        }
        .onAppear {
            browser.start()
            if let pendingURI = model.pendingLanPairingURI, !pendingURI.isEmpty {
                model.pendingLanPairingURI = nil
                selectedTab = .scan
                uriInput = pendingURI
                startPairingFromURIString(pendingURI)
            }
        }
        .onDisappear {
            pairingTask?.cancel()
            browser.stop()
        }
    }

    // MARK: - Browse View (3 Entry Modes)

    private var browseContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if fromSignIn && !model.lanDirectDevices.isEmpty {
                    savedLanWorkspaceBanner
                }

                Picker("连接方式", selection: $selectedTab) {
                    ForEach(EntryTab.allCases) { tab in
                        Text(tab.title).tag(tab)
                    }
                }
                .pickerStyle(.segmented)

                switch selectedTab {
                case .nearby:
                    nearbyDiscoverySection
                case .scan:
                    scanAndURISection
                case .manual:
                    manualAddressSection
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 32)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
    }

    private var savedLanWorkspaceBanner: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "wifi")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.primary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("已有 \(model.lanDirectDevices.count) 台已配对的内网设备")
                        .font(.subheadline.weight(.semibold))
                    Text("无需登录云端账号，可直接进入内网工作台。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 4)
            }

            AppGlassButton("直接进入内网工作台", systemImage: "arrow.right", style: .prominent) {
                Task {
                    await model.enterLanWorkbench()
                    dismiss()
                }
            }
        }
        .padding(16)
        .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: - Tab 1: Nearby Bonjour Discovery

    private var nearbyDiscoverySection: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("同一局域网内发现的电脑")
                        .font(.headline)
                    Text("在电脑端的「设备设置 › 内网连接」中开启内网服务即可自动出现。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    browser.start()
                } label: {
                    HStack(spacing: 5) {
                        if browser.isSearching {
                            WebSpinner(size: 13)
                        } else {
                            AppSymbol("arrow.clockwise", size: 14)
                        }
                        Text("刷新")
                            .font(.footnote.weight(.medium))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
            }

            if let err = browser.statusError {
                HStack(alignment: .top, spacing: 10) {
                    AppSymbol("exclamationmark.triangle", size: 16)
                        .foregroundStyle(.orange)
                        .padding(.top, 1)
                    Text(err)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }

            if browser.discoveredHosts.isEmpty {
                VStack(spacing: 12) {
                    if browser.isSearching {
                        WebSpinner(size: 20)
                    } else {
                        Image(systemName: "wifi")
                            .font(.system(size: 26, weight: .light))
                            .foregroundStyle(.secondary)
                    }
                    Text(browser.isSearching ? "正在搜索附近的局域网设备…" : "暂未发现开启内网服务的设备")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                    Text("如果电脑在 Tailscale、ZeroTier 等虚拟内网或不同网段中，请切换到「扫码 / 链接」或「手动输入」。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 32)
                .padding(.horizontal, 16)
                .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            } else {
                VStack(spacing: 8) {
                    ForEach(browser.discoveredHosts) { host in
                        let alreadyAdded = host.deviceID.map { knownFirstLevelIDs.contains($0) } ?? false
                        discoveredHostRow(host: host, alreadyAdded: alreadyAdded)
                    }
                }
            }
        }
    }

    private func discoveredHostRow(host: LanBonjourCandidate, alreadyAdded: Bool) -> some View {
        let swatchColor = DevicePalette.resolve(
            deviceID: host.deviceID ?? host.serviceName,
            customColorID: host.color
        ).color(for: colorScheme)

        return Button {
            guard !alreadyAdded else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            let endpoints = host.endpoints.isEmpty
                ? [LanEndpointSpec(host: "\(host.serviceName).local", port: host.port, kind: LanEndpointKind.mdns.rawValue)]
                : host.endpoints
            startPairing(uri: nil, manualEndpoints: endpoints, label: host.displayName)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "wifi")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(alreadyAdded ? Color.secondary.opacity(0.45) : swatchColor)
                    .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 3) {
                    Text(host.displayName)
                        .font(.body.weight(.medium))
                        .foregroundStyle(alreadyAdded ? .secondary : .primary)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        if let plat = host.platform, !plat.isEmpty {
                            Text(Self.formatPlatform(plat))
                        }
                        Text(host.primaryAddressText)
                            .font(.system(.footnote, design: .monospaced))
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                }

                Spacer(minLength: 8)

                if alreadyAdded {
                    Text("已在设备列表中")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                } else {
                    AppSymbol("chevron.right", size: 15)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .opacity(alreadyAdded ? 0.65 : 1)
        }
        .buttonStyle(.plain)
        .disabled(alreadyAdded)
    }

    // MARK: - Tab 2: QR Scan & Paste `aa-lan://v1`

    private var scanAndURISection: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 8) {
                Text("扫描电脑上的内网配对二维码")
                    .font(.headline)
                Text("二维码内包含这台电脑的局域网与虚拟内网地址以及一次性配对凭证，扫码后即可快速完成加密配对。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                AppGlassButton("打开相机扫码", systemImage: "qrcode.viewfinder", style: .prominent) {
                    scannerError = nil
                    showsCameraScanner = true
                }
                .padding(.top, 4)

                if let scannerError {
                    Text(scannerError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 10) {
                Text("或粘贴配对链接")
                    .font(.headline)
                HStack(spacing: 8) {
                    TextField("aa-lan://v1?...", text: $uriInput)
                        .font(.system(.subheadline, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 11)
                        .background(
                            AppTheme.cardFill(colorScheme),
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                    Button("粘贴") {
                        if let text = UIPasteboard.general.string, !text.isEmpty {
                            uriInput = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        }
                    }
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 11)
                    .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .buttonStyle(.plain)
                }

                AppGlassButton(
                    "解析并连接",
                    systemImage: "arrow.right",
                    disabled: uriInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    startPairingFromURIString(uriInput)
                }
            }
        }
    }

    // MARK: - Tab 3: Manual IP / Hostname Entry

    private var manualAddressSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Text("输入电脑的内网或 VPN 地址")
                    .font(.headline)
                Text("支持局域网 IP、Tailscale / ZeroTier / EasyTier / WireGuard 地址或域名，默认端口为 17420。首次连接需要在电脑端核对 8 位安全码。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            UnderlinedTextField(
                placeholder: "例如 192.168.1.20:17420 或 100.64.0.8",
                text: $manualHostInput,
                keyboardType: .URL,
                textContentType: .URL,
                submitLabel: .go,
                onSubmit: { submitManualHost() }
            )

            AppGlassButton(
                "连接并核对安全码",
                systemImage: "wifi",
                style: .prominent,
                disabled: manualHostInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ) {
                submitManualHost()
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("地址示例")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text("• 物理局域网：192.168.1.42:17420\n• Tailscale / WireGuard：100.88.1.9 或 mac-studio.tail123.ts.net\n• IPv6：[fd00::1]:17420")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineSpacing(3)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
    }

    // MARK: - Pairing Phase Views

    private func connectingStateView(label: String) -> some View {
        VStack(spacing: 18) {
            Spacer()
            WebSpinner(size: 26)
            VStack(spacing: 6) {
                Text("正在连接「\(label)」")
                    .font(.headline)
                Text("正在探测可用地址并验证设备身份…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Button("取消") {
                pairingTask?.cancel()
                phase = .browse
            }
            .font(.subheadline)
            .padding(.top, 8)
            Spacer()
        }
        .padding(24)
    }

    private func confirmSASView(_ challenge: LanSASChallenge) -> some View {
        ScrollView {
            VStack(spacing: 24) {
                VStack(spacing: 12) {
                    Image(systemName: "wifi")
                        .font(.system(size: 38, weight: .semibold))
                        .foregroundStyle(.green)

                    Text("确认与「\(challenge.hello.deviceName)」配对")
                        .font(.title3.weight(.bold))
                        .multilineTextAlignment(.center)

                    Text("请核对电脑与手机上的 8 位安全码是否完全一致，并在电脑端批准本次连接。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 12)

                Text(formattedSAS(challenge.sasCode))
                    .font(.system(size: 36, weight: .bold, design: .monospaced))
                    .tracking(3)
                    .padding(.vertical, 20)
                    .frame(maxWidth: .infinity)
                    .glassEffect(.regular, in: .rect(cornerRadius: 22))

                VStack(spacing: 4) {
                    Text("连接地址：\(LanCrypto.formatEndpointHostPort(host: challenge.endpoint.host, port: challenge.endpoint.port))")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                    Text("设备指纹：\(challenge.deviceKeyFingerprint)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }

                VStack(spacing: 10) {
                    AppGlassButton("安全码一致，确认连接", systemImage: "checkmark.shield", style: .prominent) {
                        confirmSAS(challenge)
                    }

                    Button("安全码不一致，取消配对") {
                        pairingTask?.cancel()
                        phase = .browse
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.top, 4)
                }
            }
            .padding(24)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
        }
    }

    private func verifyingStateView(deviceName: String, sasCode: String?) -> some View {
        VStack(spacing: 18) {
            Spacer()
            if let sasCode {
                Text(formattedSAS(sasCode))
                    .font(.system(size: 28, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
            WebSpinner(size: 24)
            VStack(spacing: 6) {
                Text("等待「\(deviceName)」确认")
                    .font(.headline)
                Text("请在电脑上点击批准，确认后将自动建立端到端加密连接。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button("取消") {
                pairingTask?.cancel()
                phase = .browse
            }
            .font(.subheadline)
            .padding(.top, 8)
            Spacer()
        }
        .padding(24)
    }

    private func connectedSuccessView(_ record: LanDirectDeviceRecord) -> some View {
        VStack(spacing: 22) {
            Spacer()
            AppSymbol("checkmark.circle", size: 52)
                .foregroundStyle(.green)
            VStack(spacing: 8) {
                Text("已连接「\(record.name)」")
                    .font(.title2.weight(.bold))
                    .multilineTextAlignment(.center)
                Text("已建立内网端到端加密连接，可直接在手机上浏览项目、发起对话和查看终端。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            AppGlassButton("进入设备", systemImage: "arrow.right", style: .prominent) {
                Task {
                    await model.enterLanWorkbench()
                    model.destination = .device(deviceID: record.deviceID)
                    dismiss()
                }
            }
            .frame(maxWidth: 320)
            Spacer()
        }
        .padding(24)
    }

    private func failedStateView(message: String) -> some View {
        VStack(spacing: 20) {
            Spacer()
            AppSymbol("exclamationmark.triangle", size: 44)
                .foregroundStyle(.orange)
            VStack(spacing: 8) {
                Text("无法完成连接")
                    .font(.title3.weight(.bold))
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            AppGlassButton("返回重试", systemImage: "arrow.clockwise", style: .prominent) {
                phase = .browse
            }
            .frame(maxWidth: 280)
            Spacer()
        }
        .padding(24)
    }

    // MARK: - Pairing Actions

    private func startPairingFromURIString(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let parsed = LanCrypto.parsePairingURI(trimmed) else {
            phase = .failed("无法识别该内网配对链接，请确认是完整的 aa-lan://v1 链接。")
            return
        }
        let label = parsed.deviceName
            ?? parsed.endpoints.first.map { LanCrypto.formatEndpointHostPort(host: $0.host, port: $0.port) }
            ?? "内网设备"
        startPairing(uri: trimmed, manualEndpoints: [], label: label)
    }

    private func submitManualHost() {
        let trimmed = manualHostInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let spec = LanCrypto.parseEndpointString(trimmed, defaultPort: LanConstants.defaultPort, kind: .custom) else {
            phase = .failed("地址格式无法识别，请输入类似 192.168.1.20:17420 或 100.64.0.8 的地址。")
            return
        }
        startPairing(
            uri: nil,
            manualEndpoints: [spec],
            label: LanCrypto.formatEndpointHostPort(host: spec.host, port: spec.port)
        )
    }

    private func startPairing(uri: String?, manualEndpoints: [LanEndpointSpec], label: String) {
        pairingTask?.cancel()
        phase = .connecting(label: label)
        let known = model.firstLevelKnownDeviceIDs()
        pairingTask = Task {
            do {
                let outcome = try await model.lanPairing.startPairing(
                    uri: uri,
                    manualEndpoints: manualEndpoints,
                    clientLabel: UIDevice.current.name,
                    existingFirstLevelDeviceIDs: known
                )
                try Task.checkCancellation()
                switch outcome {
                case .pairedImmediately(let record, let winning):
                    await finalizePairedRecord(record, winningEndpoint: winning)
                case .awaitingSASConfirmation(let challenge):
                    phase = .confirmSAS(challenge)
                }
            } catch {
                if !Task.isCancelled {
                    phase = .failed(error.localizedDescription)
                }
            }
        }
    }

    private func confirmSAS(_ challenge: LanSASChallenge) {
        pairingTask?.cancel()
        phase = .verifying(deviceName: challenge.hello.deviceName, sasCode: challenge.sasCode)
        pairingTask = Task {
            do {
                let record = try await model.lanPairing.confirmSASAndPersist(challenge)
                try Task.checkCancellation()
                await finalizePairedRecord(record, winningEndpoint: challenge.endpoint)
            } catch {
                if !Task.isCancelled {
                    phase = .failed(error.localizedDescription)
                }
            }
        }
    }

    private func finalizePairedRecord(_ record: LanDirectDeviceRecord, winningEndpoint: LanEndpointSpec?) async {
        await model.addOrUpdatePairedLanDevice(record, winningEndpoint: winningEndpoint)
        if model.lanDirectPresence[record.deviceID] == "online" {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            phase = .connected(record)
        } else if let err = model.lanDirectStatus[record.deviceID]?.lastError, !err.isEmpty {
            phase = .failed("已完成配对，但建立加密连接失败：\(err)")
        } else {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            phase = .connected(record)
        }
    }

    private func formattedSAS(_ raw: String) -> String {
        let clean = raw.replacingOccurrences(of: "-", with: "")
        guard clean.count == 8 else { return raw }
        let idx = clean.index(clean.startIndex, offsetBy: 4)
        return "\(clean[..<idx])-\(clean[idx...])"
    }

    private static func formatPlatform(_ raw: String) -> String {
        switch raw.lowercased() {
        case "macos", "darwin": return "macOS"
        case "windows", "win32": return "Windows"
        case "linux": return "Linux"
        default: return raw
        }
    }
}
