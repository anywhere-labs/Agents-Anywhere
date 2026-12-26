package dev.agentsanywhere.v3.core

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Automated monolith-prevention ratchet for Android (`:app`, `:core`, `:ui-kit`).
 *
 * - No NEW Kotlin source file under `src/main` may exceed [NEW_FILE_MAX_LINES] (1,000 lines).
 * - Pre-existing legacy files > 1,000 lines are frozen at their current ceilings below and
 *   must only ratchet downward as responsibilities (following the permanent retirement of
 *   the legacy god-object shell) are extracted into focused modules.
 * - Explicitly asserts a non-empty scan set (no vacuous guard tests).
 */
class ArchitectureRatchetTest {
    companion object {
        private const val NEW_FILE_MAX_LINES = 1000

        private val LEGACY_CEILINGS: Map<String, Int> = mapOf(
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
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernel.kt",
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
                if (rel == "core/src/main/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernel.kt") observedProcessRoot = true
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
        assertTrue(observedProcessRoot, "Guard must observe process root Scope.root in AppKernel.kt (non-vacuous check)")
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
        )
        val statePrefsRegex = Regex("""\bstate\.prefs\b""")
        val sharedPrefsApiRegex = Regex("""\b(?:getSharedPreferences|SharedPreferences)\b""")

        val violations = mutableListOf<String>()
        var observedKvDriver = false
        var observedDomainKeyMount = false
        var observedComposerDraftStore = false
        for (file in ktFiles.sortedBy { it.invariantSeparatorsPath }) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val raw = file.readText()
            val stripped = raw
                .replace(Regex("""/\*[\s\S]*?\*/"""), "")
                .replace(Regex("""(?m)//.*$"""), "")
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/data/SharedPreferencesKvStorage.kt") {
                observedKvDriver = true
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/ui/Composer.kt" &&
                stripped.contains("composerDraftStore")
            ) {
                observedComposerDraftStore = true
            }
            if (stripped.contains("DomainKeys.localConfig") || stripped.contains("kernel.localConfig")) {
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
            observedComposerDraftStore,
            "Guard must observe Composer.kt using composerDraftStore instead of raw SharedPreferences",
        )
        assertTrue(
            violations.isEmpty(),
            "Android LocalConfigService boundary guard violated:\n${violations.joinToString("\n")}",
        )
    }

    /**
     * Gate 1 (Import & Symbol Gate): Core `:core` source files must stay platform-neutral.
     *
     * Exemptions are strictly file-level (NEVER directory-wide `services/` or `mesh/` exemptions)
     * and every shrinking Wave B allowlist entry is verified to still exist and match so entries
     * are deleted as soon as the underlying platform dependency is extracted.
     */
    @Test
    fun coreImportAndSymbolIsolationGateHolds() {
        val androidRoot = resolveAndroidRoot()
        val coreMainDir = File(androidRoot, "core/src/main")
        assertTrue(coreMainDir.isDirectory)
        val coreFiles = coreMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .sortedBy { it.invariantSeparatorsPath }
            .toList()
        assertTrue(coreFiles.size > 40, "Expected > 40 Android :core Kotlin files, found ${coreFiles.size}")

        // Layer 2 driver file allowed to depend on OkHttp/Okio.
        val httpDriverAllowlist = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/services/HttpService.kt",
        )
        // WebSocket tunnel clients accept an optional injected OkHttpClient for MeshCall WS upgrades
        // (never construct default OkHttpClient internally; REST traffic routes through HttpService).
        val wsTransportOkHttpAllowlist = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/mesh/ControlPlaneClient.kt",
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/mesh/DeviceTunnelPool.kt",
        )
        // Wave B shrinking allowlist: crypto primitives awaiting cross-platform CryptoService decision.
        val waveBCryptoAllowlist = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/lan/LanCrypto.kt",
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/mesh/AttachmentTransfer.kt",
        )

        val allowedOkHttpFiles = httpDriverAllowlist + wsTransportOkHttpAllowlist
        val androidPlatformRegex = Regex(
            """(?m)^\s*import\s+android(?:x)?\.|(?<![.\-/"'A-Za-z0-9_])android(?:x)?(?:\.[a-z][a-z0-9_]*)+(?:\.[A-Z])""",
        )
        val rawStorageRegex = Regex("""\b(?:SharedPreferences|getSharedPreferences)\b""")
        val httpUrlConnectionRegex = Regex("""\bHttpURLConnection\b""")
        val okHttpRegex = Regex("""(?m)^\s*import\s+(?:okhttp3|okio)\.|\bOkHttpClient\b""")
        val fileIoRegex = Regex(
            """(?m)^\s*import\s+(?:java\.io\.(?:File\b|\*)|java\.nio\.file\.(?:[A-Za-z0-9_.*]+))|\bjava\.io\.File\b|\bjava\.nio\.file\.""",
        )
        val cryptoRegex = Regex("""(?m)^\s*import\s+javax\.crypto\.|\bjavax\.crypto\.""")

        val violations = mutableListOf<String>()
        val matchedOkHttp = mutableSetOf<String>()
        val matchedCrypto = mutableSetOf<String>()
        var observedHttpDriver = false

        for (file in coreFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())
            if (rel in httpDriverAllowlist) observedHttpDriver = true

            if (androidPlatformRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden Android framework import/symbol inside :core"
            }
            if (rawStorageRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden SharedPreferences reference inside :core"
            }
            if (httpUrlConnectionRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden HttpURLConnection inside :core — inject HttpService"
            }
            if (okHttpRegex.containsMatchIn(stripped)) {
                matchedOkHttp += rel
                if (rel !in allowedOkHttpFiles) {
                    violations += "$rel: forbidden okhttp3/okio/OkHttpClient inside :core — inject HttpService or platform downloader"
                }
            }
            if (fileIoRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden java.io.File/java.nio.file inside :core (0 exemptions allowed) — route via CacheStorageService or platform driver"
            }
            if (cryptoRegex.containsMatchIn(stripped)) {
                matchedCrypto += rel
                if (rel !in waveBCryptoAllowlist) {
                    violations += "$rel: forbidden javax.crypto inside :core — only Wave B allowlisted crypto files permitted"
                }
            }
        }

        // Ratchet freshness: fail if an allowlisted file no longer matches so allowlists strictly shrink.
        for (stale in allowedOkHttpFiles - matchedOkHttp) {
            violations += "$stale: stale OkHttp allowlist entry (no longer uses okhttp3/OkHttpClient — remove from allowlist)"
        }
        for (stale in waveBCryptoAllowlist - matchedCrypto) {
            violations += "$stale: stale javax.crypto allowlist entry (no longer uses javax.crypto — remove from allowlist)"
        }

        assertTrue(observedHttpDriver, "Guard must observe services/HttpService.kt (non-vacuous check)")
        assertTrue(
            androidPlatformRegex.containsMatchIn("val r = androidx.activity.result.ActivityResult(0, null)"),
            "Gate 1 regex must catch multi-level AndroidX fully-qualified names",
        )
        assertTrue(
            !androidPlatformRegex.containsMatchIn("""val key = "android.background_keep_alive""""),
            "Gate 1 regex must not false-positive on lowercase config keys",
        )
        assertTrue(
            fileIoRegex.containsMatchIn("import java.io.*"),
            "Gate 1 fileIoRegex must catch wildcard `import java.io.*`",
        )
        assertTrue(
            fileIoRegex.containsMatchIn("import java.nio.file.*"),
            "Gate 1 fileIoRegex must catch wildcard `import java.nio.file.*`",
        )
        assertTrue(
            fileIoRegex.containsMatchIn("import java.io.File"),
            "Gate 1 fileIoRegex must catch `import java.io.File`",
        )
        assertTrue(
            !fileIoRegex.containsMatchIn("import java.io.IOException\nimport java.io.ByteArrayOutputStream"),
            "Gate 1 fileIoRegex must still permit non-File stream/exception imports",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Gate 1 (Core Import & Symbol Isolation) violated:\n${violations.joinToString("\n")}",
        )
    }

    /**
     * Gate 2 (Default-Constructor Bypass Gate): Core business files must NEVER instantiate
     * default HTTP clients, system clocks, or read `System.getenv()` implicitly.
     * Platform roots (`AppShellAssembly`) compose real drivers and inject them explicitly.
     */
    @Test
    fun coreDefaultConstructorBypassGateHolds() {
        val androidRoot = resolveAndroidRoot()
        val coreMainDir = File(androidRoot, "core/src/main")
        assertTrue(coreMainDir.isDirectory)
        val coreFiles = coreMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .sortedBy { it.invariantSeparatorsPath }
            .toList()
        assertTrue(coreFiles.size > 40, "Expected > 40 Android :core Kotlin files, found ${coreFiles.size}")

        val httpDriverFiles = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/services/HttpService.kt",
        )
        val clockDriverFiles = setOf(
            "core/src/main/kotlin/dev/agentsanywhere/v3/core/services/ClockService.kt",
        )

        val forbiddenHttpInstantiation = Regex(
            """\b(?:OkHttpClient\s*\(|OkHttpClient\.Builder\b|OkHttpService\s*\(|OkHttpService\.(?:default|directLan|anonymousTelemetry|createAnonymous))""",
        )
        val forbiddenClockCalls = Regex(
            """\b(?:SystemClockService\s*\(|System\.currentTimeMillis\s*\(|System\.nanoTime\s*\(|SystemClock\.elapsedRealtime\w*\s*\(|SystemClock\.uptimeMillis\s*\(|Instant\.now\s*\(|LocalDate\.now\s*\(|ZonedDateTime\.now\s*\(|Clock\.system)""",
        )
        val forbiddenSystemEnv = Regex("""\bSystem\.getenv\s*\(""")

        val violations = mutableListOf<String>()
        var observedHttpDriver = false
        var observedClockDriver = false

        for (file in coreFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())
            if (rel in httpDriverFiles && stripped.contains("class OkHttpService")) {
                observedHttpDriver = true
            }
            if (rel in clockDriverFiles && stripped.contains("class SystemClockService")) {
                observedClockDriver = true
            }
            if (rel !in httpDriverFiles && forbiddenHttpInstantiation.containsMatchIn(stripped)) {
                violations += "$rel: forbidden OkHttpClient/OkHttpService instantiation in :core business code — inject HttpService"
            }
            if (rel !in clockDriverFiles && forbiddenClockCalls.containsMatchIn(stripped)) {
                violations += "$rel: forbidden SystemClockService/System.currentTimeMillis/nanoTime/Instant.now in :core business code — inject ClockService"
            }
            if (forbiddenSystemEnv.containsMatchIn(stripped)) {
                violations += "$rel: forbidden System.getenv() in :core business code — inject envProvider from platform root"
            }
        }

        assertTrue(observedHttpDriver, "Guard must observe OkHttpService driver in services/HttpService.kt (non-vacuous check)")
        assertTrue(observedClockDriver, "Guard must observe SystemClockService driver in services/ClockService.kt (non-vacuous check)")
        assertTrue(
            forbiddenClockCalls.containsMatchIn("val t = SystemClock.elapsedRealtime()"),
            "Gate 2 regex must catch SystemClock.elapsedRealtime()",
        )
        assertTrue(
            forbiddenClockCalls.containsMatchIn("val t = SystemClock.uptimeMillis()"),
            "Gate 2 regex must catch SystemClock.uptimeMillis()",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Gate 2 (Default-Constructor Bypass Gate) violated:\n${violations.joinToString("\n")}",
        )
    }

    private data class ManagedTaskPrimitiveEntry(
        val file: String,
        val symbol: String,
        val ownerScope: String,
        val cancelMechanism: String,
        val reason: String,
    )

    /**
     * Gate 4 (Unmanaged-Task Gate): `:core` business files must NEVER create standalone
     * `CoroutineScope(...)`, `SupervisorJob(...)`, `GlobalScope`, `MainScope(...)`, or unmanaged
     * JVM timer/executor threads outside `Scope.kt`.
     *
     * Rules:
     * - Free-text source comments (e.g. `// unmanaged-task-allow`) are NEVER parsed as exemptions.
     * - Only the explicit structured [MANAGED_TASK_PRIMITIVE_REGISTRY] in this ratchet test is
     *   permitted, with mandatory freshness verification and explicit `Scope` binding for any
     *   non-`Scope.kt` entry.
     */
    @Test
    fun coreUnmanagedTaskLifecycleGateHolds() {
        val androidRoot = resolveAndroidRoot()
        val coreMainDir = File(androidRoot, "core/src/main")
        assertTrue(coreMainDir.isDirectory)
        val coreFiles = coreMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .sortedBy { it.invariantSeparatorsPath }
            .toList()
        assertTrue(coreFiles.size > 40, "Expected > 40 Android :core Kotlin files, found ${coreFiles.size}")

        // Structured registry: 0 business entries allowed; only Cordis-Lite `Scope.kt` itself owns
        // the underlying `SupervisorJob` and `CoroutineScope` primitives.
        val managedTaskPrimitiveRegistry = listOf(
            ManagedTaskPrimitiveEntry(
                file = "core/src/main/kotlin/dev/agentsanywhere/v3/core/scope/Scope.kt",
                symbol = "Scope.coroutineScope / InternalCleanupRunner",
                ownerScope = "Scope (root & forked tree)",
                cancelMechanism = "Scope.dispose() / Scope.disposeAsync() cascades SupervisorJob cancellation and drains bounded post-dispose cleanups",
                reason = "Authoritative Cordis-Lite lifecycle kernel owning all core coroutine jobs",
            ),
        )
        val registryByFile = managedTaskPrimitiveRegistry.associateBy { it.file }

        val forbiddenUnmanagedTaskRegex = Regex(
            """\b(?:CoroutineScope\s*\(|SupervisorJob\s*\(|GlobalScope\b|MainScope\s*\(|Executors\.new\w+\s*\(|ScheduledExecutorService\b|java\.util\.Timer\b)""",
        )

        val violations = mutableListOf<String>()
        val matchedRegistryFiles = mutableSetOf<String>()

        for (file in coreFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())
            if (forbiddenUnmanagedTaskRegex.containsMatchIn(stripped)) {
                val entry = registryByFile[rel]
                if (entry == null) {
                    violations += "$rel: forbidden unmanaged CoroutineScope/SupervisorJob/GlobalScope/Executor in :core — bind tasks to an injected ownerScope: Scope"
                } else {
                    matchedRegistryFiles += rel
                    if (rel != "core/src/main/kotlin/dev/agentsanywhere/v3/core/scope/Scope.kt" &&
                        !stripped.contains("Scope")
                    ) {
                        violations += "$rel: allowlisted managed task primitive (${entry.symbol}) must explicitly reference Scope"
                    }
                }
            }
        }

        for (entry in managedTaskPrimitiveRegistry) {
            if (entry.file !in matchedRegistryFiles) {
                violations += "${entry.file}: stale Gate 4 registry entry (${entry.symbol}) — remove from registry"
            }
        }

        assertTrue(
            matchedRegistryFiles.contains("core/src/main/kotlin/dev/agentsanywhere/v3/core/scope/Scope.kt"),
            "Gate 4 must observe Scope.kt (non-vacuous check)",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Gate 4 (Core Unmanaged-Task Lifecycle Gate) violated:\n${violations.joinToString("\n")}",
        )
    }

    /**
     * Wave A Boundary Gate: `App.kt`, `AppShellAssembly.kt`, `ui/` views, and all non-driver `:app`
     * files must NEVER touch `ConnectivityManager`, `ProcessLifecycleOwner`, `NsdManager`, or
     * `LanNsdDiscovery` directly — route through Layer 2 `AppRuntimeService` & `LanDiscoveryService`.
     */
    @Test
    fun appRuntimeAndLanDiscoveryBoundaryHolds() {
        val androidRoot = resolveAndroidRoot()
        val appMainDir = File(androidRoot, "app/src/main")
        assertTrue(appMainDir.isDirectory)
        val appFiles = appMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .sortedBy { it.invariantSeparatorsPath }
            .toList()
        assertTrue(appFiles.size > 30, "Expected > 30 Android :app Kotlin files, found ${appFiles.size}")

        val allowedRuntimeDriverFiles = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/platform/AndroidAppRuntimeService.kt",
        )
        val allowedNsdManagerFiles = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/platform/LanNsdDiscovery.kt",
        )
        val allowedLanNsdWrapperFiles = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/platform/LanNsdDiscovery.kt",
            "app/src/main/java/dev/agentsanywhere/v3/platform/AndroidLanDiscoveryService.kt",
        )

        val runtimeOsRegex = Regex("""\b(?:ConnectivityManager|ProcessLifecycleOwner)\b""")
        val nsdManagerRegex = Regex("""\bNsdManager\b""")
        val lanNsdClassRegex = Regex("""\bLanNsdDiscovery\b""")

        val violations = mutableListOf<String>()
        val matchedRuntimeDrivers = mutableSetOf<String>()
        val matchedNsdDrivers = mutableSetOf<String>()
        val matchedLanNsdWrappers = mutableSetOf<String>()
        var observedPeripheralLanDiscoveryUsage = false
        var observedAppRuntimeWiring = false

        for (file in appFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())

            if (rel == "app/src/main/java/dev/agentsanywhere/v3/ui/AddLanDeviceSheet.kt" &&
                stripped.contains("PeripheralKeys.lanDiscovery")
            ) {
                observedPeripheralLanDiscoveryUsage = true
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/AppShellAssembly.kt" &&
                stripped.contains("AppRuntimeWiring.attach")
            ) {
                observedAppRuntimeWiring = true
            }
            if (runtimeOsRegex.containsMatchIn(stripped)) {
                matchedRuntimeDrivers += rel
                if (rel !in allowedRuntimeDriverFiles) {
                    violations += "$rel: forbidden direct ConnectivityManager/ProcessLifecycleOwner — route via PeripheralKeys.appRuntime"
                }
            }
            if (nsdManagerRegex.containsMatchIn(stripped)) {
                matchedNsdDrivers += rel
                if (rel !in allowedNsdManagerFiles) {
                    violations += "$rel: forbidden direct NsdManager — route via PeripheralKeys.lanDiscovery"
                }
            }
            if (lanNsdClassRegex.containsMatchIn(stripped)) {
                matchedLanNsdWrappers += rel
                if (rel !in allowedLanNsdWrapperFiles) {
                    violations += "$rel: forbidden direct LanNsdDiscovery — resolve PeripheralKeys.lanDiscovery from appScope"
                }
            }
        }

        for (stale in allowedRuntimeDriverFiles - matchedRuntimeDrivers) {
            violations += "$stale: stale runtime driver allowlist entry"
        }
        for (stale in allowedNsdManagerFiles - matchedNsdDrivers) {
            violations += "$stale: stale NsdManager driver allowlist entry"
        }
        for (stale in allowedLanNsdWrapperFiles - matchedLanNsdWrappers) {
            violations += "$stale: stale LanNsdDiscovery allowlist entry"
        }

        assertTrue(
            observedPeripheralLanDiscoveryUsage,
            "Guard must observe AddLanDeviceSheet.kt consuming PeripheralKeys.lanDiscovery (non-vacuous check)",
        )
        assertTrue(
            observedAppRuntimeWiring,
            "Guard must observe AppShellAssembly.kt wiring AppRuntimeWiring.attach (non-vacuous check)",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Wave A AppRuntime/LanDiscovery boundary violated:\n${violations.joinToString("\n")}",
        )
    }

    /**
     * Wave B-1 Boundary Gate: Android app shell (`AppShellAssembly`, thin UI Stores, etc.)
     * must route offline caches through Layer 2 `PeripheralKeys.cacheStorage` /
     * `AndroidFileCacheStorageService` instead of instantiating legacy `FileCacheStore(...)` directly.
     */
    @Test
    fun cacheStorageBoundaryHolds() {
        val androidRoot = resolveAndroidRoot()
        val appMainDir = File(androidRoot, "app/src/main")
        assertTrue(appMainDir.isDirectory)
        val appFiles = appMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .sortedBy { it.invariantSeparatorsPath }
            .toList()
        assertTrue(appFiles.size > 30, "Expected > 30 Android :app Kotlin files, found ${appFiles.size}")

        val directFileCacheStoreRegex = Regex("""\bFileCacheStore\s*\(""")
        val allowedFileCacheStoreDecl = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/data/Stores.kt",
        )

        val violations = mutableListOf<String>()
        var observedCacheDriverMount = false
        var observedWorkspaceCacheStore = false
        var observedEngineAccountResources = false

        for (file in appFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/AppShellAssembly.kt" &&
                stripped.contains("AndroidFileCacheStorageService")
            ) {
                observedCacheDriverMount = true
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/stores/WorkspaceStore.kt" &&
                stripped.contains("kernel.accountCacheStore(")
            ) {
                observedWorkspaceCacheStore = true
            }
            if (directFileCacheStoreRegex.containsMatchIn(stripped) && rel !in allowedFileCacheStoreDecl) {
                violations += "$rel: forbidden direct FileCacheStore(...) instantiation — route via AppKernel / peripheralServices.cacheStorage"
            }
        }
        val lifecycleEngineText = stripKotlinComments(
            File(androidRoot, "core/src/main/kotlin/dev/agentsanywhere/v3/core/auth/AccountLifecycleEngine.kt").readText(),
        )
        val kernelText = stripKotlinComments(
            File(androidRoot, "core/src/main/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernel.kt").readText(),
        )
        if (lifecycleEngineText.contains("bindAccountResources(") && kernelText.contains("bindAccountResources = ::bindAccountResources")) {
            observedEngineAccountResources = true
        }

        assertTrue(
            observedCacheDriverMount,
            "Guard must observe AppShellAssembly.kt injecting AndroidFileCacheStorageService into AppKernel",
        )
        assertTrue(
            observedWorkspaceCacheStore,
            "Guard must observe WorkspaceStore.kt resolving account cache via kernel.accountCacheStore(...)",
        )
        assertTrue(
            observedEngineAccountResources,
            "Guard must observe AccountLifecycleEngine routing account cache through AppKernel.bindAccountResources(...)",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Wave B-1 CacheStorageService boundary violated:\n${violations.joinToString("\n")}",
        )
    }

    /**
     * Wave B-2 Boundary Gate: Android app shell (`AppShellAssembly`, coordinators, settings pages)
     * must route OS notifications, local dedup, Live Updates, and push-token observation through
     * Layer 2 `PeripheralKeys.notification` / `AndroidNotificationService` (never touching
     * `NotificationManagerCompat` or calling `liveUpdates.*` directly outside platform drivers).
     * Cold-process `AAJPushMessageReceiver` and `LiveUpdateManager` / `LiveKeepAliveService`
     * remain untouched platform drivers.
     */
    @Test
    fun notificationServiceBoundaryHolds() {
        val androidRoot = resolveAndroidRoot()
        val appMainDir = File(androidRoot, "app/src/main")
        assertTrue(appMainDir.isDirectory)
        val appFiles = appMainDir.walkTopDown()
            .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
            .sortedBy { it.invariantSeparatorsPath }
            .toList()
        assertTrue(appFiles.size > 30, "Expected > 30 Android :app Kotlin files, found ${appFiles.size}")

        val auditedShellFiles = setOf(
            "app/src/main/java/dev/agentsanywhere/v3/AppShellAssembly.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/NavigationStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/WorkspaceStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/SettingsStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/ConversationStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/push/BackgroundKeepAliveCoordinator.kt",
            "app/src/main/java/dev/agentsanywhere/v3/ui/NotificationsSettingsPage.kt",
            "app/src/main/java/dev/agentsanywhere/v3/ui/SettingsSheet.kt",
        )
        val forbiddenNotificationManagerRegex = Regex("""\bNotificationManagerCompat\b""")
        val forbiddenDirectLiveUpdatesCallRegex = Regex(
            """\bliveUpdates\.(?:notifySessionEvent|updateMulti|dismiss|cancelSessionEvent|hasNotificationPermission)\s*\(""",
        )
        val forbiddenConcreteDriverDowncastRegex = Regex("""\bas\??\s+AndroidNotificationService\b""")

        val violations = mutableListOf<String>()
        var observedDriverMount = false
        var observedBridgePeripheralLookup = false
        var observedCoreEngineUsage = false
        var observedAuditedCount = 0

        for (file in appFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())

            if (rel == "app/src/main/java/dev/agentsanywhere/v3/AppShellAssembly.kt" &&
                stripped.contains("AndroidNotificationService(") &&
                stripped.contains("AppKernel(")
            ) {
                observedDriverMount = true
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/stores/SettingsStore.kt" &&
                stripped.contains("PeripheralKeys.notification")
            ) {
                observedBridgePeripheralLookup = true
            }
            if (rel in auditedShellFiles) {
                observedAuditedCount += 1
                if (forbiddenNotificationManagerRegex.containsMatchIn(stripped)) {
                    violations += "$rel: forbidden direct NotificationManagerCompat — route via PeripheralKeys.notification"
                }
                if (forbiddenDirectLiveUpdatesCallRegex.containsMatchIn(stripped)) {
                    violations += "$rel: forbidden direct liveUpdates.* call — route via NotificationService"
                }
                if (forbiddenConcreteDriverDowncastRegex.containsMatchIn(stripped)) {
                    violations += "$rel: forbidden downcast to AndroidNotificationService — use NotificationService / PushTokenPublishing"
                }
            }
        }
        val notifEngineText = stripKotlinComments(
            File(androidRoot, "core/src/main/kotlin/dev/agentsanywhere/v3/core/push/NotificationPolicyEngine.kt").readText(),
        )
        if (notifEngineText.contains("notificationService.watchPushToken(") &&
            notifEngineText.contains("notificationService.deliverLocal(") &&
            notifEngineText.contains("notificationService.syncLiveActivity(") &&
            notifEngineText.contains("notificationService.dismissLiveActivity(")
        ) {
            observedCoreEngineUsage = true
        }

        assertEquals(
            auditedShellFiles.size,
            observedAuditedCount,
            "Guard must observe all ${auditedShellFiles.size} audited Android notification shell files (non-vacuous check)",
        )
        assertTrue(
            observedDriverMount,
            "Guard must observe AppShellAssembly.kt injecting AndroidNotificationService into AppKernel",
        )
        assertTrue(
            observedBridgePeripheralLookup,
            "Guard must observe SettingsStore.kt resolving PeripheralKeys.notification",
        )
        assertTrue(
            observedCoreEngineUsage,
            "Guard must observe Core NotificationPolicyEngine.kt routing push tokens, local alerts, and Live Updates through NotificationService",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Wave B-2 NotificationService boundary violated:\n${violations.joinToString("\n")}",
        )
    }

    /**
     * Gate 5 (AppKernel Assembly & Permanent `AppState` Retirement Gate — Wave C-4b-2):
     * - `core/src/main/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernel.kt` MUST exist in `:core`
     *   and be the SOLE production owner calling `mountPeripheralServices(...)` and
     *   `mountCoreDomainServices(...)`.
     * - `:app` shell files MUST NEVER directly instantiate Core services/engines.
     * - `AppState.kt`, `AppStateDeviceTrustHost.kt`, and `AppStateConversationHost.kt` MUST NOT
     *   EXIST, and no production Kotlin file may declare or reference `AppState`.
     * - `AppShellAssembly.kt` MUST exist, construct `AppKernel(`, contain ZERO Compose reactive
     *   state (`mutableStateOf` / `mutableIntStateOf` / `derivedStateOf`), and stay ≤ 260 lines.
     * - All 4 thin UI Stores MUST stay ≤ 500 lines.
     */
    @Test
    fun appKernelAssemblyBoundaryHolds() {
        val androidRoot = resolveAndroidRoot()
        val kernelRel = "core/src/main/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernel.kt"
        val snapshotHubRel = "core/src/main/kotlin/dev/agentsanywhere/v3/core/scope/ScopedSnapshotHub.kt"
        val lanEngineRel = "core/src/main/kotlin/dev/agentsanywhere/v3/core/topology/LanTopologyEngine.kt"
        val workspaceEngineRel = "core/src/main/kotlin/dev/agentsanywhere/v3/core/sync/WorkspaceSyncEngine.kt"
        val accountLifecycleEngineRel = "core/src/main/kotlin/dev/agentsanywhere/v3/core/auth/AccountLifecycleEngine.kt"
        val notificationEngineRel = "core/src/main/kotlin/dev/agentsanywhere/v3/core/push/NotificationPolicyEngine.kt"
        val assemblyRel = "app/src/main/java/dev/agentsanywhere/v3/AppShellAssembly.kt"
        val requiredUiStores = listOf(
            "app/src/main/java/dev/agentsanywhere/v3/stores/NavigationStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/WorkspaceStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/SettingsStore.kt",
            "app/src/main/java/dev/agentsanywhere/v3/stores/ConversationStore.kt",
        )
        val kernelFile = File(androidRoot, kernelRel)
        val snapshotHubFile = File(androidRoot, snapshotHubRel)
        val lanEngineFile = File(androidRoot, lanEngineRel)
        val workspaceEngineFile = File(androidRoot, workspaceEngineRel)
        val accountLifecycleEngineFile = File(androidRoot, accountLifecycleEngineRel)
        val notificationEngineFile = File(androidRoot, notificationEngineRel)
        val assemblyFile = File(androidRoot, assemblyRel)
        assertTrue(kernelFile.isFile, "Gate 5 requires pure Core AppKernel at $kernelRel")
        assertTrue(snapshotHubFile.isFile, "Gate 5 (Wave C-3a) requires shared Layer 1 ScopedSnapshotHub at $snapshotHubRel")
        assertTrue(lanEngineFile.isFile, "Gate 5 (Wave C-2) requires pure Core LanTopologyEngine at $lanEngineRel")
        assertTrue(workspaceEngineFile.isFile, "Gate 5 (Wave C-3a) requires pure Core WorkspaceSyncEngine at $workspaceEngineRel")
        assertTrue(accountLifecycleEngineFile.isFile, "Gate 5 (Wave C-3b) requires pure Core AccountLifecycleEngine at $accountLifecycleEngineRel")
        assertTrue(notificationEngineFile.isFile, "Gate 5 (Wave C-3b) requires pure Core NotificationPolicyEngine at $notificationEngineRel")
        assertTrue(assemblyFile.isFile, "Gate 5 (Wave C-4b-2) requires minimal composition root at $assemblyRel")
        for (storeRel in requiredUiStores) {
            val storeFile = File(androidRoot, storeRel)
            assertTrue(storeFile.isFile, "Gate 5 (Wave C-4b-2) requires thin UI Store at $storeRel")
            val storeLines = storeFile.useLines { it.count() }
            assertTrue(
                storeLines <= 500,
                "Gate 5 (Wave C-4b-2): $storeRel ($storeLines lines) exceeds thin UI Store ceiling of 500",
            )
        }

        val retiredLegacyShellFiles = listOf(
            "app/src/main/java/dev/agentsanywhere/v3/AppState.kt",
            "app/src/main/java/dev/agentsanywhere/v3/AppStateEngineBindings.kt",
            "app/src/main/java/dev/agentsanywhere/v3/security/AppStateDeviceTrustHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/session/AppStateConversationHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/settings/SettingsPreferencesCoordinator.kt",
            "app/src/main/java/dev/agentsanywhere/v3/topology/LanTopologyHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/topology/AppStateLanTopologyHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/topology/LanTopologyController.kt",
            "app/src/main/java/dev/agentsanywhere/v3/topology/ScopedLanDeviceRouteResolver.kt",
            "app/src/main/java/dev/agentsanywhere/v3/sync/WorkspaceSyncHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/sync/AppStateWorkspaceSyncHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/sync/WorkspaceSyncController.kt",
            "app/src/main/java/dev/agentsanywhere/v3/auth/AccountLifecycleHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/auth/AppStateAccountLifecycleHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/auth/AccountLifecycleCoordinator.kt",
            "app/src/main/java/dev/agentsanywhere/v3/push/NotificationAndLiveUpdateHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/push/AppStateNotificationHost.kt",
            "app/src/main/java/dev/agentsanywhere/v3/push/NotificationAndLiveUpdateCoordinator.kt",
        )
        for (retired in retiredLegacyShellFiles) {
            assertTrue(
                !File(androidRoot, retired).exists(),
                "Gate 5 (Wave C-4b-2): permanently retired shell file must not reappear: $retired",
            )
        }

        val sourceRoots = listOf("app/src/main", "core/src/main", "ui-kit/src/main")
            .map { File(androidRoot, it) }
            .filter { it.isDirectory }
        val allProdFiles = sourceRoots.flatMap { root ->
            root.walkTopDown()
                .filter { it.isFile && it.extension == "kt" && !it.invariantSeparatorsPath.contains("/generated/") }
                .toList()
        }.sortedBy { it.invariantSeparatorsPath }
        assertTrue(allProdFiles.size > 50, "Expected > 50 Kotlin production files, found ${allProdFiles.size}")

        val mountCallRegex = Regex("""\b(?:mountPeripheralServices|mountCoreDomainServices)\s*\(""")
        val mountDeclRegex = Regex("""\bfun\s+(?:mountPeripheralServices|mountCoreDomainServices)\s*\(""")
        val forbiddenShellDomainInstantiationRegex = Regex(
            """\b(?:mountPeripheralServices|mountCoreDomainServices|AccountSessionService|DeviceTopologyService|LanTopologyEngine|WorkspaceSyncEngine|AccountLifecycleEngine|NotificationPolicyEngine|PushCoordinator|WorkspaceSyncService|ConversationSyncService|DeviceProjectsStore|DeviceProjectMutationCoordinator|SessionMetaMutationCoordinator)\s*\(""",
        )
        val forbiddenRetiredShellDeclRegex = Regex(
            """\b(?:class|interface|object|typealias)\s+(?:AppState|AppStateEngineBindings|AppStateDeviceTrustHost|AppStateConversationRuntimeHost|AppStateConversationActionHost|SettingsPreferencesCoordinator|LanTopologyController|LanTopologyHost|AppStateLanTopologyHost|WorkspaceSyncController|WorkspaceSyncHost|AppStateWorkspaceSyncHost|AccountLifecycleCoordinator|AccountLifecycleHost|AppStateAccountLifecycleHost|NotificationAndLiveUpdateCoordinator|NotificationAndLiveUpdateHost|AppStateNotificationHost|ScopedTopologyWatcherHub)\b""",
        )
        val forbiddenAppStateIdentRegex = Regex("""\bAppState\b""")
        val forbiddenAssemblyReactiveStateRegex = Regex(
            """\b(?:mutableStateOf|mutableIntStateOf|mutableLongStateOf|mutableFloatStateOf|mutableDoubleStateOf|derivedStateOf)\b""",
        )
        val forbiddenStoreHttpAuthRegex = Regex(
            """\b(?:ControlHttpException\b|ControlHttpClient\s*\(|validAccessToken\s*\()|\.httpClient\s*\(""",
        )

        val violations = mutableListOf<String>()
        var observedKernelPeripheralsMount = false
        var observedKernelDomainsMount = false
        var observedKernelLanTopologyMount = false
        var observedKernelWorkspaceSyncEngineMount = false
        var observedKernelAccountLifecycleMount = false
        var observedKernelNotificationEngineMount = false
        var observedLanUsesSnapshotHub = false
        var observedWorkspaceUsesSnapshotHub = false
        var observedAccountLifecycleUsesSnapshotHub = false
        var observedNotificationUsesSnapshotHub = false
        var observedAssemblyKernelConstruction = false
        var observedLanTopologyWatch = false
        var observedWorkspaceSyncWatch = false
        var observedAccountLifecycleWatch = false
        var observedNotificationPolicyWatch = false
        var observedSettingsConfigWatchGroup = false
        var observedUiStoreFileCount = 0

        for (file in allProdFiles) {
            val rel = file.relativeTo(androidRoot).invariantSeparatorsPath
            val stripped = stripKotlinComments(file.readText())
            if (forbiddenAppStateIdentRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden AppState reference in production code — AppState is permanently retired (inject AppKernel or thin UI Stores)"
            }
            if (rel == kernelRel) {
                if (stripped.contains("mountPeripheralServices(")) observedKernelPeripheralsMount = true
                if (stripped.contains("mountCoreDomainServices(")) observedKernelDomainsMount = true
                if (stripped.contains("val lanTopology: LanTopologyEngine") && stripped.contains("LanTopologyEngine(")) {
                    observedKernelLanTopologyMount = true
                }
                if (stripped.contains("val workspaceSyncEngine: WorkspaceSyncEngine") && stripped.contains("WorkspaceSyncEngine(")) {
                    observedKernelWorkspaceSyncEngineMount = true
                }
                if (stripped.contains("val accountLifecycle: AccountLifecycleEngine") && stripped.contains("AccountLifecycleEngine(")) {
                    observedKernelAccountLifecycleMount = true
                }
                if (stripped.contains("val notificationEngine: NotificationPolicyEngine") && stripped.contains("NotificationPolicyEngine(")) {
                    observedKernelNotificationEngineMount = true
                }
                continue
            }
            if (rel == lanEngineRel && stripped.contains("ScopedSnapshotHub<")) {
                observedLanUsesSnapshotHub = true
            }
            if (rel == workspaceEngineRel && stripped.contains("ScopedSnapshotHub<")) {
                observedWorkspaceUsesSnapshotHub = true
            }
            if (rel == accountLifecycleEngineRel && stripped.contains("ScopedSnapshotHub<")) {
                observedAccountLifecycleUsesSnapshotHub = true
            }
            if (rel == notificationEngineRel && stripped.contains("ScopedSnapshotHub<")) {
                observedNotificationUsesSnapshotHub = true
            }
            if (rel == assemblyRel) {
                if (stripped.contains("AppKernel(")) observedAssemblyKernelConstruction = true
                if (forbiddenAssemblyReactiveStateRegex.containsMatchIn(stripped)) {
                    violations += "$rel: forbidden Compose reactive state (`mutableStateOf`/`derivedStateOf`) in AppShellAssembly — keep reactive UI state in the 4 thin Stores"
                }
            }
            if (rel.startsWith("app/src/main/java/dev/agentsanywhere/v3/stores/")) {
                observedUiStoreFileCount += 1
                if (forbiddenStoreHttpAuthRegex.containsMatchIn(stripped)) {
                    violations += "$rel: forbidden direct HTTP client / 401 retry logic in UI Store — sink authenticated REST calls into Core AuthSession"
                }
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/stores/WorkspaceStore.kt") {
                if (stripped.contains("kernel.lanTopology.watch(")) observedLanTopologyWatch = true
                if (stripped.contains("kernel.workspaceSyncEngine.watch(")) observedWorkspaceSyncWatch = true
                if (stripped.contains("kernel.accountLifecycle.watch(")) observedAccountLifecycleWatch = true
            }
            if (rel == "app/src/main/java/dev/agentsanywhere/v3/stores/SettingsStore.kt") {
                if (stripped.contains("kernel.notificationEngine.watch(")) observedNotificationPolicyWatch = true
                if (stripped.contains("kernel.localConfig.watchGroup(")) observedSettingsConfigWatchGroup = true
            }

            // Remove function declarations so helper files defining `fun mountPeripheralServices(` don't false-positive.
            val withoutMountDecls = stripped.replace(mountDeclRegex, "")
            if (mountCallRegex.containsMatchIn(withoutMountDecls)) {
                violations += "$rel: forbidden direct mountPeripheralServices/mountCoreDomainServices call — AppKernel.kt is the sole production assembly root"
            }
            if (forbiddenRetiredShellDeclRegex.containsMatchIn(stripped)) {
                violations += "$rel: forbidden reintroduction of retired shell controller/host or duplicate watcher hub — use AppKernel / ScopedSnapshotHub / thin UI Stores"
            }
            if (rel.startsWith("app/src/main/")) {
                if (forbiddenShellDomainInstantiationRegex.containsMatchIn(stripped)) {
                    violations += "$rel: forbidden direct Core domain/engine/store assembly inside :app shell — delegate to AppKernel"
                }
            }
        }

        val assemblyCeiling = 260
        assertTrue(
            "app/src/main/java/dev/agentsanywhere/v3/AppState.kt" !in LEGACY_CEILINGS,
            "Gate 5 (Wave C-4b-2): permanently retired AppState.kt must not appear in LEGACY_CEILINGS",
        )
        assertTrue(
            assemblyRel !in LEGACY_CEILINGS,
            "Gate 5 (Wave C-4b-2): AppShellAssembly.kt must stay minimal and must not appear in LEGACY_CEILINGS",
        )
        val assemblyLines = assemblyFile.useLines { it.count() }
        if (assemblyLines > assemblyCeiling) {
            violations += "$assemblyRel: $assemblyLines lines exceeds Wave C-4b-2 Gate 5 ceiling of $assemblyCeiling"
        }

        assertTrue(
            observedKernelPeripheralsMount &&
                observedKernelDomainsMount &&
                observedKernelLanTopologyMount &&
                observedKernelWorkspaceSyncEngineMount &&
                observedKernelAccountLifecycleMount &&
                observedKernelNotificationEngineMount,
            "Gate 5 must observe AppKernel.kt mounting peripherals, core domains, lanTopology, workspaceSyncEngine, accountLifecycle, and notificationEngine (non-vacuous check)",
        )
        assertTrue(
            observedLanUsesSnapshotHub &&
                observedWorkspaceUsesSnapshotHub &&
                observedAccountLifecycleUsesSnapshotHub &&
                observedNotificationUsesSnapshotHub,
            "Gate 5 (Wave C-3b) must observe all 4 Core engines using shared ScopedSnapshotHub<...> (non-vacuous check)",
        )
        assertTrue(
            observedAssemblyKernelConstruction,
            "Gate 5 (Wave C-4b-2) must observe AppShellAssembly.kt constructing AppKernel(...) (non-vacuous check)",
        )
        assertTrue(
            observedLanTopologyWatch &&
                observedWorkspaceSyncWatch &&
                observedAccountLifecycleWatch &&
                observedNotificationPolicyWatch &&
                observedSettingsConfigWatchGroup,
            "Gate 5 (Wave C-4b-2) must observe WorkspaceStore & SettingsStore subscribing to all 4 Core engines + localConfig.watchGroup (non-vacuous check)",
        )
        assertTrue(
            observedUiStoreFileCount == requiredUiStores.size,
            "Gate 5 must audit all ${requiredUiStores.size} UI Store files for zero direct HTTP/401 logic (non-vacuous check)",
        )
        assertTrue(
            violations.isEmpty(),
            "Android Gate 5 (AppKernel Assembly & Permanent AppState Retirement Gate) violated:\n${violations.joinToString("\n")}",
        )
    }

    private fun stripKotlinComments(raw: String): String =
        raw.replace(Regex("""/\*[\s\S]*?\*/"""), "")
            .replace(Regex("""(?m)//.*$"""), "")
}
