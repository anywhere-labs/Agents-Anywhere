"use client"

/**
 * Multi-human Group Invite acceptance page (`/groups/accept`).
 *
 * Aligned 1:1 with `/share/accept`:
 * - Uses `SignInShell`, inline account switcher, direct OIDC login redirect, and `ResultCard`.
 * - Reads invite token from `?token=...` or `#token=...`.
 * - After authentication, previews the group via pure MeshCall RPC `ChatPlaneClient.previewInvite(token)`
 *   showing room title, owner, member count, permission boundaries, and explicit cloud non-encryption /
 *   Sync PIN disclosure.
 * - Accepts via `ChatPlaneClient.acceptInvite(token)` and navigates directly to `/groups/<roomId>`.
 */

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleAlertIcon,
  CloudIcon,
  ShieldCheckIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react"

import { UserAvatar } from "@/components/console/user-avatar"
import { formatChatError, groupHref } from "@/components/groups/group-status-helpers"
import { useI18n } from "@/components/i18n-provider"
import { AuthHeaderActions, ResultCard, SignInShell } from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner, Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { tryDirectOidcRedirect } from "@/lib/auth/oidc"
import { useChatRooms } from "@/lib/chat/chat-context"
import { extractChatErrorCode } from "@/lib/chat/chat-client"
import { ERR_INVITE_INVALID, type RoomInvitePreviewResponse } from "@/lib/chat/chat-types"
import { buildSignInHref } from "@/lib/oauth/consent"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

type GroupAcceptView =
  | { kind: "checking" }
  | { kind: "confirm"; token: string; preview: RoomInvitePreviewResponse }
  | { kind: "already"; roomId: string; roomTitle: string }
  | { kind: "invalid"; message: string; allowAccountSwitch?: boolean }

