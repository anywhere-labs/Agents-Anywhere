// `aa.native/3`: Dual-channel WebView bridge shared by iOS and Android.
//
// Channel 1 (high-frequency push): AAP v0.1 raw frames, terminal attach frames, theme/insets, SPA route switching,
//                                  and declarative native top-bar actions (`chrome.actions`).
// Channel 2 (whitelisted transport & native overlay proxy): `rpc.unary`, `rpc.stream.*`, relative-path `http.request`,
//                                  and native UI overlays (`ui.confirm`, `ui.menu`, `ui.prompt`, `ui.toast`, `ui.image_viewer`)
//                                  so WebView content pages feel 100% native with zero web-wrapper tells.

import Foundation
import MeshCall

public enum NativeBridgeProtocol {
    public static let version = 3
    public static let identifier = "aa.native/3"
    public static let defaultHostCapabilities: [String] = [
        "nav.open_route",
        "nav.export_context",
        "rpc.unary.cancel",
        "http.cancel",
        "policy.hide_model_credentials",
    ]
}

// MARK: - Shared Types

public struct BridgeInsets: Codable, Sendable, Hashable {
    public var top: Double
    public var bottom: Double
    public var left: Double
    public var right: Double

    public init(top: Double = 0, bottom: Double = 0, left: Double = 0, right: Double = 0) {
        self.top = top
        self.bottom = bottom
        self.left = left
        self.right = right
    }
}

public struct BridgeTheme: Codable, Sendable, Hashable {
    public var scheme: String // "light" | "dark"
    public var insets: BridgeInsets
    public var fontScale: Double
    public var reduceMotion: Bool
    public var highContrast: Bool

    enum CodingKeys: String, CodingKey {
        case scheme, insets
        case fontScale = "font_scale"
        case reduceMotion = "reduce_motion"
        case highContrast = "high_contrast"
    }

    public init(
        scheme: String,
        insets: BridgeInsets = BridgeInsets(),
        fontScale: Double = 1.0,
        reduceMotion: Bool = false,
        highContrast: Bool = false
    ) {
        self.scheme = scheme
        self.insets = insets
        self.fontScale = fontScale
        self.reduceMotion = reduceMotion
        self.highContrast = highContrast
    }
}

public struct BridgeRoute: Codable, Sendable, Hashable {
    public var kind: String // "chat" | "device" | "drive" | "orches" | "panel" | "providers"
    public var deviceID: String?
    public var sessionID: String?
    public var tab: String?
    public var path: String?
    public var slotID: String?
    public var terminalID: String?
    public var readonly: Bool?
    public var encrypted: Bool?
    public var paired: Bool?
    public var me: String?
    public var userID: String?
    public var isShared: Bool?
    public var sharedOwnerName: String?
    public var devices: JSONValue?
    public var pairedDeviceIDs: [String]?
    public var webOrigin: String?

    enum CodingKeys: String, CodingKey {
        case kind, tab, path, readonly, encrypted, paired, me, devices
        case deviceID = "device_id"
        case sessionID = "session_id"
        case slotID = "slot_id"
        case terminalID = "terminal_id"
        case userID = "user_id"
        case isShared = "is_shared"
        case sharedOwnerName = "shared_owner_name"
        case pairedDeviceIDs = "paired_device_ids"
        case webOrigin = "web_origin"
    }

    public init(
        kind: String,
        deviceID: String? = nil,
        sessionID: String? = nil,
        tab: String? = nil,
        path: String? = nil,
        slotID: String? = nil,
        terminalID: String? = nil,
        readonly: Bool? = nil,
        encrypted: Bool? = nil,
        paired: Bool? = nil,
        me: String? = nil,
        userID: String? = nil,
        isShared: Bool? = nil,
        sharedOwnerName: String? = nil,
        devices: JSONValue? = nil,
        pairedDeviceIDs: [String]? = nil,
        webOrigin: String? = nil
    ) {
        self.kind = kind
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.tab = tab
        self.path = path
        self.slotID = slotID
        self.terminalID = terminalID
        self.readonly = readonly
        self.encrypted = encrypted
        self.paired = paired
        self.me = me
        self.userID = userID
        self.isShared = isShared
        self.sharedOwnerName = sharedOwnerName
        self.devices = devices
        self.pairedDeviceIDs = pairedDeviceIDs
        self.webOrigin = webOrigin
    }
}

