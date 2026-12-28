import Foundation
import Testing
@testable import AAClientCore

@Suite("Orches CLI readiness")
struct OrchesDeviceTests {
    @Test("Control device records and watch updates decode old and new payloads")
    func optionalInstallStatus() throws {
        for installed: Bool? in [nil, false, true] {
            var fields: [String: Any] = [
                "id": "dev", "name": "Mac", "platform": "macos", "mode_hint": "normal",
                "presence": "online", "created_at": "", "last_seen_at": "", "connector_version": "3",
            ]
            if let installed { fields["orches_cli_installed"] = installed }
            let decoder = JSONDecoder()
            let payload = try JSONSerialization.data(withJSONObject: fields)
            let record = try decoder.decode(DeviceRecord.self, from: payload)
            let listed = try decoder.decode(ListDevicesResponseDeviceRecord.self, from: payload)
            let update = try JSONSerialization.data(withJSONObject: ["type": "upsert", "device": fields])
            let watched = try decoder.decode(WatchDevicesEvent.self, from: update)
            #expect(record.orchesCliInstalled == installed)
            #expect(listed.orchesCliInstalled == installed)
            #expect(watched.device == listed)
        }
    }
}
