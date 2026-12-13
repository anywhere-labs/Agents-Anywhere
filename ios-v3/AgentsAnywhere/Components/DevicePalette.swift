import AAClientCore
import SwiftUI
import UIKit

/// 8-color semantic categorical device palette matching `web-v3/components/workbench/device-status.tsx`
/// byte-for-byte (identical color IDs and deterministic UTF-16 `* 31` hash fallback).
enum DevicePalette {
    struct Swatch: Identifiable, Hashable, Sendable {
        let id: String
        let label: String
        let lightColor: Color
        let darkColor: Color

        func color(for scheme: ColorScheme) -> Color {
            scheme == .dark ? darkColor : lightColor
        }

        func uiColor(for style: UIUserInterfaceStyle) -> UIColor {
            UIColor(style == .dark ? darkColor : lightColor)
        }
    }

    static let all: [Swatch] = [
        Swatch(
            id: "emerald",
            label: "翡翠绿",
            lightColor: Color(red: 0.06, green: 0.65, blue: 0.46),
            darkColor: Color(red: 0.20, green: 0.83, blue: 0.60)
        ),
        Swatch(
            id: "blue",
            label: "海天蓝",
            lightColor: Color(red: 0.15, green: 0.47, blue: 0.92),
            darkColor: Color(red: 0.38, green: 0.65, blue: 0.98)
        ),
        Swatch(
            id: "violet",
            label: "鸢尾紫",
            lightColor: Color(red: 0.49, green: 0.33, blue: 0.91),
            darkColor: Color(red: 0.65, green: 0.54, blue: 0.98)
        ),
        Swatch(
            id: "amber",
            label: "琥珀黄",
            lightColor: Color(red: 0.85, green: 0.55, blue: 0.06),
            darkColor: Color(red: 0.98, green: 0.75, blue: 0.18)
        ),
        Swatch(
            id: "rose",
            label: "珊瑚粉",
            lightColor: Color(red: 0.88, green: 0.28, blue: 0.42),
            darkColor: Color(red: 0.96, green: 0.44, blue: 0.55)
        ),
        Swatch(
            id: "orange",
            label: "暖阳橙",
            lightColor: Color(red: 0.91, green: 0.43, blue: 0.12),
            darkColor: Color(red: 0.98, green: 0.57, blue: 0.24)
        ),
        Swatch(
            id: "green",
            label: "青草绿",
            lightColor: Color(red: 0.13, green: 0.68, blue: 0.29),
            darkColor: Color(red: 0.30, green: 0.85, blue: 0.44)
        ),
        Swatch(
            id: "crimson",
            label: "绯红",
            lightColor: Color(red: 0.82, green: 0.18, blue: 0.24),
            darkColor: Color(red: 0.95, green: 0.36, blue: 0.40)
        ),
    ]

    static func resolve(deviceID: String, customColorID: String?) -> Swatch {
        if let customColorID, !customColorID.isEmpty,
           let matched = all.first(where: { $0.id == customColorID }) {
            return matched
        }
        var hash: UInt32 = 0
        for codeUnit in deviceID.utf16 {
            hash = hash &* 31 &+ UInt32(codeUnit)
        }
        return all[Int(hash % UInt32(all.count))]
    }
}

/// Mirrors `web-v3`'s `<DeviceStatusIcon>`:
/// - `online` (normal): `8pt` semantic colored circle
/// - `locked` (`online` + `encrypted` + unpaired): `lock` icon
/// - `unlocked` (`online` + `encrypted` + paired): `lock.open` icon + `6pt` semantic colored badge dot
/// - `problem` (pinned E2EE downgraded to normal): `8pt` amber circle
/// - `offline`: `8pt` neutral grey circle
struct DeviceStatusIconView: View {
    @Environment(\.colorScheme) private var colorScheme

    let device: ListDevicesResponseDeviceRecord
    let isPaired: Bool
    let isDowngradeProblem: Bool
    /// When `true`, collapses the fixed 16pt alignment box around simple 8pt dots so a leading dot
    /// aligns flush with a navigation large title above it (e.g. `DeviceSettingsSheet` header).
    var compactLeading: Bool = false

    private var isOnline: Bool { device.presence == "online" }
    private var isEncrypted: Bool { device.modeHint == "encrypted" }
    private var swatchColor: Color {
        DevicePalette.resolve(deviceID: device.id, customColorID: device.color).color(for: colorScheme)
    }

    private var isDotVariant: Bool {
        !isOnline || isDowngradeProblem || !isEncrypted
    }

    var body: some View {
        ZStack {
            if !isOnline {
                Circle()
                    .fill(Color.secondary.opacity(0.42))
                    .frame(width: 8, height: 8)
            } else if isDowngradeProblem {
                Circle()
                    .fill(Color.orange)
                    .frame(width: 8, height: 8)
            } else if isEncrypted && !isPaired {
                AppSymbol("lock", size: 14)
                    .foregroundStyle(.primary)
            } else if isEncrypted && isPaired {
                ZStack(alignment: .bottomTrailing) {
                    AppSymbol("lock.open", size: 14)
                        .foregroundStyle(.primary)
                    Circle()
                        .fill(swatchColor)
                        .frame(width: 6, height: 6)
                        .overlay(
                            Circle().stroke(AppTheme.appBackground(colorScheme), lineWidth: 1.5)
                        )
                        .offset(x: 2, y: 2)
                }
            } else {
                Circle()
                    .fill(swatchColor)
                    .frame(width: 8, height: 8)
            }
        }
        .frame(width: (compactLeading && isDotVariant) ? 8 : 16, height: 16)
        .accessibilityHidden(true)
    }
}

/// Agent mark (`16pt`) with optional bottom-trailing semantic device color dot (`6pt` with background ring),
/// matching `web-v3`'s sidebar session rows.
struct SessionAgentBadgedIcon: View {
    @Environment(\.colorScheme) private var colorScheme

    let agent: String
    let device: ListDevicesResponseDeviceRecord?
    var showsDeviceDot: Bool = true
    var size: CGFloat = 16

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            SessionAgentIcon(agent: agent, size: size)
                .foregroundStyle(.secondary)
            if showsDeviceDot, let device {
                let dotColor = DevicePalette.resolve(deviceID: device.id, customColorID: device.color).color(for: colorScheme)
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
                    .overlay(
                        Circle()
                            .stroke(AppTheme.appBackground(colorScheme), lineWidth: 1.5)
                    )
                    .offset(x: 2.5, y: 2.5)
            }
        }
        .frame(width: size, height: size)
    }
}
