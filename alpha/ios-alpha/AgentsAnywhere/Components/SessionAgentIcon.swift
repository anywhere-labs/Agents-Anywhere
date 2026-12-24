import SwiftUI

/// Mirrors V2's `SessionAgentIcon` + `web-v3`'s `AgentIcon`: uses V2's existing Agent marks
/// (`aa-AgentClaudeCode`, `aa-AgentCodex`, `aa-AgentDeepSeek`, `aa-AgentPi`) verbatim, adds the new v3 marks,
/// and falls back to `aa-Bot` for runtimes without a dedicated mark.
struct SessionAgentIcon: View {
    let agent: String
    var name: String? = nil
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 18

    init(agent: String, name: String? = nil, size: CGFloat = 18) {
        self.agent = agent
        self.name = name
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    private var resolvedAsset: String {
        Self.assetName(for: agent)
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
        case "zcode", "zcodecli":
            return AppSymbolAssets.agentMarks["zcode"] ?? "aa-AgentZCode"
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

    var body: some View {
        Image(resolvedAsset)
            .resizable()
            .scaledToFit()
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
        case "zcode", "zcode-cli", "zcodecli", "z-code", "zcode_cli": return "ZCode"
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
        default: return agent.isEmpty ? "Agent" : agent
        }
    }
}