function readTokenFromHash(): string {
  if (typeof window === "undefined") return ""
  const rawHash = window.location.hash.replace(/^#/, "")
  if (!rawHash) return ""
  const params = new URLSearchParams(rawHash)
  return (params.get("token") ?? "").trim()
}

function subscribeToHashChange(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined
  window.addEventListener("hashchange", onStoreChange)
  return () => window.removeEventListener("hashchange", onStoreChange)
}

function GroupAcceptPageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { ready, accounts, activeAccount, switchAccount } = useWorkbench()
  const { client, refreshRooms } = useChatRooms()

  const queryToken = (searchParams.get("token") ?? "").trim()
  const hashTokenSnapshot = useSyncExternalStore(
    subscribeToHashChange,
    readTokenFromHash,
    () => null
  )
  const hashChecked = hashTokenSnapshot !== null
  const urlToken = queryToken || hashTokenSnapshot || ""
  const [retainedToken, setRetainedToken] = useState<string>(() => queryToken)
  const inviteToken = urlToken || retainedToken
  const returnTo = inviteToken
    ? `/groups/accept?token=${encodeURIComponent(inviteToken)}`
    : "/groups/accept"

  const [fetchedView, setFetchedView] = useState<GroupAcceptView>({ kind: "checking" })
  const [accepting, setAccepting] = useState(false)
  const requestSeqRef = useRef(0)

  // Redirect unauthenticated web visitors to OIDC IdP or `/sign-in`, preserving the invite token.
  useEffect(() => {
    if (!ready || !hashChecked || activeAccount) return
    let alive = true
    void tryDirectOidcRedirect(returnTo).then((redirected) => {
      if (alive && !redirected) {
        router.replace(buildSignInHref(returnTo))
      }
    })
    return () => {
      alive = false
    }
  }, [activeAccount, hashChecked, ready, returnTo, router])

  // Once signed in and token is present in URL query/hash, capture it into component state and
  // scrub the one-time token from the browser address bar and history.
  useEffect(() => {
    if (!ready || !hashChecked || !activeAccount || !urlToken) return
    let alive = true
    queueMicrotask(() => {
      if (!alive) return
      setRetainedToken(urlToken)
      if (typeof window !== "undefined") {
        const hasUrlToken =
          new URLSearchParams(window.location.search).has("token") ||
          new URLSearchParams(window.location.hash.replace(/^#/, "")).has("token")
        if (hasUrlToken) {
          window.history.replaceState(null, "", "/groups/accept")
        }
      }
    })
    return () => {
      alive = false
    }
  }, [activeAccount, hashChecked, ready, urlToken])

  const loadPreview = useCallback(
    async (token: string) => {
      if (!client) return
      const seq = ++requestSeqRef.current
      setFetchedView({ kind: "checking" })
      try {
        const preview = await client.previewInvite(token)
        if (seq !== requestSeqRef.current) return
        if (preview.already_member) {
          await refreshRooms().catch(() => undefined)
          if (seq !== requestSeqRef.current) return
          setFetchedView({
            kind: "already",
            roomId: preview.room_id,
            roomTitle: preview.room_title,
          })
          return
        }
        setFetchedView({ kind: "confirm", token, preview })
      } catch (err) {
        if (seq !== requestSeqRef.current) return
        const code = extractChatErrorCode(err)
        setFetchedView({
          kind: "invalid",
          message: formatChatError(err, t),
          allowAccountSwitch: code === ERR_INVITE_INVALID,
        })
      }
    },
    [client, refreshRooms, t]
  )

  useEffect(() => {
    if (!ready || !hashChecked || !activeAccount || !inviteToken || !client) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadPreview(inviteToken)
    })
    return () => {
      alive = false
      requestSeqRef.current += 1
    }
    // Re-preview automatically on account switch or client readiness.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, hashChecked, activeAccount?.accountId, client, inviteToken])

  const view: GroupAcceptView =
    ready && hashChecked && activeAccount && !inviteToken
      ? { kind: "invalid", message: t("groups.acceptMissingToken") }
      : fetchedView

  const handleAccept = async (token: string) => {
    if (!client || accepting) return
    setAccepting(true)
    try {
      const detail = await client.acceptInvite(token)
      await refreshRooms().catch(() => undefined)
      router.replace(groupHref(detail.room.id))
    } catch (err) {
      const code = extractChatErrorCode(err)
      setFetchedView({
        kind: "invalid",
        message: formatChatError(err, t),
        allowAccountSwitch: code === ERR_INVITE_INVALID,
      })
    } finally {
      setAccepting(false)
    }
  }

  if (!ready || !hashChecked || !activeAccount) {
    return <FullPageSpinner label={t("common.loading")} />
  }

  const switchAccountHref = buildSignInHref(returnTo, { addAccount: true })

  const renderAccountCard = (disabled: boolean) => (
    <div className="flex w-full items-center gap-3 rounded-card bg-card p-4 text-left text-sm">
      <UserAvatar user={activeAccount.user} className="size-9 text-sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-foreground">
          {activeAccount.user.display_name || activeAccount.user.email}
        </p>
        {activeAccount.user.email && (
          <p className="truncate text-xs text-muted-foreground">{activeAccount.user.email}</p>
        )}
      </div>
      {accounts.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button type="button" variant="ghost" size="sm" disabled={disabled} />}
          >
            {t("sharing.acceptSwitchAccount")}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            {accounts.map((acct) => (
              <DropdownMenuItem
                key={acct.accountId}
                onClick={() => void switchAccount(acct.accountId)}
              >
                <UserAvatar user={acct.user} className="size-6 text-xs" />
                <div className="min-w-0 flex-1 leading-tight">
                  <div className="truncate text-sm">
                    {acct.user.display_name || acct.user.email}
                  </div>
                  {acct.user.email && (
                    <div className="truncate text-xs text-muted-foreground">{acct.user.email}</div>
                  )}
                </div>
                <CheckIcon
                  className={cn(
                    "size-4 shrink-0",
                    acct.accountId === activeAccount.accountId ? "opacity-100" : "opacity-0"
                  )}
                />
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem render={<Link href={switchAccountHref} />}>
              <UserPlusIcon className="size-4" />
              {t("claim.useAnotherAccount")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          nativeButton={false}
          render={<Link href={switchAccountHref} />}
        >
          {t("sharing.acceptSwitchAccount")}
        </Button>
      )}
    </div>
  )

  return (
    <SignInShell homeHref="/" headerEnd={<AuthHeaderActions />}>
      {view.kind === "checking" && <FullPageSpinner label={t("common.loading")} />}

      {view.kind === "confirm" && (
        <div className="flex w-full max-w-md flex-col items-center text-center">
          <div className="mb-4 flex size-12 items-center justify-center rounded-full bg-card">
            <UsersIcon className="size-6 text-foreground" aria-hidden="true" />
          </div>

          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {t("groups.acceptTitle", { title: view.preview.room_title })}
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {t("groups.acceptOwnerMeta", {
              owner: view.preview.owner_display_name,
              count: view.preview.participant_count,
            })}
          </p>

          <div className="mt-6 w-full">{renderAccountCard(accepting)}</div>

          <div className="mt-3 w-full rounded-card bg-card p-5 text-left text-sm">
            <p className="flex items-center gap-2 font-medium text-foreground">
              <ShieldCheckIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{t("groups.acceptPermissionsTitle")}</span>
            </p>
            <ul className="mt-3 flex list-disc flex-col gap-2 pl-5 text-xs leading-relaxed text-muted-foreground">
              <li>{t("groups.acceptPermChat")}</li>
              <li>{t("groups.acceptPermIsolation")}</li>
              <li>{t("groups.acceptPermApprovals")}</li>
            </ul>
            <div className="mt-3 flex items-start gap-2 rounded-xl bg-background px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
              <CloudIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{t("groups.acceptCloudNotice")}</span>
            </div>
          </div>

          <Button
            type="button"
            size="lg"
            className="mt-7 w-full"
            disabled={accepting}
            onClick={() => void handleAccept(view.token)}
          >
            {accepting ? (
              <>
                <Spinner className="size-4 text-primary-foreground" />
                <span>{t("groups.accepting")}</span>
              </>
            ) : (
              t("groups.acceptAction")
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="lg"
            className="mt-2 w-full text-foreground-secondary hover:text-foreground"
            disabled={accepting}
            nativeButton={false}
            render={<Link href="/" />}
          >
            {t("groups.acceptDecline")}
          </Button>
        </div>
      )}

      {view.kind === "already" && (
        <ResultCard
          icon={CheckCircle2Icon}
          tone="success"
          title={t("groups.acceptAlreadyTitle", { title: view.roomTitle })}
          description={t("groups.acceptAlreadyDesc")}
        >
          <Button
            size="lg"
            className="w-full"
            nativeButton={false}
            render={<Link href={groupHref(view.roomId)} />}
          >
            {t("groups.acceptOpenGroup")}
          </Button>
          <Button
            variant="ghost"
            size="lg"
            className="w-full"
            nativeButton={false}
            render={<Link href="/" />}
          >
            {t("groups.backHome")}
          </Button>
        </ResultCard>
      )}

      {view.kind === "invalid" && (
        <div className="flex w-full max-w-md flex-col items-center gap-4">
          <ResultCard
            icon={CircleAlertIcon}
            tone="destructive"
            title={t("groups.acceptInvalidTitle")}
            description={view.message}
          >
            <Button
              size="lg"
              variant="outline"
              className="w-full"
              nativeButton={false}
              render={<Link href="/" />}
            >
              {t("groups.backHome")}
            </Button>
          </ResultCard>
          {view.allowAccountSwitch && renderAccountCard(false)}
        </div>
      )}
    </SignInShell>
  )
}

export default function GroupAcceptPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <GroupAcceptPageInner />
    </Suspense>
  )
}
