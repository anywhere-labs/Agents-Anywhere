"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useState } from "react"
import { groupHref, useGroups } from "@/components/groups/group-host"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import type { RoomInvitePreviewResponse } from "@/lib/generated/chat"
import type { ChatPlaneClient } from "@/lib/groups/client"
import { clearGroupInvite, groupInviteReturnPath, readGroupInvite, type GroupInvite } from "@/lib/groups/invite"
import { groupError } from "@/lib/groups/membership"
import { buildSignInHref } from "@/lib/oauth/consent"

type Preview = {
  client?: ChatPlaneClient
  invite?: RoomInvitePreviewResponse
  error?: ReturnType<typeof groupError>
  busy?: boolean
  signal?: AbortSignal
}

function Invite({ target }: { target?: GroupInvite }) {
  const { t } = useI18n()
  const client = useGroups()?.client
  const router = useRouter()
  const [preview, setPreview] = useState<Preview>({ client })
  // Reset before paint so a pending request never shows another account’s room or error.
  if (preview.client !== client) setPreview({ client })
  const { invite, error, busy, signal } = preview
  useEffect(() => {
    if (!client || !target) return
    const controller = new AbortController()
    void client.call("preview_invite", { token: target.token }).then(
      (result) => {
        if (controller.signal.aborted) return
        if (result.already_member) {
          clearGroupInvite(target.id)
          router.replace(groupHref(result.room_id))
        } else setPreview({ client, invite: result, signal: controller.signal })
      },
      (err) => {
        if (!controller.signal.aborted) setPreview({ client, error: groupError(err) })
      }
    )
    return () => controller.abort()
  }, [client, target, router])
  const reason = !target
    ? "group.badLink"
    : !client
      ? "group.cloud"
      : invite?.eligibility?.allowed === false
        ? groupError(Error(invite.eligibility.reason ?? "sync_pin_enabled"))
        : error
  const mismatch = reason === "group.wrongEmail"
  async function accept() {
    if (!client || !target || !invite || busy || mismatch || invite.eligibility?.allowed === false) return
    setPreview({ client, invite, signal, busy: true })
    try {
      const result = await client.call("accept_invite", { token: target.token })
      if (signal?.aborted) return
      clearGroupInvite(target.id)
      router.replace(groupHref(result.room.id))
    } catch (err) {
      if (!signal?.aborted) setPreview({ client, invite, signal, error: groupError(err) })
    }
  }
  return (
    <main className="m-auto flex max-w-sm flex-col gap-4 p-6 text-center">
      {invite && (
        <>
          <p className="text-sm text-muted-foreground">
            {t("group.inviteWho", { name: invite.owner_display_name })}
          </p>
          <h1 className="text-xl font-medium">{invite.room_title}</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">{t("group.invitePreview")}</p>
        </>
      )}
      {reason ? <p role="alert">{t(reason)}</p> : !invite && t("group.loading")}
      <div className="flex justify-center gap-2">
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            if (target) clearGroupInvite(target.id)
            router.replace("/")
          }}
        >
          {t("group.cancel")}
        </Button>
        {mismatch ? (
          <Button
            onClick={() => router.push(buildSignInHref(groupInviteReturnPath(target), { addAccount: true }))}
          >
            {t("shell.switchAccount")}
          </Button>
        ) : (
          invite && (
            <Button disabled={busy || !client || invite.eligibility?.allowed === false} onClick={accept}>
              {t("group.join")}
            </Button>
          )
        )}
      </div>
    </main>
  )
}

function LinkTarget() {
  const params = useSearchParams()
  const [target, setTarget] = useState<GroupInvite | null>()
  useEffect(() => {
    const next = readGroupInvite()
    queueMicrotask(() => setTarget(next ?? null))
  }, [params])
  return target === undefined ? null : <Invite key={target?.id} target={target ?? undefined} />
}

export default function AcceptPage() {
  return (
    <Suspense>
      <LinkTarget />
    </Suspense>
  )
}
