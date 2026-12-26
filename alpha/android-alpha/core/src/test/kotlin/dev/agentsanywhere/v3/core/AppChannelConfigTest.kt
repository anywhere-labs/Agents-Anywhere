package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.HelpCenterUrls
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.OkHttpService
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.UpdateCheckResult
import kotlinx.coroutines.runBlocking
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AppChannelConfigTest {
    @AfterTest
    fun tearDown() {
        AppChannelConfig.resetToStable()
    }

    @Test
    fun stableDefaultsMatchReleaseIdentity() {
        AppChannelConfig.resetToStable()
        val cfg = AppChannelConfig.current

        assertEquals("release", cfg.channel)
        assertFalse(cfg.isAlpha)
        assertEquals("Agents Anywhere", cfg.appName)
        assertEquals("agents-anywhere", cfg.urlScheme)
        assertEquals("https://v3.agents-anywhere.com/api/control", cfg.defaultServerUrl)
        assertEquals("https://v3.agents-anywhere.com", cfg.defaultCloudWebOrigin)
        assertEquals("agents-anywhere://auth/callback", cfg.oidcRedirectUri)
        assertEquals("_agents-anywhere._tcp.", cfg.normalizedLanServiceType)
        assertEquals("_agents-anywhere._tcp", cfg.lanServiceTypeToken)
        assertEquals("AgentsAnywhere", cfg.apkAssetPrefix)
        assertEquals("agents-anywhere://auth/callback", AuthSession.defaultOidcRedirectUri)
        assertEquals("_agents-anywhere._tcp.", LanConstants.mdnsServiceType)
        assertEquals("AgentsAnywhere-3.0.0-beta.11-android.apk", GitHubReleaseFeed.apkAssetName("3.0.0-beta.11"))
    }

    @Test
    fun alphaConfigurationDerivesIsolatedIdentity() {
        AppChannelConfig.configure(
            channel = "alpha",
            appName = "Agents Anywhere Alpha",
            urlScheme = "agents-anywhere-alpha",
            defaultServerUrl = "https://alpha.agents-anywhere.com/api/control",
            lanServiceType = "_agents-anywhere-alpha._tcp",
        )
        val cfg = AppChannelConfig.current

        assertTrue(cfg.isAlpha)
        assertEquals("Agents Anywhere Alpha", cfg.appName)
        assertEquals("agents-anywhere-alpha", cfg.urlScheme)
        assertEquals("agents-anywhere-alpha://auth/callback", cfg.oidcRedirectUri)
        assertEquals("agents-anywhere-alpha://auth/callback", AuthSession.defaultOidcRedirectUri)
        assertEquals("https://alpha.agents-anywhere.com", cfg.defaultCloudWebOrigin)
        assertEquals("_agents-anywhere-alpha._tcp.", cfg.normalizedLanServiceType)
        assertEquals("_agents-anywhere-alpha._tcp", cfg.lanServiceTypeToken)
        assertEquals("_agents-anywhere-alpha._tcp.", LanConstants.mdnsServiceType)
        assertEquals("AgentsAnywhereAlpha", cfg.apkAssetPrefix)
        assertEquals("AgentsAnywhereAlpha-3.0.0-alpha.4-android.apk", GitHubReleaseFeed.apkAssetName("3.0.0-alpha.4"))
    }

    @Test
    fun urlSchemeParsingAcceptsStableAndAlphaWhileRejectingForeign() {
        val stableInvite = ShareInviteLinkParser.parse("agents-anywhere://share/accept?token=tok_stable_1")
        assertEquals("tok_stable_1", stableInvite?.token)
        assertNull(stableInvite?.serverOrigin)

        val alphaInvite = ShareInviteLinkParser.parse("agents-anywhere-alpha://share/accept?token=tok_alpha_2")
        assertEquals("tok_alpha_2", alphaInvite?.token)
        assertNull(alphaInvite?.serverOrigin)

        val alphaFragmentInvite = ShareInviteLinkParser.parse("agents-anywhere-alpha://share/accept#token=tok_alpha_frag")
        assertEquals("tok_alpha_frag", alphaFragmentInvite?.token)

        assertNull(ShareInviteLinkParser.parse("other-app://share/accept?token=tok_bad"))

        AppChannelConfig.configure(
            channel = "alpha",
            urlScheme = "agents-anywhere-custom",
        )
        assertTrue(AppChannelConfig.current.acceptsUrlScheme("agents-anywhere-custom"))
        assertTrue(AppChannelConfig.current.acceptsUrlScheme("agents-anywhere-alpha"))
        assertTrue(AppChannelConfig.current.acceptsUrlScheme("agents-anywhere"))
        assertFalse(AppChannelConfig.current.acceptsUrlScheme("http"))
        assertEquals(
            "tok_custom",
            ShareInviteLinkParser.parse("agents-anywhere-custom://share/accept?token=tok_custom")?.token,
        )
    }

    @Test
    fun helpCenterUrlsDeriveFromAlphaDefaultCloudOrigin() {
        AppChannelConfig.configure(
            channel = "alpha",
            defaultServerUrl = "https://alpha.agents-anywhere.com/api/control",
        )

        assertEquals("https://alpha.agents-anywhere.com", HelpCenterUrls.defaultCloudWebOrigin)
        assertEquals("https://alpha.agents-anywhere.com/help", HelpCenterUrls.defaultCloudHelpUrl)
        assertEquals("https://alpha.agents-anywhere.com/help", HelpCenterUrls.resolveHelpUrl(serverUrl = null))
        assertEquals(
            "https://alpha.agents-anywhere.com/help/e2ee",
            HelpCenterUrls.resolveHelpUrl(serverUrl = null, slug = "e2ee"),
        )
        assertEquals(
            "https://alpha.example.com/sub",
            AppChannelConfig.deriveWebOrigin("https://alpha.example.com/sub/api/control/"),
        )
    }

    @Test
    fun alphaUpdateFeedStrictlyFiltersToAlphaAndMatchesAlphaApk() = runBlocking {
        val alphaHash = "a".repeat(64)
        val betaHash = "b".repeat(64)
        val stableHash = "c".repeat(64)

        val atomXml = """
            <?xml version="1.0" encoding="UTF-8"?>
            <feed xmlns="http://www.w3.org/2005/Atom">
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0</id>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0"/>
                <title>Agents Anywhere v3.0.0</title>
                <updated>2026-12-19T12:00:00Z</updated>
                <content type="html">&lt;p&gt;Stable release&lt;/p&gt;</content>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0-beta.12</id>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.12"/>
                <title>Agents Anywhere v3.0.0-beta.12</title>
                <updated>2026-12-18T12:00:00Z</updated>
                <content type="html">&lt;p&gt;Beta release&lt;/p&gt;</content>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0-alpha.5</id>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-alpha.5"/>
                <title>Agents Anywhere Alpha v3.0.0-alpha.5</title>
                <updated>2026-12-17T12:00:00Z</updated>
                <content type="html">&lt;p&gt;Alpha release 5&lt;/p&gt;</content>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1/v3.0.0-alpha.3</id>
                <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-alpha.3"/>
                <title>Agents Anywhere Alpha v3.0.0-alpha.3</title>
                <updated>2026-12-16T12:00:00Z</updated>
                <content type="html">&lt;p&gt;Alpha release 3&lt;/p&gt;</content>
              </entry>
            </feed>
        """.trimIndent()

        // Pure ranking checks
        val parsed = GitHubReleaseFeed.parseReleasesAtom(atomXml)
        val alphaCandidates = GitHubReleaseFeed.rankCandidateUpdates(
            entries = parsed,
            currentVersion = "3.0.0-alpha.3",
            allowPrerelease = true,
            alphaOnly = true,
        )
        assertEquals(listOf("3.0.0-alpha.5"), alphaCandidates.map { it.version })

        val alphaUpToDate = GitHubReleaseFeed.rankCandidateUpdates(
            entries = parsed,
            currentVersion = "3.0.0-alpha.5",
            allowPrerelease = true,
            alphaOnly = true,
        )
        assertTrue(alphaUpToDate.isEmpty())

        // End-to-end AppUpdateClient check against MockWebServer
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.target) {
                    "/releases.atom" -> MockResponse(code = 200, body = atomXml)
                    "/download/v3.0.0-alpha.5/SHA256SUMS.txt" -> MockResponse(
                        code = 200,
                        body = "$alphaHash  AgentsAnywhereAlpha-3.0.0-alpha.5-android.apk\n",
                    )
                    "/download/v3.0.0-beta.12/SHA256SUMS.txt" -> MockResponse(
                        code = 200,
                        body = "$betaHash  AgentsAnywhere-3.0.0-beta.12-android.apk\n",
                    )
                    "/download/v3.0.0/SHA256SUMS.txt" -> MockResponse(
                        code = 200,
                        body = "$stableHash  AgentsAnywhere-3.0.0-android.apk\n",
                    )
                    else -> MockResponse(code = 404)
                }
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val alphaClient = AppUpdateClient(
                httpClient = OkHttpService.defaultUpdateOkHttpClient(),
                clock = FakeClockService(),
                atomUrl = "$base/releases.atom",
                downloadBaseUrl = "$base/download",
                releasesWebUrl = "$base/releases",
                allowInsecureLocalhost = true,
                alphaOnly = true,
            )

            val available = alphaClient.checkForUpdate(
                currentVersion = "3.0.0-alpha.3",
                allowPrerelease = false,
                requireDirectApkAsset = true,
            )
            val update = assertIs<UpdateCheckResult.UpdateAvailable>(available)
            assertEquals("3.0.0-alpha.5", update.candidate.entry.version)
            assertEquals("AgentsAnywhereAlpha-3.0.0-alpha.5-android.apk", update.candidate.apkAssetName)
            assertEquals(
                "$base/download/v3.0.0-alpha.5/AgentsAnywhereAlpha-3.0.0-alpha.5-android.apk",
                update.candidate.apkUrl,
            )
            assertEquals(alphaHash, update.candidate.expectedSha256)

            // When already on newest Alpha, Beta & Stable releases MUST NOT trigger an update prompt.
            val none = alphaClient.checkForUpdate(
                currentVersion = "3.0.0-alpha.5",
                allowPrerelease = true,
                requireDirectApkAsset = true,
            )
            assertIs<UpdateCheckResult.UpToDate>(none)

            // Stable/Beta client continues to match non-alpha APK naming and picks Stable 3.0.0.
            val releaseClient = AppUpdateClient(
                httpClient = OkHttpService.defaultUpdateOkHttpClient(),
                clock = FakeClockService(),
                atomUrl = "$base/releases.atom",
                downloadBaseUrl = "$base/download",
                releasesWebUrl = "$base/releases",
                allowInsecureLocalhost = true,
                alphaOnly = false,
            )
            val stableUpdate = assertIs<UpdateCheckResult.UpdateAvailable>(
                releaseClient.checkForUpdate(
                    currentVersion = "3.0.0-beta.11",
                    allowPrerelease = true,
                    requireDirectApkAsset = true,
                ),
            )
            assertEquals("3.0.0", stableUpdate.candidate.entry.version)
            assertEquals("AgentsAnywhere-3.0.0-android.apk", stableUpdate.candidate.apkAssetName)
            assertEquals(stableHash, stableUpdate.candidate.expectedSha256)
        } finally {
            server.close()
        }
    }
}
