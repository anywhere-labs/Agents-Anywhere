// Native LAN / VPN direct-connect & pairing sheet:
//   - Single root discovery page: immediately scans nearby Bonjour (`_agents-anywhere._tcp`) hosts
//     with live list + Anti-Detour greyout, anchored by two bottom actions:
//       1. Prominent: 「扫码添加设备」 -> native push to QR scan page with computer-side setup guidance
//       2. Secondary: 「手动添加」 -> native `NavigationStack` push to address/port & clipboard URI page
//   - QR / deep-link / pasted `aa-lan://v1` links always pass through explicit Consent (`确认连接`)
//     before consuming the pairing token, then show the connection success screen (`已连接`).
//   - Manual / Bonjour pairing uses full 8-character security code approval with collapsible fingerprint.

import AAClientCore
import SwiftUI
import UIKit

enum LanEntryCopy {
    static var isEnglish: Bool {
        if let preferred = Locale.preferredLanguages.first?.lowercased() {
            if preferred.hasPrefix("en") { return true }
            if preferred.hasPrefix("zh") { return false }
        }
        return Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true
    }

    static var useOnLocalNetwork: String {
        isEnglish ? "Use on Local Network" : "在局域网内使用"
    }

    static var nearbyDevices: String { isEnglish ? "Nearby Devices" : "附近的设备" }
    static var rescan: String { isEnglish ? "Rescan" : "重新扫描" }
    static var scanningNearby: String { isEnglish ? "Scanning for nearby devices…" : "正在扫描局域网内的设备…" }
    static var noNearbyDevices: String { isEnglish ? "No Nearby Devices Found" : "暂未发现附近的设备" }
    static var discoveryEmptyHint: String {
        isEnglish
            ? "Works in offline mode too, as long as both devices are on the same network (such as the same Wi-Fi or Tailscale). Turn on Allow Local Network Connections in Device Settings › Local Direct on your computer, or scan a QR code below."
            : "离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。在电脑端打开「设备设置 › 本地直连」并开启「允许局域网连接」后会自动出现，也可点下方扫码或手动添加。"
    }
    static var scanQRButton: String { isEnglish ? "Scan QR Code" : "扫码添加设备" }
    static var manualAddButton: String { isEnglish ? "Add Manually" : "手动添加" }
    static var alreadyInList: String { isEnglish ? "Already Added" : "已在设备列表中" }

    // Scan QR page
    static var scanPageTitle: String { isEnglish ? "Scan QR Code" : "扫码添加设备" }
    static var scanPageSubtitle: String {
        isEnglish
            ? "Works in offline mode too, as long as both devices are on the same network (such as the same Wi-Fi or Tailscale)."
            : "离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。"
    }
    static var aimViewfinder: String { isEnglish ? "Point at the QR code on your computer" : "将取景框对准电脑上的二维码" }
    static var pasteFromClipboard: String { isEnglish ? "Paste Pairing Link" : "从剪贴板粘贴配对链接" }
    static var howToGetQR: String { isEnglish ? "Where to Find the QR Code" : "如何获取二维码" }
    static var qrStep1: String {
        isEnglish ? "Open Agents Anywhere Desktop on your computer" : "在电脑上打开 Agents Anywhere 桌面端"
    }
    static var qrStep2: String {
        isEnglish
            ? "Go to Device Settings › Local Direct, turn on Allow Local Network Connections, and click Show QR Code"
            : "前往「设备设置 › 本地直连」，开启「允许局域网连接」并点击「显示配对二维码」"
    }
    static var qrStep3Prefix: String {
        isEnglish ? "Scan the QR code, or run " : "扫描二维码；命令行可运行 "
    }
    static var qrStep3Suffix: String {
        isEnglish ? " in a terminal to copy the link" : " 复制链接"
    }

