import AAClientCore
import Observation
import SwiftUI

/// Lightweight `@MainActor` bridge surfacing `DynamicAgentMarkRegistry.shared` updates to SwiftUI views.
@MainActor
@Observable
final class DynamicAgentMarkObserver {
    static let shared = DynamicAgentMarkObserver()

    private(set) var revision: UInt64 = DynamicAgentMarkRegistry.shared.revision
    private var unsubscribe: (@Sendable () -> Void)?

    private init() {
        unsubscribe = DynamicAgentMarkRegistry.shared.addObserver { [weak self] nextRev in
            Task { @MainActor [weak self] in
                self?.revision = nextRev
            }
        }
    }
}

/// Mirrors V2's `SessionAgentIcon` + `web-v3`'s `AgentIcon`: uses V2's existing Agent marks
/// (`aa-AgentClaudeCode`, `aa-AgentCodex`, `aa-AgentDeepSeek`, `aa-AgentPi`) verbatim, adds the new v3 marks,
/// renders dynamic third-party plugin marks via `SVGPathParser` when present in `DynamicAgentMarkRegistry`,
/// and falls back to `aa-Bot` for runtimes without a dedicated mark.
struct SessionAgentIcon: View {
    let agent: String
    var name: String? = nil
    var iconHash: String? = nil
    var deviceID: String? = nil
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 18

    init(
        agent: String,
        name: String? = nil,
        size: CGFloat = 18,
        iconHash: String? = nil,
        deviceID: String? = nil
    ) {
        self.agent = agent
        self.name = name
        self.iconHash = iconHash
        self.deviceID = deviceID
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    private var resolvedAsset: String {
        Self.assetName(for: agent)
    }

    private var dynamicMark: NotificationAgentMark? {
        if let explicitHash = iconHash?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicitHash.isEmpty,
           let byHash = DynamicAgentMarkRegistry.shared.mark(forHash: explicitHash)
        {
            return byHash
        }
        guard resolvedAsset == "aa-Bot" else { return nil }
        return DynamicAgentMarkRegistry.shared.resolveMark(for: agent, iconHash: nil, deviceID: deviceID)
    }

    static func assetName(for agent: String) -> String {
        let id = agent.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let compact = String(id.filter { !$0.isWhitespace && $0 != "_" && $0 != "-" })

        switch compact {
        case "pi":
            return "aa-AgentPi"
        case "codex":
            return "aa-AgentCodex"
        case "claude", "claudecode":
            return "aa-AgentClaudeCode"
        case "dsh", "deepseek", "deepseekharness":
            return "aa-AgentDeepSeek"
        default:
            break
        }

        if let direct = AppSymbolAssets.agentMarks[id] { return direct }
        if let directCompact = AppSymbolAssets.agentMarks[compact] { return directCompact }
        if id.hasPrefix("claude") || compact.hasPrefix("claude") { return "aa-AgentClaudeCode" }
        if id.hasPrefix("codebuddy") || compact == "cbc" { return AppSymbolAssets.agentMarks["codebuddy"] ?? "aa-Bot" }
        if id.hasPrefix("codex") || compact.hasPrefix("codex") { return "aa-AgentCodex" }
        if id.hasPrefix("antigravity") || id == "agy" { return AppSymbolAssets.agentMarks["antigravity"] ?? "aa-Bot" }
        if id.hasPrefix("dsh") || id == "deepseek" { return "aa-AgentDeepSeek" }
        if id.hasPrefix("minimax") || id == "mcode" { return AppSymbolAssets.agentMarks["minimax"] ?? "aa-Bot" }
        if id.hasPrefix("omp") || compact == "ohmypi" { return AppSymbolAssets.agentMarks["omp"] ?? "aa-Bot" }
        if id.hasPrefix("qoder") { return AppSymbolAssets.agentMarks["qoder"] ?? "aa-Bot" }
        if id.hasPrefix("workbuddy") || id == "wb" { return AppSymbolAssets.agentMarks["workbuddy"] ?? "aa-Bot" }
        if id.hasPrefix("pi-") { return "aa-AgentPi" }
        return "aa-Bot"
    }

    private var shouldObserveDynamicRegistry: Bool {
        if let explicitHash = iconHash?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicitHash.isEmpty
        {
            return true
        }
        return resolvedAsset == "aa-Bot"
    }

    var body: some View {
        let _ = shouldObserveDynamicRegistry ? DynamicAgentMarkObserver.shared.revision : 0
        Group {
            if let mark = dynamicMark {
                DynamicSessionAgentVectorView(mark: mark)
            } else {
                Image(resolvedAsset)
                    .resizable()
                    .scaledToFit()
            }
        }
        .frame(width: size, height: size)
        .accessibilityLabel(Text(verbatim: Self.displayName(for: agent, fallback: name)))
    }

    static func displayName(for agent: String, fallback: String? = nil) -> String {
        if let fallback, !fallback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return fallback
        }
        let id = agent.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch id {
        case "claude", "claude-code", "claudecode": return "Claude Code"
        case "codebuddy", "codebuddy-code", "codebuddycode", "cbc": return "CodeBuddy"
        case "codex": return "Codex"
        case "antigravity", "agy": return "Antigravity"
        case "dsh", "deepseek", "deepseek-harness", "deepseekharness": return "DeepSeek Harness"
        case "copilot": return "GitHub Copilot"
        case "cursor": return "Cursor"
        case "devin": return "Devin"
        case "droid": return "Factory Droid"
        case "goose": return "Goose"
        case "grok": return "Grok"
        case "junie": return "Junie"
        case "kilo": return "Kilo Code"
        case "kimi": return "Kimi"
        case "minimax", "mcode": return "MiniMax"
        case "omp", "oh-my-pi", "ohmypi": return "Oh My Pi"
        case "opencode": return "OpenCode"
        case "pi": return "Pi"
        case "qoder", "qodercli", "qoder-cli": return "Qoder"
        case "qwen": return "Qwen Code"
        case "amp": return "Amp"
        case "auggie": return "Auggie"
        case "dirac": return "Dirac"
        case "vibe": return "Mistral Vibe"
        case "vtcode": return "VT Code"
        case "workbuddy", "wb": return "WorkBuddy"
        default:
            if let dynamicName = DynamicAgentMarkRegistry.shared.displayName(for: agent) {
                return dynamicName
            }
            return agent.isEmpty ? "Agent" : agent
        }
    }
}

