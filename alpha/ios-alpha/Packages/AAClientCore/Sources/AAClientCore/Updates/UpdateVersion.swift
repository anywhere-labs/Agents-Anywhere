import Foundation

/// SemVer + multi-segment version parser and comparator aligned with
/// `desktop-v3/src/main/update-version.ts` (`alpha < beta < rc < stable`).
public struct UpdateVersion: Sendable, Equatable, Hashable, Comparable {
    public let release: [UInt64]
    public let prerelease: [String]

    public var isPrerelease: Bool {
        !prerelease.isEmpty
    }

    /// Leading prerelease channel name (e.g. `"beta"` from `3.0.0-beta.7`), or `nil` for stable versions.
    public var prereleaseChannel: String? {
        guard let first = prerelease.first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !first.isEmpty,
              !Self.isAllASCIIUnsignedDigits(first)
        else {
            return nil
        }
        return first
    }

    public init(release: [UInt64], prerelease: [String] = []) {
        self.release = release
        self.prerelease = prerelease
    }

    public static func parse(_ raw: String) -> UpdateVersion? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 128 else { return nil }

        // Strip optional leading `v` / `V`.
        var body = trimmed[...]
        if body.first == "v" || body.first == "V" {
            body = body.dropFirst()
        }
        guard !body.isEmpty else { return nil }

        // Strip optional SemVer build metadata (`+...`) after validating its characters.
        if let plusIdx = body.firstIndex(of: "+") {
            let buildMeta = body[body.index(after: plusIdx)...]
            guard !buildMeta.isEmpty,
                  buildMeta.allSatisfy(Self.isValidBuildChar)
            else {
                return nil
            }
            body = body[..<plusIdx]
        }

        let releasePart: Substring
        let preIdentifiers: [String]

