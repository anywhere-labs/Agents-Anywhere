"use client"

// AI Elements · Confirmation (https://ui.shadcn.com/docs/ai-elements/base/confirmation): a waiting permission request is
// a question for the person, not a step, so it sits outside the Trace as an outline Item under the tool line, with the
// request's own options as buttons (ACP gives allow_once / allow_always / reject_once / reject_always, not just yes/no).
// Once anyone answers, `control.answered` turns it into a Marker: "已由 X 在 Y 上处理".
import { CheckIcon, ShieldQuestionIcon, TerminalIcon, XIcon } from 'lucide-react'
import { useI18n } from '@/components/i18n-provider'
import { isAllowedOption } from '@/lib/aap/interactions'
import type { PendingRequest, ToolPart } from '@/lib/types/v3'
import { Button } from '@/components/ui/button'
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item'
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker'
import { useThreadEnv } from './env'
import { commandOf, cwdOf } from './text'
import { formatApprovalTitle } from './tool-summary'

const ORDER = { reject_always: 0, reject_once: 1, allow_always: 2, allow_once: 3 } as const

export function Confirmation({ request, tool }: { request: PendingRequest; tool: ToolPart }) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  const command = tool.kind === 'execute' ? commandOf(tool) : undefined
  const cwd = cwdOf(tool)
  const displayTitle = formatApprovalTitle(tool, request.title, locale)
  const options = request.options.toSorted((a, b) => ORDER[a.kind] - ORDER[b.kind])
  return (
    <Item variant="outline" size="sm" className="flex-wrap" data-request-id={request.request_id}>
      <ItemMedia variant="icon">{command ? <TerminalIcon /> : <ShieldQuestionIcon />}</ItemMedia>
      <ItemContent className="min-w-48">
        <ItemTitle className="block">
          {command ? t('conv.confirmRun', { command }) : t('conv.confirmAllow', { title: displayTitle })}
        </ItemTitle>
        <ItemDescription>
          {cwd ? t('conv.confirmCwd', { cwd }) : t('conv.confirmWaitingDesc')}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="flex-wrap">
        {options.map((o, i) => (
          <Button
            key={o.id}
            size="sm"
            variant={i === options.length - 1 ? 'default' : 'outline'}
            onClick={() => {
              env.haptic?.(o.kind.startsWith('allow') ? 'success' : 'medium')
              env.answer(request.request_id, o.id)
            }}
          >
            {o.name}
          </Button>
        ))}
      </ItemActions>
    </Item>
  )
}

export function Answered({
  request,
  by,
  byPlatform,
  byUserId,
  byUserName,
  device,
  option_id,
}: {
  request: PendingRequest
  by: string
  byPlatform?: string
  byUserId?: string
  byUserName?: string
  device?: string
  option_id: string
}) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  const option = request.options.find((o) => o.id === option_id)
  const allowed = isAllowedOption(option, option_id)
  const resolved = env.whoIs ? env.whoIs(by, byPlatform, byUserId, byUserName) : by === env.me ? null : by
  const isMe = resolved === null
  const who = isMe ? t('conv.answeredYou') : resolved
  const deviceText = device ? t('conv.answeredOnDevice', { device }) : ''
  const optionText = option ? (locale === 'zh-CN' ? `：${option.name}` : `: ${option.name}`) : ''
  return (
    <Marker>
      <MarkerIcon>{allowed ? <CheckIcon /> : <XIcon />}</MarkerIcon>
      <MarkerContent>
        {t('conv.answeredLine', { who, device: deviceText, option: optionText })}
      </MarkerContent>
    </Marker>
  )
}
