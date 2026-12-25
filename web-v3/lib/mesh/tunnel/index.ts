/**
 * Focused modules extracted from `../device-tunnel.ts`:
 * - `types.ts`: shared transport/RPC host interfaces and re-exported protocol types
 * - `lan-relay.ts`: single-hop LAN relay transport wrapper (`createLocalLanRelayRpc`)
 * - `mappers.ts`: pure generated-protocol response & error mappers/classifiers
 * - `sas-pairing.ts`: 4-stage Commit-Reveal + 8-char SAS pairing & Noise_IK verification glue
 * - `sessions-api.ts`: AAP v0.1 (`aap.v1.Agents` + `aap.v1.Sessions`) domain RPC facade
 * - `device-api.ts`: `aa.v3.Device`, `aa.v3.Terminals`, `aa.v3.Logs`, and `aa.v3.Previews` RPC facade
 * - `agents-api.ts`: `aa.v3.Agents` lifecycle, sign-in, provider/native config, and usage RPC facade
 *
 * Belongs here:
 * - Transport / LAN relay helpers, SAS pairing glue, pure protocol mappers, and domain RPC facades decoupled via `TunnelRpcHost`.
 *
 * Does NOT belong here:
 * - React hooks, context state, or UI toast/error presentation (belongs in `lib/state/` or `components/`).
 * - Control-plane HTTP/SSE calls (belongs in `lib/api/control-http.ts`).
 * - Pure pairing/session-merge algorithms already isolated in `../pairing.ts` and `../session-merge.ts`.
 */

export * from "./types"
export * from "./lan-relay"
export * from "./mappers"
export * from "./sas-pairing"
export * from "./sessions-api"
export * from "./device-api"
export * from "./agents-api"