    // Manual entry page
    static var manualIntro: String {
        isEnglish
            ? "Enter the address and port of a computer on the same network (such as the same Wi-Fi or Tailscale). First-time connection requires verifying an 8-character security code on both screens."
            : "输入同一网络下（如同一 Wi-Fi 或 Tailscale 内网）电脑的地址与端口；首次连接需在电脑上核对 8 位安全码。"
    }
    static var addressLabel: String { isEnglish ? "Address" : "地址" }
    static var addressPlaceholder: String { isEnglish ? "192.168.1.20 or 100.64.0.8" : "192.168.1.20 或 100.64.0.8" }
    static var portLabel: String { isEnglish ? "Port" : "端口" }
    static var connectAndVerify: String { isEnglish ? "Connect & Verify Code" : "连接并核对安全码" }
    static var orDivider: String { isEnglish ? "or" : "或" }
    static var pasteLinkShort: String { isEnglish ? "Paste Pairing Link" : "粘贴配对链接" }
    static var supportedFormatsTitle: String { isEnglish ? "Supported Formats" : "支持的地址格式" }
    static var supportedFormatsBody: String {
        isEnglish
            ? "• Local Wi-Fi / LAN: 192.168.1.42 (default port 17420)\n• Tailscale / ZeroTier / WireGuard: 100.88.1.9 or mac.tail123.ts.net\n• IPv6: [fd00::1] or a full host:port address"
            : "• 局域网：192.168.1.42（默认端口 17420）\n• Tailscale / ZeroTier / WireGuard：100.88.1.9 或 mac.tail123.ts.net\n• IPv6：[fd00::1] 或直接填入完整 地址:端口"
    }

    // Confirm URI consent page
    static var confirmTitle: String { isEnglish ? "Confirm Connection" : "确认连接" }
    static func confirmSubtitle(_ name: String) -> String {
        isEnglish ? "Connect to \"\(name)\" over your local network?" : "要与「\(name)」建立局域网连接吗？"
    }
    static var defaultComputerName: String { isEnglish ? "Local Computer" : "局域网电脑" }
    static var targetComputerLabel: String { isEnglish ? "Computer" : "目标电脑" }
    static var addressFieldLabel: String { isEnglish ? "Address" : "连接地址" }
    static func totalAddressesBadge(_ count: Int) -> String {
        isEnglish ? "(\(count) addresses)" : "等 \(count) 个地址"
    }
    static var protectionLabel: String { isEnglish ? "Protection" : "保护方式" }
    static var protectionValue: String {
        isEnglish ? "Local Direct · End-to-End Encrypted" : "局域网直连 · 端到端加密"
    }
    static var connectThisComputer: String { isEnglish ? "Connect This Computer" : "连接这台电脑" }
    static var cancel: String { isEnglish ? "Cancel" : "取消" }
    static var confirmFootnote: String {
        isEnglish
            ? "Works in offline mode too, as long as both devices stay on the same network (such as the same Wi-Fi or Tailscale). You can disconnect anytime in Settings."
            : "离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）；之后随时可在设置中断开连接。"
    }

    // Pairing flow
    static var pairingNavTitle: String { isEnglish ? "Pair Device" : "配对设备" }
    static func connectingTitle(_ label: String) -> String {
        isEnglish ? "Connecting to \"\(label)\"" : "正在连接「\(label)」"
    }
    static var connectingSubtitle: String {
        isEnglish ? "Finding a reachable address and verifying device identity…" : "正在探测可用地址并验证设备身份…"
    }
    static func confirmSASTitle(_ name: String) -> String {
        isEnglish ? "Pair with \"\(name)\"" : "确认与「\(name)」配对"
    }
    static var confirmSASSubtitle: String {
        isEnglish
            ? "Make sure the 8-character security code matches on both screens, then approve on your computer."
            : "核对两台屏幕上的 8 位安全码是否一致，并在电脑端批准本次连接。"
    }
    static func endpointLine(_ addr: String) -> String {
        isEnglish ? "Address: \(addr)" : "连接地址：\(addr)"
    }
    static var viewSecurityFingerprint: String { isEnglish ? "View Security Fingerprint" : "查看安全指纹" }
    static var codesMatchAllow: String { isEnglish ? "Codes Match, Allow" : "安全码一致，允许连接" }
    static var codesDontMatch: String { isEnglish ? "Don't Match" : "不一致，拒绝" }
    static func waitingApprovalTitle(_ name: String) -> String {
        isEnglish ? "Waiting for \"\(name)\"" : "等待「\(name)」确认"
    }
    static var waitingApprovalSubtitle: String {
        isEnglish
            ? "Approve the connection on your computer to finish setting up end-to-end encryption."
            : "请在电脑上点击批准，确认后将自动建立端到端加密连接。"
    }
    static func connectedTitle(_ name: String) -> String {
        isEnglish ? "Connected to \"\(name)\"" : "已连接「\(name)」"
    }
    static var connectedMessage: String {
        isEnglish
            ? "Your end-to-end encrypted local connection is ready. Enter the workspace to browse projects, chat with agents, and use terminals."
            : "已建立局域网端到端加密连接，进入工作台即可浏览项目、发起对话和查看终端。"
    }
    static var enterWorkspace: String { isEnglish ? "Enter Workspace" : "进入工作台" }
    static var failedTitle: String { isEnglish ? "Couldn't Connect" : "无法完成连接" }
    static var backToRetry: String { isEnglish ? "Try Again" : "返回重试" }

