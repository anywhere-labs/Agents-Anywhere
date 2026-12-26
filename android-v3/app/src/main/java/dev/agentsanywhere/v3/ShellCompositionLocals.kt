package dev.agentsanywhere.v3

import androidx.compose.runtime.staticCompositionLocalOf
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.stores.ConversationStore
import dev.agentsanywhere.v3.stores.NavigationStore
import dev.agentsanywhere.v3.stores.SettingsStore
import dev.agentsanywhere.v3.stores.WorkspaceStore

/**
 * Static CompositionLocals exposing the process-root [AppShellAssembly], pure Core [AppKernel],
 * and the 4 independent thin UI Stores across the Android Compose tree.
 *
 * 1:1 symmetric with iOS `AgentsAnywhere/App/ShellEnvironmentKeys.swift`.
 */
val LocalAppShell = staticCompositionLocalOf<AppShellAssembly> {
    error("LocalAppShell not provided")
}

val LocalAppKernel = staticCompositionLocalOf<AppKernel> {
    error("LocalAppKernel not provided")
}

val LocalNavigationStore = staticCompositionLocalOf<NavigationStore> {
    error("LocalNavigationStore not provided")
}

val LocalWorkspaceStore = staticCompositionLocalOf<WorkspaceStore> {
    error("LocalWorkspaceStore not provided")
}

val LocalSettingsStore = staticCompositionLocalOf<SettingsStore> {
    error("LocalSettingsStore not provided")
}

val LocalConversationStore = staticCompositionLocalOf<ConversationStore> {
    error("LocalConversationStore not provided")
}
