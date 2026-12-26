package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.CreateShareInviteRequest
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.MobileQrParser
import dev.agentsanywhere.v3.core.auth.MobileQrScanOutcome
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.PairedClientInfo
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.TunnelIssuer
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.DeviceSync
import java.util.Collections
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DeviceSharingTest {

    private fun sampleDevice(
        id: String = "dev-1",
        ownership: String? = "owned",
        ownerDisplayName: String? = null,
        shareRole: String? = null,
        shareId: String? = null,
        modeHint: String = "normal",
        presence: String = "online",
        color: String? = "blue",
    ) = ListDevicesResponseDeviceRecord(
        id = id,
        name = "Studio",
        platform = "macos",
        modeHint = modeHint,
        presence = presence,
        color = color,
        connectorVersion = "3.0.0",
        lastSeenAt = "2026-12-13T00:00:00Z",
        createdAt = "2026-12-13T00:00:00Z",
        ownership = ownership,
        shareId = shareId,
        shareRole = shareRole,
        ownerDisplayName = ownerDisplayName,
    )

    @Test
    fun shareInviteLinkParserHandlesHashQueryAndCustomScheme() {
        val hashLink = ShareInviteLinkParser.parse("https://v3.agents-anywhere.com/share/accept#token=shr_abc123")
        assertNotNull(hashLink)
        assertEquals("shr_abc123", hashLink.token)
        assertEquals("https://v3.agents-anywhere.com", hashLink.serverOrigin)

        val queryLink = ShareInviteLinkParser.parse("https://example.com:8443/share/accept?foo=1&token=tok%2B42")
        assertNotNull(queryLink)
        assertEquals("tok+42", queryLink.token)
        assertEquals("https://example.com:8443", queryLink.serverOrigin)

        val appLink = ShareInviteLinkParser.parse("agents-anywhere://share/accept?token=custom_tok")
        assertNotNull(appLink)
        assertEquals("custom_tok", appLink.token)
        assertNull(appLink.serverOrigin)

        assertNull(ShareInviteLinkParser.parse("https://v3.agents-anywhere.com/share/accept"))
        assertNull(ShareInviteLinkParser.parse("https://v3.agents-anywhere.com/claim?token=abc"))

        val qr = MobileQrParser.parse("https://v3.agents-anywhere.com/share/accept#token=shr_qr9")
        val outcome = assertIs<MobileQrScanOutcome.ShareInvite>(qr)
        assertEquals("shr_qr9", outcome.token)
    }

    @Test
    fun tunnelPoolMetadataAttachesAndTruncatesClientUserName() {
        val store = InMemorySecureStore()
        val dummyIssuer = object : TunnelIssuer {
            override suspend fun openTunnel(deviceId: String, e2eKey: String?) = error("unused")
        }
        val longName = "  " + "A".repeat(80) + "  "
        val poolScope = dev.agentsanywhere.v3.core.scope.Scope.root("share-meta-test")
        val pool = DeviceTunnelPool(
            issuer = dummyIssuer,
            trustStore = TrustStore(store),
            identityStore = ClientIdentityStore(store),
            clock = FakeClockService(),
            ownerScope = poolScope,
            userDisplayNameProvider = { longName },
        )
        val meta = pool.clientMetadata()
        assertEquals("android", meta[DeviceTunnelPool.CLIENT_PLATFORM_METADATA_KEY])
        assertEquals("A".repeat(64), meta[DeviceTunnelPool.CLIENT_USER_NAME_METADATA_KEY])

        val blankPool = DeviceTunnelPool(
            issuer = dummyIssuer,
            trustStore = TrustStore(store),
            identityStore = ClientIdentityStore(store),
            clock = FakeClockService(),
            ownerScope = poolScope,
            userDisplayNameProvider = { "   " },
        )
        assertNull(blankPool.clientMetadata()[DeviceTunnelPool.CLIENT_USER_NAME_METADATA_KEY])
    }

    @Test
    fun sharedDeviceIsolationSubtitleAndLocalColorPriority() {
        val sharedNormal = sampleDevice(
            id = "dev-shared",
            ownership = "shared",
            ownerDisplayName = "Alice",
            shareRole = "collaborator",
            shareId = "sh-1",
            modeHint = "normal",
            color = "blue",
        )
        val ownedNormal = sampleDevice(id = "dev-owned", ownership = "owned", color = null)

        assertTrue(DeviceSync.isSharedDevice(sharedNormal))
        assertFalse(DeviceSync.isSharedDevice(ownedNormal))
        assertTrue(DeviceSync.isIsolatedSidebarDevice(sharedNormal, hasTrust = false))
        assertFalse(DeviceSync.isIsolatedSidebarDevice(ownedNormal, hasTrust = false))

        assertEquals(
            "由 Alice 共享 · 在线",
            DeviceSync.formatSharedDeviceSubtitle("Alice", online = true, remoteEncrypted = false, paired = true),
        )
        assertEquals(
            "由 Alice 共享 · 离线",
            DeviceSync.formatSharedDeviceSubtitle("Alice", online = false, remoteEncrypted = false, paired = true),
        )
        assertEquals(
            "由 Alice 共享 · 未配对 · 端到端加密",
            DeviceSync.formatSharedDeviceSubtitle("Alice", online = true, remoteEncrypted = true, paired = false),
        )
        assertEquals(
            "由 Alice 共享 · 端到端加密",
            DeviceSync.formatSharedDeviceSubtitle("Alice", online = true, remoteEncrypted = true, paired = true),
        )

        // Collaborator local color preference overrides server color on shared devices.
        val overrides = mapOf("dev-shared" to "rose", "dev-owned" to "amber")
        assertEquals(
            "rose",
            DeviceSync.resolveEffectiveDeviceColor("dev-shared", serverColor = "blue", isShared = true, localOverrides = overrides),
        )
        assertEquals(
            "blue",
            DeviceSync.resolveEffectiveDeviceColor("dev-shared", serverColor = "blue", isShared = true, localOverrides = emptyMap()),
        )
        assertEquals(
            "teal",
            DeviceSync.resolveEffectiveDeviceColor("dev-owned", serverColor = "teal", isShared = false, localOverrides = overrides),
        )

        // Reconciling server color clears owned device stale local color, but preserves shared device local override.
        val reconciled = DeviceSync.reconcileDeviceColorPreferences(overrides, listOf(sharedNormal, ownedNormal))
        assertNotNull(reconciled)
        assertEquals("rose", reconciled["dev-shared"])
        assertNull(reconciled["dev-owned"])
    }

    @Test
    fun messageAuthorResolutionAlwaysShowsCollaboratorNameEvenOnSamePlatform() {
        assertEquals(
            "Alice",
            DeviceSync.resolveMessageAuthorLabel(
                author = "principal:user:u2",
                authorPlatform = "android",
                authorUserId = "u2",
                authorName = "Alice",
                myUserId = "u1",
                currentPlatform = "android",
            ),
        )
        assertEquals(
            "协作者",
            DeviceSync.resolveMessageAuthorLabel(
                author = "e2e:client-123",
                authorPlatform = "android",
                authorUserId = "u2",
                authorName = null,
                myUserId = "u1",
                currentPlatform = "android",
            ),
        )
        assertNull(
            DeviceSync.resolveMessageAuthorLabel(
                author = "principal:user:u1",
                authorPlatform = "android",
                authorUserId = "u1",
                authorName = "Me",
                myUserId = "u1",
                currentPlatform = "android",
            ),
        )
        assertEquals(
            "来自桌面端",
            DeviceSync.resolveMessageAuthorLabel(
                author = "principal:user:u1",
                authorPlatform = "desktop",
                authorUserId = "u1",
                authorName = "Me",
                myUserId = "u1",
                currentPlatform = "android",
            ),
        )
    }

    @Test
    fun shareContractsDecodeOptionalFieldsCleanly() {
        val sharesJson = """
            {
              "device_id": "dev-1",
              "shares": [
                {
                  "share_id": "sh-1",
                  "device_id": "dev-1",
                  "guest_user_id": "u-2",
                  "guest_email": "bob@example.com",
                  "guest_display_name": "Bob",
                  "role": "collaborator",
                  "status": "active",
                  "created_at": "2026-12-13T10:00:00Z"
                }
              ],
              "invites": [
                {
                  "invite_id": "inv-1",
                  "device_id": "dev-1",
                  "invitee_email": null,
                  "role": "collaborator",
                  "max_uses": 5,
                  "use_count": 1,
                  "expires_at": "2026-12-20T10:00:00Z",
                  "created_at": "2026-12-13T10:00:00Z"
                }
              ]
            }
        """.trimIndent()
        val list = AAJson.decodeFromString<DeviceSharesListResponse>(sharesJson)
        assertEquals(1, list.shares.size)
        assertEquals("Bob", list.shares[0].guestDisplayName)
        assertEquals(1, list.invites.size)
        assertEquals(5, list.invites[0].maxUses)

        val preview = AAJson.decodeFromString<ShareInvitePreviewResponse>(
            """
            {
              "invite_id": "inv-1",
              "device_id": "dev-1",
              "device_name": "Mac Studio",
              "device_platform": "macos",
              "device_mode_hint": "encrypted",
              "device_presence": "online",
              "owner_display_name": "Alice",
              "role": "collaborator",
              "expires_at": "2026-12-20T10:00:00Z",
              "requires_host_pairing": true,
              "already_accepted": false
            }
            """.trimIndent(),
        )
        assertTrue(preview.requiresHostPairing)
        assertEquals("Alice", preview.ownerDisplayName)

        val created = AAJson.decodeFromString<CreateShareInviteResponse>(
            """
            {
              "invite": {"invite_id": "inv-1", "device_id": "dev-1", "max_uses": 1, "use_count": 0},
              "token": "tok_xyz",
              "share_url": "https://v3.agents-anywhere.com/share/accept#token=tok_xyz"
            }
            """.trimIndent(),
        )
        assertEquals("tok_xyz", created.token)

        val accepted = AAJson.decodeFromString<AcceptShareInviteResponse>(
            """
            {
              "share": {"share_id": "sh-1", "device_id": "dev-1", "guest_user_id": "u-2", "guest_display_name": "Bob"},
              "device": {
                "id": "dev-1", "name": "Mac Studio", "platform": "macos", "mode_hint": "encrypted",
                "presence": "online", "connector_version": "3.0.0", "last_seen_at": "2026-12-13T10:00:00Z",
                "created_at": "2026-12-13T10:00:00Z",
                "ownership": "shared", "owner_display_name": "Alice", "share_role": "collaborator", "share_id": "sh-1"
              },
              "requires_host_pairing": true
            }
            """.trimIndent(),
        )
        assertEquals("shared", accepted.device.ownership)
        assertEquals("Alice", accepted.device.ownerDisplayName)

        val revoked = AAJson.decodeFromString<RevokeShareResponse>("""{"ok": true, "revoked_tunnels": 2, "device_notified": true}""")
        assertEquals(2, revoked.revokedTunnels)

        val paired = AAJson.decodeFromString<PairedClientInfo>(
            """
            {
              "client_pub_key": "pub1",
              "client_label": "Bob's Pixel",
              "platform": "android",
              "paired_at": "2026-12-13T10:00:00Z",
              "last_seen_at": null,
              "role": "collaborator",
              "share_id": "sh-1",
              "user_id": "u-2",
              "user_display_name": "Bob"
            }
            """.trimIndent(),
        )
        assertEquals("collaborator", paired.role)
        assertEquals("Bob", paired.userDisplayName)
    }

    @Test
    fun masterToggleDerivationAndReusableExpiryOnlyInvitePayload() {
        assertFalse(DeviceSync.isDeviceSharingMasterEnabled(sharesCount = 0, invitesCount = 0, userEnabled = false))
        assertTrue(DeviceSync.isDeviceSharingMasterEnabled(sharesCount = 1, invitesCount = 0, userEnabled = false))
        assertTrue(DeviceSync.isDeviceSharingMasterEnabled(sharesCount = 0, invitesCount = 1, userEnabled = false))
        assertTrue(DeviceSync.isDeviceSharingMasterEnabled(sharesCount = 0, invitesCount = 0, userEnabled = true))

        assertEquals(20, DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES)
        val req = CreateShareInviteRequest(
            expiresInHours = 168,
            maxUses = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
        )
        val encoded = AAJson.encodeToString(CreateShareInviteRequest.serializer(), req)
        assertEquals("""{"expires_in_hours":168,"max_uses":20}""", encoded)
        assertFalse(encoded.contains("invitee_email"))

        assertEquals("有效期至 12/20 21:00", DeviceSync.formatShareInviteHeadline("12/20 21:00", null))
        assertEquals("有效期至 12/20 21:00", DeviceSync.formatShareInviteHeadline("12/20 21:00", "   "))
        assertEquals(
            "有效期至 12/20 21:00 · 仅限 bob@example.com",
            DeviceSync.formatShareInviteHeadline("12/20 21:00", "bob@example.com"),
        )
        assertEquals("尚无人接受", DeviceSync.formatShareInviteSubtitle(0))
        assertEquals("已有 3 人接受", DeviceSync.formatShareInviteSubtitle(3))
    }

    @Test
    fun disableAllDeviceSharingConcurrentlyRevokesAndSurfacesPartialFailure() = runBlocking {
        val shares = listOf(
            DeviceShareMemberView(shareId = "sh-1", deviceId = "dev-1", guestUserId = "u-1"),
            DeviceShareMemberView(shareId = "sh-2", deviceId = "dev-1", guestUserId = "u-2"),
        )
        val invites = listOf(
            DeviceShareInviteView(inviteId = "inv-1", deviceId = "dev-1"),
            DeviceShareInviteView(inviteId = "inv-2", deviceId = "dev-1"),
        )

        // 1. All succeed, one encrypted share had deviceNotified = false
        val calledShares = Collections.synchronizedList(mutableListOf<String>())
        val calledInvites = Collections.synchronizedList(mutableListOf<String>())
        val okRes = DeviceSync.disableAllDeviceSharing(
            shares = shares,
            invites = invites,
            revokeShare = { id ->
                calledShares.add(id)
                RevokeShareResponse(ok = true, revokedTunnels = 1, deviceNotified = id != "sh-2")
            },
            revokeInvite = { id ->
                calledInvites.add(id)
                true
            },
        )
        assertTrue(okRes.allSucceeded)
        assertTrue(okRes.anyDeviceNotifyDeferred)
        assertNull(okRes.firstFailure)
        assertEquals(setOf("sh-1", "sh-2"), calledShares.toSet())
        assertEquals(setOf("inv-1", "inv-2"), calledInvites.toSet())

        // 2. Partial failure must NOT cancel siblings and must NOT swallow the error
        val partialShares = Collections.synchronizedList(mutableListOf<String>())
        val partialInvites = Collections.synchronizedList(mutableListOf<String>())
        val failRes = DeviceSync.disableAllDeviceSharing(
            shares = shares,
            invites = invites,
            revokeShare = { id ->
                partialShares.add(id)
                if (id == "sh-1") error("boom-share")
                RevokeShareResponse(ok = true, revokedTunnels = 0, deviceNotified = true)
            },
            revokeInvite = { id ->
                partialInvites.add(id)
                true
            },
        )
        assertFalse(failRes.allSucceeded)
        val failure = assertNotNull(failRes.firstFailure)
        assertEquals("boom-share", failure.message)
        assertEquals(setOf("sh-1", "sh-2"), partialShares.toSet())
        assertEquals(setOf("inv-1", "inv-2"), partialInvites.toSet())
    }
}