    // Errors
    static var invalidQRCode: String {
        isEnglish
            ? "This isn't a valid Local Direct QR code. Open Device Settings › Local Direct on your computer to show one."
            : "这不是有效的本地直连二维码，请在电脑端「设备设置 › 本地直连」中查看。"
    }
    static var emptyClipboard: String {
        isEnglish
            ? "Your clipboard is empty. Copy a pairing link from Device Settings › Local Direct on your computer first."
            : "剪贴板为空，请先在电脑端「设备设置 › 本地直连」复制配对链接。"
    }
    static var invalidClipboardLink: String {
        isEnglish
            ? "The clipboard doesn't contain a valid pairing link (must start with aa-lan://v1)."
            : "剪贴板中的内容不是有效的配对链接（需以 aa-lan://v1 开头）。"
    }
    static var invalidPairingLink: String {
        isEnglish
            ? "Couldn't recognize this pairing link. Copy a fresh link from Device Settings › Local Direct on your computer."
            : "无法识别该配对链接，请确认是电脑端「本地直连」生成的链接。"
    }
    static var emptyAddressError: String {
        isEnglish ? "Enter your computer's network address." : "请输入电脑的网络地址。"
    }
    static var invalidPortError: String {
        isEnglish ? "Port must be a number between 1 and 65535 (default 17420)." : "端口号需为 1–65535 之间的数字（默认 17420）。"
    }
    static var invalidAddressFormatError: String {
        isEnglish
            ? "Couldn't recognize that address. Enter an IP or hostname like 192.168.1.20 or 100.64.0.8."
            : "地址格式无法识别，请输入类似 192.168.1.20 或 100.64.0.8 的地址。"
    }
    static func pairedButConnectFailed(_ detail: String) -> String {
        isEnglish ? "Paired, but couldn't establish an encrypted connection: \(detail)" : "已完成配对，但建立加密连接失败：\(detail)"
    }
}

private enum LanConnectRoute: Hashable {
    case scanQR
    case manual
    case confirmURI(rawURI: String, payload: LanPairingURIPayload)
    case pairing
}

struct LanConnectSheet: View {
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(NavigationStore.self) private var navigation
    var initialRoute: LanConnectInitialRoute = .root

    enum LanConnectInitialRoute {
        case root
        case scanQR
        case manual
        case confirmPreview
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
    @State private var openedFromDeepLink = false
    @State private var isEnteringWorkspace = false
    @State private var discoverySnapshot: LanDiscoverySnapshot = .idle
    @State private var discoveryScope: Scope?
    @State private var pairingTask: Task<Void, Never>?

    private var discoveryErrorText: String? {
        if let err = discoverySnapshot.errorMessage, !err.isEmpty {
            return err
        }
        switch discoverySnapshot.availability {
        case .permissionDenied:
            return "未获得本地网络权限，请在系统设置中允许访问本地网络，或改用扫码 / 手动输入地址连接。"
        case .unsupported:
            return "当前设备或系统不支持局域网自动发现，请使用扫码或手动输入地址。"
        case .unavailable:
            return "局域网自动发现暂不可用，请检查 Wi-Fi 连接或改用扫码 / 手动输入地址。"
        case .unknown:
            return "暂无法确认局域网发现状态，如未发现设备请使用扫码或手动输入地址。"
        case .idle, .active:
            return nil
        }
    }