/// Top-right Liquid Glass navigation bar action declared by an embedded WebView page (`chrome.actions`).
public struct NativeBarAction: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var symbol: String
    public var destructive: Bool?
    public var disabled: Bool?

    public init(id: String, label: String, symbol: String, destructive: Bool? = nil, disabled: Bool? = nil) {
        self.id = id
        self.label = label
        self.symbol = symbol
        self.destructive = destructive
        self.disabled = disabled
    }
}

public struct BridgeAnchorRect: Codable, Sendable, Hashable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public struct NativeMenuOption: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var symbol: String?
    public var destructive: Bool?
    public var disabled: Bool?

    public init(id: String, label: String, symbol: String? = nil, destructive: Bool? = nil, disabled: Bool? = nil) {
        self.id = id
        self.label = label
        self.symbol = symbol
        self.destructive = destructive
        self.disabled = disabled
    }
}

// MARK: - Native → Web Messages

public enum NativeToWebMessage: Sendable, Hashable {
    case hello(hostCapabilities: [String] = NativeBridgeProtocol.defaultHostCapabilities)
    case chromeTheme(BridgeTheme, hostCapabilities: [String] = NativeBridgeProtocol.defaultHostCapabilities)
    case chromeLocale(String)
    case chromePrefs([String: JSONValue])
    case chromeRoute(BridgeRoute)
    case chromeActionTrigger(actionID: String)
    case aapSnapshot(deviceID: String, sessionID: String, snapshot: JSONValue)
    case aapEvent(deviceID: String, sessionID: String, event: JSONValue)
    case aapOlder(deviceID: String, sessionID: String, slice: JSONValue)
    case aapCached(deviceID: String, sessionID: String, snapshot: JSONValue)
    case scroll(to: String)
    case termKey(key: String, ctrl: Bool, alt: Bool, shift: Bool)
    case termFrame(type: String, payload: [String: JSONValue])
    case rpcUnaryResult(reqID: String, ok: Bool, data: JSONValue?, errorCode: String?, errorMessage: String?)
    case rpcStreamFrame(streamID: String, item: JSONValue)
    case rpcStreamClose(streamID: String, errorCode: String?, errorMessage: String?)
    case httpResponse(reqID: String, status: Int, headers: [String: String], bodyBase64: String, bodyBlobURL: String? = nil, error: String?)
    case uiResult(reqID: String, result: JSONValue)

