// Pure CoreGraphics W3C SVG 1.1 path (`d`) parser supporting:
//   - M/m, L/l, H/h, V/v, C/c, S/s, Q/q, T/t, A/a, Z/z
//   - Scientific notation (`1.84577e-10`, `-1.88809e-05`), signed/decimal number chaining (`.9-1.6`, `1.5.5`),
//     and compact elliptical-arc flags (`a1 1 0 01.1-.05`).
// Used by `NotificationIconRenderer` in both the main app and `UNNotificationServiceExtension`.

import CoreGraphics
import Foundation

public enum SVGPathParser {
    private static let cacheLock = NSLock()
    private nonisolated(unsafe) static var pathCache: [String: CGPath] = [:]

    public static func parse(_ d: String) -> CGPath {
        cacheLock.lock()
        if let cached = pathCache[d] {
            cacheLock.unlock()
            return cached
        }
        cacheLock.unlock()

        let parsed = parseUncached(d)
        let immutable = parsed.copy() ?? parsed
        cacheLock.lock()
        if pathCache.count < 256 {
            pathCache[d] = immutable
        }
        cacheLock.unlock()
        return immutable
    }

    private static func parseUncached(_ d: String) -> CGPath {
        let path = CGMutablePath()
        var scanner = PathScanner(d)

        var current = CGPoint.zero
        var subpathStart = CGPoint.zero
        var lastCubicControl: CGPoint?
        var lastQuadControl: CGPoint?
        var lastCommand: Character?

        while true {
            scanner.skipSeparators()
            if scanner.isAtEnd { break }
            let startOffset = scanner.offset

            let cmd: Character
            if let ch = scanner.readCommand() {
                cmd = ch
            } else if let prev = lastCommand {
                switch prev {
                case "M": cmd = "L"
                case "m": cmd = "l"
                default: cmd = prev
                }
            } else {
                break
            }

            switch cmd {
            case "M", "m":
                guard let x = scanner.readNumber(), let y = scanner.readNumber() else { return path }
                let pt = cmd == "m" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.move(to: pt)
                current = pt
                subpathStart = pt
                lastCubicControl = nil
                lastQuadControl = nil
                lastCommand = cmd

            case "L", "l":
                guard let x = scanner.readNumber(), let y = scanner.readNumber() else { return path }
                let pt = cmd == "l" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                path.addLine(to: pt)
                current = pt
                lastCubicControl = nil
                lastQuadControl = nil
                lastCommand = cmd

            case "H", "h":
                guard let x = scanner.readNumber() else { return path }
                let pt = CGPoint(x: cmd == "h" ? current.x + x : x, y: current.y)
                path.addLine(to: pt)
                current = pt
                lastCubicControl = nil
                lastQuadControl = nil
                lastCommand = cmd

            case "V", "v":
                guard let y = scanner.readNumber() else { return path }
                let pt = CGPoint(x: current.x, y: cmd == "v" ? current.y + y : y)
                path.addLine(to: pt)
                current = pt
                lastCubicControl = nil
                lastQuadControl = nil
                lastCommand = cmd

            case "C", "c":
                guard let x1 = scanner.readNumber(),
                      let y1 = scanner.readNumber(),
                      let x2 = scanner.readNumber(),
                      let y2 = scanner.readNumber(),
                      let x = scanner.readNumber(),
                      let y = scanner.readNumber()
                else { return path }
                let ox = cmd == "c" ? current.x : 0
                let oy = cmd == "c" ? current.y : 0
                let c1 = CGPoint(x: ox + x1, y: oy + y1)
                let c2 = CGPoint(x: ox + x2, y: oy + y2)
                let end = CGPoint(x: ox + x, y: oy + y)
                path.addCurve(to: end, control1: c1, control2: c2)
                current = end
                lastCubicControl = c2
                lastQuadControl = nil
                lastCommand = cmd

            case "S", "s":
                guard let x2 = scanner.readNumber(),
                      let y2 = scanner.readNumber(),
                      let x = scanner.readNumber(),
                      let y = scanner.readNumber()
                else { return path }
                let ox = cmd == "s" ? current.x : 0
                let oy = cmd == "s" ? current.y : 0
                let c1: CGPoint
                if let prevC2 = lastCubicControl, (lastCommand == "C" || lastCommand == "c" || lastCommand == "S" || lastCommand == "s") {
                    c1 = CGPoint(x: 2 * current.x - prevC2.x, y: 2 * current.y - prevC2.y)
                } else {
                    c1 = current
                }
                let c2 = CGPoint(x: ox + x2, y: oy + y2)
                let end = CGPoint(x: ox + x, y: oy + y)
                path.addCurve(to: end, control1: c1, control2: c2)
                current = end
                lastCubicControl = c2
                lastQuadControl = nil
                lastCommand = cmd

            case "Q", "q":
                guard let x1 = scanner.readNumber(),
                      let y1 = scanner.readNumber(),
                      let x = scanner.readNumber(),
                      let y = scanner.readNumber()
                else { return path }
                let ox = cmd == "q" ? current.x : 0
                let oy = cmd == "q" ? current.y : 0
                let c = CGPoint(x: ox + x1, y: oy + y1)
                let end = CGPoint(x: ox + x, y: oy + y)
                path.addQuadCurve(to: end, control: c)
                current = end
                lastQuadControl = c
                lastCubicControl = nil
                lastCommand = cmd

            case "T", "t":
                guard let x = scanner.readNumber(),
                      let y = scanner.readNumber()
                else { return path }
                let ox = cmd == "t" ? current.x : 0
                let oy = cmd == "t" ? current.y : 0
                let c: CGPoint
                if let prevQ = lastQuadControl, (lastCommand == "Q" || lastCommand == "q" || lastCommand == "T" || lastCommand == "t") {
                    c = CGPoint(x: 2 * current.x - prevQ.x, y: 2 * current.y - prevQ.y)
                } else {
                    c = current
                }
                let end = CGPoint(x: ox + x, y: oy + y)
                path.addQuadCurve(to: end, control: c)
                current = end
                lastQuadControl = c
                lastCubicControl = nil
                lastCommand = cmd

            case "A", "a":
                guard let rxRaw = scanner.readNumber(),
                      let ryRaw = scanner.readNumber(),
                      let xAxisRot = scanner.readNumber(),
                      let largeArc = scanner.readFlag(),
                      let sweep = scanner.readFlag(),
                      let x = scanner.readNumber(),
                      let y = scanner.readNumber()
                else { return path }
                let end = cmd == "a" ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
                addEllipticalArc(
                    to: path,
                    from: current,
                    end: end,
                    rx: rxRaw,
                    ry: ryRaw,
                    xAxisRotationDegrees: xAxisRot,
                    largeArcFlag: largeArc,
                    sweepFlag: sweep
                )
                current = end
                lastCubicControl = nil
                lastQuadControl = nil
                lastCommand = cmd

            case "Z", "z":
                path.closeSubpath()
                current = subpathStart
                lastCubicControl = nil
                lastQuadControl = nil
                lastCommand = nil

            default:
                return path
            }

            if scanner.offset <= startOffset {
                return path
            }
        }

        return path
    }

