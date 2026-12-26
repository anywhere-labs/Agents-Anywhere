import AAAppleNotificationSupport
import CoreGraphics
import Foundation
import ImageIO
import Testing
@testable import AAClientCore

private func decodePNGPixels(_ data: Data) -> (width: Int, height: Int, rgba: [UInt8])? {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil)
    else {
        return nil
    }
    let w = img.width
    let h = img.height
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: &buf,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return nil
    }
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return (w, h, buf)
}

private func pixelAt(_ decoded: (width: Int, height: Int, rgba: [UInt8]), x: Int, y: Int) -> (r: UInt8, g: UInt8, b: UInt8, a: UInt8) {
    let offset = (y * decoded.width + x) * 4
    return (
        decoded.rgba[offset],
        decoded.rgba[offset + 1],
        decoded.rgba[offset + 2],
        decoded.rgba[offset + 3]
    )
}

@Test("16 semantic device colors and 31-base UTF-16 primary-8 hash match web-v3 notification-icon.ts 1:1")
func notificationDeviceColorHexAndHashParity() {
    let expected: [(NotificationDeviceColor, String)] = [
        (.emerald, "#199e70"),
        (.blue, "#3987e5"),
        (.violet, "#9085e9"),
        (.amber, "#eda100"),
        (.rose, "#e87ba4"),
        (.orange, "#eb6834"),
        (.green, "#22a559"),
        (.crimson, "#e66767"),
        (.teal, "#14b8a6"),
        (.cyan, "#06b6d4"),
        (.sky, "#0ea5e9"),
        (.indigo, "#6366f1"),
        (.purple, "#a855f7"),
        (.fuchsia, "#d946ef"),
        (.lime, "#84cc16"),
        (.yellow, "#eab308"),
    ]
    #expect(NotificationDeviceColor.paletteOrder.map(\.rawValue) == expected.map { $0.0.rawValue })
    for (color, hex) in expected {
        #expect(color.hex == hex)
        #expect(NotificationDeviceColor.resolve(deviceID: "dev_any", customColorID: color.rawValue) == color)
    }

    // Deterministic fallback hash (`for ch in deviceId.utf16 { hash = (hash * 31 + ch) >>> 0 }`)
    // For "dev_abc": d(100), e(101), v(118), _(95), a(97), b(98), c(99)
    var expectedHash: UInt32 = 0
    for u in "dev_abc".utf16 {
        expectedHash = expectedHash &* 31 &+ UInt32(u)
    }
    let expectedFallback = NotificationDeviceColor.paletteOrder[Int(expectedHash % 8)]
    #expect(NotificationDeviceColor.resolve(deviceID: "dev_abc", customColorID: nil) == expectedFallback)
    #expect(NotificationDeviceColor.resolve(deviceID: "dev_abc", customColorID: "unknown-color") == expectedFallback)
    #expect(NotificationDeviceColor.resolve(deviceID: nil, customColorID: nil) == nil)
}

@Test("APNs direct (`aa.*`) and JPush (`aa_*` / `extras.aa_*`) payloads parse and enforce E2EE agent_id redline")
func notificationPayloadParsingAndEncryptedRedline() {
    // 1. APNs direct payload (`aa` nested dictionary)
    let apnsUserInfo: [AnyHashable: Any] = [
        "aps": ["alert": ["title": "回复已完成", "body": "Antigravity · Mac"], "mutable-content": 1],
        "aa": [
            "v": 1,
            "event_type": "activity",
            "device_id": "dev_mac_1",
            "encrypted": false,
            "session_id": "antigravity:s1",
            "agent_id": "antigravity",
            "device_color": "crimson",
        ],
    ]
    let apnsSpec = NotificationIconSpec.fromPushUserInfo(apnsUserInfo)
    #expect(apnsSpec?.agent == "antigravity")
    #expect(apnsSpec?.deviceID == "dev_mac_1")
    #expect(apnsSpec?.deviceColor == "crimson")
    #expect(apnsSpec?.resolvedColor == .crimson)

    let apnsDest = PushNotificationDestination.parse(userInfo: apnsUserInfo)
    #expect(apnsDest?.deviceID == "dev_mac_1")
    #expect(apnsDest?.sessionID == "antigravity:s1")
    #expect(apnsDest?.agentID == "antigravity")
    #expect(apnsDest?.deviceColor == "crimson")

    // 2. JPush iOS payload (flattened top-level `aa_*` keys AND nested `extras.aa_*`)
    let jpushTopLevel: [AnyHashable: Any] = [
        "aps": ["alert": ["title": "等待审批"], "mutable-content": 1],
        "aa_v": 1,
        "aa_event_type": "approval",
        "aa_device_id": "dev_studio",
        "aa_encrypted": false,
        "aa_session_id": "claude:s9",
        "aa_agent_id": "claude-code",
        "aa_device_color": "emerald",
    ]
    let jpushSpec1 = NotificationIconSpec.fromPushUserInfo(jpushTopLevel)
    #expect(jpushSpec1?.agent == "claude-code")
    #expect(jpushSpec1?.resolvedColor == .emerald)
    #expect(PushNotificationDestination.parse(userInfo: jpushTopLevel)?.sessionID == "claude:s9")

    let jpushExtrasNested: [AnyHashable: Any] = [
        "extras": [
            "aa_device_id": "dev_linux",
            "aa_encrypted": "0",
            "aa_agent_id": "codex",
            "aa_device_color": "blue",
        ],
    ]
    let jpushSpec2 = NotificationIconSpec.fromPushUserInfo(jpushExtrasNested)
    #expect(jpushSpec2?.agent == "codex")
    #expect(jpushSpec2?.resolvedColor == .blue)

    // 3. E2EE zero-knowledge redline: even if a malformed payload carried `agent_id`, encrypted=true strips it!
    let encryptedPayload: [AnyHashable: Any] = [
        "aa": [
            "device_id": "dev_e2ee",
            "encrypted": true,
            "agent_id": "claude",
            "session_id": "secret_session",
            "device_color": "violet",
        ],
    ]
    let encSpec = NotificationIconSpec.fromPushUserInfo(encryptedPayload)
    #expect(encSpec?.agent == nil)
    #expect(encSpec?.agentName == nil)
    #expect(encSpec?.resolvedColor == .violet)

    let encDest = PushNotificationDestination.parse(userInfo: encryptedPayload)
    #expect(encDest?.encryptedDevice == true)
    #expect(encDest?.sessionID == nil)
    #expect(encDest?.agentID == nil)
    #expect(encDest?.deviceColor == "violet")
}

