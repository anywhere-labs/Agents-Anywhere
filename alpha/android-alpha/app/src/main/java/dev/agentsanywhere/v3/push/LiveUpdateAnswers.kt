package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.push.LiveUpdateAnswer
import kotlinx.coroutines.Job

/**
 * Answers the open conversation's pending request from a notification button. Ignores taps
 * that no longer match (request already answered, another conversation opened since) and
 * answers that are not one of the request's own options.
 */
fun AppState.respondInteractionFromNotification(
    deviceId: String,
    sessionId: String,
    interactionId: String,
    actionId: String,
    inputJson: String?,
): Job? {
    val conv = destination as? PrimaryDestination.Conversation ?: return null
    if (conv.deviceId != deviceId || conv.sessionId != sessionId) return null
    val answer = LiveUpdateAnswer.validate(activeInteractions, interactionId, actionId, inputJson) ?: return null
    return respondInteraction(interactionId, actionId, answer.input)
}
