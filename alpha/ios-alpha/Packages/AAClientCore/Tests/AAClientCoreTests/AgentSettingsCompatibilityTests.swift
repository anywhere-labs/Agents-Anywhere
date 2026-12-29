import Foundation
import MeshCall
import Testing
@testable import AAClientCore

struct AgentSettingsCompatibilityTests {
    private func settings(_ withStatus: Bool) -> String {
        let activation = withStatus ? #", "activation":"restart""# : ""
        let status = withStatus ? #", "settings_status":{"verbose":{"saved":true,"status":"restart","effective_value":false}}"# : ""
        return """
        {"agent_id":"echo","kind":"builtin","name":"Echo","protocol":"aap","enabled":true,
         "command":null,"args":null,"supports_args":false,"base_args":[],"env_keys":[],
         "scratch_dirs":[],"default_scratch_dirs":[],"agy_app_data_dir":null,"updated_at":null,
         "settings_schema":[{"key":"verbose","label":"Verbose","type":"boolean"\(activation)}],
         "settings_values":{"verbose":true}\(status)}
        """
    }

    @Test(arguments: [false, true])
    func decodesReadAndUpdate(withStatus: Bool) throws {
        let body = settings(withStatus)
        let response = #"{"settings":\#(body),"restart_required":true,"restarted":false}"#
        let read = try JSONDecoder().decode(AgentSettings.self, from: Data(body.utf8))
        let update = try JSONDecoder().decode(AgentSettingsResult.self, from: Data(response.utf8))
        #expect(update.restartRequired && !update.restarted)
        #expect(read.settingsValues?["verbose"] == .bool(true))
        #expect(read.settingsSchema?.first?.activation == (withStatus ? "restart" : nil))
        #expect(update.settings.settingsStatus == read.settingsStatus)
        if withStatus {
            #expect(read.settingsStatus?["verbose"]?.status == "restart")
            #expect(read.settingsStatus?["verbose"]?.effectiveValue == .bool(false))
        } else {
            #expect(read.settingsStatus == nil)
        }
    }
}
