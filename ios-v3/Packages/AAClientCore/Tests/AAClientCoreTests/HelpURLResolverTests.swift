import Foundation
import Testing
@testable import AAClientCore

@Suite("HelpURLResolver")
struct HelpURLResolverTests {
    @Test("Official cloud server strips /api/control and trailing slashes")
    func officialCloudServerURL() {
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://v3.agents-anywhere.com/api/control").absoluteString
                == "https://v3.agents-anywhere.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://v3.agents-anywhere.com/api/control///").absoluteString
                == "https://v3.agents-anywhere.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://v3.agents-anywhere.com/API/Control/?foo=1#top").absoluteString
                == "https://v3.agents-anywhere.com/help"
        )
    }

    @Test("Self-hosted origins with ports, subpaths, bare domains, and HTTP preserve host & subpath")
    func selfHostedOrigins() {
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://aa.example.com:8443/api/control").absoluteString
                == "https://aa.example.com:8443/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://aa.example.com/agents/api/control/").absoluteString
                == "https://aa.example.com/agents/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://aa.example.com/agents/").absoluteString
                == "https://aa.example.com/agents/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://aa.example.com").absoluteString
                == "https://aa.example.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "http://127.0.0.1:3000/api/control").absoluteString
                == "http://127.0.0.1:3000/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "aa.company.internal:8443/api/control").absoluteString
                == "https://aa.company.internal:8443/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "aa.company.internal").absoluteString
                == "https://aa.company.internal/help"
        )
        // Must not strip a partial segment match like `/api/controller`.
        #expect(
            HelpURLResolver.resolveHelpURL(serverURL: "https://aa.example.com/api/controller").absoluteString
                == "https://aa.example.com/api/controller/help"
        )
    }

    @Test("Explicit webOrigin takes precedence over split-origin serverURL and avoids double /help")
    func explicitWebOriginTakesPrecedence() {
        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: "https://workbench.example.com/",
                serverURL: "https://control.example.com/api/control"
            ).absoluteString == "https://workbench.example.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: "https://workbench.example.com/help/",
                serverURL: "https://control.example.com/api/control"
            ).absoluteString == "https://workbench.example.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: "https://workbench.example.com",
                serverURL: "https://control.example.com/api/control",
                path: "/help/security"
            ).absoluteString == "https://workbench.example.com/help/security"
        )
        // Blank or invalid webOrigin falls through cleanly to serverURL.
        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: "   ",
                serverURL: "https://self.example.com/api/control"
            ).absoluteString == "https://self.example.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: "javascript:alert(1)",
                serverURL: "https://self.example.com/api/control"
            ).absoluteString == "https://self.example.com/help"
        )
    }

    @Test("Signed-out, empty, or unsafe inputs fall back to official cloud Help Center")
    func fallbackToOfficialCloudHelp() {
        let expected = "https://v3.agents-anywhere.com/help"
        #expect(HelpURLResolver.resolveHelpURL(webOrigin: nil, serverURL: nil).absoluteString == expected)
        #expect(HelpURLResolver.resolveHelpURL(webOrigin: "", serverURL: "").absoluteString == expected)
        #expect(HelpURLResolver.resolveHelpURL(webOrigin: "   ", serverURL: " \n ").absoluteString == expected)
        #expect(HelpURLResolver.resolveHelpURL(serverURL: "javascript:alert(1)").absoluteString == expected)
        #expect(HelpURLResolver.resolveHelpURL(serverURL: "ftp://files.example.com").absoluteString == expected)
        #expect(HelpURLResolver.resolveHelpURL(serverURL: "not a valid url").absoluteString == expected)
    }
}
