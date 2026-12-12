import { homedir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { CLOUD_API_BASE_URL, type ConnectionSettings } from '../contracts/index.js'
import { normalizeServerOrigin } from './account/server.js'

export interface Config {
  dshHome?: string
  apiBaseUrl?: string
  stateRoot?: string
  connectorSourceDir?: string
  uvPath?: string
  /**
   * managed (default): install and run the bundled Connector. attached: a system service starts
   * and owns the Connector; the plugin only follows the rendezvous it publishes.
   */
  connectorMode?: string
}

export const Config: z<Config> = z.object({
  dshHome: z.string(),
  apiBaseUrl: z.string().default(CLOUD_API_BASE_URL),
  stateRoot: z.string(),
  connectorSourceDir: z.string(),
  uvPath: z.string(),
  connectorMode: z.string(),
})

export interface ResolvedConfig extends ConnectionSettings {
  dshHome?: string
  stateRoot: string
  legacyStateRoot?: string
  connectorSourceDir: string
  uvPath: string
  /** Present only when it is not the default, so a config built by hand still means the default. */
  connectorMode?: 'attached'
}

export function stateRoot(config: Config): string {
  return config.stateRoot ?? join(userInfo().homedir, '.agents-anywhere', 'dsh-bridge-next')
}

/** Fixed per-user rendezvous with the Connector; DSH_HOME and stateRoot do not move it. */
export function bridgeDirectory(): string {
  return join(userInfo().homedir, '.agents-anywhere', 'dsh-bridge')
}

function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Where plugins before 2.0.3 stored bridge state under DSH_HOME. Current plugins never write
 * here; this is only used as a read-only fallback for uploads staged by Connectors before 2.0.3.
 */
export function legacyBridgeDirectory(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const fromEnv = env['DSH_HOME']
  const selected = config.dshHome
    ?? (fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), '.dsh'))
  const home = expandHomePath(selected)
  return isAbsolute(home) ? join(home, 'agents-anywhere', 'bridge') : undefined
}

export function resolveConfig(config: Config): ResolvedConfig {
  if (config.dshHome !== undefined && !isAbsolute(config.dshHome)) throw new Error('DSH_HOME 必须是绝对路径。')
  const root = stateRoot(config)
  const connectorSourceDir = config.connectorSourceDir ?? fileURLToPath(new URL('./bundled-connector/', import.meta.url))
  if (!isAbsolute(root) || !isAbsolute(connectorSourceDir)) throw new Error('数据目录和 Connector 源码目录必须是绝对路径。')
  // Blank is unset: a template that leaves the key empty must not keep the plugin from loading.
  const connectorMode = config.connectorMode?.trim() || 'managed'
  if (connectorMode !== 'managed' && connectorMode !== 'attached') throw new Error('connectorMode 只能是 managed 或 attached。')
  return {
    ...(config.dshHome !== undefined ? { dshHome: config.dshHome } : {}),
    stateRoot: root,
    ...(config.stateRoot === undefined ? { legacyStateRoot: join(userInfo().homedir, '.agentsanywhere', 'dsh-bridge-next') } : {}),
    connectorSourceDir,
    apiBaseUrl: normalizeServerOrigin(config.apiBaseUrl ?? CLOUD_API_BASE_URL),
    uvPath: config.uvPath ?? process.env['UV_PATH'] ?? 'uv',
    ...(connectorMode === 'attached' ? { connectorMode } : {}),
  }
}
