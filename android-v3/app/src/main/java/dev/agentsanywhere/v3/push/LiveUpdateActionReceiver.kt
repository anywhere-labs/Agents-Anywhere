package dev.agentsanywhere.v3.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import dev.agentsanywhere.v3.App
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Handles one-tap answers on session notifications and the ColorOS 流体云 card (「拒绝」/「允许」,
 * question options). Not exported; only reachable through the app's own immutable PendingIntents.
 * Stale or mismatched taps are ignored by [dev.agentsanywhere.v3.AppState.respondInteractionFromNotification].
 */
class LiveUpdateActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_RESPOND) return
        val deviceId = intent.getStringExtra(EXTRA_DEVICE_ID) ?: return
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID) ?: return
        val interactionId = intent.getStringExtra(EXTRA_INTERACTION_ID) ?: return
        val actionId = intent.getStringExtra(EXTRA_ACTION_ID) ?: return
        val inputJson = intent.getStringExtra(EXTRA_INPUT_JSON)
        val app = context.applicationContext as? App ?: return
        val job = app.state.respondInteractionFromNotification(deviceId, sessionId, interactionId, actionId, inputJson)
            ?: return
        // Keep the process unfrozen until the answer is delivered (bounded by the broadcast window).
        val pending = goAsync()
        val finished = AtomicBoolean(false)
        val finish = { if (finished.compareAndSet(false, true)) pending.finish() }
        job.invokeOnCompletion { finish() }
        Handler(Looper.getMainLooper()).postDelayed({ finish() }, DELIVERY_TIMEOUT_MS)
    }

    companion object {
        private const val ACTION_RESPOND = "dev.agentsanywhere.v3.action.LIVE_UPDATE_RESPOND"
        private const val EXTRA_DEVICE_ID = "aa_device_id"
        private const val EXTRA_SESSION_ID = "aa_session_id"
        private const val EXTRA_INTERACTION_ID = "aa_interaction_id"
        private const val EXTRA_ACTION_ID = "aa_action_id"
        private const val EXTRA_INPUT_JSON = "aa_input_json"
        private const val DELIVERY_TIMEOUT_MS = 9_000L

        fun intent(
            context: Context,
            deviceId: String,
            sessionId: String,
            interactionId: String,
            actionId: String,
            inputJson: String?,
        ): Intent = Intent(context, LiveUpdateActionReceiver::class.java)
            .setAction(ACTION_RESPOND)
            .putExtra(EXTRA_DEVICE_ID, deviceId)
            .putExtra(EXTRA_SESSION_ID, sessionId)
            .putExtra(EXTRA_INTERACTION_ID, interactionId)
            .putExtra(EXTRA_ACTION_ID, actionId)
            .apply { inputJson?.let { putExtra(EXTRA_INPUT_JSON, it) } }
    }
}