    private func startDiscovery() {
        discoveryScope?.disposeAsync()
        discoveryScope = nil
        let appScope = workspace.kernel.appScope
        guard let nextScope = try? appScope.fork("lan-connect-sheet") else {
            discoverySnapshot = .idle
            return
        }
        discoveryScope = nextScope
        let service = (try? appScope.require(PeripheralKeys.lanDiscovery)) ?? workspace.kernel.peripherals.lanDiscovery
        _ = service.startBrowse(serviceType: LanConstants.mdnsServiceType, scope: nextScope) { snapshot in
            Task { @MainActor in
                guard !nextScope.isDisposed else { return }
                self.discoverySnapshot = snapshot
            }
        }
    }

    private func stopDiscovery() {
        discoveryScope?.disposeAsync()
        discoveryScope = nil
    }

    private var knownFirstLevelIDs: Set<String> {
        workspace.firstLevelKnownDeviceIDs()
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
                    case .confirmURI(let rawURI, let payload):
                        confirmURIPage(rawURI: rawURI, payload: payload)
                    case .pairing:
                        pairingFlowContent
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
                            .navigationTitle(isConnectedPhase ? "" : LanEntryCopy.pairingNavTitle)
                            .navigationBarTitleDisplayMode(.inline)
                            .navigationBarBackButtonHidden(isConnectedPhase)
                            .toolbar {
                                if !isConnectedPhase {
                                    SheetCloseToolbar { closeSheet() }
                                }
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
        .interactiveDismissDisabled(isConnectedPhase)
        .appSheetPresentation(.expanded)
        .onAppear {
            startDiscovery()
            if path.isEmpty {
                switch initialRoute {
                case .root:
                    break
                case .scanQR:
                    path = [.scanQR]
                case .manual:
                    path = [.manual]
                case .confirmPreview:
                    let previewPayload = LanPairingURIPayload(
                        deviceID: "preview-lan-mac",
                        e2ePublicKey: "preview-pub",
                        port: 17420,
                        endpoints: [
                            LanEndpointSpec(host: "192.168.8.198", port: 17420, kind: LanEndpointKind.lan.rawValue),
                            LanEndpointSpec(host: "100.64.0.8", port: 17420, kind: LanEndpointKind.vpn.rawValue),
                        ],
                        deviceName: "mac",
                        deviceColor: "rose",
                        pairToken: "preview-token"
                    )
                    openedFromDeepLink = true
                    path = [.confirmURI(rawURI: "aa-lan://v1?id=preview", payload: previewPayload)]
                }
            }
            if let pendingURI = navigation.pendingLanPairingURI, !pendingURI.isEmpty {
                navigation.pendingLanPairingURI = nil
                presentURIConfirmation(pendingURI, fromDeepLink: true)
            }
        }
        .onChange(of: navigation.pendingLanPairingURI) { _, nextURI in
            guard let nextURI, !nextURI.isEmpty, !isConnectedPhase else { return }
            navigation.pendingLanPairingURI = nil
            presentURIConfirmation(nextURI, fromDeepLink: true)
        }
        .onDisappear {
            pairingTask?.cancel()
            scannerResumeTask?.cancel()
            stopDiscovery()
        }
    }

    // MARK: - Page 1: Immediate Scan & Discovered Devices + Bottom Two-Button Bar

    private var discoveryRootView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .center, spacing: 8) {
                    Text(LanEntryCopy.nearbyDevices)
                        .font(.headline)
                    if discoverySnapshot.isSearching {
                        WebSpinner(size: 13)
                    }
                    Spacer(minLength: 8)
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        startDiscovery()
                    } label: {
                        HStack(spacing: 4) {
                            AppSymbol("arrow.clockwise", size: 13)
                            Text(LanEntryCopy.rescan)
                                .font(.footnote.weight(.medium))
                        }
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                if let err = discoveryErrorText {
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

                if discoverySnapshot.peers.isEmpty {
                    VStack(spacing: 12) {
                        if discoverySnapshot.isSearching {
                            WebSpinner(size: 22)
                        } else {
                            Image(systemName: "wifi")
                                .font(.system(size: 26, weight: .light))
                                .foregroundStyle(.secondary)
                        }
                        Text(discoverySnapshot.isSearching ? LanEntryCopy.scanningNearby : LanEntryCopy.noNearbyDevices)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                        Text(LanEntryCopy.discoveryEmptyHint)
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
                        ForEach(discoverySnapshot.peers) { host in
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
                    LanEntryCopy.scanQRButton,
                    systemImage: "qrcode.viewfinder",
                    style: .prominent
                ) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    scanInlineError = nil
                    path.append(.scanQR)
                }

                AppGlassButton(
                    LanEntryCopy.manualAddButton,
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

    private func discoveredHostRow(host: LanDiscoveredPeer, alreadyAdded: Bool) -> some View {
        let swatchColor = DevicePalette.resolve(
            deviceID: host.deviceID ?? host.serviceName,
            customColorID: host.color
        ).color(for: colorScheme)

        return Button {
            guard !alreadyAdded else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            startPairing(uri: nil, manualEndpoints: host.probeEndpoints, label: host.displayName)
        } label: {
            HStack(spacing: 12) {
                ZStack(alignment: .bottomTrailing) {
                    Image(systemName: "wifi")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(alreadyAdded ? Color.secondary.opacity(0.45) : .primary)
                    Circle()
                        .fill(alreadyAdded ? Color.secondary.opacity(0.35) : swatchColor)
                        .frame(width: 6.5, height: 6.5)
                        .overlay(
                            Circle().stroke(AppTheme.cardFill(colorScheme), lineWidth: 1.2)
                        )
                        .offset(x: 2, y: 1.5)
                }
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
                    Text(LanEntryCopy.alreadyInList)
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
            title: LanEntryCopy.scanPageTitle,
            subtitle: LanEntryCopy.scanPageSubtitle,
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
                    .frame(height: 268)
                    .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))

                    Text(LanEntryCopy.aimViewfinder)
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
                    LanEntryCopy.pasteFromClipboard,
                    systemImage: "link"
                ) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    pasteAndConnectURI(errorTarget: .scan)
                }

                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        AppSymbol("desktopcomputer", size: 15)
                            .foregroundStyle(.secondary)
                        Text(LanEntryCopy.howToGetQR)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        qrGuideStep(number: "1", text: Text(LanEntryCopy.qrStep1))
                        qrGuideStep(number: "2", text: Text(LanEntryCopy.qrStep2))
                        qrGuideStep(
                            number: "3",
                            text: Text(LanEntryCopy.qrStep3Prefix)
                                + Text("anywhere-cli lan qr").font(.system(.footnote, design: .monospaced))
                                + Text(LanEntryCopy.qrStep3Suffix)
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
                Text(LanEntryCopy.manualIntro)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(alignment: .top, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(LanEntryCopy.addressLabel)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.secondary)
                        UnderlinedTextField(
                            placeholder: LanEntryCopy.addressPlaceholder,
                            text: $manualHostInput,
                            keyboardType: .URL,
                            textContentType: .URL,
                            submitLabel: .go,
                            onSubmit: { submitManualHostAndPort() }
                        )
                    }
                    .frame(maxWidth: .infinity)

                    VStack(alignment: .leading, spacing: 6) {
                        Text(LanEntryCopy.portLabel)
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
                        LanEntryCopy.connectAndVerify,
                        systemImage: "arrow.right",
                        style: .prominent,
                        disabled: manualHostInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        submitManualHostAndPort()
                    }

                    HStack(spacing: 12) {
                        VStack { Divider() }
                        Text(LanEntryCopy.orDivider)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        VStack { Divider() }
                    }
                    .padding(.vertical, 2)

                    AppGlassButton(
                        LanEntryCopy.pasteLinkShort,
                        systemImage: "link"
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        pasteAndConnectURI(errorTarget: .manual)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(LanEntryCopy.supportedFormatsTitle)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(LanEntryCopy.supportedFormatsBody)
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
        .navigationTitle(LanEntryCopy.manualAddButton)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SheetCloseToolbar { closeSheet() }
        }
    }

    // MARK: - Page 3: Explicit Consent Before Pairing via QR / Deep Link (`aa-lan://v1`)

    private func confirmURIPage(rawURI: String, payload: LanPairingURIPayload) -> some View {
        let primaryAddress = payload.endpoints.first.map {
            LanCrypto.formatEndpointHostPort(host: $0.host, port: $0.port)
        }
        let displayName: String = {
            if let name = payload.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                return name
            }
            return primaryAddress ?? LanEntryCopy.defaultComputerName
        }()
        let swatchColor = DevicePalette.resolve(
            deviceID: payload.deviceID,
            customColorID: payload.deviceColor
        ).color(for: colorScheme)
        let extraAddressCount = max(0, payload.endpoints.count - 1)

        return AuthScreen(
            title: LanEntryCopy.confirmTitle,
            subtitle: LanEntryCopy.confirmSubtitle(displayName),
            onCancel: closeSheet
        ) {
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(LanEntryCopy.targetComputerLabel)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.secondary)
                        HStack(spacing: 10) {
                            ZStack(alignment: .bottomTrailing) {
                                Image(systemName: "wifi")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(.primary)
                                Circle()
                                    .fill(swatchColor)
                                    .frame(width: 6.5, height: 6.5)
                                    .overlay(
                                        Circle().stroke(AppTheme.cardFill(colorScheme), lineWidth: 1.2)
                                    )
                                    .offset(x: 2, y: 1.5)
                            }
                            .frame(width: 22, height: 22)
                            Text(displayName)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .lineLimit(1)
                        }
                    }

                    if let primaryAddress {
                        Divider()
                        VStack(alignment: .leading, spacing: 4) {
                            Text(LanEntryCopy.addressFieldLabel)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.secondary)
                            HStack(spacing: 6) {
                                Text(primaryAddress)
                                    .font(.system(.subheadline, design: .monospaced))
                                    .foregroundStyle(AppTheme.primaryText(colorScheme))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                if extraAddressCount > 0 {
                                    Text(LanEntryCopy.totalAddressesBadge(payload.endpoints.count))
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }

                    Divider()
                    VStack(alignment: .leading, spacing: 4) {
                        Text(LanEntryCopy.protectionLabel)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(LanEntryCopy.protectionValue)
                            .font(.subheadline)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                    }
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.groupedFill(colorScheme), in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 28, style: .continuous))

                VStack(spacing: 10) {
                    AppGlassButton(
                        LanEntryCopy.connectThisComputer,
                        systemImage: "wifi",
                        style: .prominent
                    ) {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        startPairing(uri: rawURI, manualEndpoints: [], label: displayName)
                    }

                    AppGlassButton(LanEntryCopy.cancel) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        if openedFromDeepLink {
                            closeSheet()
                        } else if !path.isEmpty {
                            path.removeLast()
                        }
                    }
                }