    // MARK: - W3C SVG 1.1 F.6.5 Endpoint-to-Center Arc Parameterization

    private static func addEllipticalArc(
        to path: CGMutablePath,
        from p1: CGPoint,
        end p2: CGPoint,
        rx rxIn: CGFloat,
        ry ryIn: CGFloat,
        xAxisRotationDegrees: CGFloat,
        largeArcFlag: Bool,
        sweepFlag: Bool
    ) {
        if p1 == p2 { return }
        var rx = abs(rxIn)
        var ry = abs(ryIn)
        if rx == 0 || ry == 0 {
            path.addLine(to: p2)
            return
        }

        let phi = xAxisRotationDegrees * .pi / 180.0
        let cosPhi = cos(phi)
        let sinPhi = sin(phi)

        let dx2 = (p1.x - p2.x) / 2.0
        let dy2 = (p1.y - p2.y) / 2.0
        let x1p = cosPhi * dx2 + sinPhi * dy2
        let y1p = -sinPhi * dx2 + cosPhi * dy2

        var rxSq = rx * rx
        var rySq = ry * ry
        let x1pSq = x1p * x1p
        let y1pSq = y1p * y1p

        let radiiCheck = x1pSq / rxSq + y1pSq / rySq
        if radiiCheck > 1.0 {
            let scale = sqrt(radiiCheck)
            rx *= scale
            ry *= scale
            rxSq = rx * rx
            rySq = ry * ry
        }

        let sign: CGFloat = (largeArcFlag == sweepFlag) ? -1.0 : 1.0
        let num = max(0.0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq)
        let den = rxSq * y1pSq + rySq * x1pSq
        let coef = den > 0 ? sign * sqrt(num / den) : 0.0

        let cxp = coef * ((rx * y1p) / ry)
        let cyp = coef * (-(ry * x1p) / rx)

        let cx = cosPhi * cxp - sinPhi * cyp + (p1.x + p2.x) / 2.0
        let cy = sinPhi * cxp + cosPhi * cyp + (p1.y + p2.y) / 2.0

        let ux = (x1p - cxp) / rx
        let uy = (y1p - cyp) / ry
        let vx = (-x1p - cxp) / rx
        let vy = (-y1p - cyp) / ry

        let theta1 = vectorAngle(ux: 1, uy: 0, vx: ux, vy: uy)
        var dTheta = vectorAngle(ux: ux, uy: uy, vx: vx, vy: vy)
        if !sweepFlag && dTheta > 0 {
            dTheta -= 2.0 * .pi
        } else if sweepFlag && dTheta < 0 {
            dTheta += 2.0 * .pi
        }

        guard dTheta.isFinite, abs(dTheta) <= 1_000,
              cx.isFinite, cy.isFinite, rx.isFinite, ry.isFinite
        else {
            return
        }
        let segments = max(1, Int(ceil(abs(dTheta) / (.pi / 2.0))))
        let delta = dTheta / CGFloat(segments)
        let alpha = (4.0 / 3.0) * tan(delta / 4.0)

        var angle = theta1
        for _ in 0..<segments {
            let cos1 = cos(angle)
            let sin1 = sin(angle)
            let nextAngle = angle + delta
            let cos2 = cos(nextAngle)
            let sin2 = sin(nextAngle)

            let q1x = cos1 - alpha * sin1
            let q1y = sin1 + alpha * cos1
            let q2x = cos2 + alpha * sin2
            let q2y = sin2 - alpha * cos2

            let mapPoint = { (ex: CGFloat, ey: CGFloat) -> CGPoint in
                let sx = rx * ex
                let sy = ry * ey
                return CGPoint(
                    x: cosPhi * sx - sinPhi * sy + cx,
                    y: sinPhi * sx + cosPhi * sy + cy
                )
            }

            path.addCurve(
                to: mapPoint(cos2, sin2),
                control1: mapPoint(q1x, q1y),
                control2: mapPoint(q2x, q2y)
            )
            angle = nextAngle
        }
    }