    public func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = ["v": .int(Int64(NativeBridgeProtocol.version))]
        switch self {
        case .hello(let hostCapabilities):
            obj["type"] = .string("hello")
            obj["host_capabilities"] = .array(hostCapabilities.map { .string($0) })

        case .chromeTheme(let theme, let hostCapabilities):
            obj["type"] = .string("chrome.theme")
            obj["scheme"] = .string(theme.scheme)
            obj["insets"] = .object([
                "top": .double(theme.insets.top),
                "bottom": .double(theme.insets.bottom),
                "left": .double(theme.insets.left),
                "right": .double(theme.insets.right),
            ])
            obj["font_scale"] = .double(theme.fontScale)
            obj["reduce_motion"] = .bool(theme.reduceMotion)
            obj["high_contrast"] = .bool(theme.highContrast)
            obj["host_capabilities"] = .array(hostCapabilities.map { .string($0) })

        case .chromeLocale(let locale):
            obj["type"] = .string("chrome.locale")
            obj["locale"] = .string(locale)

        case .chromePrefs(let prefs):
            for (k, v) in prefs { obj[k] = v }
            obj["v"] = .int(Int64(NativeBridgeProtocol.version))
            obj["type"] = .string("chrome.prefs")

        case .chromeRoute(let route):
            obj["type"] = .string("chrome.route")
            obj["kind"] = .string(route.kind)
            if let v = route.deviceID { obj["device_id"] = .string(v) }
            if let v = route.sessionID { obj["session_id"] = .string(v) }
            if let v = route.tab { obj["tab"] = .string(v) }
            if let v = route.path { obj["path"] = .string(v) }
            if let v = route.slotID { obj["slot_id"] = .string(v) }
            if let v = route.terminalID { obj["terminal_id"] = .string(v) }
            if let v = route.readonly { obj["readonly"] = .bool(v) }
            if let v = route.encrypted { obj["encrypted"] = .bool(v) }
            if let v = route.paired { obj["paired"] = .bool(v) }
            if let v = route.me { obj["me"] = .string(v) }
            if let v = route.userID { obj["user_id"] = .string(v) }
            if let v = route.isShared { obj["is_shared"] = .bool(v) }
            if let v = route.sharedOwnerName { obj["shared_owner_name"] = .string(v) }
            if let v = route.devices { obj["devices"] = v }
            if let v = route.pairedDeviceIDs { obj["paired_device_ids"] = .array(v.map { .string($0) }) }
            if let v = route.webOrigin { obj["web_origin"] = .string(v) }

        case .chromeActionTrigger(let actionID):
            obj["type"] = .string("chrome.action_trigger")
            obj["action_id"] = .string(actionID)

        case .aapSnapshot(let deviceID, let sessionID, let snapshot):
            obj["type"] = .string("aap.snapshot")
            obj["device_id"] = .string(deviceID)
            obj["session_id"] = .string(sessionID)
            obj["snapshot"] = snapshot

        case .aapEvent(let deviceID, let sessionID, let event):
            obj["type"] = .string("aap.event")
            obj["device_id"] = .string(deviceID)
            obj["session_id"] = .string(sessionID)
            obj["event"] = event

        case .aapOlder(let deviceID, let sessionID, let slice):
            obj["type"] = .string("aap.older")
            obj["device_id"] = .string(deviceID)
            obj["session_id"] = .string(sessionID)
            obj["slice"] = slice

        case .aapCached(let deviceID, let sessionID, let snapshot):
            obj["type"] = .string("aap.cached")
            obj["device_id"] = .string(deviceID)
            obj["session_id"] = .string(sessionID)
            obj["snapshot"] = snapshot
            obj["stale"] = .bool(true)

        case .scroll(let to):
            obj["type"] = .string("scroll")
            obj["to"] = .string(to)

        case .termKey(let key, let ctrl, let alt, let shift):
            obj["type"] = .string("term.key")
            obj["key"] = .string(key)
            if ctrl { obj["ctrl"] = .bool(true) }
            if alt { obj["alt"] = .bool(true) }
            if shift { obj["shift"] = .bool(true) }

        case .termFrame(let type, let payload):
            for (k, v) in payload { obj[k] = v }
            obj["v"] = .int(Int64(NativeBridgeProtocol.version))
            obj["type"] = .string(type)

        case .rpcUnaryResult(let reqID, let ok, let data, let errorCode, let errorMessage):
            obj["type"] = .string("rpc.unary.result")
            obj["req_id"] = .string(reqID)
            obj["ok"] = .bool(ok)
            if let data { obj["data"] = data }
            if let errorCode { obj["error_code"] = .string(errorCode) }
            if let errorMessage { obj["error_message"] = .string(errorMessage) }

        case .rpcStreamFrame(let streamID, let item):
            obj["type"] = .string("rpc.stream.frame")
            obj["stream_id"] = .string(streamID)
            obj["item"] = item

        case .rpcStreamClose(let streamID, let errorCode, let errorMessage):
            obj["type"] = .string("rpc.stream.close")
            obj["stream_id"] = .string(streamID)
            if let errorCode { obj["error_code"] = .string(errorCode) }
            if let errorMessage { obj["error_message"] = .string(errorMessage) }

        case .httpResponse(let reqID, let status, let headers, let bodyBase64, let bodyBlobURL, let error):
            obj["type"] = .string("http.response")
            obj["req_id"] = .string(reqID)
            obj["status"] = .int(Int64(status))
            obj["headers"] = .object(headers.mapValues { .string($0) })
            obj["body_base64"] = .string(bodyBase64)
            if let bodyBlobURL, !bodyBlobURL.isEmpty { obj["body_blob_url"] = .string(bodyBlobURL) }
            if let error { obj["error"] = .string(error) }

        case .uiResult(let reqID, let result):
            obj["type"] = .string("ui.result")
            obj["req_id"] = .string(reqID)
            obj["result"] = result
        }
        return .object(obj)
    }
}

