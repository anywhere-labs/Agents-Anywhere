// 1:1 Swift port of `web-v3/lib/workbench/tree.ts` sidebar project naming, classification,
// worktree folding, scratch/throwaway filtering, and `recent` vs `manual` (`sort_key`) ordering.
// Keeps iOS sidebar project names, grouping, and order strictly identical to Web & Desktop v3.

import Foundation

public struct SidebarProjectInput: Sendable, Hashable {
    public var id: String
    public var cwd: String
    public var name: String
    public var pinned: Bool
    public var manual: Bool
    public var sortKey: String
    public var archived: Bool
    public var updatedAt: String

    public init(
        id: String,
        cwd: String,
        name: String,
        pinned: Bool,
        manual: Bool = true,
        sortKey: String = "",
        archived: Bool = false,
        updatedAt: String = ""
    ) {
        self.id = id
        self.cwd = cwd
        self.name = name
        self.pinned = pinned
        self.manual = manual
        self.sortKey = sortKey
        self.archived = archived
        self.updatedAt = updatedAt
    }

    public init(record: ProjectsListResponseProjectRecord) {
        self.init(
            id: record.id,
            cwd: record.cwd,
            name: record.name,
            pinned: record.pinned,
            manual: record.manual,
            sortKey: record.sortKey,
            archived: record.archived,
            updatedAt: record.updatedAt
        )
    }
}

public struct ResolvedSidebarProject: Identifiable, Sendable, Hashable {
    /// Stable identity `"\(deviceID)::\(cwd)"`
    public let id: String
    public let projectID: String?
    public let deviceID: String
    public let name: String
    public let cwd: String
    public let pinned: Bool
    public let manuallyCreated: Bool
    public let sortKey: String
    public let hasRunning: Bool
    public let updatedAt: String
    public let sessions: [MergedSessionItem]

    public init(
        id: String,
        projectID: String?,
        deviceID: String,
        name: String,
        cwd: String,
        pinned: Bool,
        manuallyCreated: Bool,
        sortKey: String,
        hasRunning: Bool,
        updatedAt: String,
        sessions: [MergedSessionItem]
    ) {
        self.id = id
        self.projectID = projectID
        self.deviceID = deviceID
        self.name = name
        self.cwd = cwd
        self.pinned = pinned
        self.manuallyCreated = manuallyCreated
        self.sortKey = sortKey
        self.hasRunning = hasRunning
        self.updatedAt = updatedAt
        self.sessions = sessions
    }
}

public struct HiddenProjectEntry: Identifiable, Sendable, Hashable {
    public var id: String { record.id }
    public let record: SidebarProjectInput
    public let canonicalCwd: String
    /// Number of non-pinned, non-individually-hidden conversations currently hidden along with this project.
    public let hiddenSessionCount: Int

    public init(record: SidebarProjectInput, canonicalCwd: String, hiddenSessionCount: Int) {
        self.record = record
        self.canonicalCwd = canonicalCwd
        self.hiddenSessionCount = hiddenSessionCount
    }
}

public struct HiddenSessionEntry: Identifiable, Sendable, Hashable {
    public var id: String { "\(session.deviceID):\(session.id)" }
    public let session: MergedSessionItem
    public let projectCwd: String?
    public let parentProjectID: String?
    public let parentProjectName: String?

    public init(
        session: MergedSessionItem,
        projectCwd: String?,
        parentProjectID: String?,
        parentProjectName: String?
    ) {
        self.session = session
        self.projectCwd = projectCwd
        self.parentProjectID = parentProjectID
        self.parentProjectName = parentProjectName
    }
}

public enum SidebarTree {
    /// Offline fallback temporary conversation subdirectories matching `web-v3/lib/workbench/tree.ts`.
    public static let defaultAgentScratchDirs: [String: [String]] = [
        "claude": ["~/Documents/Claude", "~/.claude"],
        "claude-code": ["~/Documents/Claude", "~/.claude"],
        "codex": ["~/Documents/Codex", "~/.codex"],
        "zcode": ["~/.zcode"],
        "zcode-cli": ["~/.zcode"],
        "zcodecli": ["~/.zcode"],
        "z-code": ["~/.zcode"],
        "antigravity": ["~/Documents/antigravity", "~/.gemini/antigravity"],
        "pi": ["~/.pi"],
        "omp": ["~/.omp"],
        "amp": ["~/.amp"],
        "auggie": ["~/.augment"],
        "copilot": ["~/.copilot"],
        "cursor": ["~/.cursor"],
        "opencode": ["~/.opencode"],
        "qwen": ["~/.qwen"],
        "kimi": ["~/.kimi-code"],
        "minimax": ["~/.minimax"],
        "goose": ["~/.config/goose"],
        "kilo": ["~/.kilocode"],
        "qoder": ["~/.qoder"],
        "codebuddy": ["~/.codebuddy"],
        "workbuddy": ["~/WorkBuddy", "~/.workbuddy", "~/.agents-anywhere/workbuddy-placeholder"],
    ]

