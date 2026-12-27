"use client"

import { useI18n } from "@/components/i18n-provider"
import { Switch } from "@/components/ui/switch"
import { Row } from "@/components/workbench/settings-parts"
import { useWorkbench } from "@/lib/state/workbench-context"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { useGroupNavigationAvailable } from "./group-navigation"

export function GroupSidebarSetting() {
  const { t } = useI18n()
  const { activeAccount } = useWorkbench()
  const [prefs, setPrefs] = useLocalPrefs(activeAccount?.accountId)
  const available = useGroupNavigationAvailable()
  if (!available) return null

  return (
    <Row label={t("group.drill")} hint={t("group.drillHint")}>
      <Switch
        checked={prefs.groupsDrill === true}
        aria-label={t("group.drill")}
        onCheckedChange={(checked) => setPrefs({ groupsDrill: checked })}
      />
    </Row>
  )
}
