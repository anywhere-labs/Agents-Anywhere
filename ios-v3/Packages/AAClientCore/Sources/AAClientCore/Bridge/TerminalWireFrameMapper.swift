// Bidirectional wire translation between `aa.native/3` `term.*` frames (base64 PTY bytes, structured
// `controller` object, `exit_signal`) and Connector `aa.v3.Terminals/attach` frames (raw UTF-8 PTY strings,
// flat `controller_id`/`controller_label`/`controller_connected`, `signal`), matching Web's `device-tunnel.ts` 1:1.

import Foundation
import MeshCall

public enum TerminalWireFrameMapper {
    /// Extracts an integer from either `.int` or `.double` JSON numbers (WebKit bridges JS numbers as `NSNumber`).
    public static func intValue(_ value: JSONValue?) -> Int? {
        switch value {
        case .int(let i):
            return Int(i)
        case .double(let d) where d.isFinite:
            return Int(d.rounded())
        default:
            return nil
        }
    }

    /// Converts an outbound `aa.native/3` `term.*` frame (`term.input`, `term.resize`, `term.claim`, `term.release`)
    /// into a Connector `aa.v3.Terminals/attach` `TerminalInputFrame`.
    public static func outboundConnectorFrame(type: String, raw: JSONValue) -> JSONValue? {
        guard type.hasPrefix("term.") else { return nil }
        let kind = String(type.dropFirst("term.".count))
        switch kind {
        case "input":
            guard let encoded = raw["data"]?.stringValue else { return nil }
            let decodedData = Data(base64Encoded: encoded)
            let utf8 = decodedData.flatMap { String(data: $0, encoding: .utf8) }
                ?? decodedData.map { String(decoding: $0, as: UTF8.self) }
                ?? encoded
            let generation = intValue(raw["generation"]) ?? 0
            return .object([
                "type": .string("input"),
                "data": .string(utf8),
                "generation": .int(Int64(generation)),
            ])

        case "resize":
            guard let cols = intValue(raw["cols"]), let rows = intValue(raw["rows"]) else { return nil }
            let generation = intValue(raw["generation"]) ?? 0
            return .object([
                "type": .string("resize"),
                "cols": .int(Int64(cols)),
                "rows": .int(Int64(rows)),
                "generation": .int(Int64(generation)),
            ])

        case "claim":
            var payload: [String: JSONValue] = ["type": .string("claim")]
            if let cols = intValue(raw["cols"]) { payload["cols"] = .int(Int64(cols)) }
            if let rows = intValue(raw["rows"]) { payload["rows"] = .int(Int64(rows)) }
            if let keepSize = raw["keep_size"]?.boolValue { payload["keep_size"] = .bool(keepSize) }
            return .object(payload)

        case "release":
            return .object(["type": .string("release")])

        default:
            return nil
        }
    }

    /// Converts an inbound Connector `aa.v3.Terminals/attach` `TerminalOutputFrame` into an
    /// `aa.native/3` `term.*` message type & payload expected by Web's `TerminalSession`.
    public static func inboundBridgeFrame(
        from connectorFrame: JSONValue,
        terminalID: String,
        nowISO: @autoclosure () -> String = ISO8601DateFormatter().string(from: Date())
    ) -> (type: String, payload: [String: JSONValue])? {
        guard let obj = connectorFrame.objectValue,
              let kind = obj["type"]?.stringValue
        else {
            return nil
        }

        switch kind {
        case "snapshot":
            let rawText = obj["data"]?.stringValue ?? ""
            let b64 = Data(rawText.utf8).base64EncodedString()
            return (
                type: "term.snapshot",
                payload: [
                    "terminal_id": .string(terminalID),
                    "data": .string(b64),
                    "seq": .int(Int64(intValue(obj["seq"]) ?? 0)),
                    "cols": .int(Int64(intValue(obj["cols"]) ?? 80)),
                    "rows": .int(Int64(intValue(obj["rows"]) ?? 24)),
                ]
            )

        case "output":
            let rawText = obj["data"]?.stringValue ?? ""
            let b64 = Data(rawText.utf8).base64EncodedString()
            return (
                type: "term.output",
                payload: [
                    "terminal_id": .string(terminalID),
                    "data": .string(b64),
                    "seq": .int(Int64(intValue(obj["seq"]) ?? 0)),
                ]
            )

        case "control":
            let controllerValue: JSONValue
            if let existing = obj["controller"], existing != .null {
                controllerValue = existing
            } else if let cid = obj["controller_id"]?.stringValue, !cid.isEmpty {
                let label = obj["controller_label"]?.stringValue ?? cid
                let connected = obj["controller_connected"]?.boolValue ?? true
                controllerValue = .object([
                    "client_id": .string(cid),
                    "label": .string(label),
                    "connected": .bool(connected),
                    "since": .string(nowISO()),
                ])
            } else {
                controllerValue = .null
            }
            return (
                type: "term.control",
                payload: [
                    "terminal_id": .string(terminalID),
                    "controller": controllerValue,
                    "generation": .int(Int64(intValue(obj["generation"]) ?? 0)),
                    "you": .bool(obj["you"]?.boolValue ?? false),
                    "cols": .int(Int64(intValue(obj["cols"]) ?? 80)),
                    "rows": .int(Int64(intValue(obj["rows"]) ?? 24)),
                ]
            )

        case "rejected":
            return (
                type: "term.rejected",
                payload: [
                    "terminal_id": .string(terminalID),
                    "reason": .string(obj["reason"]?.stringValue ?? "not_controller"),
                    "generation": .int(Int64(intValue(obj["generation"]) ?? 0)),
                ]
            )

        case "exit":
            let exitCode: JSONValue = intValue(obj["exit_code"]).map { .int(Int64($0)) } ?? .null
            let signalText = obj["exit_signal"]?.stringValue ?? obj["signal"]?.stringValue
            let exitSignal: JSONValue = signalText.map(JSONValue.string) ?? .null
            return (
                type: "term.exit",
                payload: [
                    "terminal_id": .string(terminalID),
                    "exit_code": exitCode,
                    "exit_signal": exitSignal,
                ]
            )

        default:
            return nil
        }
    }
}
