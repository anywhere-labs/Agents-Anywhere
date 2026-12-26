package dev.agentsanywhere.v3.platform

import android.content.Context
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.LanDiscoveryService
import dev.agentsanywhere.v3.core.services.LanDiscoverySnapshot
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android production Layer 2 driver for [LanDiscoveryService].
 *
 * Wraps [LanNsdDiscovery] behind the scope-bound `startBrowse` contract so Compose UI sheets
 * never touch `NsdManager` or `LanNsdDiscovery` directly, and disposing either the returned
 * [Disposable] or the page's child [Scope] immediately halts scanning and releases `MulticastLock`.
 */
class AndroidLanDiscoveryService(
    context: Context,
) : LanDiscoveryService {
    private val appContext: Context = context.applicationContext

    override fun startBrowse(
        serviceType: String,
        scope: Scope,
        onSnapshot: (LanDiscoverySnapshot) -> Unit,
    ): Disposable {
        if (scope.isDisposed) return {}

        val active = AtomicBoolean(true)
        var detachAbort: Disposable? = null
        val browser = LanNsdDiscovery(
            context = appContext,
            rawServiceType = serviceType,
            onSnapshot = { snapshot ->
                if (active.get() && !scope.isDisposed) {
                    onSnapshot(snapshot)
                }
            },
        )

        val stopAll: () -> Unit = {
            if (active.compareAndSet(true, false)) {
                val detach = detachAbort
                detachAbort = null
                detach?.invoke()
                browser.stop()
            }
        }

        val abortHandle = scope.onAbort {
            if (active.compareAndSet(true, false)) {
                detachAbort = null
                browser.stop()
            }
        }
        if (!active.get() || scope.isDisposed) {
            active.set(false)
            abortHandle()
            browser.stop()
            return {}
        }
        detachAbort = abortHandle
        browser.start()
        return stopAll
    }
}