private nonisolated struct DynamicSessionAgentVectorShape: Shape {
    let d: String
    let viewBox: CGRect

    func path(in rect: CGRect) -> Path {
        guard viewBox.width > 0, viewBox.height > 0 else { return Path() }
        let scale = min(rect.width / viewBox.width, rect.height / viewBox.height)
        let dx = (rect.width - viewBox.width * scale) * 0.5 - viewBox.minX * scale
        let dy = (rect.height - viewBox.height * scale) * 0.5 - viewBox.minY * scale
        var transform = CGAffineTransform(translationX: dx, y: dy)
        transform = transform.scaledBy(x: scale, y: scale)
        return Path(SVGPathParser.parse(d)).applying(transform)
    }
}

private struct DynamicSessionAgentVectorView: View {
    let mark: NotificationAgentMark

    var body: some View {
        ZStack {
            ForEach(Array(mark.shapes.enumerated()), id: \.offset) { _, shape in
                if let stroke = shape.stroke {
                    GeometryReader { geo in
                        let vb = mark.viewBox
                        let scale = (vb.width > 0 && vb.height > 0)
                            ? min(geo.size.width / vb.width, geo.size.height / vb.height)
                            : 1.0
                        DynamicSessionAgentVectorShape(d: shape.d, viewBox: vb)
                            .stroke(
                                style: StrokeStyle(
                                    lineWidth: max(0.8, stroke * scale),
                                    lineCap: .round,
                                    lineJoin: .round
                                )
                            )
                            .opacity(shape.opacity)
                    }
                } else {
                    DynamicSessionAgentVectorShape(d: shape.d, viewBox: mark.viewBox)
                        .fill(style: FillStyle(eoFill: shape.evenOdd))
                        .opacity(shape.opacity)
                }
            }
        }
    }
}
