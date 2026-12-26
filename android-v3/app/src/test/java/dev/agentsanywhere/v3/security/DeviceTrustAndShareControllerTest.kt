package dev.agentsanywhere.v3.security

import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.CreateShareInviteRequest
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeState
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.security.SasPairingPollResult
import dev.agentsanywhere.v3.core.security.SasPairingSession
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.ContinuationInterceptor

/**
 * Deterministic unit tests for [DeviceTrustAndShareController] verifying `sasPairingScope`
 * replacement/dismissal isolation, `accountScope` revocation teardown, IO-dispatcher execution of
 * tunnel invalidation & trust removal, cross-account `finally` flag protection, and Scenario 2
 * normal-mode anti-downgrade revocation guard (zero wall-clock sleeps).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DeviceTrustAndShareControllerTest {

    private class FakeDeviceTrustHost(dispatcher: CoroutineDispatcher) : DeviceTrustHost {
        val rootScope: Scope = Scope.root("app", dispatcher = dispatcher)
        var currentAccountScope: Scope = rootScope.fork("account:u1")

        override fun accountScope(): Scope = currentAccountScope
        override var debugDemoActive: Boolean = false
        override val deviceLabel: String = "Pixel Test"
        override var devices: List<ListDevicesResponseDeviceRecord> = emptyList()
        override var normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> = emptyList()
        override var destination: PrimaryDestination = PrimaryDestination.NewSession()

        override var sasPairingSheet: SasPairingUiState? = null
        override var trustStoreRevision: Int = 0
        override var encryptedConnectionErrorByDevice: Map<String, String> = emptyMap()
        override var deviceInfoById: Map<String, CachedDeviceInfoState> = emptyMap()
        override var dismissedNormalFallbackIds: Set<String> = emptySet()
        override var manualNormalFallbackDeviceId: String? = null
        override var confirmingNormalFallback: Boolean = false
        override var unpairConfirmDeviceId: String? = null
        override var unpairingDevice: Boolean = false
        override var activeConversationErrorBanner: String? = null
        override var deviceSettingsRequest: DeviceSettingsRequest? = null

        val pairedDevices = mutableSetOf<String>()
        val cancelledPairingIds = mutableListOf<String>()
        val invalidatedDevices = mutableListOf<String>()
        val removedTrustDevices = mutableListOf<String>()
        val toasts = mutableListOf<Pair<String, String>>()
        val revokedListeners = mutableListOf<(String) -> Unit>()

        var onStartSas: suspend (String, String) -> SasPairingSession = { devId, _ ->
            SasPairingSession("pair-$devId", devId, "pending_reveal", "2026-12-26T00:00:00Z")
        }
        var onPollSas: suspend (String, String) -> SasPairingPollResult = { _, pid ->
            SasPairingPollResult(pid, "pending_reveal", "2026-12-26T00:00:00Z", null)
        }
        var onInvalidateTunnel: suspend (String) -> Unit = { devId -> invalidatedDevices += devId }
        var onRemoveTrustRecord: suspend (String) -> Unit = { devId -> removedTrustDevices += devId }

        override fun isLanDirectDevice(deviceId: String): Boolean = false
        override fun isLanRelayedDevice(deviceId: String): Boolean = false
        override fun isDevicePaired(deviceId: String): Boolean = deviceId in pairedDevices
        override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = device.presence == "online"
        override fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = false
        override fun resolveDeviceName(deviceId: String): String =
            devices.firstOrNull { it.id == deviceId }?.name ?: "Device($deviceId)"

        override fun markEncryptedDeviceActivated(deviceId: String) = Unit
        override fun recordFeatureUsed(feature: String) = Unit
        override fun showToast(message: String, tone: String) {
            toasts += message to tone
        }

        override fun addClientRevokedListener(listener: (String) -> Unit): () -> Unit {
            revokedListeners.add(listener)
            return { revokedListeners.remove(listener) }
        }

        override fun handleDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean, expectedScope: Scope?) =
            Unit

        override fun cancelWatchersAndSlicePersistForDevice(deviceId: String) = Unit
        override fun purgeDeviceLocalStateAfterTrustRemoval(deviceId: String) = Unit
        override fun stopConversationWatch(clearState: Boolean) = Unit
        override fun syncDeviceWatchers(forceRebuild: Boolean) = Unit
        override fun restartWatchersForDevice(deviceId: String) = Unit
        override fun pushDevicesToActiveWebViews() = Unit
        override fun refreshLiveUpdatesForDeviceChange() = Unit
        override fun replayCurrentRouteToMain() = Unit
        override fun reconnectActiveConversation(force: Boolean) = Unit
        override fun removeLanPeer(deviceId: String) = Unit
        override fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord) = Unit
        override fun applyDeviceRemoved(deviceId: String) = Unit
        override fun closeDeviceSettingsSheet() = Unit

        override suspend fun startSasSession(deviceId: String, clientLabel: String): SasPairingSession =
            onStartSas(deviceId, clientLabel)

        override suspend fun pollSasSession(deviceId: String, pairingId: String): SasPairingPollResult =
            onPollSas(deviceId, pairingId)

        override suspend fun awaitSasHostApproval(
            deviceId: String,
            pairingId: String,
            initialStatus: String,
            pollIntervalMs: Long,
            maxAttempts: Int,
            onStatus: (String) -> Unit,
        ) = Unit

        override suspend fun confirmAndVerifySas(
            deviceId: String,
            devicePub: String,
            deviceNameHint: String?,
            verifyConnection: suspend () -> Unit,
        ) = verifyConnection()

        override fun cancelSasSession(pairingId: String) {
            cancelledPairingIds += pairingId
        }

        override suspend fun verifyPairedConnection(deviceId: String) = Unit
        override suspend fun invalidateTunnel(deviceId: String) = onInvalidateTunnel(deviceId)
        override suspend fun removeTrustRecord(deviceId: String) = onRemoveTrustRecord(deviceId)
        override suspend fun revokeRemotePairedClientBestEffort(deviceId: String) = Unit
        override suspend fun refreshDeviceProjects(deviceId: String) = Unit
        override suspend fun refreshAllSessions() = Unit
        override suspend fun openEncryptedTunnel(deviceId: String, forceRefresh: Boolean) = Unit
        override suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse = error("unused")
        override suspend fun createDeviceShareInvite(
            deviceId: String,
            req: CreateShareInviteRequest,
        ): CreateShareInviteResponse = error("unused")

        override suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse = error("unused")
        override suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean = true
        override suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse = error("unused")
        override suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse = error("unused")
        override suspend fun leaveSharedDevice(deviceId: String) = Unit
        override suspend fun deleteControlDevice(deviceId: String): Boolean = true
    }

    @Test
    fun restartingSasPairingDisposesOldScopeAndBlocksCrossDeviceOverwrite() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val host = FakeDeviceTrustHost(main)
        val controller = DeviceTrustAndShareController(host, ioDispatcher = io, sasPollIntervalMs = 1_000L)

        val devAStarted = CompletableDeferred<Unit>()
        val devACancelled = AtomicBoolean(false)
        val devAGate = CompletableDeferred<SasPairingSession>()

        host.onStartSas = { devId, _ ->
            if (devId == "dev-A") {
                devAStarted.complete(Unit)
                try {
                    devAGate.await()
                } catch (e: CancellationException) {
                    devACancelled.set(true)
                    throw e
                }
            } else {
                SasPairingSession("pair-B", "dev-B", "pending_reveal", "2026-12-26T00:00:00Z")
            }
        }
        host.onPollSas = { devId, pid ->
            assertEquals("dev-B", devId)
            SasPairingPollResult(
                pairingId = pid,
                status = "approved",
                expiresAt = "2026-12-26T00:00:00Z",
                challenge = SasPairingChallenge(
                    pairingId = pid,
                    deviceId = "dev-B",
                    devicePub = "pub-B",
                    sasCode = "1234-5678",
                    fingerprint = "AA:BB",
                    expiresAt = "2026-12-26T00:00:00Z",
                ),
            )
        }

        // Start SAS for dev-A, suspend mid-start.
        controller.startSasPairing("dev-A", "Mac A")
        val scopeA = controller.sasPairingScope
        assertNotNull(scopeA)
        runCurrent()
        assertTrue(devAStarted.isCompleted)

        // Restart SAS for dev-B BEFORE dev-A finishes -> scopeA synchronously disposed.
        controller.startSasPairing("dev-B", "Mac B")
        val scopeB = controller.sasPairingScope
        assertNotNull(scopeB)
        assertTrue(scopeA!!.isDisposed)
        assertTrue(scopeB!!.isLive)

        // Advance past poll interval; only dev-B's challenge is shown and dev-A was cancelled cleanly.
        advanceTimeBy(1_000L)
        runCurrent()
        assertTrue(devACancelled.get())
        assertEquals(ScopeState.DISPOSED, scopeA.state)
        val sheet = host.sasPairingSheet as? SasPairingUiState.ConfirmCode
        assertNotNull(sheet)
        assertEquals("dev-B", sheet!!.deviceId)
        assertEquals("1234-5678", sheet.challenge.sasCode)

        host.rootScope.dispose()
    }

    @Test
    fun dismissSasPairingDisposesScopeAndCancelsActivePairingId() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val host = FakeDeviceTrustHost(main)
        val controller = DeviceTrustAndShareController(host, ioDispatcher = io, sasPollIntervalMs = 1_000L)

        var pollCalls = 0
        host.onPollSas = { _, pid ->
            pollCalls += 1
            SasPairingPollResult(pid, "pending_reveal", "2026-12-26T00:00:00Z", null)
        }

        controller.startSasPairing("dev-1", "Mac 1")
        val pairingScope = controller.sasPairingScope!!
        runCurrent()
        assertEquals(
            SasPairingUiState.WaitingAllow("dev-1", "Mac 1", "pair-dev-1"),
            host.sasPairingSheet,
        )

        controller.dismissSasPairing()
        assertNull(controller.sasPairingScope)
        assertTrue(pairingScope.isDisposed)
        assertNull(host.sasPairingSheet)
        assertEquals(listOf("pair-dev-1"), host.cancelledPairingIds)

        advanceTimeBy(5_000L)
        advanceUntilIdle()
        assertEquals(0, pollCalls)
        assertNull(host.sasPairingSheet)

        host.rootScope.dispose()
    }

    @Test
    fun accountDisposalCascadesToSasScopeAndSilentlyIgnoresLateRevocation() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val host = FakeDeviceTrustHost(main)
        host.pairedDevices += "dev-1"
        host.devices = listOf(sampleEncryptedDevice("dev-1"))
        val controller = DeviceTrustAndShareController(host, ioDispatcher = io)

        // Wire revocation listener & start active SAS pairing under accountScope.
        controller.wireTunnelPoolRevocation()
        assertEquals(1, host.revokedListeners.size)
        val capturedListener = host.revokedListeners.single()

        controller.startSasPairing("dev-1", "Mac 1")
        val oldAccount = host.currentAccountScope
        val oldSasScope = controller.sasPairingScope!!
        runCurrent()

        // Sign out: dispose accountScope -> cascades to sasPairingScope & unsubscribes revocation listener.
        controller.onAccountScopeReset()
        oldAccount.disposeAsync()
        assertTrue(oldSasScope.isDisposed)
        advanceUntilIdle()

        assertEquals(ScopeState.DISPOSED, oldSasScope.state)
        assertTrue(host.revokedListeners.isEmpty())

        // Even if a stale tunnel fires the previously captured listener or invokes onClientRevokedFromTunnel directly,
        // it is silently ignored with zero state corruption.
        capturedListener("dev-1")
        controller.onClientRevokedFromTunnel("dev-1", boundScope = oldAccount)
        advanceUntilIdle()

        assertTrue(host.removedTrustDevices.isEmpty())
        assertTrue(host.toasts.isEmpty())
        assertNull(host.sasPairingSheet)

        host.rootScope.dispose()
    }

    @Test
    fun removeLocalDeviceTrustDispatchesTunnelInvalidateAndTrustRemovalOnIoDispatcher() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val host = FakeDeviceTrustHost(main)
        val controller = DeviceTrustAndShareController(host, ioDispatcher = io)

        var invalidateOnIo = false
        var removeTrustOnIo = false
        host.onInvalidateTunnel = { devId ->
            invalidateOnIo = kotlin.coroutines.coroutineContext[ContinuationInterceptor] === io
            host.invalidatedDevices += devId
        }
        host.onRemoveTrustRecord = { devId ->
            removeTrustOnIo = kotlin.coroutines.coroutineContext[ContinuationInterceptor] === io
            host.removedTrustDevices += devId
        }

        controller.removeLocalDeviceTrust("dev-1")
        assertTrue("invalidateTunnel must execute on ioDispatcher", invalidateOnIo)
        assertTrue("removeTrustRecord must execute on ioDispatcher", removeTrustOnIo)
        assertEquals(listOf("dev-1"), host.invalidatedDevices)
        assertEquals(listOf("dev-1"), host.removedTrustDevices)
        assertEquals(1, host.trustStoreRevision)

        host.rootScope.dispose()
    }

    @Test
    fun crossAccountSwitchFinallyDoesNotClearNewAccountsUnpairOrFallbackFlags() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val host = FakeDeviceTrustHost(main)
        val controller = DeviceTrustAndShareController(host, ioDispatcher = io)

        val gateUnpairA = CompletableDeferred<Unit>()
        val enteredUnpairA = CompletableDeferred<Unit>()
        val gateFallbackA = CompletableDeferred<Unit>()
        val enteredFallbackA = CompletableDeferred<Unit>()
        val gateUnpairB = CompletableDeferred<Unit>()
        val gateFallbackB = CompletableDeferred<Unit>()

        host.onRemoveTrustRecord = { devId ->
            when (devId) {
                "dev-unpair-a" -> {
                    enteredUnpairA.complete(Unit)
                    gateUnpairA.await()
                }
                "dev-fallback-a" -> {
                    enteredFallbackA.complete(Unit)
                    gateFallbackA.await()
                }
                "dev-unpair-b" -> gateUnpairB.await()
                "dev-fallback-b" -> gateFallbackB.await()
            }
        }

        // Account A starts both confirmUnpairDevice & confirmNormalModeFallback.
        controller.confirmUnpairDevice("dev-unpair-a")
        controller.confirmNormalModeFallback("dev-fallback-a")
        runCurrent()
        assertTrue(enteredUnpairA.isCompleted)
        assertTrue(enteredFallbackA.isCompleted)
        assertTrue(host.unpairingDevice)
        assertTrue(host.confirmingNormalFallback)

        // Switch Account A -> Account B (resetAccountScope calls onAccountScopeReset + disposeAsync).
        val accountA = host.currentAccountScope
        controller.onAccountScopeReset()
        accountA.disposeAsync()
        host.currentAccountScope = host.rootScope.fork("account:u2")

        // Account B starts its own unpair & fallback BEFORE A drains.
        controller.confirmUnpairDevice("dev-unpair-b")
        controller.confirmNormalModeFallback("dev-fallback-b")
        runCurrent()

        // Account A's cancelled `finally` ran, yet Account B's flags remain true.
        assertEquals(ScopeState.DISPOSED, accountA.state)
        assertTrue(host.unpairingDevice)
        assertTrue(host.confirmingNormalFallback)

        // Completing Account B resets both flags cleanly.
        gateUnpairB.complete(Unit)
        gateFallbackB.complete(Unit)
        advanceUntilIdle()
        assertFalse(host.unpairingDevice)
        assertFalse(host.confirmingNormalFallback)

        host.rootScope.dispose()
    }

    @Test
    fun remoteRevocationRespectsScenario2NormalModeAntiDowngradeGuard() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val host = FakeDeviceTrustHost(main)
        host.pairedDevices += "dev-1"
        host.devices = listOf(sampleEncryptedDevice("dev-1", modeHint = "normal"))
        val controller = DeviceTrustAndShareController(host, ioDispatcher = io)

        controller.onClientRevokedFromTunnel("dev-1")

        // Must NOT wipe E2EE trust pin when server claims `modeHint == "normal"` (Scenario 2 protection).
        assertTrue(host.removedTrustDevices.isEmpty())
        assertTrue(host.toasts.isEmpty())
        assertNull(host.sasPairingSheet)

        host.rootScope.dispose()
    }

    private fun sampleEncryptedDevice(id: String, modeHint: String = "encrypted") = ListDevicesResponseDeviceRecord(
        id = id,
        name = "Studio $id",
        color = "violet",
        platform = "darwin",
        connectorVersion = "3.0.1",
        modeHint = modeHint,
        presence = "online",
        createdAt = "2026-12-25T00:00:00Z",
        lastSeenAt = "2026-12-25T00:00:00Z",
    )
}
