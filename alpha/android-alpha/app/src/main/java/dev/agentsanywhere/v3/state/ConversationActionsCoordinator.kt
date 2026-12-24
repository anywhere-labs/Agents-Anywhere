package dev.agentsanywhere.v3.state

import android.app.Application
import android.util.Base64
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInspectContextResponse
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.composer.ComposerSelectionDiff
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.QueuedMessageRecall
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.SessionExportBuilder
import dev.agentsanywhere.v3.core.composer.exportSessionContext
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.FsListResponse
import dev.agentsanywhere.v3.core.generated.FsMkdirResponse
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.ByteArrayOutputStream

/**
 * Owns user-initiated conversation & composer commands (send, slash command, compact, fork,
 * provider handoff, reload, interrupt, interaction response, selection update, queue actions,
 * context export/share, Drive uploads, new conversation creation) plus remote device FS/agent RPCs.
 */
@Stable
class ConversationActionsCoordinator(
    private val app: Application,
    private val webPool: WebViewPool,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val tunnelPool: DeviceTunnelPool
        val attachmentTransfer: AttachmentTransferService
        val destination: PrimaryDestination
        val activeSession: AapSession?
        val activeSnapshotRaw: JsonElement?
        fun setActiveSession(next: AapSession?)
        fun updateActiveInteractionsForDebug(transform: (List<AapInteraction>) -> List<AapInteraction>)
        fun updateActiveQueuedForDebug(transform: (List<AapQueuedMessage>) -> List<AapQueuedMessage>)
        fun isLanDevice(deviceId: String): Boolean
        fun resolveDeviceName(deviceId: String): String
        fun onOpenConversation(deviceId: String, sessionId: String)
        fun onOpenNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null)
        fun onCloseNewConversationSheet()
        fun onPrependMergedSession(summary: MergedSessionSummary, previewTitle: String? = null)
        fun onScheduleSlicePersist(deviceId: String)
        fun onMarkManuallyInterrupted(deviceId: String, sessionId: String)
        fun onClearManualInterrupt(deviceId: String, sessionId: String)
        fun onRecordFeatureUsed(feature: String)
        fun showToast(message: String, tone: String = "default")
    }

    var isSendingMessage by mutableStateOf(false)
        private set
    var isUploadingAttachment by mutableStateOf(false)
        private set
    var isContinuingWithProvider by mutableStateOf(false)
        private set
    /** Consumed once by `Composer` when user taps ✏️ Edit on a queued message (`6a2e873cd`). */
    var pendingRecalledDraft by mutableStateOf<RecalledQueuedDraft?>(null)
    /** Consumed once by `Composer` to restore an optimistically cleared draft if uploading/sending fails (iOS PR #1121). */
    var pendingRestoredDraft by mutableStateOf<PendingRestoredDraft?>(null)
    /** Consumed once by `Composer` when user picks photos or files via system picker. */
    var pendingPickedAttachments by mutableStateOf<List<LocalDraftAttachment>>(emptyList())

    private var selectionUpdateSeq: Long = 0L

    fun bumpSelectionSequenceOnConversationCleared() {
        selectionUpdateSeq += 1L
    }

    // ── Messaging, Commands, Turns & Queue Actions ──

    fun sendMessage(
        text: String,
        attachments: List<LocalDraftAttachment> = emptyList(),
        delivery: String = "auto",
        restoreOnFailure: PendingRestoredDraft? = null,
    ) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        if (host.isDebugDemoActive) {
            webPool.main.extendSendFollowToBottomIfActive()
            host.showToast("演示模式下已模拟发送", "success")
            return
        }
        host.onClearManualInterrupt(conv.deviceId, conv.sessionId)
        scope.launch {
            isSendingMessage = true
            try {
                val parts = mutableListOf<AapContentPart>()
                if (trimmed.isNotEmpty()) parts += AapContentPart.text(trimmed)
                if (attachments.isNotEmpty()) {
                    isUploadingAttachment = true
                    for (att in attachments) {
                        val wp = att.workspacePath
                        if (!wp.isNullOrBlank()) {
                            parts += AapContentPart.fileRef(path = wp, label = att.filename)
                        } else if (att.bytes != null) {
                            if (host.isLanDevice(conv.deviceId) && att.bytes.size > AttachmentTransferService.DEFAULT_INLINE_MAX_BYTES) {
                                throw IllegalStateException("局域网连接暂支持不超过 10 MB 的单个附件，较大的文件请直接放到电脑工作目录中。")
                            }
                            val saved = host.attachmentTransfer.upload(
                                input = AttachmentUploadInput(
                                    filename = att.filename,
                                    mimeType = att.mimeType ?: "application/octet-stream",
                                    data = att.bytes,
                                ),
                                deviceId = conv.deviceId,
                                sessionId = conv.sessionId,
                                cwd = host.activeSession?.cwd,
                                sourceDeviceName = host.resolveDeviceName(conv.deviceId),
                            )
                            parts += saved.toAapContentPart()
                        }
                    }
                    isUploadingAttachment = false
                }
                host.tunnelPool.sendAapMessage(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    parts = parts,
                    delivery = delivery,
                )
                webPool.main.extendSendFollowToBottomIfActive()
            } catch (err: Throwable) {
                webPool.main.cancelSendFollowToBottom()
                if (restoreOnFailure != null) {
                    pendingRestoredDraft = restoreOnFailure
                }
                host.showToast(err.message ?: "发送失败", "danger")
            } finally {
                isUploadingAttachment = false
                isSendingMessage = false
            }
        }
    }

    fun executeSlashCommand(command: AapCommand, args: String? = null) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        host.onClearManualInterrupt(conv.deviceId, conv.sessionId)
        scope.launch {
            try {
                host.tunnelPool.runAapSessionCommand(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    commandId = command.id,
                    args = args,
                )
            } catch (err: Throwable) {
                host.showToast(err.message ?: "执行命令失败", "danger")
            }
        }
    }

    fun compactActiveContext() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val compactAction = host.activeSession?.actions?.firstOrNull { it.id == "compact" } ?: return
        host.onClearManualInterrupt(conv.deviceId, conv.sessionId)
        scope.launch {
            try {
                host.tunnelPool.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = compactAction.id,
                )
                host.showToast("已开始压缩上下文", "success")
            } catch (err: Throwable) {
                host.showToast(err.message ?: "压缩上下文失败", "danger")
            }
        }
    }

    fun forkActiveSession() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                val forked = host.tunnelPool.forkAapSession(deviceId = conv.deviceId, sessionId = conv.sessionId)
                val summary = SessionMerge.fromAapSession(conv.deviceId, forked)
                host.onPrependMergedSession(summary, null)
                host.onScheduleSlicePersist(conv.deviceId)
                host.showToast("已创建分叉对话", "success")
                host.onOpenConversation(conv.deviceId, forked.id)
            } catch (err: Throwable) {
                host.showToast(err.message ?: "分叉对话失败", "danger")
            }
        }
    }

    fun continueActiveSessionWithProvider(providerId: String, providerName: String) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        if (isContinuingWithProvider) return
        isContinuingWithProvider = true
        scope.launch {
            try {
                val res = host.tunnelPool.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = "continue_with_provider",
                    input = providerId,
                )
                val createdObj = (res as? JsonObject)?.get("created_session") as? JsonObject
                val createdSession = createdObj?.let {
                    runCatching { AAJson.decodeFromJsonElement(AapSession.serializer(), it) }.getOrNull()
                }
                val newSessionId = createdSession?.id?.takeIf { it.isNotBlank() }
                    ?: (createdObj?.get("id") as? JsonPrimitive)?.content
                if (!newSessionId.isNullOrBlank()) {
                    if (createdSession != null) {
                        val summary = SessionMerge.fromAapSession(conv.deviceId, createdSession)
                        host.onPrependMergedSession(summary, null)
                        host.onScheduleSlicePersist(conv.deviceId)
                    }
                    host.showToast("已使用 $providerName 创建续聊", "success")
                    host.onOpenConversation(conv.deviceId, newSessionId)
                }
            } catch (err: Throwable) {
                host.showToast(err.message ?: "创建续聊失败", "danger")
            } finally {
                isContinuingWithProvider = false
            }
        }
    }

    fun reloadActiveSession() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                host.tunnelPool.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = "reload",
                )
                host.showToast("已重载会话", "success")
            } catch (err: Throwable) {
                host.showToast(err.message ?: "重载会话失败", "danger")
            }
        }
    }

    fun exportLoadedMessagesJson() {
        val artifact = SessionExportBuilder.buildPrettyJson(host.activeSnapshotRaw, host.activeSession)
        if (artifact == null) {
            host.showToast("当前暂无可导出的消息", "warning")
            return
        }
        shareExportArtifact(artifact, mimeType = "application/json")
    }

    suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult {
        if (!host.isDebugDemoActive) host.onRecordFeatureUsed("export_context")
        return host.tunnelPool.exportSessionContext(
            deviceId = deviceId,
            sessionId = sessionId,
            maxTurns = maxTurns,
            filters = filters,
        )
    }

    fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String = "text/markdown") {
        scope.launch {
            try {
                val file = withContext(Dispatchers.IO) {
                    FileIntentLauncher.writePreviewFile(app, artifact.fileName, artifact.content.toByteArray(Charsets.UTF_8))
                }
                if (!FileIntentLauncher.shareFile(app, file, mimeType)) {
                    host.showToast("未找到可分享文件的应用", "warning")
                }
            } catch (err: Throwable) {
                host.showToast(err.message ?: "导出文件失败", "danger")
            }
        }
    }

    fun handoffContextToNewSession(artifact: SessionExportArtifact) {
        val conv = host.destination as? PrimaryDestination.Conversation
        pendingRecalledDraft = RecalledQueuedDraft(
            text = "以下是上一段对话的上下文摘要，请继续：\n\n${artifact.content}",
            attachmentParts = emptyList(),
        )
        host.onOpenNewConversation(
            deviceId = conv?.deviceId,
            agentId = host.activeSession?.agent?.id,
            cwd = host.activeSession?.cwd,
        )
    }

    fun uploadFilesToDrive(files: List<LocalDraftAttachment>, folder: String) {
        if (files.isEmpty()) return
        host.showToast("正在上传 ${files.size} 个文件…")
        scope.launch {
            var succeeded = 0
            var lastError: String? = null
            for (att in files) {
                val bytes = att.bytes ?: continue
                try {
                    host.attachmentTransfer.uploadToDriveFolder(
                        filename = att.filename,
                        mimeType = att.mimeType,
                        data = bytes,
                        folder = folder,
                    )
                    succeeded += 1
                } catch (err: Throwable) {
                    lastError = err.message
                }
            }
            if (succeeded > 0) {
                webPool.main.triggerAction("drive.refresh")
                host.showToast(
                    if (succeeded == files.size) "已上传 $succeeded 个文件" else "已上传 $succeeded/${files.size} 个文件",
                    "success",
                )
            } else {
                host.showToast(lastError ?: "上传失败", "danger")
            }
        }
    }

    fun interruptActiveTurn() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        // Record immediately before RPC returns so rapid `running -> idle|error` upserts stay silent.
        host.onMarkManuallyInterrupted(conv.deviceId, conv.sessionId)
        scope.launch {
            try {
                host.tunnelPool.interruptAapSession(conv.deviceId, conv.sessionId)
            } catch (err: Throwable) {
                host.showToast(err.message ?: "停止失败", "danger")
            }
        }
    }

    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) {
        if (host.isDebugDemoActive) {
            host.updateActiveInteractionsForDebug { list -> list.filterNot { it.id == interactionId } }
            host.showToast("已响应审批操作", "success")
            return
        }
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                host.tunnelPool.interactAapSession(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    interactionId = interactionId,
                    actionId = actionId,
                    input = input,
                )
            } catch (err: Throwable) {
                host.showToast(err.message ?: "操作失败", "danger")
            }
        }
    }

    fun updateSelection(selectionId: String, update: AapSelectionUpdate) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val currentSession = host.activeSession
        if (currentSession != null && currentSession.id != conv.sessionId) return
        if (host.isDebugDemoActive) {
            host.setActiveSession(
                currentSession?.copy(
                    selections = ComposerSelectionDiff.withSelectionUpdates(
                        currentSession.selections,
                        mapOf(selectionId to update),
                    ),
                ),
            )
            return
        }
        val previousSelections = currentSession?.selections
        val targetDeviceId = conv.deviceId
        val targetSessionId = conv.sessionId
        selectionUpdateSeq += 1L
        val seq = selectionUpdateSeq
        if (currentSession != null) {
            host.setActiveSession(
                currentSession.copy(
                    selections = ComposerSelectionDiff.withSelectionUpdates(
                        currentSession.selections,
                        mapOf(selectionId to update),
                    ),
                ),
            )
        }
        scope.launch {
            try {
                val updated = host.tunnelPool.withAapSessions(targetDeviceId) {
                    it.setSelections(targetSessionId, mapOf(selectionId to update))
                }
                val liveConv = host.destination as? PrimaryDestination.Conversation
                val liveSession = host.activeSession
                if (liveConv?.deviceId == targetDeviceId &&
                    liveConv.sessionId == targetSessionId &&
                    liveSession?.id == targetSessionId &&
                    selectionUpdateSeq == seq
                ) {
                    host.setActiveSession(liveSession.copy(selections = updated))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                val liveConv = host.destination as? PrimaryDestination.Conversation
                val liveSession = host.activeSession
                if (previousSelections != null &&
                    liveConv?.deviceId == targetDeviceId &&
                    liveConv.sessionId == targetSessionId &&
                    liveSession?.id == targetSessionId &&
                    selectionUpdateSeq == seq
                ) {
                    host.setActiveSession(liveSession.copy(selections = previousSelections))
                }
                host.showToast(err.message ?: "切换配置失败", "danger")
            }
        }
    }

    fun cancelQueued(queueId: String) {
        if (host.isDebugDemoActive) {
            host.updateActiveQueuedForDebug { list -> list.filterNot { it.id == queueId } }
            return
        }
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            runCatching {
                host.tunnelPool.withAapSessions(conv.deviceId) { it.cancelQueued(conv.sessionId, queueId) }
            }.onFailure { host.showToast(it.message ?: "取消排队失败", "danger") }
        }
    }

    fun promoteQueued(queueId: String, mode: String = "steer") {
        if (host.isDebugDemoActive) {
            host.updateActiveQueuedForDebug { list -> list.filterNot { it.id == queueId } }
            host.showToast("已立即插话发送", "success")
            return
        }
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            runCatching {
                host.tunnelPool.promoteQueuedAapMessage(conv.deviceId, conv.sessionId, queueId, mode)
            }.onFailure { host.showToast(it.message ?: "插话发送失败", "danger") }
        }
    }

    /** Recalls a queued message back into the Composer preserving BOTH text & attachments (`6a2e873cd`). */
    fun recallQueuedForEdit(queued: AapQueuedMessage) {
        val draft = QueuedMessageRecall.extractDraft(queued)
        pendingRecalledDraft = draft
        cancelQueued(queued.id)
    }

    // ── Remote Device FS / Agent Context & New Conversation Creation ──

    suspend fun searchDeviceFiles(deviceId: String, cwd: String, query: String): List<String> =
        searchDeviceFileEntries(deviceId, cwd, query, maxResults = 15L).map { it.path }

    suspend fun searchDeviceFileEntries(
        deviceId: String,
        cwd: String,
        query: String,
        maxResults: Long = 50L,
    ): List<FsEntry> =
        runCatching {
            host.tunnelPool.withDeviceClient(deviceId) { it.fsSearch(cwd = cwd, query = query, maxResults = maxResults) }.entries
        }.getOrDefault(emptyList())

    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> =
        host.tunnelPool.withAapAgents(deviceId) { it.getAgents() }

    suspend fun inspectContextForDevice(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        draftSelections: Map<String, AapSelectionUpdate>? = null,
    ): AapInspectContextResponse? = try {
        host.tunnelPool.withAapAgents(deviceId) {
            it.inspectContext(agent = agentId, cwd = cwd, draftSelections = draftSelections)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Throwable) {
        null
    }

    suspend fun listDeviceDirectory(deviceId: String, dirPath: String): FsListResponse =
        host.tunnelPool.withDeviceClient(deviceId) { it.fsList(dirPath = dirPath) }

    suspend fun createDeviceDirectory(
        deviceId: String,
        dirPath: String,
        recursive: Boolean = false,
    ): FsMkdirResponse =
        host.tunnelPool.withDeviceClient(deviceId, preDispatchOnly = true) { it.fsMkdir(dirPath = dirPath, recursive = recursive) }

    suspend fun readRemoteDeviceFileBytes(deviceId: String, path: String): ByteArray {
        val out = ByteArrayOutputStream()
        var offset = 0L
        for (chunkIdx in 0 until 64) {
            val chunk = host.tunnelPool.withDeviceClient(deviceId) {
                it.fsRead(filePath = path, maxBytes = 512L * 1024L, offsetBytes = offset)
            }
            val bytes = if (chunk.encoding == "base64") {
                Base64.decode(chunk.content, Base64.DEFAULT)
            } else {
                chunk.content.toByteArray(Charsets.UTF_8)
            }
            out.write(bytes)
            offset += chunk.bytesRead
            if (chunk.eof || chunk.bytesRead <= 0L) break
        }
        return out.toByteArray()
    }

    suspend fun createConversation(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        initialPrompt: String?,
        attachments: List<LocalDraftAttachment> = emptyList(),
        selections: Map<String, AapSelectionUpdate> = emptyMap(),
    ) {
        val parts = mutableListOf<AapContentPart>()
        initialPrompt?.trim()?.takeIf { it.isNotEmpty() }?.let { parts.add(AapContentPart.text(it)) }
        if (attachments.isNotEmpty()) {
            isUploadingAttachment = true
            try {
                for (att in attachments) {
                    if (att.workspacePath != null) {
                        parts.add(AapContentPart.attachment(att.workspacePath, att.mimeType, att.filename, att.sizeBytes))
                    } else if (att.bytes != null) {
                        if (host.isLanDevice(deviceId) && att.bytes.size > AttachmentTransferService.DEFAULT_INLINE_MAX_BYTES) {
                            throw IllegalStateException("内网连接暂支持不超过 10 MB 的单个附件，较大的文件请直接放到电脑工作目录中。")
                        }
                        val uploaded = host.attachmentTransfer.upload(
                            AttachmentUploadInput(att.filename, att.mimeType, att.bytes),
                            deviceId = deviceId,
                            cwd = cwd,
                            sourceDeviceName = host.resolveDeviceName(deviceId),
                        )
                        parts.add(uploaded.toAapContentPart())
                    }
                }
            } finally {
                isUploadingAttachment = false
            }
        }
        // Non-idempotent `sessions.create`: strictly `preDispatchOnly = true` with pinned IDs (`a46cf8752`)!
        val created = host.tunnelPool.createAapSession(
            deviceId = deviceId,
            agent = agentId,
            cwd = cwd?.trim()?.takeIf { c -> c.isNotEmpty() },
            selections = selections.takeIf { s -> s.isNotEmpty() },
            initialParts = parts.takeIf { p -> p.isNotEmpty() },
        )
        val summary = SessionMerge.fromAapSession(deviceId, created.session)
        val previewTitle = SessionTitles.titleFromMessage(initialPrompt)
        host.onPrependMergedSession(summary, previewTitle)
        host.onScheduleSlicePersist(deviceId)
        host.onCloseNewConversationSheet()
        host.onOpenConversation(deviceId, created.session.id)
    }
}