// MARK: - Web → Native Messages

public enum WebToNativeMessage: Sendable, Hashable {
    case ready(version: String, protocolName: String, capabilities: [String])
    case scrollState(atBottom: Bool, distance: Double)
    case haptic(kind: String)
    case copy(text: String)
    case chromeActions(title: String?, subtitle: String?, actions: [NativeBarAction])
    case chromeModal(open: Bool)
    case chromeGestureLock(horizontal: Bool)
    case aapLoadOlder(deviceID: String, sessionID: String, beforeTurnSeq: Int?, epoch: String?)
    case aapInteract(deviceID: String, sessionID: String, interactionID: String, actionID: String, input: JSONValue?)
    case aapOpenSlot(deviceID: String, sessionID: String, slotID: String)
    case navOpenFile(deviceID: String, path: String, line: Int?)
    case navDownloadFile(deviceID: String, path: String, filename: String?)
    case navOpenPanel(tab: String, path: String?, slotID: String?, terminalID: String?)
    case navOpenPreview(url: String)
    case navOpenLink(url: String)
    case navOpenDrive(refOrPath: String)
    case navOpenSession(deviceID: String, sessionID: String)
    case navOpenNewSession(deviceID: String?, agentID: String?, cwd: String?)
    case navOpenDeviceSettings(deviceID: String, section: String?)
    case navPairDevice(deviceID: String)
    case navExportContext(deviceID: String, sessionID: String)
    case navOpenRoute(kind: String, deviceID: String?, tab: String?, section: String?, slug: String?, canonicalURL: String?)
    case uiConfirm(reqID: String, title: String, message: String?, confirmLabel: String, cancelLabel: String?, destructive: Bool, anchor: BridgeAnchorRect? = nil)
    case uiMenu(reqID: String, title: String?, options: [NativeMenuOption], anchor: BridgeAnchorRect? = nil)
    case uiPrompt(reqID: String, title: String, message: String?, placeholder: String?, initialValue: String?, confirmLabel: String?)
    case uiToast(message: String, tone: String)
    case uiImageViewer(title: String?, dataBase64: String?, path: String?, deviceID: String?)
    case rpcUnary(reqID: String, deviceID: String, service: String, method: String, payload: JSONValue)
    case rpcUnaryCancel(id: String)
    case rpcStreamOpen(streamID: String, deviceID: String, service: String, method: String, payload: JSONValue)
    case rpcStreamCancel(streamID: String)
    case httpRequest(reqID: String, method: String, path: String, headers: [String: String], bodyBase64: String?)
    case httpCancel(id: String)
    case termRaw(type: String, raw: JSONValue)
    case unknown(type: String, raw: JSONValue)

