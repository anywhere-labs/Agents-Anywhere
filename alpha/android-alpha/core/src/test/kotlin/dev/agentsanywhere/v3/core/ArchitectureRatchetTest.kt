package dev.agentsanywhere.v3.core

import java.io.File
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * Automated monolith-prevention ratchet for Android (`:app`, `:core`, `:ui-kit`).
 *
 * - No NEW Kotlin source file under `src/main` may exceed [NEW_FILE_MAX_LINES] (1,000 lines).
 * - Pre-existing legacy files > 1,000 lines are frozen at their current ceilings below and
 *   must only ratchet downward as responsibilities (starting with `AppState.kt` →
 *   Auth / Topology / Connection / Projection) are extracted into focused modules.
 * - Explicitly asserts a non-empty scan set (no vacuous guard tests).
 */
class ArchitectureRatchetTest {
    companion object {
        private const val NEW_FILE_MAX_LINES = 1000

        private val LEGACY_CEILINGS: Map<String, Int> = mapOf(
            "app/src/main/java/dev/agentsanywhere/v3/AppState.kt" to 1860,
            "app/src/main/java/dev/agentsanywhere/v3/ui/DeviceSettingsSheet.kt" to 2320,
            "app/src/main/java/dev/agentsanywhere/v3/ui/Sidebar.kt" to 2280,
            "app/src/main/java/dev/agentsanywhere/v3/ui/SettingsSheet.kt" to 2120,
            "ui-kit/src/main/java/dev/anywherelabs/uikit/ModalSheet.kt" to 1690,
            "app/src/main/java/dev/agentsanywhere/v3/bridge/NativeWebViewBridge.kt" to 1670,
            "app/src/main/java/dev/agentsanywhere/v3/ui/AddLanDeviceSheet.kt" to 1670,
            "app/src/main/java/dev/agentsanywhere/v3/ui/NewSessionScreen.kt" to 1600,
            "app/src/main/java/dev/agentsanywhere/v3/ui/Composer.kt" to 1570,
            "app/src/main/java/dev/agentsanywhere/v3/ui/ComposerSheets.kt" to 1550,
            "app/src/main/java/dev/agentsanywhere/v3/ui/ConversationScreen.kt" to 1480,
            "ui-kit/src/main/java/dev/anywherelabs/uikit/BackdropPyramid.kt" to 1480,
            "ui-kit/src/main/java/dev/anywherelabs/uikit/Glass.kt" to 1430,
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/mesh/DeviceTunnelPool.kt" to 1400,
            "app/src/main/java/dev/agentsanywhere/v3/ui/MentionPicker.kt" to 1140,
            "ui-kit/src/main/java/dev/anywherelabs/uikit/LiquidGlassShader.kt" to 1110,
            "ui-kit/src/main/java/dev/anywherelabs/uikit/AdaptiveSplitShell.kt" to 1080,
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/composer/ComposerMentions.kt" to 1070,
            "app/src/main/java/dev/agentsanywhere/v3/design/AAIcons.kt" to 1040,
        )
    }

    private fun resolveAndroidRoot(): File {
        var dir: File? = File(System.getProperty("user.dir")).canonicalFile
        repeat(4) {
            val current = dir
            if (current != null && File(current, "settings.gradle.kts").isFile && File(current, "core").isDirectory) {
                return current
            }
            dir = current?.parentFile
        }
        error("Could not locate Android project root from user.dir=${System.getProperty("user.dir")}")
    }