    private static let posixHomeRegex = try! NSRegularExpression(pattern: #"^(/Users|/home)/[^/]+$"#)
    private static let windowsHomeRegex = try! NSRegularExpression(pattern: #"^[A-Za-z]:[\\/]Users[\\/][^\\/]+$"#, options: .caseInsensitive)
    private static let posixHomePrefixRegex = try! NSRegularExpression(pattern: #"^(/Users|/home)/[^/]+(?=/|$)"#)
    private static let windowsHomePrefixRegex = try! NSRegularExpression(pattern: #"^[a-z]:/users/[^/]+(?=/|$)"#, options: .caseInsensitive)
    private static let macPrivatePrefixRegex = try! NSRegularExpression(pattern: #"^/private/(tmp|var)(?=/|$)"#)
    private static let worktreeRegex = try! NSRegularExpression(pattern: #"^(.*)/\.[a-z0-9-]+/worktrees/[^/]+(?:/.*)?$"#, options: .caseInsensitive)
    private static let windowsDrivePrefixRegex = try! NSRegularExpression(pattern: #"^([a-z]):(?:[\\/]|$)"#, options: .caseInsensitive)
    private static let windowsUncPathRegex = try! NSRegularExpression(pattern: #"^(?:\\\\|//)[^\\/]+[\\/][^\\/]+"#)
    private static let windowsUriLeadingSlashRegex = try! NSRegularExpression(pattern: #"^[\\/]([A-Za-z]:(?:[\\/]|$).*)$"#)
    private static let connectorWorkspacesRegex = try! NSRegularExpression(pattern: #"/connector-v3/workspaces(?:/|$)"#)

    /// True when `path` begins with a Windows drive letter (`C:\…`, `D:/…`, `D:`).
    public static func isWindowsPath(_ path: String?) -> Bool {
        guard let trimmed = path?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return false
        }
        return matches(windowsDrivePrefixRegex, trimmed)
    }

    /// True when `path` is a Windows UNC share path (`\\server\share\…` or `//server/share/…`).
    public static func isUncPath(_ path: String?) -> Bool {
        guard let trimmed = path?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return false
        }
        return matches(windowsUncPathRegex, trimmed)
    }

    /// Strips a single RFC 8089 URI leading slash/backslash before a Windows drive letter
    /// (`/D:/foo` -> `D:/foo`, `\d:\foo` -> `d:\foo`), leaving POSIX paths and UNC shares untouched.
    public static func stripWindowsUriLeadingSlash(_ path: String) -> String {
        let range = NSRange(path.startIndex..<path.endIndex, in: path)
        guard let match = windowsUriLeadingSlashRegex.firstMatch(in: path, range: range),
              match.numberOfRanges >= 2,
              let innerRange = Range(match.range(at: 1), in: path)
        else {
            return path
        }
        return String(path[innerRange])
    }

    /// True when `path` is absolute on either POSIX (`/…`, `~…`) or Windows (`D:\…`, `D:/…`, `\\server\share\…`).
    public static func isAbsoluteDevicePath(_ path: String?) -> Bool {
        guard let trimmed = path?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return false
        }
        return trimmed.hasPrefix("/")
            || trimmed == "~"
            || trimmed.hasPrefix("~/")
            || trimmed.hasPrefix("~\\")
            || isWindowsPath(trimmed)
            || isUncPath(trimmed)
    }

    /// 1:1 port of `resolveDevicePath(rawPath, cwd)` in `web-v3/lib/workbench/tree.ts`:
    /// - repairs URI-prefixed Windows drive paths (`/D:/…` -> `D:/…`)
    /// - preserves absolute POSIX, home (`~`), Windows drive, and UNC paths without prefixing `cwd`
    /// - joins relative paths using `cwd`'s native separator (`\` vs `/`).
    public static func resolveDevicePath(_ rawPath: String, cwd: String?) -> String {
        let trimmed = stripWindowsUriLeadingSlash(rawPath.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !trimmed.isEmpty else { return "" }
        if isAbsoluteDevicePath(trimmed) { return trimmed }
        let base = cwd.map { stripWindowsUriLeadingSlash($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? ""
        guard !base.isEmpty else { return trimmed }
        var rel = trimmed
        if rel.hasPrefix("./") || rel.hasPrefix(".\\") {
            rel = String(rel.dropFirst(2))
        }
        let useBackslash = (isWindowsPath(base) || isUncPath(base)) && !base.contains("/")
        let sep = useBackslash ? "\\" : "/"
        let cleanRel = useBackslash ? rel.replacingOccurrences(of: "/", with: "\\") : rel
        if base.hasSuffix("/") || base.hasSuffix("\\") {
            return "\(base)\(cleanRel)"
        }
        return "\(base)\(sep)\(cleanRel)"
    }
    private static let throwawayPatterns: [NSRegularExpression] = [
        try! NSRegularExpression(pattern: #"^(?:/private)?/tmp(?:/|$)"#),
        try! NSRegularExpression(pattern: #"^(?:/private)?/var/tmp(?:/|$)"#),
        try! NSRegularExpression(pattern: #"^(?:/private)?/var/folders(?:/|$)"#),
        try! NSRegularExpression(pattern: #"/appdata/local/temp(?:/|$)"#, options: .caseInsensitive),
    ]

    public static func isHomeDirectory(_ cwd: String?) -> Bool {
        guard let cwd else { return false }
        let trimmed = trimTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !trimmed.isEmpty else { return false }
        if trimmed == "~" { return true }
        return matches(posixHomeRegex, trimmed) || matches(windowsHomeRegex, trimmed)
    }

    public static func projectName(_ cwd: String) -> String {
        let trimmed = trimTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        if trimmed.isEmpty || isHomeDirectory(trimmed) { return "~" }
        let parts = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        return parts.last.map(String.init) ?? trimmed
    }

    /// 1:1 port of `formatProjectDisplayName(cwd, customName, homeLabel)` in `web-v3/lib/workbench/tree.ts`.
    public static func formatProjectDisplayName(
        cwd: String,
        customName: String? = nil,
        homeLabel: String = "主目录"
    ) -> String {
        let name = customName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !name.isEmpty && !(isHomeDirectory(cwd) && name == "~") {
            return name
        }
        if isHomeDirectory(cwd) {
            return homeLabel
        }
        return projectName(cwd)
    }

    /// Folds agent worktrees (`<repo>/.claude/worktrees/<name>`) back to `<repo>` and strips trailing slashes.
    public static func projectCwdOf(_ cwd: String) -> String {
        let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        let slashPreservingCase = replace(
            macPrivatePrefixRegex,
            in: trimTrailingSlashes(collapseSlashes(trimmed)),
            with: "/$1"
        )
        let wtMatch = firstGroup(worktreeRegex, in: slashPreservingCase)
        if let drive = firstGroup(windowsDrivePrefixRegex, in: trimmed) {
            let parent = wtMatch ?? slashPreservingCase
            let tail = String(parent.dropFirst(2)).replacingOccurrences(of: "/", with: "\\")
            return drive.uppercased() + ":" + (tail.isEmpty ? "\\" : tail)
        }
        if let wtMatch, !wtMatch.isEmpty {
            return wtMatch
        }
        if trimmed == "/" { return trimmed }
        return trimTrailingSlashes(trimmed)
    }

    public static func isWorktreePath(_ cwd: String) -> Bool {
        let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return firstGroup(worktreeRegex, in: normalizeSlashPath(trimmed)) != nil
    }

    public static func isThrowawayPath(_ cwd: String) -> Bool {
        let slash = normalizeSlashPath(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        if slash.isEmpty || slash == "/" { return true }
        return throwawayPatterns.contains { matches($0, slash) }
    }

    public static func isPathWithin(_ target: String, parent: String) -> Bool {
        let rawTarget = normalizeSlashPath(target)
        let rawParent = normalizeSlashPath(parent)
        guard !rawTarget.isEmpty, !rawParent.isEmpty, rawParent != "/" else { return false }

        let tildeParent = normalizeTildeSlashPath(rawParent)
        if tildeParent == "~" { return false }

        if rawParent.hasPrefix("~/") {
            let tildeTarget = normalizeTildeSlashPath(rawTarget)
            return tildeTarget == tildeParent || tildeTarget.hasPrefix(tildeParent + "/")
        }
        if rawTarget == rawParent || rawTarget.hasPrefix(rawParent + "/") {
            return true
        }
        let tildeTarget = normalizeTildeSlashPath(rawTarget)
        if tildeTarget.hasPrefix("~/") && tildeParent.hasPrefix("~/") {
            return tildeTarget == tildeParent || tildeTarget.hasPrefix(tildeParent + "/")
        }
        return false
    }

    public static func isScratchPath(
        cwd: String,
        agent: String? = nil,
        deviceScratchRoot: String? = nil
    ) -> Bool {
        let trimmed = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        if let root = deviceScratchRoot, !root.isEmpty, isPathWithin(trimmed, parent: root) {
            return true
        }
        if isPathWithin(trimmed, parent: "~/.agents-anywhere/workspaces") { return true }
        let slash = normalizeSlashPath(trimmed)
        if slash.contains("/connector-v3/workspaces"), matches(connectorWorkspacesRegex, slash) {
            return true
        }
        if let agent, !agent.isEmpty {
            let dirs = defaultAgentScratchDirs[agent.lowercased()] ?? []
            return dirs.contains { isPathWithin(trimmed, parent: $0) }
        }
        for dirs in defaultAgentScratchDirs.values {
            if dirs.contains(where: { isPathWithin(trimmed, parent: $0) }) {
                return true
            }
        }
        return false
    }

    public static func tildePath(_ cwd: String) -> String {
        let trimmed = trimTrailingSlashes(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !trimmed.isEmpty else { return "" }
        if isHomeDirectory(trimmed) { return "~" }
        let slash = collapseSlashes(trimmed)
        let step1 = replace(posixHomePrefixRegex, in: slash, with: "~")
        return replace(windowsHomePrefixRegex, in: step1, with: "~")
    }

    public static func explicitProjectCwdSet(_ records: [SidebarProjectInput]) -> Set<String> {
        var out = Set<String>()
        for rec in records where !rec.archived && !rec.cwd.isEmpty {
            if rec.pinned || rec.manual {
                let trimmed = rec.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    out.insert(trimmed)
                    let canonical = projectCwdOf(trimmed)
                    if !canonical.isEmpty { out.insert(canonical) }
                }
            }
        }
        return out
    }

    private static func allManualProjectCwdSet(_ records: [SidebarProjectInput]) -> Set<String> {
        var out = Set<String>()
        for rec in records where !rec.cwd.isEmpty {
            if rec.pinned || rec.manual {
                let trimmed = rec.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    out.insert(trimmed)
                    let canonical = projectCwdOf(trimmed)
                    if !canonical.isEmpty { out.insert(canonical) }
                }
            }
        }
        return out
    }

    private static func archivedProjectRecordsByCwd(
        records: [SidebarProjectInput],
        deviceScratchRoot: String?
    ) -> (archivedByCwd: [String: SidebarProjectInput], allManualCwds: Set<String>) {
        let allManualCwds = allManualProjectCwdSet(records)
        var archivedByCwd: [String: SidebarProjectInput] = [:]
        for rec in records where rec.archived && !rec.cwd.isEmpty {
            if isWorktreePath(rec.cwd) { continue }
            guard let archivedCwd = resolveProjectCwd(
                rec.cwd,
                deviceScratchRoot: deviceScratchRoot,
                explicitManualCwds: allManualCwds
            ) else { continue }
            if archivedByCwd[archivedCwd] == nil {
                archivedByCwd[archivedCwd] = rec
            }
        }
        return (archivedByCwd, allManualCwds)
    }

    /// 1:1 port of `filterVisibleSessions` in `web-v3/lib/workbench/tree.ts`:
    /// - excludes conversations with `archived == true` or `hidden == true`
    /// - excludes non-pinned conversations belonging to a hidden (`archived`) project
    /// - pinned conversations whose parent project is hidden intentionally STAY visible.
    public static func filterVisibleSessions(
        _ sessions: [MergedSessionItem],
        projectsByDevice: [String: [SidebarProjectInput]],
        scratchRootByDevice: [String: String] = [:]
    ) -> [MergedSessionItem] {
        var cache: [String: (archivedCwds: Set<String>, allManualCwds: Set<String>)] = [:]

        func hiddenSet(for deviceID: String) -> (archivedCwds: Set<String>, allManualCwds: Set<String>) {
            if let hit = cache[deviceID] { return hit }
            let (byCwd, allManual) = archivedProjectRecordsByCwd(
                records: projectsByDevice[deviceID] ?? [],
                deviceScratchRoot: scratchRootByDevice[deviceID]
            )
            let entry = (Set(byCwd.keys), allManual)
            cache[deviceID] = entry
            return entry
        }

        var resolvedCwdCache: [String: String] = [:]
        return sessions.filter { session in
            if session.isHiddenByMeta { return false }
            if session.pinned { return true }
            let (archivedCwds, allManualCwds) = hiddenSet(for: session.deviceID)
            if archivedCwds.isEmpty { return true }
            let cacheKey = "\(session.deviceID)\0\(session.projectCwd)\0\(session.agent)"
            let resolved: String
            if let hit = resolvedCwdCache[cacheKey] {
                resolved = hit
            } else {
                resolved = resolveSessionProjectCwd(
                    session,
                    agent: session.agent,
                    deviceScratchRoot: scratchRootByDevice[session.deviceID],
                    explicitManualCwds: allManualCwds
                ) ?? ""
                resolvedCwdCache[cacheKey] = resolved
            }
            guard !resolved.isEmpty else { return true }
            return !archivedCwds.contains(resolved)
        }
    }

    /// Finds the hidden parent project record for a conversation if its canonical project is currently hidden.
    public static func findHiddenParentProject(
        deviceID: String,
        session: MergedSessionItem,
        records: [SidebarProjectInput],
        deviceScratchRoot: String? = nil
    ) -> SidebarProjectInput? {
        let (archivedByCwd, allManualCwds) = archivedProjectRecordsByCwd(
            records: records,
            deviceScratchRoot: deviceScratchRoot
        )
        guard !archivedByCwd.isEmpty else { return nil }
        guard let cwd = resolveSessionProjectCwd(
            session,
            agent: session.agent,
            deviceScratchRoot: deviceScratchRoot,
            explicitManualCwds: allManualCwds
        ) else { return nil }
        return archivedByCwd[cwd]
    }

    /// 1:1 port of `collectHiddenItemsForDevice` in `web-v3/lib/workbench/tree.ts`
    /// for the Device Settings > Hidden recovery panel.
    public static func collectHiddenItemsForDevice(
        deviceID: String,
        sessions: [MergedSessionItem],
        records: [SidebarProjectInput],
        deviceScratchRoot: String? = nil
    ) -> (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) {
        let (archivedByCwd, allManualCwds) = archivedProjectRecordsByCwd(
            records: records,
            deviceScratchRoot: deviceScratchRoot
        )

        var countsByCwd: [String: Int] = [:]
        var hiddenSessions: [HiddenSessionEntry] = []

        for session in sessions where session.deviceID == deviceID {
            if session.hidden { continue }
            let projectCwd = resolveSessionProjectCwd(
                session,
                agent: session.agent,
                deviceScratchRoot: deviceScratchRoot,
                explicitManualCwds: allManualCwds
            )
            if session.archived {
                let parent = projectCwd.flatMap { archivedByCwd[$0] }
                hiddenSessions.append(HiddenSessionEntry(
                    session: session,
                    projectCwd: projectCwd,
                    parentProjectID: parent?.id,
                    parentProjectName: parent?.name
                ))
                continue
            }
            if !session.pinned, let projectCwd, archivedByCwd[projectCwd] != nil {
                countsByCwd[projectCwd, default: 0] += 1
            }
        }

        hiddenSessions.sort { a, b in
            if a.session.updatedAt != b.session.updatedAt {
                return a.session.updatedAt > b.session.updatedAt
            }
            return a.session.id < b.session.id
        }

        let hiddenProjects: [HiddenProjectEntry] = records
            .filter(\.archived)
            .map { rec in
                let canonicalCwd = resolveProjectCwd(
                    rec.cwd,
                    deviceScratchRoot: deviceScratchRoot,
                    explicitManualCwds: allManualCwds
                ) ?? projectCwdOf(rec.cwd)
                return HiddenProjectEntry(
                    record: rec,
                    canonicalCwd: canonicalCwd,
                    hiddenSessionCount: countsByCwd[canonicalCwd] ?? 0
                )
            }
            .sorted { a, b in
                if a.record.updatedAt != b.record.updatedAt {
                    return a.record.updatedAt > b.record.updatedAt
                }
                return a.record.name.localizedCaseInsensitiveCompare(b.record.name) == .orderedAscending
            }

        return (hiddenProjects, hiddenSessions)
    }

    public static func resolveProjectCwd(
        _ rawCwd: String?,
        agent: String? = nil,
        deviceScratchRoot: String? = nil,
        explicitManualCwds: Set<String> = []
    ) -> String? {
        let trimmed = rawCwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return nil }
        let project = projectCwdOf(trimmed)
        guard !project.isEmpty else { return nil }
        if explicitManualCwds.contains(trimmed) || explicitManualCwds.contains(project) {
            return project
        }
        if isThrowawayPath(trimmed) || (project != trimmed && isThrowawayPath(project)) { return nil }
        if isScratchPath(cwd: trimmed, agent: agent, deviceScratchRoot: deviceScratchRoot)
            || (project != trimmed && isScratchPath(cwd: project, agent: agent, deviceScratchRoot: deviceScratchRoot)) {
            return nil
        }
        return project
    }

    /// Agent-native project roots are real projects even when they live under an agent scratch directory.
    public static func resolveSessionProjectCwd(
        _ session: MergedSessionItem,
        agent: String? = session.agent,
        deviceScratchRoot: String? = nil,
        explicitManualCwds: Set<String> = []
    ) -> String? {
        let nativeRoot = session.projectRoot?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !nativeRoot.isEmpty { return projectCwdOf(nativeRoot) }
        return resolveProjectCwd(session.projectCwd, agent: agent, deviceScratchRoot: deviceScratchRoot, explicitManualCwds: explicitManualCwds)
    }

    public static func isActiveWork(_ session: MergedSessionItem) -> Bool {
        session.state == "running" || session.state == "waiting" || session.state == "waiting_interaction"
    }

    public static func sortSessions(
        _ sessions: [MergedSessionItem],
        sortMode: SessionSortMode
    ) -> [MergedSessionItem] {
        sessions.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned && !b.pinned }
            if a.pinned || sortMode == .manual {
                let sa = a.sortKey ?? ""
                let sb = b.sortKey ?? ""
                if !sa.isEmpty && !sb.isEmpty && sa != sb { return sa < sb }
                // Ranked items with a valid sortKey always precede legacy/unranked items lacking one.
                if !sa.isEmpty && sb.isEmpty { return true }
                if sa.isEmpty && !sb.isEmpty { return false }
            }
            if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
            return a.id < b.id
        }
    }

    /// Builds exact Web-aligned `pinnedProjects`, `regularProjects`, and `recentUnassignedSessions`
    /// matching `buildSidebarSections` in `web-v3/lib/workbench/tree.ts`.
    public static func buildProjects(
        deviceIDs: [String],
        sessions: [MergedSessionItem],
        projectsByDevice: [String: [SidebarProjectInput]],
        sortModeByDevice: [String: SessionSortMode],
        scratchRootByDevice: [String: String] = [:],
        globalSortOverride: SessionSortMode? = nil,
        filterDeviceID: String = "all",
        filterAgentID: String = "all",
        homeLabel: String = "主目录"
    ) -> (pinned: [ResolvedSidebarProject], regular: [ResolvedSidebarProject], recentTemporary: [MergedSessionItem]) {
        struct Draft {
            let deviceID: String
            var id: String?
            let key: String
            let cwd: String
            var name: String
            var pinned: Bool
            var manuallyCreated: Bool
            var sortKey: String
            var updatedAt: String
            var fallbackUpdatedAt: String
            var exactMatch: Bool
            var allSessions: [MergedSessionItem]
        }

        let allowedDevices = Set(deviceIDs)
        let visibleSessions = filterVisibleSessions(
            sessions,
            projectsByDevice: projectsByDevice,
            scratchRootByDevice: scratchRootByDevice
        )
        var explicitManualByDevice: [String: Set<String>] = [:]
        var archivedKeys = Set<String>()
        var byKey: [String: Draft] = [:]

        for devID in deviceIDs {
            let records = projectsByDevice[devID] ?? []
            let explicit = explicitProjectCwdSet(records)
            let allManual = allManualProjectCwdSet(records)
            explicitManualByDevice[devID] = explicit

            for rec in records {
                guard !rec.cwd.isEmpty else { continue }
                let worktree = isWorktreePath(rec.cwd)
                if rec.archived {
                    if let archivedCwd = resolveProjectCwd(
                        rec.cwd,
                        deviceScratchRoot: scratchRootByDevice[devID],
                        explicitManualCwds: allManual
                    ), !worktree {
                        archivedKeys.insert("\(devID)::\(archivedCwd)")
                    }
                    continue
                }
                guard let cwd = resolveProjectCwd(
                    rec.cwd,
                    deviceScratchRoot: scratchRootByDevice[devID],
                    explicitManualCwds: explicit
                ) else { continue }
                let key = "\(devID)::\(cwd)"
                if !rec.pinned && !rec.manual && worktree { continue }

                let exact = normalizeSlashPath(rec.cwd) == normalizeSlashPath(cwd)
                let resolvedName = exact
                    ? formatProjectDisplayName(cwd: cwd, customName: rec.name, homeLabel: homeLabel)
                    : formatProjectDisplayName(cwd: cwd, customName: nil, homeLabel: homeLabel)

                let candidate = Draft(
                    deviceID: devID,
                    id: rec.id,
                    key: key,
                    cwd: cwd,
                    name: resolvedName,
                    pinned: rec.pinned,
                    manuallyCreated: rec.manual,
                    sortKey: rec.sortKey,
                    updatedAt: rec.manual ? rec.updatedAt : "",
                    fallbackUpdatedAt: rec.updatedAt,
                    exactMatch: exact,
                    allSessions: []
                )
                if let prev = byKey[key] {
                    let wins = (candidate.exactMatch && !prev.exactMatch)
                        || (candidate.exactMatch == prev.exactMatch && candidate.pinned && !prev.pinned)
                        || (candidate.exactMatch == prev.exactMatch && candidate.pinned == prev.pinned && candidate.manuallyCreated && !prev.manuallyCreated)
                        || (candidate.exactMatch == prev.exactMatch && candidate.pinned == prev.pinned && candidate.manuallyCreated == prev.manuallyCreated && candidate.fallbackUpdatedAt > prev.fallbackUpdatedAt)
                    if wins {
                        var merged = candidate
                        merged.pinned = candidate.pinned || prev.pinned
                        merged.manuallyCreated = candidate.manuallyCreated || prev.manuallyCreated
                        byKey[key] = merged
                    } else {
                        var merged = prev
                        merged.pinned = prev.pinned || candidate.pinned
                        merged.manuallyCreated = prev.manuallyCreated || candidate.manuallyCreated
                        byKey[key] = merged
                    }
                } else {
                    byKey[key] = candidate
                }
            }
        }

        for key in archivedKeys {
            byKey.removeValue(forKey: key)
        }

        var resolvedCwdCache: [String: String] = [:]
        func cachedResolveProjectCwd(for session: MergedSessionItem) -> String? {
            let cacheKey = "\(session.deviceID)\0\(session.projectCwd)\0\(session.agent)"
            if let hit = resolvedCwdCache[cacheKey] {
                return hit.isEmpty ? nil : hit
            }
            let explicit = explicitManualByDevice[session.deviceID] ?? []
            let resolved = resolveSessionProjectCwd(
                session,
                agent: session.agent,
                deviceScratchRoot: scratchRootByDevice[session.deviceID],
                explicitManualCwds: explicit
            )
            resolvedCwdCache[cacheKey] = resolved ?? ""
            return resolved
        }

        for session in visibleSessions where allowedDevices.contains(session.deviceID) {
            guard let projectCwd = cachedResolveProjectCwd(for: session) else {
                continue
            }
            let key = "\(session.deviceID)::\(projectCwd)"
            if byKey[key] == nil {
                if archivedKeys.contains(key) { continue }
                byKey[key] = Draft(
                    deviceID: session.deviceID,
                    id: nil,
                    key: key,
                    cwd: projectCwd,
                    name: formatProjectDisplayName(cwd: projectCwd, customName: session.projectDisplayName, homeLabel: homeLabel),
                    pinned: false,
                    manuallyCreated: false,
                    sortKey: "",
                    updatedAt: session.updatedAt,
                    fallbackUpdatedAt: "",
                    exactMatch: true,
                    allSessions: []
                )
            }
            byKey[key]?.allSessions.append(session)
            if let existing = byKey[key], session.updatedAt > existing.updatedAt {
                byKey[key]?.updatedAt = session.updatedAt
            }
        }

        var visible: [ResolvedSidebarProject] = []
        var emptyManualKeys = Set<String>()
        for draft in byKey.values {
            if filterDeviceID != "all" && draft.deviceID != filterDeviceID { continue }
            let matchingAll = filterAgentID == "all"
                ? draft.allSessions
                : draft.allSessions.filter { $0.agent == filterAgentID }
            if filterAgentID != "all" && matchingAll.isEmpty { continue }

            let isVisible = (draft.pinned || draft.manuallyCreated)
                ? (filterAgentID == "all" || !matchingAll.isEmpty)
                : !matchingAll.isEmpty
            if !isVisible { continue }

            let devSort = globalSortOverride ?? sortModeByDevice[draft.deviceID] ?? .recent
            let unpinned = sortSessions(matchingAll.filter { !$0.pinned }, sortMode: devSort)
            let latestMatching = matchingAll.reduce(draft.manuallyCreated ? draft.updatedAt : "") { acc, s in
                s.updatedAt > acc ? s.updatedAt : acc
            }
            let effectiveUpdated = latestMatching.isEmpty ? (draft.updatedAt.isEmpty ? draft.fallbackUpdatedAt : draft.updatedAt) : latestMatching
            if draft.manuallyCreated && matchingAll.isEmpty {
                emptyManualKeys.insert(draft.key)
            }

            visible.append(ResolvedSidebarProject(
                id: draft.key,
                projectID: draft.id,
                deviceID: draft.deviceID,
                name: draft.name,
                cwd: draft.cwd,
                pinned: draft.pinned,
                manuallyCreated: draft.manuallyCreated,
                sortKey: draft.sortKey,
                hasRunning: matchingAll.contains(where: isActiveWork),
                updatedAt: effectiveUpdated,
                sessions: unpinned
            ))
        }

        let visibleDeviceIDs = Set(visible.map(\.deviceID))
        let singleVisibleDevice: String? = filterDeviceID != "all"
            ? filterDeviceID
            : (visibleDeviceIDs.count == 1 ? visibleDeviceIDs.first : nil)
        let effectiveProjectSortMode: SessionSortMode = {
            if let globalSortOverride { return globalSortOverride }
            if let dev = singleVisibleDevice, (sortModeByDevice[dev] ?? .recent) == .manual {
                return .manual
            }
            return .recent
        }()

        func compare(_ a: ResolvedSidebarProject, _ b: ResolvedSidebarProject) -> Bool {
            if a.pinned != b.pinned { return a.pinned && !b.pinned }
            if a.pinned || effectiveProjectSortMode == .manual {
                if !a.sortKey.isEmpty && !b.sortKey.isEmpty && a.sortKey != b.sortKey {
                    return a.sortKey < b.sortKey
                }
                if !a.sortKey.isEmpty && b.sortKey.isEmpty { return true }
                if a.sortKey.isEmpty && !b.sortKey.isEmpty { return false }
            }
            if a.hasRunning != b.hasRunning { return a.hasRunning && !b.hasRunning }
            if a.hasRunning {
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return a.id < b.id
            }
            let aEmptyManual = emptyManualKeys.contains(a.id)
            let bEmptyManual = emptyManualKeys.contains(b.id)
            if aEmptyManual != bEmptyManual { return aEmptyManual && !bEmptyManual }
            if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
            let cmp = a.name.localizedCaseInsensitiveCompare(b.name)
            if cmp != .orderedSame { return cmp == .orderedAscending }
            return a.id < b.id
        }

        let pinned = visible.filter(\.pinned).sorted(by: compare)
        let regular = visible.filter { !$0.pinned }.sorted(by: compare)

        let recentTemporary = visibleSessions.filter { s in
            guard allowedDevices.contains(s.deviceID) else { return false }
            guard !s.pinned else { return false }
            if filterDeviceID != "all" && s.deviceID != filterDeviceID { return false }
            if filterAgentID != "all" && s.agent != filterAgentID { return false }
            return cachedResolveProjectCwd(for: s) == nil
        }.sorted { a, b in
            let actA = isActiveWork(a)
            let actB = isActiveWork(b)
            if actA != actB { return actA && !actB }
            if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
            return a.id < b.id
        }

        return (pinned, regular, recentTemporary)
    }

    // MARK: - Path Normalization Helpers

    private static func trimTrailingSlashes(_ raw: String) -> String {
        var s = raw
        while s.count > 1 && (s.hasSuffix("/") || s.hasSuffix("\\")) {
            s.removeLast()
        }
        return s
    }

    private static func collapseSlashes(_ raw: String) -> String {
        guard raw.utf8.contains(where: { $0 == 47 || $0 == 92 }) else { return raw }
        var out = String()
        out.reserveCapacity(raw.utf8.count)
        var lastWasSlash = false
        for ch in raw {
            if ch == "/" || ch == "\\" {
                if !lastWasSlash {
                    out.append("/")
                    lastWasSlash = true
                }
            } else {
                out.append(ch)
                lastWasSlash = false
            }
        }
        return out
    }

    private static func normalizeSlashPath(_ raw: String) -> String {
        let slash = trimTrailingSlashes(
            collapseSlashes(raw.trimmingCharacters(in: .whitespacesAndNewlines))
        )
        let macNorm = slash.hasPrefix("/private/")
            ? replace(macPrivatePrefixRegex, in: slash, with: "/$1")
            : slash
        if macNorm.count >= 2, macNorm.utf8.dropFirst().first == 58 { // ':' at index 1 (e.g. C:/...)
            if firstGroup(windowsDrivePrefixRegex, in: macNorm) != nil {
                return macNorm.lowercased()
            }
        }
        return macNorm
    }

    private static func normalizeTildeSlashPath(_ raw: String) -> String {
        let slash = normalizeSlashPath(raw)
        let step1 = replace(posixHomePrefixRegex, in: slash, with: "~")
        return replace(windowsHomePrefixRegex, in: step1, with: "~")
    }

    private static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, range: range) != nil
    }

    private static func firstGroup(_ regex: NSRegularExpression, in text: String) -> String? {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let m = regex.firstMatch(in: text, range: range), m.numberOfRanges > 1,
              let r = Range(m.range(at: 1), in: text) else {
            return nil
        }
        return String(text[r])
    }

    private static func replace(_ regex: NSRegularExpression, in text: String, with template: String) -> String {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: template)
    }
}
