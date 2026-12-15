// Native LAN / VPN direct-connect & pairing sheet:
//   - Single root discovery page: immediately scans nearby Bonjour (`_agents-anywhere._tcp`) hosts
//     with live list + Anti-Detour greyout, anchored by two bottom actions:
//       1. Prominent: 「扫码添加设备」 -> native push to QR scan page with computer-side setup guidance
//       2. Secondary: 「手动添加」 -> native `NavigationStack` push to address/port & clipboard URI page
//   - Supports both one-time `pair_token` fast pairing and full 8-char safety-code approval.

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

private enum LanConnectRoute: Hashable {
    case scanQR
    case manual
    case pairing
}

struct LanConnectSheet: View {
    @Bindable var model: AppModel
    var initialRoute: LanConnectInitialRoute = .root

    enum LanConnectInitialRoute {
        case root
        case scanQR
        case manual
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    enum PairingPhase {
        case idle
        case connecting(label: String)
        case confirmSAS(LanSASChallenge)
        case verifying(deviceName: String, sasCode: String?)
        case connected(LanDirectDeviceRecord)
        case failed(String)
    }

    @State private var path: [LanConnectRoute] = []
    @State private var phase: PairingPhase = .idle
    @State private var manualHostInput = ""
    @State private var manualPortInput = String(LanConstants.defaultPort)
    @State private var manualInlineError: String?
    @State private var scanInlineError: String?
    @State private var scannerResetToken = 0
    @State private var scannerResumeTask: Task<Void, Never>?
    @State private var browser = LanBonjourBrowser()
    @State private var pairingTask: Task<Void, Never>?

    private var knownFirstLevelIDs: Set<String> {
        model.firstLevelKnownDeviceIDs()
    }

    private var isConnectedPhase: Bool {
        if case .connected = phase { return true }
        return false
    }

    var body: some View {
        NavigationStack(path: $path) {
            discoveryRootView
                .navigationDestination(for: LanConnectRoute.self) { route in
                    switch route {
                    case .scanQR:
                        scanQRPage
                    case .manual:
                        manualEntryPage
                    case .pairing:
                        pairingFlowContent
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
                            .navigationTitle("配对设备")
                            .navigationBarTitleDisplayMode(.inline)
                            .navigationBarBackButtonHidden(isConnectedPhase)
                            .toolbar {
                                SheetCloseToolbar { closeSheet() }
                            }
                            .onDisappear {
                                if !path.contains(.pairing) {
                                    pairingTask?.cancel()
                                    if !isConnectedPhase {
                                        phase = .idle
                                    }
                                }
                            }
                    }
                }
        }
        .appSheetPresentation(.expanded)
        .onAppear {
            browser.start()
            if path.isEmpty {
                switch initialRoute {
                case .root:
                    break
                case .scanQR:
                    path = [.scanQR]
                case .manual:
                    path = [.manual]
                }
            }
            if let pendingURI = model.pendingLanPairingURI, !pendingURI.isEmpty {
                model.pendingLanPairingURI = nil
                startPairingFromURIString(pendingURI)
            }
        }
        .onDisappear {
            pairingTask?.cancel()
            scannerResumeTask?.cancel()
            browser.stop()
        }
    }

    // MARK: - Page 1: Immediate Scan & Discovered Devices + Bottom Two-Button Bar

    private var discoveryRootView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Section header with live scanning indicator + manual refresh
                HStack(alignment: .center, spacing: 8) {
                    Text("附近的设备")
                        .font(.headline)
                    if browser.isSearching {
                        WebSpinner(size: 13)
                    }
                    Spacer(minLength: 8)
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        browser.start()
                    } label: {
                        HStack(spacing: 4) {
                            AppSymbol("arrow.clockwise", size: 13)
                            Text("重新扫描")
                                .font(.footnote.weight(.medium))
                        }
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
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
                            WebSpinner(size: 22)
                        } else {
                            Image(systemName: "wifi")
                                .font(.system(size: 26, weight: .light))
                                .foregroundStyle(.secondary)
                        }
                        Text(browser.isSearching ? "正在扫描局域网内的设备…" : "暂未发现附近的设备")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                        Text("在电脑端打开「设备设置 › 本地直连」并开启「允许局域网连接」后会自动出现；也可点下方扫码或手动添加。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                    .padding(.horizontal, 20)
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
            .padding(.horizontal, 20)
            .padding(.top, 10)
            .padding(.bottom, 24)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 10) {
                AppGlassButton(
                    "扫码添加设备",
                    systemImage: "qrcode.viewfinder",
                    style: .prominent
                ) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    scanInlineError = nil
                    path.append(.scanQR)
                }