    @Test
    fun noNewMegaFilesAndLegacyCeilingsHold() {
        val androidRoot = resolveAndroidRoot()
        val sourceRoots = listOf("app/src/main", "core/src/main", "ui-kit/src/main")
            .map { File(androidRoot, it) }
            .filter { it.isDirectory }
        assertTrue(sourceRoots.size == 3, "Expected app, core, and ui-kit src/main directories under $androidRoot")

        val ktFiles = sourceRoots.flatMap { root ->
            root.walkTopDown()
                .filter { file ->
                    file.isFile &&
                        file.extension == "kt" &&
                        !file.invariantSeparatorsPath.contains("/generated/")
                }
                .toList()
        }
        // Hard wall: never allow a vacuous file-scanning guard.
        assertTrue(ktFiles.size > 50, "Expected > 50 Kotlin source files, found ${ktFiles.size}")

        val violations = mutableListOf<String>()
        for (file in ktFiles.sortedBy { it.invariantSeparatorsPath }) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val lineCount = file.useLines { it.count() }
            val ceiling = LEGACY_CEILINGS[rel] ?: NEW_FILE_MAX_LINES
            if (lineCount > ceiling) {
                violations += "$rel: $lineCount lines exceeds ratchet ceiling of $ceiling " +
                    "(extract a focused sibling/core module instead of inflating this file)"
            }
        }