    public static func parse(_ raw: JSONValue) -> WebToNativeMessage? {
        guard raw["v"]?.intValue == Int64(NativeBridgeProtocol.version),
              let type = raw["type"]?.stringValue
        else {
            return nil
        }

        switch type {
        case "ready":
            let version = raw["version"]?.stringValue ?? ""
            let proto = raw["protocol"]?.stringValue ?? NativeBridgeProtocol.identifier
            let caps = raw["capabilities"]?.arrayValue?.compactMap(\.stringValue) ?? []
            return .ready(version: version, protocolName: proto, capabilities: caps)

        case "scroll_state":
            let atBottom = raw["at_bottom"]?.boolValue ?? true
            let distance: Double = {
                if case .double(let d) = raw["distance"] { return d }
                if case .int(let i) = raw["distance"] { return Double(i) }
                return 0
            }()
            return .scrollState(atBottom: atBottom, distance: distance)

        case "haptic":
            return .haptic(kind: raw["kind"]?.stringValue ?? "light")

        case "copy":
            return .copy(text: raw["text"]?.stringValue ?? "")

        case "chrome.actions":
            let actionsData = (try? raw["actions"]?.jsonData()) ?? Data("[]".utf8)
            let actions = (try? JSONDecoder().decode([NativeBarAction].self, from: actionsData)) ?? []
            return .chromeActions(
                title: raw["title"]?.stringValue,
                subtitle: raw["subtitle"]?.stringValue,
                actions: actions
            )

        case "chrome.modal":
            return .chromeModal(open: raw["open"]?.boolValue ?? false)

        case "chrome.gesture_lock":
            return .chromeGestureLock(horizontal: raw["horizontal"]?.boolValue ?? false)

        case "aap.load_older":
            guard let deviceID = raw["device_id"]?.stringValue, let sessionID = raw["session_id"]?.stringValue else { return nil }
            return .aapLoadOlder(
                deviceID: deviceID,
                sessionID: sessionID,
                beforeTurnSeq: raw["before_turn_seq"]?.intValue.map(Int.init),
                epoch: raw["epoch"]?.stringValue
            )

        case "aap.interact":
            guard let deviceID = raw["device_id"]?.stringValue,
                  let sessionID = raw["session_id"]?.stringValue,
                  let interactionID = raw["interaction_id"]?.stringValue,
                  let actionID = raw["action_id"]?.stringValue
            else { return nil }
            return .aapInteract(deviceID: deviceID, sessionID: sessionID, interactionID: interactionID, actionID: actionID, input: raw["input"])

        case "aap.open_slot":
            guard let deviceID = raw["device_id"]?.stringValue,
                  let sessionID = raw["session_id"]?.stringValue,
                  let slotID = raw["slot_id"]?.stringValue
            else { return nil }
            return .aapOpenSlot(deviceID: deviceID, sessionID: sessionID, slotID: slotID)

        case "nav.open_file":
            guard let deviceID = raw["device_id"]?.stringValue, let path = raw["path"]?.stringValue else { return nil }
            return .navOpenFile(deviceID: deviceID, path: path, line: raw["line"]?.intValue.map(Int.init))

        case "nav.download_file":
            guard let deviceID = raw["device_id"]?.stringValue, let path = raw["path"]?.stringValue else { return nil }
            return .navDownloadFile(deviceID: deviceID, path: path, filename: raw["filename"]?.stringValue)

        case "nav.open_panel":
            return .navOpenPanel(
                tab: raw["tab"]?.stringValue ?? "files",
                path: raw["path"]?.stringValue,
                slotID: raw["slot_id"]?.stringValue,
                terminalID: raw["terminal_id"]?.stringValue
            )

        case "nav.open_preview":
            guard let url = raw["url"]?.stringValue else { return nil }
            return .navOpenPreview(url: url)

        case "nav.open_link":
            guard let url = raw["url"]?.stringValue else { return nil }
            return .navOpenLink(url: url)

        case "nav.open_drive":
            return .navOpenDrive(refOrPath: raw["ref"]?.stringValue ?? raw["path"]?.stringValue ?? "/")

        case "nav.open_session":
            guard let deviceID = raw["device_id"]?.stringValue, let sessionID = raw["session_id"]?.stringValue else { return nil }
            return .navOpenSession(deviceID: deviceID, sessionID: sessionID)

        case "nav.open_new_session":
            return .navOpenNewSession(
                deviceID: raw["device_id"]?.stringValue,
                agentID: raw["agent_id"]?.stringValue,
                cwd: raw["cwd"]?.stringValue
            )

        case "nav.open_device_settings":
            guard let deviceID = raw["device_id"]?.stringValue else { return nil }
            return .navOpenDeviceSettings(deviceID: deviceID, section: raw["section"]?.stringValue)

        case "nav.pair_device":
            guard let deviceID = raw["device_id"]?.stringValue else { return nil }
            return .navPairDevice(deviceID: deviceID)

        case "nav.export_context":
            guard let deviceID = raw["device_id"]?.stringValue,
                  let sessionID = raw["session_id"]?.stringValue,
                  !deviceID.isEmpty, !sessionID.isEmpty
            else { return nil }
            return .navExportContext(deviceID: deviceID, sessionID: sessionID)

        case "nav.open_route":
            guard let kind = raw["kind"]?.stringValue, !kind.isEmpty else { return nil }
            return .navOpenRoute(
                kind: kind,
                deviceID: raw["device_id"]?.stringValue,
                tab: raw["tab"]?.stringValue,
                section: raw["section"]?.stringValue,
                slug: raw["slug"]?.stringValue,
                canonicalURL: raw["canonical_url"]?.stringValue
            )

        case "ui.confirm":
            guard let reqID = raw["req_id"]?.stringValue, let title = raw["title"]?.stringValue else { return nil }
            return .uiConfirm(
                reqID: reqID,
                title: title,
                message: raw["message"]?.stringValue,
                confirmLabel: raw["confirm_label"]?.stringValue ?? "确认",
                cancelLabel: raw["cancel_label"]?.stringValue,
                destructive: raw["destructive"]?.boolValue ?? false,
                anchor: Self.parseAnchorRect(raw["anchor"])
            )

        case "ui.menu":
            guard let reqID = raw["req_id"]?.stringValue else { return nil }
            let optionsData = (try? raw["options"]?.jsonData()) ?? Data("[]".utf8)
            let options = (try? JSONDecoder().decode([NativeMenuOption].self, from: optionsData)) ?? []
            return .uiMenu(
                reqID: reqID,
                title: raw["title"]?.stringValue,
                options: options,
                anchor: Self.parseAnchorRect(raw["anchor"])
            )

        case "ui.prompt":
            guard let reqID = raw["req_id"]?.stringValue, let title = raw["title"]?.stringValue else { return nil }
            return .uiPrompt(
                reqID: reqID,
                title: title,
                message: raw["message"]?.stringValue,
                placeholder: raw["placeholder"]?.stringValue,
                initialValue: raw["initial_value"]?.stringValue,
                confirmLabel: raw["confirm_label"]?.stringValue
            )

        case "ui.toast":
            guard let message = raw["message"]?.stringValue else { return nil }
            return .uiToast(message: message, tone: raw["tone"]?.stringValue ?? "default")

        case "ui.image_viewer":
            return .uiImageViewer(
                title: raw["title"]?.stringValue,
                dataBase64: raw["data_base64"]?.stringValue,
                path: raw["path"]?.stringValue,
                deviceID: raw["device_id"]?.stringValue
            )

        case "rpc.unary":
            guard let reqID = raw["req_id"]?.stringValue,
                  let deviceID = raw["device_id"]?.stringValue,
                  let service = raw["service"]?.stringValue,
                  let method = raw["method"]?.stringValue
            else { return nil }
            return .rpcUnary(reqID: reqID, deviceID: deviceID, service: service, method: method, payload: raw["payload"] ?? .object([:]))

        case "rpc.unary.cancel":
            guard let id = Self.parseCancelID(raw) else { return nil }
            return .rpcUnaryCancel(id: id)

        case "rpc.stream.open":
            guard let streamID = raw["stream_id"]?.stringValue,
                  let deviceID = raw["device_id"]?.stringValue,
                  let service = raw["service"]?.stringValue,
                  let method = raw["method"]?.stringValue
            else { return nil }
            return .rpcStreamOpen(streamID: streamID, deviceID: deviceID, service: service, method: method, payload: raw["payload"] ?? .object([:]))

        case "rpc.stream.cancel":
            guard let streamID = raw["stream_id"]?.stringValue else { return nil }
            return .rpcStreamCancel(streamID: streamID)

        case "http.request":
            guard let reqID = raw["req_id"]?.stringValue,
                  let method = raw["method"]?.stringValue,
                  let path = raw["path"]?.stringValue
            else { return nil }
            var headers: [String: String] = [:]
            if let map = raw["headers"]?.objectValue {
                for (k, v) in map {
                    if let s = v.stringValue { headers[k] = s }
                }
            }
            return .httpRequest(reqID: reqID, method: method, path: path, headers: headers, bodyBase64: raw["body_base64"]?.stringValue)

        case "http.cancel":
            guard let id = Self.parseCancelID(raw) else { return nil }
            return .httpCancel(id: id)

        default:
            if type.hasPrefix("term.") {
                return .termRaw(type: type, raw: raw)
            }
            return .unknown(type: type, raw: raw)
        }
    }