                AppGlassButton(
                    "手动添加",
                    systemImage: "server.rack"
                ) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    manualInlineError = nil
                    path.append(.manual)
                }
            }
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 16)
            .background {
                LinearGradient(
                    colors: [
                        AppTheme.appBackground(colorScheme).opacity(0),
                        AppTheme.appBackground(colorScheme).opacity(0.92),
                        AppTheme.appBackground(colorScheme),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .ignoresSafeArea(edges: .bottom)
            }
        }
        .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
        .navigationTitle(LanEntryCopy.useOnLocalNetwork)
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            SheetCloseToolbar { closeSheet() }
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
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(alreadyAdded ? Color.secondary.opacity(0.45) : swatchColor)
                    .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 3) {
                    Text(host.displayName)
                        .font(.body.weight(.medium))
                        .foregroundStyle(alreadyAdded ? .secondary : .primary)
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        if let plat = host.platform, !plat.isEmpty {
                            Text(Self.formatPlatform(plat))
                            Text("·")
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

    // MARK: - Page 2A: Native Pushed QR Scanner with Computer-Side Guidance

    private var scanQRPage: some View {
        AuthScreen(
            title: "扫码添加设备",
            subtitle: "在电脑端打开「设备设置 › 本地直连」，开启局域网连接后扫描二维码。",
            onCancel: closeSheet
        ) {
            VStack(alignment: .leading, spacing: 14) {
                ZStack(alignment: .bottom) {
                    QRCodeScannerView(
                        onCode: { raw in
                            handleScannedQRCode(raw)
                        },
                        onError: { err in
                            scanInlineError = err
                        },
                        onPasteRequested: nil,
                        headerText: nil,
                        resetToken: scannerResetToken
                    )
                    .frame(height: 276)
                    .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))

                    Text("将取景框对准电脑上的二维码")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(AppTheme.glassScrim(colorScheme), in: Capsule())
                        .glassEffect(.regular, in: Capsule())
                        .padding(.bottom, 14)
                }

                if let scanInlineError {
                    Text(scanInlineError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }

                AppGlassButton(
                    "从剪贴板粘贴配对链接",
                    systemImage: "link"
                ) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    pasteAndConnectURI(errorTarget: .scan)
                }

                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        AppSymbol("desktopcomputer", size: 15)
                            .foregroundStyle(.secondary)
                        Text("如何获取二维码")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        qrGuideStep(number: "1", text: Text("在电脑上打开 Agents Anywhere 桌面端"))
                        qrGuideStep(number: "2", text: Text("进入「设备设置 › 本地直连」，打开局域网连接"))
                        qrGuideStep(
                            number: "3",
                            text: Text("扫描二维码；命令行可运行 ")
                                + Text("anywhere-cli lan qr").font(.system(.footnote, design: .monospaced))
                                + Text(" 复制链接")
                        )
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
        .onAppear {
            scannerResetToken &+= 1
        }
        .onDisappear {
            scannerResumeTask?.cancel()
            scannerResumeTask = nil
        }
    }

    private func qrGuideStep(number: String, text: Text) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(number)
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(.secondary)
                .frame(width: 20, height: 20)
                .background(AppTheme.secondaryFill(colorScheme), in: Circle())
                .padding(.top, 1)
            text
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - Page 2B: Native Pushed Manual Entry & Clipboard Pairing Link

    private var manualEntryPage: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Text("输入电脑的局域网或虚拟内网地址与端口；首次连接需在电脑上核对 8 位安全码。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(alignment: .top, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("地址")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.secondary)
                        UnderlinedTextField(
                            placeholder: "192.168.1.20 或 100.64.0.8",
                            text: $manualHostInput,
                            keyboardType: .URL,
                            textContentType: .URL,
                            submitLabel: .go,
                            onSubmit: { submitManualHostAndPort() }
                        )
                    }
                    .frame(maxWidth: .infinity)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("端口")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.secondary)
                        UnderlinedTextField(
                            placeholder: "17420",
                            text: $manualPortInput,
                            keyboardType: .numberPad,
                            submitLabel: .go,
                            onSubmit: { submitManualHostAndPort() }
                        )
                    }
                    .frame(width: 92)
                }

                if let manualInlineError {
                    Text(manualInlineError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(spacing: 12) {
                    AppGlassButton(
                        "连接并核对安全码",
                        systemImage: "arrow.right",
                        style: .prominent,
                        disabled: manualHostInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        submitManualHostAndPort()
                    }

                    HStack(spacing: 12) {
                        VStack { Divider() }
                        Text("或")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        VStack { Divider() }
                    }
                    .padding(.vertical, 2)

                    AppGlassButton(
                        "粘贴配对链接",
                        systemImage: "link"
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        pasteAndConnectURI(errorTarget: .manual)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("支持的地址格式")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text("• 物理局域网：192.168.1.42（默认端口 17420）\n• Tailscale / ZeroTier / WireGuard：100.88.1.9 或 mac.tail123.ts.net\n• IPv6：[fd00::1] 或直接填入完整 地址:端口")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineSpacing(3)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.cardFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            .padding(.bottom, 32)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
        .navigationTitle("手动添加")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SheetCloseToolbar { closeSheet() }
        }
    }

    // MARK: - Pairing Phase Views

    @ViewBuilder
    private var pairingFlowContent: some View {
        switch phase {
        case .idle:
            EmptyView()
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
                cancelPairingAndPop()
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
                        cancelPairingAndPop()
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
                cancelPairingAndPop()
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
                Text("已建立局域网端到端加密连接，可直接在手机上浏览项目、发起对话和查看终端。")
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
                cancelPairingAndPop()
            }
            .frame(maxWidth: 280)
            Spacer()
        }
        .padding(24)
    }

    // MARK: - Actions

    private func cancelPairingAndPop() {
        pairingTask?.cancel()
        phase = .idle
        if path.last == .pairing {
            path.removeLast()
        }
    }

    private enum PasteErrorTarget {
        case scan
        case manual
    }

    private func closeSheet() {
        pairingTask?.cancel()
        scannerResumeTask?.cancel()
        browser.stop()
        dismiss()
    }

    private func handleScannedQRCode(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard LanCrypto.parsePairingURI(trimmed) != nil else {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            scanInlineError = "这不是有效的本地直连二维码，请在电脑端「设备设置 › 本地直连」中查看。"
            scannerResumeTask?.cancel()
            scannerResumeTask = Task {
                try? await Task.sleep(for: .milliseconds(1500))
                guard !Task.isCancelled else { return }
                scannerResetToken &+= 1
            }
            return
        }
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        scanInlineError = nil
        startPairingFromURIString(trimmed)
    }

    private func pasteAndConnectURI(errorTarget: PasteErrorTarget) {
        let raw = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !raw.isEmpty else {
            let msg = "剪贴板为空，请先在电脑端「设备设置 › 本地直连」复制配对链接。"
            switch errorTarget {
            case .scan:
                scanInlineError = msg
            case .manual:
                manualInlineError = msg
            }
            return
        }
        guard LanCrypto.parsePairingURI(raw) != nil else {
            let msg = "剪贴板中的内容不是有效的配对链接（需以 aa-lan://v1 开头）。"
            switch errorTarget {
            case .scan:
                scanInlineError = msg
            case .manual:
                manualInlineError = msg
            }
            return
        }
        scanInlineError = nil
        manualInlineError = nil
        startPairingFromURIString(raw)
    }

    private func startPairingFromURIString(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let parsed = LanCrypto.parsePairingURI(trimmed) else {
            phase = .failed("无法识别该配对链接，请确认是电脑端「本地直连」生成的链接。")
            if path.last != .pairing { path.append(.pairing) }
            return
        }
        let label = parsed.deviceName
            ?? parsed.endpoints.first.map { LanCrypto.formatEndpointHostPort(host: $0.host, port: $0.port) }
            ?? "局域网设备"
        startPairing(uri: trimmed, manualEndpoints: [], label: label)
    }

    private func submitManualHostAndPort() {
        let hostTrimmed = manualHostInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !hostTrimmed.isEmpty else {
            manualInlineError = "请输入电脑的局域网或虚拟内网地址。"
            return
        }
        // If user pasted a full `aa-lan://v1?...` URI into the address field, handle it seamlessly!
        if LanCrypto.parsePairingURI(hostTrimmed) != nil {
            manualInlineError = nil
            startPairingFromURIString(hostTrimmed)
            return
        }
        let portTrimmed = manualPortInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let parsedPort: Int
        if portTrimmed.isEmpty {
            parsedPort = LanConstants.defaultPort
        } else if let p = Int(portTrimmed), (1...65535).contains(p) {
            parsedPort = p
        } else {
            manualInlineError = "端口号需为 1–65535 之间的数字（默认 17420）。"
            return
        }
        guard let spec = LanCrypto.parseEndpointString(hostTrimmed, defaultPort: parsedPort, kind: .custom) else {
            manualInlineError = "地址格式无法识别，请输入类似 192.168.1.20 或 100.64.0.8 的地址。"
            return
        }
        manualInlineError = nil
        startPairing(
            uri: nil,
            manualEndpoints: [spec],
            label: LanCrypto.formatEndpointHostPort(host: spec.host, port: spec.port)
        )
    }

    private func startPairing(uri: String?, manualEndpoints: [LanEndpointSpec], label: String) {
        pairingTask?.cancel()
        phase = .connecting(label: label)
        if path.last != .pairing {
            path.append(.pairing)
        }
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
