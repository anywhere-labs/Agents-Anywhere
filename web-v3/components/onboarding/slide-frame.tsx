"use client"

import type { CSSProperties, ReactNode } from "react"
import { RevealText, revealEnd } from "@/components/onboarding/reveal-text"
import { cn } from "@/lib/utils"

export function SlideFrame({
  id,
  backAction,
  kicker,
  title,
  titleSuffix,
  description,
  details,
  sideContent,
  actions,
  englishTitle,
}: {
  id: string
  /** Unified top-left back link placed directly above the slide's `<h1>` title. */
  backAction?: ReactNode
  kicker?: string
  title: string
  titleSuffix?: ReactNode
  description: string
  details?: ReactNode
  sideContent?: ReactNode
  actions: ReactNode
  englishTitle?: boolean
}) {
  const descriptionDelay = Math.min(revealEnd(title, 120) - 90, 260)
  const detailDelay = Math.min(revealEnd(description, descriptionDelay) - 30, 420)

  return (
    <section
      className={cn("slide-layout", sideContent && "slide-layout-with-panel")}
      aria-labelledby={`${id}-title`}
      data-slide={id}
    >
      <div className="slide-copy">
        {backAction && (
          <div className="slide-back reveal-detail" style={{ "--reveal-delay": "30ms" } as CSSProperties}>
            {backAction}
          </div>
        )}
        {kicker && (
          <p className="slide-step-kicker reveal-detail" style={{ "--reveal-delay": "40ms" } as CSSProperties}>
            {kicker}
          </p>
        )}
        <RevealText
          as="h1"
          id={`${id}-title`}
          text={title}
          delay={120}
          suffix={titleSuffix}
          className={cn("slide-title", englishTitle && "slide-title-english")}
        />
        <RevealText text={description} delay={descriptionDelay} className="slide-description" />
        {details && (
          <div
            className="slide-details reveal-detail"
            data-reveal
            style={{ "--reveal-delay": `${detailDelay}ms` } as CSSProperties}
          >
            {details}
          </div>
        )}
        {!sideContent && <div className="slide-actions">{actions}</div>}
      </div>
      {sideContent && (
        <>
          <div
            className="slide-panel reveal-detail"
            style={{ "--reveal-delay": "220ms" } as CSSProperties}
          >
            {sideContent}
          </div>
          <div className="slide-actions">{actions}</div>
        </>
      )}
    </section>
  )
}