    private static func vectorAngle(ux: CGFloat, uy: CGFloat, vx: CGFloat, vy: CGFloat) -> CGFloat {
        let dot = ux * vx + uy * vy
        let len = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy))
        guard len > 0 else { return 0 }
        let clamped = min(1.0, max(-1.0, dot / len))
        let sign: CGFloat = (ux * vy - uy * vx) < 0 ? -1.0 : 1.0
        return sign * acos(clamped)
    }
}

private struct PathScanner {
    private let utf8: [UInt8]
    private var idx: Int = 0

    init(_ text: String) {
        self.utf8 = Array(text.utf8)
    }

    var offset: Int { idx }
    var isAtEnd: Bool { idx >= utf8.count }

    mutating func skipSeparators() {
        while idx < utf8.count {
            let b = utf8[idx]
            if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D || b == 0x2C {
                idx += 1
            } else {
                break
            }
        }
    }

    mutating func readCommand() -> Character? {
        skipSeparators()
        guard idx < utf8.count else { return nil }
        let b = utf8[idx]
        let isAlpha = (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
        guard isAlpha else { return nil }
        idx += 1
        return Character(UnicodeScalar(b))
    }

    mutating func readFlag() -> Bool? {
        skipSeparators()
        guard idx < utf8.count else { return nil }
        let b = utf8[idx]
        if b == 0x30 {
            idx += 1
            return false
        }
        if b == 0x31 {
            idx += 1
            return true
        }
        return nil
    }

    mutating func readNumber() -> CGFloat? {
        skipSeparators()
        guard idx < utf8.count else { return nil }
        let start = idx

        if utf8[idx] == 0x2B || utf8[idx] == 0x2D {
            idx += 1
        }

        var hasDigits = false
        while idx < utf8.count, utf8[idx] >= 0x30, utf8[idx] <= 0x39 {
            idx += 1
            hasDigits = true
        }

        if idx < utf8.count, utf8[idx] == 0x2E {
            idx += 1
            while idx < utf8.count, utf8[idx] >= 0x30, utf8[idx] <= 0x39 {
                idx += 1
                hasDigits = true
            }
        }

        guard hasDigits else {
            idx = start
            return nil
        }

        if idx < utf8.count, (utf8[idx] == 0x65 || utf8[idx] == 0x45) {
            let expStart = idx
            idx += 1
            if idx < utf8.count, (utf8[idx] == 0x2B || utf8[idx] == 0x2D) {
                idx += 1
            }
            var hasExpDigits = false
            while idx < utf8.count, utf8[idx] >= 0x30, utf8[idx] <= 0x39 {
                idx += 1
                hasExpDigits = true
            }
            if !hasExpDigits {
                idx = expStart
            }
        }

        let slice = String(decoding: utf8[start..<idx], as: UTF8.self)
        guard let val = Double(slice), val.isFinite, abs(val) <= 1_000_000 else {
            idx = start
            return nil
        }
        return CGFloat(val)
    }
}
