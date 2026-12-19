"use client"

import { ServiceAnnouncementCard } from "@/components/admin/service-announcement-card"
import { PageContainer, PageHeader } from "@/components/console/page-header"
import { useI18n } from "@/components/i18n-provider"

export default function AdminAnnouncementsPage() {
  const { t } = useI18n()

  return (
    <PageContainer className="max-w-5xl gap-6">
      <PageHeader
        title={t("admin.nav.announcements")}
        description={t("announcement.admin.pageDesc")}
      />
      <ServiceAnnouncementCard />
    </PageContainer>
  )
}
