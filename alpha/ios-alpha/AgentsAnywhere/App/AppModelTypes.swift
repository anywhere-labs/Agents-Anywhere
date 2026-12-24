// Shared UI preference enums, navigation destinations, and sidebar/device value types for `AppModel`.

import AAClientCore
import Foundation
import SwiftUI
import UIKit

extension ListDevicesResponseDeviceRecord: @retroactive Identifiable {}
extension ProjectsListResponseProjectRecord: @retroactive Identifiable {}

extension MergedSessionItem {
    var sessionID: String { id }
    var compositeKey: String { "\(deviceID):\(id)" }
}

enum AppAppearance: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }
    static let storageKey = "aa.v3.appearance"

    var title: String {
        switch self {
        case .system: "跟随系统"
        case .light: "浅色"
        case .dark: "深色"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

enum ChatFontSize: String, CaseIterable, Identifiable {
    case small
    case standard
    case large
    case extraLarge
    case huge

    var id: String { rawValue }
    static let storageKey = "aa.v3.chatFontSize"

    var title: String {
        switch self {
        case .small: "偏小"
        case .standard: "标准"
        case .large: "偏大"
        case .extraLarge: "较大"
        case .huge: "特大"
        }
    }

    var scaleMultiplier: Double {
        switch self {
        case .small: 0.88
        case .standard: 1.0
        case .large: 1.12
        case .extraLarge: 1.24
        case .huge: 1.38
        }
    }

    var percentageLabel: String {
        "\(Int((scaleMultiplier * 100).rounded()))%"
    }

    var stepIndex: Int {
        Self.allCases.firstIndex(of: self) ?? 1
    }

    static func from(stepIndex: Int) -> ChatFontSize {
        let clamped = max(0, min(allCases.count - 1, stepIndex))
        return allCases[clamped]
    }
}

enum ChatStepDetail: String, CaseIterable, Identifiable {
    case minimal
    case compact
    case normal
    case verbose

    var id: String { rawValue }
    static let storageKey = "aa.v3.chatDetail"
    static let subagentStorageKey = "aa.v3.subagentDetail"

    var title: String {
        switch self {
        case .minimal: "精简"
        case .compact: "紧凑"
        case .normal: "标准"
        case .verbose: "详细"
        }
    }
}

enum SendWhileRunningMode: String, CaseIterable, Identifiable {
    case queue
    case steer

    var id: String { rawValue }
    static let storageKey = "aa.v3.sendWhileRunning"

    var title: String {
        switch self {
        case .queue: "排队发送"
        case .steer: "立即插话"
        }
    }
}

enum NewSessionComposerPlacement: String, CaseIterable, Identifiable {
    case automatic
    case centered
    case bottom

    var id: String { rawValue }
    static let storageKey = "aa.v3.newSessionComposerPlacement"

    var title: String {
        switch self {
        case .automatic: "自动"
        case .centered: "跟随内容居中"
        case .bottom: "固定在底部"
        }
    }

    var detail: String {
        switch self {
        case .automatic: "手机、折叠屏与 iPad 窄窗口固定在底部，iPad 宽屏居中"
        case .centered: "与网页版一致，输入框紧随胶囊选择器居中展开"
        case .bottom: "胶囊选择器居中，输入框停靠在屏幕底部拇指区"
        }
    }

    @MainActor
    func resolved(for horizontalSizeClass: UserInterfaceSizeClass?) -> NewSessionComposerPlacement {
        switch self {
        case .centered:
            return .centered
        case .bottom:
            return .bottom
        case .automatic:
            if UIDevice.current.userInterfaceIdiom == .pad, horizontalSizeClass != .compact {
                return .centered
            }
            return .bottom
        }
    }
}

enum MainDestination: Hashable {
    case newSession(deviceID: String? = nil, agentID: String? = nil, cwd: String? = nil)
    case conversation(deviceID: String, sessionID: String)
    case device(deviceID: String)
    case drive(path: String)
    case orches
}

struct SidebarProjectGroup: Identifiable, Hashable {
    let id: String
    let projectID: String?
    let deviceID: String
    let name: String
    let cwd: String
    let pinned: Bool
}

struct RevokedRepairPrompt: Identifiable, Hashable {
    let id: String
    let deviceName: String
}

enum DeviceConnectionKind: Sendable, Hashable {
    case cloud
    case lanDirect(record: LanDirectDeviceRecord, status: LanDirectConnectionStatus, isOnline: Bool)
    case lanRelayed(meta: LanRelayedDeviceMeta, isHostOnline: Bool)

    var isLan: Bool {
        switch self {
        case .cloud: return false
        case .lanDirect, .lanRelayed: return true
        }
    }

    var isRelayed: Bool {
        if case .lanRelayed = self { return true }
        return false
    }

    var isCloudRelayed: Bool {
        if case .lanRelayed(let meta, _) = self { return meta.viaCloud }
        return false
    }
}