@Test("NotificationIconRenderer rasterizes all 20 Agent marks, Orches, initial badge, and `>_` fallback with exact pixel colors")
func notificationIconRendererPixelVerification() throws {
    // 1. Every single Agent mark in `NotificationAgentMarks.all` (plus aliases) must render non-empty 256x256 PNGs
    #expect(NotificationAgentMarks.all.count >= 19)
    for agentID in NotificationAgentMarks.all.keys.sorted() {
        let spec = NotificationIconSpec(agent: agentID, deviceID: "dev_1", deviceColor: "emerald")
        let png = NotificationIconRenderer.renderPNGData(spec, shape: .roundedTile, scale: 2.0)
        #expect(png != nil, "Failed to render PNG for agent mark \(agentID)")
        let decoded = try #require(png.flatMap(decodePNGPixels))
        #expect(decoded.width == 256)
        #expect(decoded.height == 256)

        // Check dark `#18181b` (`24, 24, 27`) background inside top-left of rounded tile `(x=36, y=36)` in 256x256
        let bgPx = pixelAt(decoded, x: 36, y: 36)
        #expect(abs(Int(bgPx.r) - 0x18) <= 3)
        #expect(abs(Int(bgPx.g) - 0x18) <= 3)
        #expect(abs(Int(bgPx.b) - 0x1b) <= 3)
        #expect(bgPx.a == 255)

        // Check emerald `#199e70` (`25, 158, 112`) at center of bottom-right dot `(96*2, 96*2) = (192, 192)`
        let dotPx = pixelAt(decoded, x: 192, y: 192)
        #expect(abs(Int(dotPx.r) - 0x19) <= 4)
        #expect(abs(Int(dotPx.g) - 0x9e) <= 4)
        #expect(abs(Int(dotPx.b) - 0x70) <= 4)
        #expect(dotPx.a == 255)

        // Verify `#fafafa` foreground mark actually painted light pixels inside the center mark box `(60..196, 60..196)`
        var lightPixelCount = 0
        for y in 60..<196 {
            for x in 60..<196 {
                let p = pixelAt(decoded, x: x, y: y)
                if p.r > 180 && p.g > 180 && p.b > 180 {
                    lightPixelCount += 1
                }
            }
        }
        #expect(lightPixelCount > 80, "Agent mark \(agentID) produced too few foreground pixels (\(lightPixelCount))")
    }

    // 2. Encrypted / nil-agent fallback (`>_` glyph + crimson `#e66767` dot)
    let fallbackSpec = NotificationIconSpec(agent: nil, deviceID: "dev_enc", deviceColor: "crimson")
    let fallbackPNG = try #require(NotificationIconRenderer.renderPNGData(fallbackSpec, shape: .roundedTile, scale: 2.0))
    let fallbackDecoded = try #require(decodePNGPixels(fallbackPNG))
    let crimsonPx = pixelAt(fallbackDecoded, x: 192, y: 192)
    #expect(abs(Int(crimsonPx.r) - 0xe6) <= 4)
    #expect(abs(Int(crimsonPx.g) - 0x67) <= 4)
    #expect(abs(Int(crimsonPx.b) - 0x67) <= 4)

    // Underscore bar of `>_` in 256x256 sits around `(28 + 39*72/64)*2 ≈ 144`, `y ≈ (28 + 50.5*72/64)*2 ≈ 170`
    let barPx = pixelAt(fallbackDecoded, x: 144, y: 170)
    #expect(barPx.r > 220 && barPx.g > 220 && barPx.b > 220)

    // 3. Unknown custom agent initial badge + Orches mark + circularAvatar shape
    let customSpec = NotificationIconSpec(agent: "my-custom-bot", agentName: "Custom Bot", deviceColor: "blue")
    #expect(NotificationIconRenderer.renderPNGData(customSpec, shape: .roundedTile, scale: 2.0) != nil)
    #expect(NotificationIconRenderer.renderPNGData(customSpec, shape: .circularAvatar, scale: 2.0) != nil)

    let orchesSpec = NotificationIconSpec(deviceColor: "amber", isOrches: true)
    #expect(NotificationIconRenderer.renderPNGData(orchesSpec, shape: .roundedTile, scale: 2.0) != nil)

    // 4. Circular Communication Avatar places the device dot at top-right `(94*2, 34*2) = (188, 68)` so iOS's
    //    bottom-right app badge never covers it.
    let commPNG = try #require(
        NotificationIconRenderer.renderPNGData(
            NotificationIconSpec(agent: "claude", deviceColor: "emerald"),
            shape: .circularAvatar,
            scale: 2.0
        )
    )
    let commDecoded = try #require(decodePNGPixels(commPNG))
    let topRightDot = pixelAt(commDecoded, x: 188, y: 68)
    #expect(abs(Int(topRightDot.r) - 0x19) <= 4)
    #expect(abs(Int(topRightDot.g) - 0x9e) <= 4)
    #expect(abs(Int(topRightDot.b) - 0x70) <= 4)
}

