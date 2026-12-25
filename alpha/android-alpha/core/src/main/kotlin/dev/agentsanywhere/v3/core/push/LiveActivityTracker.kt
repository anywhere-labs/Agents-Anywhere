package dev.agentsanywhere.v3.core.push

import dev.agentsanywhere.v3.core.asArr
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.double
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** What the Agent is doing right now, for the capsule (2–3 characters) and the card body. */
data class LiveUpdateActivity(val capsuleText: String, val description: String)

/**
 * Follows the open conversation's AAP timeline (`snapshot`, `item_upsert`, `turn_upsert`) and
 * derives [LiveUpdateActivity] from the most recent item: a running tool ("跑命令 · $ yarn test"),
 * thinking, or replying. Also remembers the last reply and the last turn error so completion and
 * error notifications can say something useful.
 *
 * Not thread-safe; feed it from one thread.
 */
class LiveActivityTracker {
    private data class Latest(val seq: Double, val activity: LiveUpdateActivity?)

    private var latest: Latest? = null
    private var lastMessageSeq: Double = Double.NEGATIVE_INFINITY

    /** First part of the most recent Agent reply, or `null`. */
    var lastReplyText: String? = null
        private set

    /** Message of the most recent failed turn, or `null`. */
    var lastTurnError: String? = null
        private set

    fun reset() {
        latest = null
        lastMessageSeq = Double.NEGATIVE_INFINITY
        lastReplyText = null
        lastTurnError = null
    }

    fun activity(): LiveUpdateActivity? = latest?.activity

    /** Body of a "finished" / "failed" notification: the final reply or the error, `null` when unknown. */
    fun notificationBody(kind: LocalSessionNotificationKind): String? = when (kind) {
        LocalSessionNotificationKind.COMPLETE -> lastReplyText
        LocalSessionNotificationKind.ERROR -> lastTurnError
        else -> null
    }

    /** Adopts [other]'s state (e.g. a tracker rebuilt from a snapshot off the main thread). */
    fun replaceWith(other: LiveActivityTracker) {
        latest = other.latest
        lastMessageSeq = other.lastMessageSeq
        lastReplyText = other.lastReplyText
        lastTurnError = other.lastTurnError
    }

    /** Replaces state from a full `snapshot` payload. Returns `true` when [activity] changed. */
    fun ingestSnapshot(snapshot: JsonElement): Boolean {
        val before = activity()
        reset()
        for (turn in snapshot.asObj?.get("turns").asArr.orEmpty()) {
            ingestTurn(turn)
            for (item in turn.asObj?.get("items").asArr.orEmpty()) ingestItem(item)
        }
        return activity() != before
    }

    /** Applies one streamed event. Returns `true` when [activity] changed. */
    fun ingestEvent(raw: JsonElement): Boolean {
        val obj = raw.asObj ?: return false
        val before = activity()
        when (obj["type"].str) {
            "item_upsert" -> obj["item"]?.let(::ingestItem)
            "turn_upsert" -> obj["turn"]?.let(::ingestTurn)
        }
        return activity() != before
    }

    private fun ingestTurn(turn: JsonElement) {
        val obj = turn.asObj ?: return
        when (obj["status"].str) {
            "running" -> lastTurnError = null
            "error" -> lastTurnError = obj["error"].asObj?.get("message").str?.trim()?.takeIf { it.isNotEmpty() }
        }
    }

    private fun ingestItem(item: JsonElement) {
        val obj = item.asObj ?: return
        val seq = obj["seq"].double ?: return
        val activity = when (obj["type"].str) {
            "tool" -> toolActivity(obj)
            "thinking" -> THINKING
            "message" -> {
                if (seq >= lastMessageSeq) {
                    lastMessageSeq = seq
                    replyText(obj)?.let { lastReplyText = it }
                }
                REPLYING
            }
            else -> return
        }
        val current = latest
        if (current == null || seq >= current.seq) latest = Latest(seq, activity)
    }

    companion object {
        const val MAX_DESCRIPTION_LENGTH = 120
        const val MAX_REPLY_LENGTH = 160

        private val THINKING = LiveUpdateActivity("思考中", "正在思考")
        private val REPLYING = LiveUpdateActivity("回复中", "正在回复")

        /** Running tool → activity; finished tools return `null` (between steps). */
        internal fun toolActivity(tool: JsonObject): LiveUpdateActivity? {
            val status = tool["status"].str
            if (status != "pending" && status != "in_progress") return null
            val title = tool["title"].str?.trim().orEmpty()
            val kind = (tool["kind"].str ?: "other").lowercase()
            val input = tool["input"]
            val path = primaryPath(tool)
            val (capsule, description) = when (kind) {
                "execute" -> {
                    val command = InteractionToolContext.extract(tool, title).command
                    "跑命令" to (command?.let { "$ $it" } ?: title.ifEmpty { "运行命令" })
                }
                "edit", "write" -> "改文件" to (path?.let { "编辑 ${fileName(it)}" } ?: title.ifEmpty { "修改文件" })
                "delete" -> "删文件" to (path?.let { "删除 ${fileName(it)}" } ?: title.ifEmpty { "删除文件" })
                "read" -> "读文件" to (path?.let { "读取 ${fileName(it)}" } ?: title.ifEmpty { "读取文件" })
                "search" -> {
                    val query = input.asObj?.let { o -> o["pattern"].str ?: o["query"].str }
                    "搜索" to (query?.let { "搜索 $it" } ?: title.ifEmpty { "搜索代码" })
                }
                "fetch" -> "查资料" to title.ifEmpty { "获取网页内容" }
                else -> "调工具" to title.ifEmpty { "调用工具" }
            }
            return LiveUpdateActivity(capsule, LiveUpdatePrivacy.truncate(description, MAX_DESCRIPTION_LENGTH))
        }

        private fun primaryPath(tool: JsonObject): String? =
            tool["locations"].asArr?.firstOrNull()?.asObj?.get("path").str
                ?: tool["diffs"].asArr?.firstOrNull()?.asObj?.get("path").str
                ?: tool["input"].asObj?.let { o -> o["file_path"].str ?: o["path"].str ?: o["filePath"].str }

        private fun fileName(path: String): String = path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\')

        private fun replyText(message: JsonObject): String? {
            val text = message["parts"].asArr.orEmpty()
                .mapNotNull { part -> part.asObj?.takeIf { it["type"].str == "text" }?.get("text").str }
                .joinToString(" ")
                .trim()
            return text.takeIf { it.isNotEmpty() }?.let { LiveUpdatePrivacy.truncate(it, MAX_REPLY_LENGTH) }
        }
    }
}
