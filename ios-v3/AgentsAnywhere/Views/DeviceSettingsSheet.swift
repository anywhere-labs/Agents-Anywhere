// Native `NavigationStack` × Pre-warmed Headerless Native-Scrolled Web Sections for Device Settings:
// - Level 0 (Root): Web-v3 monochrome Lucide section list (`通用`, `远程与加密`, `外部控制`) with a clean
//   device-name section header (zero wasted blank top row). Simultaneously pre-warms ONE shared opaque
//   `WKWebView` behind the root list so tapping any section pushes instantaneously without a multi-second spinner.
// - Level 1 (Pushed section): Native `NavigationStack` owns the slide-push transition, top-left iOS 26
//   Liquid Glass `<` Back button, native interactive edge swipe-back gesture, centered section title,
//   and top-right Liquid Glass `[×]` close button; Web (`chrome.route.kind == "device_settings"`,
//   `hideInlineHeader: true`) renders ONLY the section body scrolled natively by `WKWebView.scrollView`.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

enum DeviceSettingsSection: String, CaseIterable, Identifiable, Hashable {
    case general
    case encryption
    case permissions

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: return "通用"
        case .encryption: return "远程与加密"
        case .permissions: return "外部控制"
        }
    }

    var symbol: String {
        switch self {
        case .general: return "sliders.horizontal"
        case .encryption: return "checkmark.shield"
        case .permissions: return "bolt"
        }
    }
}

struct DeviceSettingsRequest: Identifiable, Hashable {
    var id: String { "\(deviceID):\(initialSection?.rawValue ?? "root")" }
    let deviceID: String
    /// When `nil`, opens on the native section list (`通用` / `远程与加密` / `外部控制`).
    /// When set, pre-pushes that section on the native `NavigationStack` (with `<` back to the list).
    var initialSection: DeviceSettingsSection? = nil
}

struct DeviceSettingsSheet: View {
    @Bindable var model: AppModel
    let request: DeviceSettingsRequest

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var path: [DeviceSettingsSection] = []
    @State private var didSeedInitialSection = false
    @State private var webHost: PrewarmedSettingsWebHost

    init(model: AppModel, request: DeviceSettingsRequest) {
        self.model = model
        self.request = request
        _webHost = State(initialValue: PrewarmedSettingsWebHost(model: model))
    }

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first(where: { $0.id == request.deviceID })
    }

    private var deviceName: String {
        device?.name ?? "当前设备"
    }

    private var isEncrypted: Bool {
        device?.modeHint == "encrypted"
    }

    private var visibleSections: [DeviceSettingsSection] {
        // Remote encrypted devices never expose external cloud MCP (mirrors Web `device-settings-dialog.tsx`).
        isEncrypted ? [.general, .encryption] : [.general, .encryption, .permissions]
    }

    private func route(for section: DeviceSettingsSection) -> BridgeRoute {
        let devicesJSON: JSONValue? = {
            guard let data = try? JSONEncoder().encode(model.devices),
                  let val = try? JSONValue(json: data)
            else { return nil }
            return val
        }()
        return BridgeRoute(
            kind: "device_settings",
            deviceID: request.deviceID,
            tab: section.rawValue,
            encrypted: isEncrypted,
            paired: isEncrypted ? model.isDevicePaired(request.deviceID) : nil,
            userID: model.currentUser?.id,
            devices: devicesJSON
        )
    }

    var body: some View {
        NavigationStack(path: $path) {
            WebAlignedList {
                Section {
                    ForEach(visibleSections) { section in
                        NavigationLink(value: section) {
                            HStack(spacing: 12) {
                                AppSymbol(section.symbol, size: 18)
                                    .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                    .frame(width: 22, alignment: .center)
                                Text(section.title)
                                    .font(.body)
                                    .foregroundStyle(.primary)
                                Spacer(minLength: 8)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } header: {
                    HStack(spacing: 8) {
                        if let device {
                            DeviceStatusIconView(
                                device: device,
                                isPaired: model.isDevicePaired(device.id),
                                isDowngradeProblem: model.isDeviceDowngraded(device),
                                compactLeading: true
                            )
                        }
                        Text(deviceName)
                            .textCase(nil)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 2, bottom: 10, trailing: 0))
                }
            }
            .contentMargins(.top, 4, for: .scrollContent)
            .background {
                // Pre-warm WebView + `useDevice(deviceId)` immediately on sheet open behind the opaque list.
                SettingsWebPrewarmAnchor(
                    host: webHost,
                    initialRoute: route(for: request.initialSection ?? .general)
                )
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            .navigationTitle("设备设置")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    SheetCloseButton { dismiss() }
                }
            }
            .navigationDestination(for: DeviceSettingsSection.self) { section in
                PrewarmedSettingsSectionWebContainer(
                    host: webHost,
                    route: route(for: section)
                )
                .ignoresSafeArea(edges: [.top, .bottom])
                .background(AppTheme.appBackground(colorScheme))
                .navigationTitle(section.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        SheetCloseButton { dismiss() }
                    }
                }
            }
            .task {
                webHost.configureDismiss { dismiss() }
                guard !didSeedInitialSection, let initial = request.initialSection else { return }
                didSeedInitialSection = true
                path = [initial]
            }
        }
        .appSheetPresentation(.expanded)
        .onDisappear {
            webHost.teardown()
            Task { [model, deviceID = request.deviceID] in
                await model.refreshDeviceMetadata(deviceID: deviceID)
            }
        }
    }
}
