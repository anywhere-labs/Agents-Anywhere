// Compile-time stub substituted for `@/lib/storage/idb` under `AA_MOBILE_EMBED=1`.
// Guarantees the mobile WebView bundle contains zero IndexedDB vault or Noise private-key logic:
// native iOS Keychain / Android Keystore owns all credentials and E2EE device trust.

import type { AssistantExperimentalPrefs, UserPreferences } from "@/lib/storage/idb"

export const DEFAULT_EXPERIMENTAL_PREFS: AssistantExperimentalPrefs = {
  jsExecution: false,
  controlledMode: false,
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  orchesEnabled: false,
  orchesAssistantEnabled: false,
  assistantPrimary: false,
  defaultServerUrl: "",
  assistantModel: null,
  assistantByokModels: [],
  assistantTokensModelConfigs: {},
  assistantApprovalMode: "ask",
  assistantMcpServers: [],
  assistantExperimental: DEFAULT_EXPERIMENTAL_PREFS,
  deviceColors: {},
  deviceOrder: [],
}

function disabledVaultMethod(name: string): () => Promise<never> {
  return async () => {
    throw new Error(`Browser vault.${name}() is disabled in AA_MOBILE_EMBED mode; native host owns credentials and keys.`)
  }
}

export const vault = new Proxy(
  {},
  {
    get(_target, prop) {
      return disabledVaultMethod(String(prop))
    },
  }
)
