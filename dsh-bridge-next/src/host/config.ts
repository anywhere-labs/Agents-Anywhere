import { homedir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import type { ConnectionSettings } from '../contracts/index.js'
import { normalizeServerOrigin } from './account/server.js'

export interface Config {
  dshHome?: string
  apiBaseUrl?: string
  stateRoot?: string
  connectorSourceDir?: string
  uvPath?: string
}

export const Config: z<Config> = z.object({
  dshHome: z.string(),
  // Self-hosted builds ship without a default server: the user must enter one.
  apiBaseUrl: z.string().default(''),
  stateRoot: z.string(),
  connectorSourceDir: z.string(),
  uvPath: z.string(),
})

export interface ResolvedConfig extends ConnectionSettings {
  dshHome?: string
  stateRoot: string
  legacyStateRoot?: string
  connectorSourceDir: string
  uvPath: string
}

export function stateRoot(config: Config): string {
  return config.stateRoot ?? join(userInfo().homedir, '.agents-anywhere', 'dsh-bridge-next')
}

/** Fixed per-user rendezvous with the Connector; DSH_HOME and stateRoot do not move it. */
export function bridgeDirectory(): string {
  return join(userInfo().homedir, '.agents-anywhere', 'dsh-bridge')
}

/**
 * Where plugins before 2.0.3 published the endpoint. Connectors before 2.0.3 look only here, so
 * the bridge mirrors its endpoint to this directory; it is resolved exactly as those plugins did.
 */
export function legacyBridgeDirectory(config: Config): string | undefined {
  const home = config.dshHome ?? process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  return isAbsolute(home) ? join(home, 'agents-anywhere', 'bridge') : undefined
}

export function resolveConfig(config: Config): ResolvedConfig {
  if (config.dshHome !== undefined && !isAbsolute(config.dshHome)) throw new Error('DSH_HOME 必须是绝对路径。')
  const root = stateRoot(config)
  const connectorSourceDir = config.connectorSourceDir ?? fileURLToPath(new URL('./bundled-connector/', import.meta.url))
  if (!isAbsolute(root) || !isAbsolute(connectorSourceDir)) throw new Error('数据目录和 Connector 源码目录必须是绝对路径。')
  // An empty apiBaseUrl is a valid "not configured yet" state for self-hosted
  // builds: the plugin must still start so the onboarding form can collect
  // the server address. begin() fail-closes any request that would use it.
  const rawApiBaseUrl = config.apiBaseUrl ?? ''
  return {
    ...(config.dshHome !== undefined ? { dshHome: config.dshHome } : {}),
    stateRoot: root,
    ...(config.stateRoot === undefined ? { legacyStateRoot: join(userInfo().homedir, '.agentsanywhere', 'dsh-bridge-next') } : {}),
    connectorSourceDir,
    apiBaseUrl: rawApiBaseUrl.trim() ? normalizeServerOrigin(rawApiBaseUrl) : '',
    uvPath: config.uvPath ?? process.env['UV_PATH'] ?? 'uv',
  }
}
