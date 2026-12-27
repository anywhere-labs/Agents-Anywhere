"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useState } from "react"
import { groupHref, useGroups } from "@/components/groups/group-host"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import type { RoomInvitePreviewResponse } from "@/lib/generated/chat"
import { groupError } from "@/lib/groups/membership"

function Invite({ token }: { token: string }) {
  const { t } = useI18n()
  const client = useGroups()?.client
  const router = useRouter()
  const [invite, setInvite] = useState<RoomInvitePreviewResponse>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!client || !token) return
    let stale = false
    void client.call("preview_invite", { token }).then(
      (result) => {
        if (stale) return
        if (result.already_member) router.replace(groupHref(result.room_id))
        else setInvite(result)
      },
      (err) => {
        if (!stale) setError(t(groupError(err)))
      }
    )
    return () => {
      stale = true
    }
  }, [client, token, router, t])
  async function accept() {
    if (!client || busy || invite?.eligibility?.allowed === false) return
    setBusy(true)
    try {
      const result = await client.call("accept_invite", { token })
      router.replace(groupHref(result.room.id))
    } catch (err) {
      setError(t(groupError(err)))
      setBusy(false)
    }
  }
  const reason = !token
    ? t("group.badLink")
    : !client
      ? t("group.cloud")
      : invite?.eligibility?.allowed === false
        ? t("group.pin")
        : error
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
      {reason ? <p role="alert">{reason}</p> : !invite && t("group.loading")}
      <div className="flex justify-center gap-2">
        <Button variant="ghost" onClick={() => router.replace("/")}>
          {t("group.cancel")}
        </Button>
        {invite && (
          <Button disabled={busy || !client || invite.eligibility?.allowed === false} onClick={accept}>
            {t("group.join")}
          </Button>
        )}
      </div>
    </main>
  )
}
function LinkTarget() {
  const token = useSearchParams().get("token") ?? ""
  return <Invite key={token} token={token} />
}
export default function AcceptPage() {
  return (
    <Suspense>
      <LinkTarget />
    </Suspense>
  )
}
