/**
 * Preset empty drawer for modules extracted from `../device-tunnel.ts`.
 *
 * Belongs here:
 * - Cohesive sub-modules separating device-tunnel responsibilities:
 *   - transport & connection pool / reconnect / LAN-vs-cloud selection
 *   - Noise_IK E2EE session & SAS pairing handshake glue
 *   - per-domain typed RPC facades (sessions, files, agents, terminals, previews, LAN relay)
 *
 * Does NOT belong here:
 * - React hooks, context state, or UI toast/error presentation (belongs in `lib/state/` or `components/`).
 * - Control-plane HTTP/SSE calls (belongs in `lib/api/control-http.ts`).
 * - Pure pairing/session-merge algorithms already isolated in `../pairing.ts` and `../session-merge.ts`.
 */

export {};