        assertTrue(
            violations.isEmpty(),
            "Android monolith ratchet violated:\n${violations.joinToString("\n")}",
        )
    }

    @Test
    fun productionScopeRootFallbackAndConversationStateMachineBoundariesHold() {
        val androidRoot = resolveAndroidRoot()
        val sourceRoots = listOf("app/src/main", "core/src/main", "ui-kit/src/main")
            .map { File(androidRoot, it) }
            .filter { it.isDirectory }
        val ktFiles = sourceRoots.flatMap { root ->
            root.walkTopDown()
                .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
                .toList()
        }
        assertTrue(ktFiles.size > 50, "Expected > 50 Kotlin source files, found ${ktFiles.size}")

        val allowedScopeRootFiles = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/AppState.kt",
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/scope/ScopedRegistry.kt",
        )
        val allowedSyncStateMachineOwners = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/sync/ConversationSyncService.kt",
        )
        val allowedDeviceScopeOwners = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/topology/DeviceTopologyService.kt",
        )
        val fallbackTrueRegex = Regex("""fallbackToRoot\s*=\s*true""")
        val deviceScopeForkRegex = Regex("""(?:fork\(|name\s*=\s*)"device:""")

        val violations = mutableListOf<String>()
        var observedProcessRoot = false
        var observedDeviceScopeOwner = false
        for (file in ktFiles.sortedBy { it.invariantSeparatorsPath }) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val content = file.readText()
            if (content.contains("Scope.root(")) {
                if (rel == "app/src/main/java/dev/agentsanywhere/v3/AppState.kt") observedProcessRoot = true
                if (rel !in allowedScopeRootFiles) {
                    violations += "$rel: forbidden production Scope.root(...) — fork under a parent Scope instead"
                }
            }
            if (fallbackTrueRegex.containsMatchIn(content)) {
                violations += "$rel: forbidden production fallbackToRoot = true — handle disposed parent explicitly"
            }
            if (content.contains("ConversationSyncStateMachine()") && rel !in allowedSyncStateMachineOwners) {
                violations += "$rel: forbidden direct ConversationSyncStateMachine() — delegate to ConversationSyncService"
            }
            if (deviceScopeForkRegex.containsMatchIn(content)) {
                if (rel in allowedDeviceScopeOwners) {
                    observedDeviceScopeOwner = true
                } else {
                    violations += "$rel: forbidden duplicate device:<id> Scope creation — mount on DeviceTopologyService via WorkspaceSyncService.ensureDeviceSlots"
                }
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/sync/WorkspaceSyncController.kt" &&
                content.contains("private val deviceScopes")
            ) {
                violations += "$rel: forbidden local deviceScopes map — DeviceTopologyService is the sole owner of device:<id> scopes"
            }
        }
        assertTrue(observedProcessRoot, "Guard must observe process root Scope.root in AppState.kt (non-vacuous check)")
        assertTrue(
            observedDeviceScopeOwner,
            "Guard must observe authoritative device:<id> Scope creation in DeviceTopologyService.kt (non-vacuous check)",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Scope/SSOT boundary guard violated:\n${violations.joinToString("\n")}",
        )
    }

    @Test
    fun domainContractsAreNonEmptyInterfaces() {
        val androidRoot = resolveAndroidRoot()
        val file = File(androidRoot, "core/src/main/kotlin/dev/agentsanywhere/v3/core/services/DomainServices.kt")
        assertTrue(file.isFile, "Expected DomainServices.kt at ${file.path}")
        val stripped = file.readText()
            .replace(Regex("""/\*[\s\S]*?\*/"""), "")
            .replace(Regex("""(?m)//.*$"""), "")

        val requiredDomains = listOf(
            "WorkspaceSyncDomain",
            "ConversationSyncDomain",
            "DeviceTrustDomain",
            "BridgeTransportDomain",
            "LocalConfigDomain",
        )
        val violations = mutableListOf<String>()
        for (name in requiredDomains) {
            val match = Regex("""public\s+interface\s+$name\s*\{""").find(stripped)
            if (match == null) {
                violations += "$name must declare a non-empty interface body (empty marker interfaces are forbidden)"
                continue
            }
            var depth = 0
            var endIdx = -1
            for (i in (match.range.last) until stripped.length) {
                when (stripped[i]) {
                    '{' -> depth += 1
                    '}' -> {
                        depth -= 1
                        if (depth == 0) {
                            endIdx = i
                            break
                        }
                    }
                }
            }
            val body = if (endIdx > match.range.last) stripped.substring(match.range.last + 1, endIdx) else ""
            val memberCount = Regex("""\bpublic\s+(?:val|fun)\b""").findAll(body).count()
            if (memberCount < 3) {
                violations += "$name declares only $memberCount member(s); domain contracts must expose real consumer methods"
            }
        }
        assertTrue(
            violations.isEmpty(),
            "Android DomainServices contract guard violated:\n${violations.joinToString("\n")}",
        )
    }

    @Test
    fun localConfigMigrationBoundaryHolds() {
        val androidRoot = resolveAndroidRoot()
        val appMainDir = File(androidRoot, "app/src/main")
        assertTrue(appMainDir.isDirectory)
        val ktFiles = appMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .toList()
        assertTrue(ktFiles.size > 30, "Expected > 30 Android app Kotlin files, found ${ktFiles.size}")

        val allowedSharedPrefsFiles = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/data/SharedPreferencesKvStorage.kt",
            "app/src/main/java/dev/agentsanywhere/v3/settings/AndroidConfigKeys.kt",
            "app/src/main/java/dev/agentsanywhere/v3/data/Stores.kt",
            "app/src/main/java/dev/agentsanywhere/v3/platform/AAGlassConfigStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/push/PushRuntimeBridge.kt",
            "app/src/main/java/dev/agentsanywhere/v3/ui/Composer.kt",
        )
        val statePrefsRegex = Regex("""\bstate\.prefs\b""")
        val sharedPrefsApiRegex = Regex("""\b(?:getSharedPreferences|SharedPreferences)\b""")

        val violations = mutableListOf<String>()
        var observedKvDriver = false
        var observedDomainKeyMount = false
        for (file in ktFiles.sortedBy { it.invariantSeparatorsPath }) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val raw = file.readText()
            val stripped = raw
                .replace(Regex("""/\*[\s\S]*?\*/"""), "")
                .replace(Regex("""(?m)//.*$"""), "")
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/data/SharedPreferencesKvStorage.kt") {
                observedKvDriver = true
            }
            if (stripped.contains("DomainKeys.localConfig") || stripped.contains("localConfigService")) {
                observedDomainKeyMount = true
            }
            if (statePrefsRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden direct `state.prefs` access — route through LocalConfigDomain / currentAccountConfig"
            }
            if (sharedPrefsApiRegex.containsMatchIn(stripped) && rel !in allowedSharedPrefsFiles) {
                violations += "$rel: forbidden direct SharedPreferences access — use LocalConfigDomain (only whitelisted platform stores may touch SharedPreferences)"
            }
        }
        assertTrue(observedKvDriver, "Guard must observe SharedPreferencesKvStorage.kt (non-vacuous check)")
        assertTrue(observedDomainKeyMount, "Guard must observe LocalConfigDomain production wiring (non-vacuous check)")
        assertTrue(
            violations.isEmpty(),
            "Android LocalConfigService boundary guard violated:\n${violations.joinToString("\n")}",
        )
    }
}
