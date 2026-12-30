package dev.agentsanywhere.v3.core.update

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.HttpRequest
import dev.agentsanywhere.v3.core.services.HttpService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import java.net.URI

sealed class AppUpdateException(message: String, cause: Throwable? = null) : Exception(message, cause) {
    class Network(message: String, cause: Throwable? = null) : AppUpdateException(message, cause)
    class ChecksumMissing(message: String) : AppUpdateException(message)
    class ChecksumMismatch(val expected: String, val actual: String) :
        AppUpdateException(l10n("安装包完整性校验失败，请重新下载。"))
    class InvalidUrl(message: String) : AppUpdateException(message)
}

data class ResolvedUpdateCandidate(
    val entry: ReleaseFeedEntry,
    val apkAssetName: String,
    val apkUrl: String?,
    val expectedSha256: String?,
)

sealed interface UpdateCheckResult {
    data object UpToDate : UpdateCheckResult
    data class UpdateAvailable(val candidate: ResolvedUpdateCandidate) : UpdateCheckResult

    /**
     * A newer release exists in the Atom feed, but no verified direct-install Android APK entry
     * was found in `SHA256SUMS.txt` yet. Never offer an unverified direct download; UI should
     * honestly inform the user and link to GitHub Releases.
     */
    data class PackageUnavailable(val candidate: ResolvedUpdateCandidate) : UpdateCheckResult
}

/**
 * Pure JVM update feed fetcher and release/checksum resolver built strictly on Layer 2
 * [HttpService] (zero `OkHttpClient` and zero filesystem I/O inside `:core/update`).
 *
 * Streaming APK download and SHA-256 file verification live behind [ApkPackageDownloader]
 * (`:app/platform/AndroidApkDownloader`).
 */