#if canImport(UserNotifications)
import UserNotifications

@Test("NotificationContentDecorator attaches PNG thumbnail for APNs, JPush, and encrypted payloads")
func notificationContentDecoratorAttachmentPath() throws {
    let apnsContent = UNMutableNotificationContent()
    apnsContent.title = "允许运行 swift test？"
    apnsContent.body = "Claude Code · Mac Studio"
    apnsContent.userInfo = [
        "aa": [
            "device_id": "dev_1",
            "event_type": "approval",
            "encrypted": false,
            "agent_id": "claude",
            "device_color": "emerald",
        ]
    ]
    let decoratedAPNs = NotificationContentDecorator.decorateFromPushPayload(apnsContent, style: .attachmentThumbnail)
    #expect(decoratedAPNs.attachments.count == 1)
    #expect(decoratedAPNs.attachments.first?.identifier == "aa-agent-icon")

    let jpushContent = UNMutableNotificationContent()
    jpushContent.title = "回复已完成"
    jpushContent.body = "Antigravity · MacBook Pro"
    jpushContent.userInfo = [
        "aa_device_id": "dev_2",
        "aa_event_type": "activity",
        "aa_encrypted": false,
        "aa_agent_id": "antigravity",
        "aa_device_color": "crimson",
    ]
    let decoratedJPush = NotificationContentDecorator.decorateFromPushPayload(jpushContent, style: .attachmentThumbnail)
    #expect(decoratedJPush.attachments.count == 1)

    let encryptedContent = UNMutableNotificationContent()
    encryptedContent.title = "Agents Anywhere"
    encryptedContent.body = "加密设备有新动态，请打开客户端查看。"
    encryptedContent.userInfo = [
        "aa": [
            "device_id": "dev_enc",
            "event_type": "approval",
            "encrypted": true,
            "agent_id": "should_be_stripped",
            "device_color": "violet",
        ]
    ]
    let decoratedEnc = NotificationContentDecorator.decorateFromPushPayload(encryptedContent, style: .attachmentThumbnail)
    #expect(decoratedEnc.attachments.count == 1)
}
#endif

@Test("NotificationDeviceColor matches shared SSOT contracts/aa-v3/device-palette.json")
func devicePaletteMatchesSharedContract() throws {
    struct Swatch: Decodable {
        let id: String
        let hex: String
        let primary: Bool
    }
    struct HashVector: Decodable {
        let device_id: String
        let expected_id: String
    }
    struct PaletteContract: Decodable {
        let schema_version: Int
        let contract: String
        let default_fallback_count: Int
        let swatches: [Swatch]
        let hash_vectors: [HashVector]
    }

    let repoRoot = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // AAClientCoreTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // AAClientCore
        .deletingLastPathComponent() // Packages
        .deletingLastPathComponent() // ios-v3
        .deletingLastPathComponent() // repo root
    let url = repoRoot.appendingPathComponent("contracts/aa-v3/device-palette.json")
    let contract = try JSONDecoder().decode(PaletteContract.self, from: Data(contentsOf: url))

    #expect(contract.schema_version == 1)
    #expect(contract.contract == "aa-v3/device-palette")
    #expect(NotificationDeviceColor.defaultFallbackCount == contract.default_fallback_count)
    #expect(NotificationDeviceColor.paletteOrder.map(\.rawValue) == contract.swatches.map(\.id))
    for (color, swatch) in zip(NotificationDeviceColor.paletteOrder, contract.swatches) {
        #expect(color.hex == swatch.hex)
    }
    for vec in contract.hash_vectors {
        #expect(NotificationDeviceColor.resolve(deviceID: vec.device_id, customColorID: nil)?.rawValue == vec.expected_id)
    }
}
