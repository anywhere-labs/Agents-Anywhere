"use client"

// Legacy `/orches/[conversationId]` redirect -> `/orches` (static-export compatible).
import { useRouter } from "next/navigation"
import { useEffect } from "react"

import { FullPageSpinner } from "@/components/spinner"

export default function OrchesConversationRedirectPage() {
  const router = useRouter()

  useEffect(() => {
    router.replace("/orches")
  }, [router])

  return <FullPageSpinner />
}