class AppUpdateClient(
    private val httpService: HttpService,
    private val ownerScope: Scope? = null,
    private val atomUrl: String = GitHubReleaseFeed.DEFAULT_ATOM_URL,
    private val downloadBaseUrl: String = GitHubReleaseFeed.DEFAULT_DOWNLOAD_BASE_URL,
    private val releasesWebUrl: String = GitHubReleaseFeed.DEFAULT_RELEASES_WEB_URL,
    private val allowInsecureLocalhost: Boolean = false,
    private val alphaOnly: Boolean = dev.agentsanywhere.v3.core.AppChannelConfig.current.isAlpha,
) {
    suspend fun checkForUpdate(
        currentVersion: String,
        allowPrerelease: Boolean,
        requireDirectApkAsset: Boolean,
    ): UpdateCheckResult = withContext(Dispatchers.Default) {
        val xml = fetchText(atomUrl)
        val entries = GitHubReleaseFeed.parseReleasesAtom(xml, releasesWebUrl = releasesWebUrl)
        val candidates = GitHubReleaseFeed.rankCandidateUpdates(
            entries = entries,
            currentVersion = currentVersion,
            allowPrerelease = allowPrerelease,
            alphaOnly = alphaOnly,
        )
        if (candidates.isEmpty()) return@withContext UpdateCheckResult.UpToDate

        if (!requireDirectApkAsset) {
            val best = candidates.first()
            return@withContext UpdateCheckResult.UpdateAvailable(
                ResolvedUpdateCandidate(
                    entry = best,
                    apkAssetName = GitHubReleaseFeed.apkAssetName(best.version, alphaChannel = alphaOnly),
                    apkUrl = null,
                    expectedSha256 = null,
                ),
            )
        }

        // For direct APK installs, verify that `SHA256SUMS.txt` exists and lists the Android APK
        // so we never advertise a release whose Android build is missing or still uploading.
        var lastChecksumError: Throwable? = null
        for (entry in candidates.take(MAX_RELEASE_CANDIDATES_TO_PROBE)) {
            val assetName = GitHubReleaseFeed.apkAssetName(entry.version, alphaChannel = alphaOnly)
            val sumsUrl = GitHubReleaseFeed.sha256SumsUrl(entry.tag, downloadBaseUrl = downloadBaseUrl)
            val sumsText = try {
                fetchTextOrNullOn404(sumsUrl)
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                lastChecksumError = err
                continue
            }
            if (sumsText == null) continue
            val sums = GitHubReleaseFeed.parseSha256Sums(sumsText)
            val expectedHash = sums[assetName]
            if (expectedHash != null) {
                return@withContext UpdateCheckResult.UpdateAvailable(
                    ResolvedUpdateCandidate(
                        entry = entry,
                        apkAssetName = assetName,
                        apkUrl = GitHubReleaseFeed.apkDownloadUrl(
                            entry.tag,
                            entry.version,
                            downloadBaseUrl = downloadBaseUrl,
                            alphaChannel = alphaOnly,
                        ),
                        expectedSha256 = expectedHash,
                    ),
                )
            }
        }
        if (lastChecksumError != null) {
            throw lastChecksumError
        }
        val best = candidates.first()
        UpdateCheckResult.PackageUnavailable(
            ResolvedUpdateCandidate(
                entry = best,
                apkAssetName = GitHubReleaseFeed.apkAssetName(best.version, alphaChannel = alphaOnly),
                apkUrl = null,
                expectedSha256 = null,
            ),
        )
    }

    private suspend fun fetchText(url: String): String {
        validateUpdateUrl(url, allowInsecureLocalhost = allowInsecureLocalhost)
        return try {
            val resp = httpService.request(
                HttpRequest(
                    method = "GET",
                    url = url,
                    headers = mapOf(
                        "Accept" to "application/atom+xml, text/plain, */*",
                        "User-Agent" to USER_AGENT,
                    ),
                    followRedirects = true,
                ),
                scope = ownerScope,
            )
            if (!resp.isSuccessful) {
                throw AppUpdateException.Network(l10n("检查更新失败（HTTP {0}）", resp.status))
            }
            resp.bodyString()
        } catch (err: CancellationException) {
            throw err
        } catch (err: AppUpdateException) {
            throw err
        } catch (err: Throwable) {
            if (ownerScope?.isDisposed == true || !kotlin.coroutines.coroutineContext.isActive || kotlin.coroutines.coroutineContext[Job]?.isCancelled == true) {
                throw CancellationException("Update check cancelled", err)
            }
            throw AppUpdateException.Network(err.message ?: l10n("无法连接到更新服务"), err)
        }
    }

    private suspend fun fetchTextOrNullOn404(url: String): String? {
        validateUpdateUrl(url, allowInsecureLocalhost = allowInsecureLocalhost)
        return try {
            val resp = httpService.request(
                HttpRequest(
                    method = "GET",
                    url = url,
                    headers = mapOf(
                        "Accept" to "text/plain, */*",
                        "User-Agent" to USER_AGENT,
                    ),
                    followRedirects = true,
                ),
                scope = ownerScope,
            )
            if (resp.status == 404) return null
            if (!resp.isSuccessful) {
                throw AppUpdateException.Network(l10n("获取校验信息失败（HTTP {0}）", resp.status))
            }
            resp.bodyString()
        } catch (err: CancellationException) {
            throw err
        } catch (err: AppUpdateException) {
            throw err
        } catch (err: Throwable) {
            if (ownerScope?.isDisposed == true || !kotlin.coroutines.coroutineContext.isActive || kotlin.coroutines.coroutineContext[Job]?.isCancelled == true) {
                throw CancellationException("Checksum fetch cancelled", err)
            }
            throw AppUpdateException.Network(err.message ?: l10n("无法获取安装包校验信息"), err)
        }
    }

    companion object {
        const val USER_AGENT = "AgentsAnywhere-Android/3"
        private const val MAX_RELEASE_CANDIDATES_TO_PROBE = 5

        fun validateUpdateUrl(raw: String, allowInsecureLocalhost: Boolean = false) {
            val uri = runCatching { URI(raw) }.getOrNull()
                ?: throw AppUpdateException.InvalidUrl(l10n("更新地址无效"))
            val scheme = uri.scheme?.lowercase()
            val host = uri.host?.lowercase().orEmpty()
            val isLocal = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
            if (scheme == "https") return
            if (scheme == "http" && allowInsecureLocalhost && isLocal) return
            throw AppUpdateException.InvalidUrl(l10n("仅允许通过 HTTPS 获取更新"))
        }

        fun validateExpectedSha256(raw: String): String {
            val normalized = raw.trim().lowercase()
            if (normalized.length != 64 || !normalized.all { it in '0'..'9' || it in 'a'..'f' }) {
                throw AppUpdateException.ChecksumMissing(l10n("缺少有效的 SHA-256 校验值。"))
            }
            return normalized
        }
    }
}