                Text(LanEntryCopy.confirmFootnote)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .navigationBarBackButtonHidden(openedFromDeepLink)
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
                Text(LanEntryCopy.connectingTitle(label))
                    .font(.headline)
                Text(LanEntryCopy.connectingSubtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button(LanEntryCopy.cancel) {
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

                    Text(LanEntryCopy.confirmSASTitle(challenge.hello.deviceName))
                        .font(.title3.weight(.bold))
                        .multilineTextAlignment(.center)

                    Text(LanEntryCopy.confirmSASSubtitle)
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

                VStack(alignment: .leading, spacing: 8) {
                    Text(LanEntryCopy.endpointLine(LanCrypto.formatEndpointHostPort(host: challenge.endpoint.host, port: challenge.endpoint.port)))
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)

                    DisclosureGroup(LanEntryCopy.viewSecurityFingerprint) {
                        Text(challenge.deviceKeyFingerprint)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 6)
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .tint(.secondary)
                }

                VStack(spacing: 10) {
                    AppGlassButton(LanEntryCopy.codesMatchAllow, systemImage: "checkmark.shield", style: .prominent) {
                        confirmSAS(challenge)
                    }

                    Button(LanEntryCopy.codesDontMatch) {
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
                Text(LanEntryCopy.waitingApprovalTitle(deviceName))
                    .font(.headline)
                Text(LanEntryCopy.waitingApprovalSubtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button(LanEntryCopy.cancel) {
                cancelPairingAndPop()
            }
            .font(.subheadline)
            .padding(.top, 8)
            Spacer()
        }
        .padding(24)
    }

    private func connectedSuccessView(_ record: LanDirectDeviceRecord) -> some View {
        AuthResultView(
            title: LanEntryCopy.connectedTitle(record.name),
            message: LanEntryCopy.connectedMessage,
            buttonTitle: LanEntryCopy.enterWorkspace,
            buttonSystemImage: "arrow.right",
            symbolName: "checkmark.circle.fill",
            symbolColor: .green,
            isLoading: isEnteringWorkspace
        ) {
            guard !isEnteringWorkspace else { return }
            isEnteringWorkspace = true
            Task {
                dismiss()
                await workspace.enterLanWorkbench()
            }
        }
    }

    private func failedStateView(message: String) -> some View {
        VStack(spacing: 20) {
            Spacer()
            AppSymbol("exclamationmark.triangle", size: 44)
                .foregroundStyle(.orange)
            VStack(spacing: 8) {
                Text(LanEntryCopy.failedTitle)
                    .font(.title3.weight(.bold))
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            AppGlassButton(LanEntryCopy.backToRetry, systemImage: "arrow.clockwise", style: .prominent) {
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
        stopDiscovery()
        dismiss()
    }

    private func handleScannedQRCode(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard LanCrypto.parsePairingURI(trimmed) != nil else {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            scanInlineError = LanEntryCopy.invalidQRCode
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
        presentURIConfirmation(trimmed, fromDeepLink: false)
    }

    private func pasteAndConnectURI(errorTarget: PasteErrorTarget) {
        let raw = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !raw.isEmpty else {
            let msg = LanEntryCopy.emptyClipboard
            switch errorTarget {
            case .scan:
                scanInlineError = msg
            case .manual:
                manualInlineError = msg
            }
            return
        }
        guard LanCrypto.parsePairingURI(raw) != nil else {
            let msg = LanEntryCopy.invalidClipboardLink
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
        presentURIConfirmation(raw, fromDeepLink: false)
    }

    private func presentURIConfirmation(_ raw: String, fromDeepLink: Bool) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let parsed = LanCrypto.parsePairingURI(trimmed) else {
            phase = .failed(LanEntryCopy.invalidPairingLink)
            if path.last != .pairing { path.append(.pairing) }
            return
        }
        openedFromDeepLink = fromDeepLink
        if fromDeepLink {
            path = [.confirmURI(rawURI: trimmed, payload: parsed)]
        } else {
            path.append(.confirmURI(rawURI: trimmed, payload: parsed))
        }
    }

    private func submitManualHostAndPort() {
        let hostTrimmed = manualHostInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !hostTrimmed.isEmpty else {
            manualInlineError = LanEntryCopy.emptyAddressError
            return
        }
        // If user pasted a full `aa-lan://v1?...` URI into the address field, show confirmation first.
        if LanCrypto.parsePairingURI(hostTrimmed) != nil {
            manualInlineError = nil
            presentURIConfirmation(hostTrimmed, fromDeepLink: false)
            return
        }
        let portTrimmed = manualPortInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let parsedPort: Int
        if portTrimmed.isEmpty {
            parsedPort = LanConstants.defaultPort
        } else if let p = Int(portTrimmed), (1...65535).contains(p) {
            parsedPort = p
        } else {
            manualInlineError = LanEntryCopy.invalidPortError
            return
        }
        guard let spec = LanCrypto.parseEndpointString(hostTrimmed, defaultPort: parsedPort, kind: .custom) else {
            manualInlineError = LanEntryCopy.invalidAddressFormatError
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
        let known = workspace.firstLevelKnownDeviceIDs()
        pairingTask = Task {
            do {
                let outcome = try await workspace.kernel.lanPairing.startPairing(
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
                let record = try await workspace.kernel.lanPairing.confirmSASAndPersist(challenge)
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
        await workspace.addOrUpdatePairedLanDevice(
            record,
            winningEndpoint: winningEndpoint,
            activateImmediately: false
        )
        if workspace.lanDirectPresence[record.deviceID] == "online" {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            phase = .connected(record)
        } else if let err = workspace.lanDirectStatus[record.deviceID]?.lastError, !err.isEmpty {
            phase = .failed(LanEntryCopy.pairedButConnectFailed(err))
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