    private static func parseCancelID(_ raw: JSONValue) -> String? {
        for key in ["id", "req_id"] {
            if let value = raw[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !value.isEmpty {
                return value
            }
        }
        return nil
    }

    private static func parseAnchorRect(_ value: JSONValue?) -> BridgeAnchorRect? {
        guard let obj = value?.objectValue else { return nil }
        func num(_ key: String) -> Double? {
            if case .double(let d) = obj[key] { return d }
            if case .int(let i) = obj[key] { return Double(i) }
            return nil
        }
        guard let x = num("x"), let y = num("y"), let w = num("width"), let h = num("height"), w > 0, h > 0 else {
            return nil
        }
        return BridgeAnchorRect(x: x, y: y, width: w, height: h)
    }
}

// MARK: - Zero-Copy Foundation → JSONValue Codec (Web → Native Fast Path)

/// Converts Foundation objects returned by `WKScriptMessage.body` (`NSDictionary`, `NSArray`,
/// `NSString`, `NSNumber`, `NSNull`) directly into `JSONValue` without a redundant
/// `JSONSerialization.data` → `JSONValue(json:)` round-trip on the main thread.
public enum BridgeFoundationCodec {
    public static func toJSONValue(_ raw: Any) -> JSONValue? {
        switch raw {
        case is NSNull:
            return .null
        case let str as String:
            return .string(str)
        case let num as NSNumber:
            #if canImport(CoreFoundation)
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return .bool(num.boolValue)
            }
            if !CFNumberIsFloatType(num) {
                return .int(num.int64Value)
            }
            #else
            if type(of: num) == type(of: NSNumber(value: true)) {
                return .bool(num.boolValue)
            }
            #endif
            let d = num.doubleValue
            if d.isFinite, d == floor(d), d >= Double(Int64.min), d <= Double(Int64.max),
               num.objCType.pointee != Int8(UInt8(ascii: "d")),
               num.objCType.pointee != Int8(UInt8(ascii: "f")) {
                return .int(num.int64Value)
            }
            return .double(d)
        case let boolVal as Bool:
            return .bool(boolVal)
        case let intVal as Int:
            return .int(Int64(intVal))
        case let int64Val as Int64:
            return .int(int64Val)
        case let doubleVal as Double:
            return .double(doubleVal)
        case let array as [Any]:
            var out: [JSONValue] = []
            out.reserveCapacity(array.count)
            for item in array {
                guard let converted = toJSONValue(item) else { return nil }
                out.append(converted)
            }
            return .array(out)
        case let dict as [String: Any]:
            var out: [String: JSONValue] = [:]
            out.reserveCapacity(dict.count)
            for (k, v) in dict {
                guard let converted = toJSONValue(v) else { return nil }
                out[k] = converted
            }
            return .object(out)
        default:
            return nil
        }
    }
}

