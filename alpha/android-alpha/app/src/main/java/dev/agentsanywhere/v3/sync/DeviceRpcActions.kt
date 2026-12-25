package dev.agentsanywhere.v3.sync

import android.util.Base64
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapInspectContextResponse
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.FsListResponse
import dev.agentsanywhere.v3.core.generated.FsMkdirResponse
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import kotlinx.coroutines.CancellationException
import java.io.ByteArrayOutputStream

/**
 * Stateless per-device filesystem, agent-context inspection, and Drive folder upload RPC helpers
 * delegated from [AppState].
 */
internal class DeviceRpcActions(
    private val state: AppState,
) {
    fun uploadFilesToDrive(files: List<LocalDraftAttachment>, folder: String) {
        if (files.isEmpty()) return
        val boundAccount = state.accountScope
        if (boundAccount.isDisposed) return
        state.showToast("正在上传 ${files.size} 个文件…")
        try {
            boundAccount.launch {
                var succeeded = 0
                var lastError: String? = null
                for (att in files) {
                    if (boundAccount.isDisposed) return@launch
                    val bytes = att.bytes ?: continue
                    try {
                        state.attachmentTransfer.uploadToDriveFolder(
                            filename = att.filename,
                            mimeType = att.mimeType,
                            data = bytes,
                            folder = folder,
                        )
                        succeeded += 1
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: Throwable) {
                        lastError = err.message
                    }
                }
                if (boundAccount.isDisposed) return@launch
                if (succeeded > 0) {
                    state.webPool.main.triggerAction("drive.refresh")
                    state.showToast(
                        if (succeeded == files.size) "已上传 $succeeded 个文件" else "已上传 $succeeded/${files.size} 个文件",
                        "success",
                    )
                } else {
                    state.showToast(lastError ?: "上传失败", "danger")
                }
            }
        } catch (_: ScopeDisposedException) {
            // Account scope disposed concurrently; ignore safely.
        }
    }

    suspend fun searchDeviceFiles(deviceId: String, cwd: String, query: String): List<String> =
        searchDeviceFileEntries(deviceId, cwd, query, maxResults = 15L).map { it.path }

    suspend fun searchDeviceFileEntries(
        deviceId: String,
        cwd: String,
        query: String,
        maxResults: Long = 50L,
    ): List<FsEntry> =
        runCatching {
            state.tunnelPool.withDeviceClient(deviceId) { it.fsSearch(cwd = cwd, query = query, maxResults = maxResults) }.entries
        }.getOrDefault(emptyList())

    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> =
        state.tunnelPool.withAapAgents(deviceId) { it.getAgents() }

    suspend fun inspectContextForDevice(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        draftSelections: Map<String, AapSelectionUpdate>? = null,
    ): AapInspectContextResponse? = try {
        state.tunnelPool.withAapAgents(deviceId) {
            it.inspectContext(agent = agentId, cwd = cwd, draftSelections = draftSelections)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Throwable) {
        null
    }

    suspend fun listDeviceDirectory(deviceId: String, dirPath: String): FsListResponse =
        state.tunnelPool.withDeviceClient(deviceId) { it.fsList(dirPath = dirPath) }

    suspend fun createDeviceDirectory(
        deviceId: String,
        dirPath: String,
        recursive: Boolean = false,
    ): FsMkdirResponse =
        state.tunnelPool.withDeviceClient(deviceId, preDispatchOnly = true) {
            it.fsMkdir(dirPath = dirPath, recursive = recursive)
        }

    suspend fun readRemoteDeviceFileBytes(deviceId: String, path: String): ByteArray {
        val out = ByteArrayOutputStream()
        var offset = 0L
        for (chunkIdx in 0 until 64) {
            val chunk = state.tunnelPool.withDeviceClient(deviceId) {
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
}