        if let dashIdx = body.firstIndex(of: "-") {
            releasePart = body[..<dashIdx]
            let preRaw = body[body.index(after: dashIdx)...]
            guard !preRaw.isEmpty else { return nil }
            let parts = preRaw.split(separator: ".", omittingEmptySubsequences: false)
            guard !parts.isEmpty,
                  parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(Self.isValidPrereleaseChar) })
            else {
                return nil
            }
            preIdentifiers = parts.map(String.init)
        } else if let shorthand = splitCompactPrerelease(body) {
            releasePart = shorthand.release
            preIdentifiers = [shorthand.channel, shorthand.number]
        } else {
            releasePart = body
            preIdentifiers = []
        }

        let releaseSegments = releasePart.split(separator: ".", omittingEmptySubsequences: false)
        guard !releaseSegments.isEmpty else { return nil }
        var releaseNums: [UInt64] = []
        releaseNums.reserveCapacity(releaseSegments.count)
        for seg in releaseSegments {
            guard !seg.isEmpty,
                  Self.isAllASCIIUnsignedDigits(seg),
                  let val = UInt64(seg)
            else {
                return nil
            }
            releaseNums.append(val)
        }

        return UpdateVersion(release: releaseNums, prerelease: preIdentifiers)
    }

    /// Compares two version strings. Returns `1` if `left > right`, `-1` if `left < right`,
    /// `0` if equal, or `nil` if either string is not a supported version format.
    public static func compare(_ left: String, _ right: String) -> Int? {
        guard let a = parse(left), let b = parse(right) else { return nil }
        return compareParsed(a, b)
    }

    public static func isPrerelease(_ value: String) -> Bool {
        parse(value)?.isPrerelease ?? false
    }

    public static func prereleaseChannel(of value: String) -> String? {
        parse(value)?.prereleaseChannel
    }

    public static func < (lhs: UpdateVersion, rhs: UpdateVersion) -> Bool {
        compareParsed(lhs, rhs) < 0
    }

    public static func == (lhs: UpdateVersion, rhs: UpdateVersion) -> Bool {
        compareParsed(lhs, rhs) == 0
    }

    private static func compareParsed(_ a: UpdateVersion, _ b: UpdateVersion) -> Int {
        let releaseCount = max(a.release.count, b.release.count)
        for i in 0..<releaseCount {
            let av = i < a.release.count ? a.release[i] : 0
            let bv = i < b.release.count ? b.release[i] : 0
            if av != bv {
                return av > bv ? 1 : -1
            }
        }

        if a.prerelease.isEmpty || b.prerelease.isEmpty {
            if a.prerelease.isEmpty && b.prerelease.isEmpty { return 0 }
            return a.prerelease.isEmpty ? 1 : -1
        }

        let preCount = max(a.prerelease.count, b.prerelease.count)
        for i in 0..<preCount {
            guard i < a.prerelease.count else { return -1 }
            guard i < b.prerelease.count else { return 1 }

            let x = a.prerelease[i]
            let y = b.prerelease[i]
            if x == y { continue }

            let xNum = isAllASCIIUnsignedDigits(x)
            let yNum = isAllASCIIUnsignedDigits(y)
            if xNum && yNum {
                let cmp = compareUnsignedDecimalStrings(x, y)
                if cmp != 0 { return cmp }
                continue
            }
            if xNum != yNum {
                return xNum ? -1 : 1
            }

            // Explicit canonical channel order at the leading prerelease segment
            // (`dev < alpha/a < beta/b < rc`), falling back to case-insensitive lexicographical order.
            if i == 0,
               let rx = knownChannelRank(x),
               let ry = knownChannelRank(y) {
                if rx != ry { return rx > ry ? 1 : -1 }
                continue
            }

            let lx = x.lowercased()
            let ly = y.lowercased()
            if lx != ly {
                return lx > ly ? 1 : -1
            }
        }
        return 0
    }

    private static func knownChannelRank(_ token: String) -> Int? {
        switch token.lowercased() {
        case "dev", "nightly", "canary":
            return 0
        case "a", "alpha":
            return 1
        case "b", "beta":
            return 2
        case "rc":
            return 3
        default:
            return nil
        }
    }

    /// Supports compact tags like `3.0.0a1`, `3.0.0b2`, `3.0.0rc1`, `3.0.0dev3`.
    private static func splitCompactPrerelease(
        _ body: Substring
    ) -> (release: Substring, channel: String, number: String)? {
        let suffixes = ["dev", "rc", "a", "b"]
        for suffix in suffixes {
            guard let range = body.range(of: suffix, options: [.backwards]) else { continue }
            let release = body[..<range.lowerBound]
            let digits = body[range.upperBound...]
            guard !release.isEmpty,
                  !digits.isEmpty,
                  isAllASCIIUnsignedDigits(digits),
                  release.last?.isASCII == true,
                  release.last?.isNumber == true
            else {
                continue
            }
            return (release, suffix, String(digits))
        }
        return nil
    }

    private static func isValidPrereleaseChar(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        let v = scalar.value
        return (v >= 48 && v <= 57) // 0-9
            || (v >= 65 && v <= 90) // A-Z
            || (v >= 97 && v <= 122) // a-z
            || v == 45 // -
    }

    private static func isValidBuildChar(_ ch: Character) -> Bool {
        isValidPrereleaseChar(ch) || ch == "."
    }

    private static func isAllASCIIUnsignedDigits<S: StringProtocol>(_ str: S) -> Bool {
        !str.isEmpty && str.utf8.allSatisfy { $0 >= 48 && $0 <= 57 }
    }

    private static func compareUnsignedDecimalStrings(_ lhs: String, _ rhs: String) -> Int {
        let a = lhs.drop(while: { $0 == "0" })
        let b = rhs.drop(while: { $0 == "0" })
        if a.count != b.count {
            return a.count > b.count ? 1 : -1
        }
        if a == b { return 0 }
        return a > b ? 1 : -1
    }
}
