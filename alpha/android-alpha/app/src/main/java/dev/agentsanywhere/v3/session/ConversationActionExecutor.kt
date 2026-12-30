package dev.agentsanywhere.v3.session

import dev.agentsanywhere.v3.i18n.l10n

import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapContentPart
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
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Executes active-conversation mutations (`send`, `interrupt`, `interact`, `updateSelection`,
 * queued message controls, `compact` / `fork` / `reload` / `continue_with_provider`).
 *
 * Scope ownership rules:
 * - [updateSelection] runs inside the active `conversationScope` so switching conversations
 *   immediately cancels any in-flight selection RPC and blocks stale write-back/rollback.
 * - User-initiated fire-and-forget mutations (`sendMessage`, `interruptActiveTurn`,
 *   `respondInteraction`, `forkActiveSession`, etc.) run on `accountScope` so navigating back to
 *   the sidebar does not abort a message mid-send, while signing out or switching accounts still
 *   cancels all in-flight RPCs cleanly.
 */
internal class ConversationActionExecutor(
    private val host: ConversationActionHost,
    private val runtime: ConversationRuntimeController,
) {
    fun sendMessage(
        text: String,
        attachments: List<LocalDraftAttachment> = emptyList(),
        delivery: String = "auto",
        restoreOnFailure: PendingRestoredDraft? = null,
    ) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        if (host.debugDemoActive) {
            host.extendSendFollowToBottomIfActive()
            host.showToast(l10n("演示模式下已模拟发送"), "success")
            return
        }
        host.clearManualInterrupt(conv.deviceId, conv.sessionId)
        val accountScope = host.accountScope()
        launchOn(accountScope) {
            host.isSendingMessage = true
            try {
                val parts = mutableListOf<AapContentPart>()
                if (trimmed.isNotEmpty()) parts += AapContentPart.text(trimmed)
                if (attachments.isNotEmpty()) {
                    host.isUploadingAttachment = true
                    for (att in attachments) {
                        val wp = att.workspacePath
                        if (!wp.isNullOrBlank()) {
                            parts += AapContentPart.fileRef(path = wp, label = att.filename)
                        } else if (att.bytes != null) {
                            if (host.isLanDevice(conv.deviceId) && att.bytes.size > AttachmentTransferService.DEFAULT_INLINE_MAX_BYTES) {
                                throw IllegalStateException(l10n("局域网连接暂支持不超过 10 MB 的单个附件，较大的文件请直接放到电脑工作目录中。"))
                            }
                            parts += host.uploadAttachment(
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
                        }
                    }
                    if (!accountScope.isDisposed) {
                        host.isUploadingAttachment = false
                    }
                }
                host.sendAapMessage(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    parts = parts,
                    delivery = delivery,
                )
                if (!accountScope.isDisposed) {
                    host.extendSendFollowToBottomIfActive()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (!accountScope.isDisposed) {
                    host.cancelSendFollowToBottom()
                    if (restoreOnFailure != null) {
                        host.pendingRestoredDraft = restoreOnFailure
                    }
                    host.showToast(err.message ?: l10n("发送失败"), "danger")
                }
            } finally {
                if (!accountScope.isDisposed) {
                    host.isUploadingAttachment = false
                    host.isSendingMessage = false
                }
            }
        }
    }

    fun executeSlashCommand(command: AapCommand, args: String? = null) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        host.clearManualInterrupt(conv.deviceId, conv.sessionId)
        launchOn(host.accountScope()) {
            try {
                host.runAapSessionCommand(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    commandId = command.id,
                    args = args,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("执行命令失败"), "danger")
            }
        }
    }

    fun compactActiveContext() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val compactAction = host.activeSession?.actions?.firstOrNull { it.id == "compact" } ?: return
        host.clearManualInterrupt(conv.deviceId, conv.sessionId)
        launchOn(host.accountScope()) {
            try {
                host.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = compactAction.id,
                )
                host.showToast(l10n("已开始压缩上下文"), "success")
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("压缩上下文失败"), "danger")
            }
        }
    }

    fun forkActiveSession() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val accountScope = host.accountScope()
        launchOn(accountScope) {
            try {
                val forked = host.forkAapSession(deviceId = conv.deviceId, sessionId = conv.sessionId)
                if (accountScope.isDisposed) return@launchOn
                host.prependSessionAndPersist(conv.deviceId, forked)
                host.showToast(l10n("已创建分叉对话"), "success")
                host.openConversation(conv.deviceId, forked.id)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("分叉对话失败"), "danger")
            }
        }
    }

    fun continueActiveSessionWithProvider(providerId: String, providerName: String) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        if (host.isContinuingWithProvider) return
        val accountScope = host.accountScope()
        if (accountScope.isDisposed) return
        host.isContinuingWithProvider = true
        launchOn(accountScope) {
            try {
                val res = host.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = "continue_with_provider",
                    input = providerId,
                )
                if (accountScope.isDisposed) return@launchOn
                val createdObj = (res as? JsonObject)?.get("created_session") as? JsonObject
                val createdSession = createdObj?.let {
                    runCatching {
                        AAJson.decodeFromJsonElement(AapSession.serializer(), it)
                    }.getOrNull()
                }
                val newSessionId = createdSession?.id?.takeIf { it.isNotBlank() }
                    ?: (createdObj?.get("id") as? JsonPrimitive)?.content
                if (!newSessionId.isNullOrBlank()) {
                    if (createdSession != null) {
                        host.prependSessionAndPersist(conv.deviceId, createdSession)
                    }
                    host.showToast(l10n("已使用 {0} 创建续聊", providerName), "success")
                    host.openConversation(conv.deviceId, newSessionId)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (!accountScope.isDisposed) {
                    host.showToast(err.message ?: l10n("创建续聊失败"), "danger")
                }
            } finally {
                if (!accountScope.isDisposed) {
                    host.isContinuingWithProvider = false
                }
            }
        }
    }

    fun reloadActiveSession() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        launchOn(host.accountScope()) {
            try {
                host.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = "reload",
                )
                host.showToast(l10n("已重载会话"), "success")
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("重载会话失败"), "danger")
            }
        }
    }

    fun interruptActiveTurn() {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        // Record immediately before RPC returns so rapid `running -> idle|error` upserts stay silent.
        host.markManualInterrupted(conv.deviceId, conv.sessionId)
        launchOn(host.accountScope()) {
            try {
                host.interruptAapSession(conv.deviceId, conv.sessionId)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("停止失败"), "danger")
            }
        }
    }

    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) {
        if (host.debugDemoActive) {
            host.activeInteractions = host.activeInteractions.filterNot { it.id == interactionId }
            host.showToast(l10n("已响应审批操作"), "success")
            return
        }
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        launchOn(host.accountScope()) {
            try {
                host.interactAapSession(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    interactionId = interactionId,
                    actionId = actionId,
                    input = input,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("操作失败"), "danger")
            }
        }
    }

    fun updateSelection(selectionId: String, update: AapSelectionUpdate) {
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        val currentSession = host.activeSession
        if (currentSession != null && currentSession.id != conv.sessionId) return
        if (host.debugDemoActive) {
            host.activeSession = currentSession?.copy(
                selections = ComposerSelectionDiff.withSelectionUpdates(
                    currentSession.selections,
                    mapOf(selectionId to update),
                ),
            )
            return
        }
        val previousSelections = currentSession?.selections
        val targetDeviceId = conv.deviceId
        val targetSessionId = conv.sessionId
        val seq = runtime.nextSelectionSeq()
        if (currentSession != null) {
            host.activeSession = currentSession.copy(
                selections = ComposerSelectionDiff.withSelectionUpdates(
                    currentSession.selections,
                    mapOf(selectionId to update),
                ),
            )
        }
        val targetScope = runtime.currentConversationScope()?.takeIf { it.isLive } ?: host.accountScope()
        launchOn(targetScope) {
            try {
                val updated = host.setSelections(targetDeviceId, targetSessionId, mapOf(selectionId to update))
                if (targetScope.isDisposed) return@launchOn
                val liveConv = host.destination as? PrimaryDestination.Conversation
                if (liveConv?.deviceId == targetDeviceId &&
                    liveConv.sessionId == targetSessionId &&
                    host.activeSession?.id == targetSessionId &&
                    runtime.currentSelectionSeq() == seq
                ) {
                    host.activeSession = host.activeSession?.copy(selections = updated)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (targetScope.isDisposed) return@launchOn
                val liveConv = host.destination as? PrimaryDestination.Conversation
                if (previousSelections != null &&
                    liveConv?.deviceId == targetDeviceId &&
                    liveConv.sessionId == targetSessionId &&
                    host.activeSession?.id == targetSessionId &&
                    runtime.currentSelectionSeq() == seq
                ) {
                    host.activeSession = host.activeSession?.copy(selections = previousSelections)
                }
                host.showToast(err.message ?: l10n("切换配置失败"), "danger")
            }
        }
    }

    fun cancelQueued(queueId: String) {
        if (host.debugDemoActive) {
            host.activeQueued = host.activeQueued.filterNot { it.id == queueId }
            return
        }
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        launchOn(host.accountScope()) {
            try {
                host.cancelQueued(conv.deviceId, conv.sessionId, queueId)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("取消排队失败"), "danger")
            }
        }
    }

    fun promoteQueued(queueId: String, mode: String = "steer") {
        if (host.debugDemoActive) {
            host.activeQueued = host.activeQueued.filterNot { it.id == queueId }
            host.showToast(l10n("已立即插话发送"), "success")
            return
        }
        val conv = host.destination as? PrimaryDestination.Conversation ?: return
        launchOn(host.accountScope()) {
            try {
                host.promoteQueued(conv.deviceId, conv.sessionId, queueId, mode)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("插话发送失败"), "danger")
            }
        }
    }

    /** Recalls a queued message back into the Composer preserving BOTH text & attachments (`6a2e873cd`). */
    fun recallQueuedForEdit(queued: AapQueuedMessage) {
        val draft = QueuedMessageRecall.extractDraft(queued)
        host.pendingRecalledDraft = draft
        cancelQueued(queued.id)
    }

    fun exportLoadedMessagesJson() {
        val artifact = SessionExportBuilder.buildPrettyJson(host.activeSnapshotRaw, host.activeSession)
        if (artifact == null) {
            host.showToast(l10n("当前暂无可导出的消息"), "warning")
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
        host.recordFeatureUsed("export_context")
        return host.exportSessionContext(
            deviceId = deviceId,
            sessionId = sessionId,
            maxTurns = maxTurns,
            filters = filters,
        )
    }

    fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String = "text/markdown") {
        launchOn(host.appScope()) {
            try {
                if (!host.shareExportArtifact(artifact, mimeType)) {
                    host.showToast(l10n("未找到可分享文件的应用"), "warning")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.showToast(err.message ?: l10n("导出文件失败"), "danger")
            }
        }
    }

    fun handoffContextToNewSession(artifact: SessionExportArtifact) {
        val conv = host.destination as? PrimaryDestination.Conversation
        host.pendingRecalledDraft = RecalledQueuedDraft(
            text = l10n("以下是上一段对话的上下文摘要，请继续：\n\n{0}", artifact.content),
            attachmentParts = emptyList(),
        )
        host.openNewConversation(
            deviceId = conv?.deviceId,
            agentId = host.activeSession?.agent?.id,
            cwd = host.activeSession?.cwd,
        )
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
            host.isUploadingAttachment = true
            try {
                for (att in attachments) {
                    if (att.workspacePath != null) {
                        parts.add(AapContentPart.attachment(att.workspacePath, att.mimeType, att.filename, att.sizeBytes))
                    } else if (att.bytes != null) {
                        if (host.isLanDevice(deviceId) && att.bytes.size > AttachmentTransferService.DEFAULT_INLINE_MAX_BYTES) {
                            throw IllegalStateException(l10n("内网连接暂支持不超过 10 MB 的单个附件，较大的文件请直接放到电脑工作目录中。"))
                        }
                        parts.add(
                            host.uploadAttachment(
                                input = AttachmentUploadInput(att.filename, att.mimeType, att.bytes),
                                deviceId = deviceId,
                                sessionId = null,
                                cwd = cwd,
                                sourceDeviceName = host.resolveDeviceName(deviceId),
                            ),
                        )
                    }
                }
            } finally {
                host.isUploadingAttachment = false
            }
        }
        // Non-idempotent `sessions.create`: strictly `preDispatchOnly = true` with pinned IDs (`a46cf8752`)!
        val createdSession = host.createAapSession(
            deviceId = deviceId,
            agent = agentId,
            cwd = cwd?.trim()?.takeIf { c -> c.isNotEmpty() },
            selections = selections.takeIf { s -> s.isNotEmpty() },
            initialParts = parts.takeIf { p -> p.isNotEmpty() },
        )
        val previewTitle = SessionTitles.titleFromMessage(initialPrompt)
        host.prependSessionAndPersist(deviceId, createdSession, previewTitle = previewTitle)
        host.newConversationOpen = false
        host.openConversation(deviceId, createdSession.id)
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }
}