// MARK: - Frame Batching Queue (Pre-ready buffering + ~16ms coalescing + Last-Write-Wins state merge)

/// Coalesces outbound `NativeToWebMessage` payloads into single `batch` frames, deduplicates
/// high-frequency overwrite-only chrome state (`chrome.theme` / `chrome.locale` / `chrome.prefs`),
/// and holds messages until `ready`.
public final class BridgeOutboundQueue: @unchecked Sendable {
    private static let coalescableStateTypes: Set<String> = [
        "chrome.theme",
        "chrome.locale",
        "chrome.prefs",
    ]
    private static let heavyMessageTypes: Set<String> = [
        "aap.snapshot",
        "aap.cached",
        "aap.older",
        "http.response",
        "rpc.unary.result",
    ]

    private let lock = NSLock()
    private var isReady = false
    private var pending: [JSONValue] = []

    public init() {}

    public func enqueue(_ message: NativeToWebMessage) {
        let json = message.toJSONValue()
        let msgType = json["type"]?.stringValue
        lock.withLock {
            if let msgType, Self.coalescableStateTypes.contains(msgType),
               let existingIndex = pending.lastIndex(where: { $0["type"]?.stringValue == msgType }) {
                pending[existingIndex] = json
                return
            }
            // Coalesce consecutive intra-frame `item_upsert` bursts for the same `(device, session, turn, item)`
            // (AAP v0.1 `item_upsert` carries full cumulative item state). Stop scanning at any non-`item_upsert`
            // boundary so strict event ordering across snapshots, turns, and control updates is preserved.
            if msgType == "aap.event",
               let upsertKey = Self.itemUpsertCoalesceKey(for: json) {
                var idx = pending.count - 1
                while idx >= 0 {
                    let candidate = pending[idx]
                    guard candidate["type"]?.stringValue == "aap.event",
                          let candidateKey = Self.itemUpsertCoalesceKey(for: candidate)
                    else {
                        break
                    }
                    if candidateKey == upsertKey {
                        pending[idx] = json
                        return
                    }
                    idx -= 1
                }
            }
            pending.append(json)
        }
    }

