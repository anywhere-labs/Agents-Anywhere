/**
 * Resolves the navigable URL for a port preview.
 *
 * - `public` previews open directly at `preview.url`.
 * - `private` previews exchange a single-use 60s auth code via `POST /previews/{id}/auth-code`
 *   so the preview gateway (`/__aa/auth?code=...`) sets the host-only `__Host-aa_preview` cookie
 *   and redirects seamlessly to `nextPath`, avoiding a 401 gate in both external tabs and iframes.
 */

import { createPreviewAuthCode, type PreviewAuthCodeResponse } from "@/lib/api/control-http"
import { createHostPreviewsClient } from "@/lib/api/host-http-client"
import type { HostHttpService } from "@/lib/kernel"
import type { PreviewInfo } from "@/lib/mesh/device-tunnel"

export interface ResolvePreviewOpenUrlOptions {
  preview: Pick<PreviewInfo, "preview_id" | "url" | "visibility">
  /** Preferred host-agnostic HTTP capability service (avoids raw serverUrl/Bearer tokens). */
  hostHttp?: HostHttpService | null
  serverUrl?: string | null
  getFreshAccessToken?: () => Promise<string>
  nextPath?: string
  issueAuthCode?: (
    serverUrl: string,
    token: string,
    previewId: string,
    nextPath: string
  ) => Promise<PreviewAuthCodeResponse>
}

export async function resolvePreviewOpenUrl({
  preview,
  hostHttp,
  serverUrl,
  getFreshAccessToken,
  nextPath = "/",
  issueAuthCode,
}: ResolvePreviewOpenUrlOptions): Promise<string> {
  if (preview.visibility !== "private") {
    return preview.url
  }
  if (hostHttp && !issueAuthCode) {
    const auth = await createHostPreviewsClient(hostHttp).createPreviewAuthCode(
      preview.preview_id,
      nextPath,
    )
    return auth.redirect_url || preview.url
  }
  if (!serverUrl || !getFreshAccessToken) {
    return preview.url
  }
  const token = await getFreshAccessToken()
  const auth = await (issueAuthCode ?? createPreviewAuthCode)(
    serverUrl,
    token,
    preview.preview_id,
    nextPath,
  )
  return auth.redirect_url || preview.url
}