    private static func itemUpsertCoalesceKey(for envelope: JSONValue) -> String? {
        guard let event = envelope["event"],
              event["type"]?.stringValue == "item_upsert",
              let deviceID = envelope["device_id"]?.stringValue,
              let sessionID = envelope["session_id"]?.stringValue,
              let turnID = event["turn_id"]?.stringValue,
              let itemID = event["item"]?["id"]?.stringValue,
              !itemID.isEmpty
        else {
            return nil
        }
        return "\(deviceID)|\(sessionID)|\(turnID)|\(itemID)"
    }

    public func markReady() -> JSONValue? {
        lock.withLock {
            isReady = true
            return drainLocked()
        }
    }

    public func reset() {
        lock.withLock {
            isReady = false
            pending.removeAll()
        }
    }

    /// Whether one or more envelopes are queued for delivery.
    public var hasPending: Bool {
        lock.withLock { !pending.isEmpty }
    }

    /// Returns a ready-to-deliver envelope (single message or `batch`) if the page is ready and messages exist.
    public func flushIfReady() -> JSONValue? {
        lock.withLock {
            guard isReady else { return nil }
            return drainLocked()
        }
    }

    private func drainLocked() -> JSONValue? {
        guard !pending.isEmpty else { return nil }
        let items = pending
        pending.removeAll(keepingCapacity: true)
        if items.count == 1 {
            return items[0]
        }
        return .object([
            "v": .int(Int64(NativeBridgeProtocol.version)),
            "type": .string("batch"),
            "messages": .array(items),
        ])
    }

    /// Returns `true` when encoding `envelope` to JSON should move off `@MainActor` to protect 120Hz UI smoothness.
    public static func isHeavyEnvelope(_ envelope: JSONValue) -> Bool {
        guard let type = envelope["type"]?.stringValue else { return false }
        if heavyMessageTypes.contains(type) {
            return true
        }
        if type == "batch", let items = envelope["messages"]?.arrayValue {
            if items.count >= 6 { return true }
            return items.contains { item in
                guard let innerType = item["type"]?.stringValue else { return false }
                return heavyMessageTypes.contains(innerType)
            }
        }
        return false
    }

    /// Encodes a `JSONValue` envelope into a clean UTF-8 JSON string suitable for `WKWebView.callAsyncJavaScript`
    /// (`JSON.parse(p)` fast path in JavaScriptCore, completely bypassing JS source parsing).
    public static func jsonString(for envelope: JSONValue) throws -> String {
        let data = try envelope.jsonData()
        guard let json = String(data: data, encoding: .utf8) else {
            throw NSError(domain: "NativeBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid UTF-8 JSON"])
        }
        return json
    }

    /// Legacy `evaluateJavaScript` snippet helper (kept for diagnostics and backwards compatibility).
    public static func javaScriptDispatchCall(for envelope: JSONValue) throws -> String {
        let json = try jsonString(for: envelope)
        // Escape U+2028 / U+2029 for JS literal safety.
        let safe = json
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "(window.aa && window.aa.receive(\(safe))), void 0;"
    }
}
