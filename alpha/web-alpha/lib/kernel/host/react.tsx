"use client"

/**
 * Thin React hooks exposing the 6 host-agnostic Cordis v4 Host Capability Services to Web
 * business components (`useHostHttp`, `useHostRpc`, `useHostTunnelManager`, `useHostUi`,
 * `useHostMirror`, `useHostCapability`, `useHostWorkspace`).
 *
 * All mirror, tunnel manager & capability reads flow through `ObservableStore` + `useStore` for
 * zero React Context fan-out and fine-grained selector re-rendering.
 */

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useOptionalWebKernel, useWebKernel } from "../context"
import { ObservableStore, shallowEqual, useStore } from "../store"
import {
  createDefaultHostMirrorSnapshot,
  type HostCapabilitiesService,
  type HostHttpService,
  type HostMirrorSnapshot,
  type HostRpcService,
  type HostUiService,
} from "./types"
import type { HostWorkspaceService } from "./workspace"

const fallbackMirrorStore = new ObservableStore<HostMirrorSnapshot>(
  createDefaultHostMirrorSnapshot("web"),
)
const fallbackCapabilitiesStore = new ObservableStore<ReadonlySet<string>>(new Set())
const fallbackTunnelManagerStore = new ObservableStore<DeviceTunnelManager | null>(null)
const fallbackBoundStore = new ObservableStore<boolean>(false)

export function useOptionalHostHttp(): HostHttpService | null {
  return useOptionalWebKernel()?.host.http ?? null
}

export function useHostHttp(): HostHttpService {
  return useWebKernel().host.http
}

export function useOptionalHostRpc(): HostRpcService | null {
  return useOptionalWebKernel()?.host.rpc ?? null
}

export function useHostRpc(): HostRpcService {
  return useWebKernel().host.rpc
}

/** Subscribes reactively to the active host's `DeviceTunnelManager` (null before sign-in/mount). */
export function useHostTunnelManager(): DeviceTunnelManager | null {
  const kernel = useOptionalWebKernel()
  return useStore(kernel?.host.tunnelManagerStore ?? fallbackTunnelManagerStore)
}

export function useOptionalHostUi(): HostUiService | null {
  return useOptionalWebKernel()?.host.ui ?? null
}

export function useHostUi(): HostUiService {
  return useWebKernel().host.ui
}

export function useOptionalHostWorkspace(): HostWorkspaceService | null {
  return useOptionalWebKernel()?.host.workspace ?? null
}

export function useHostWorkspace(): HostWorkspaceService {
  return useWebKernel().host.workspace
}

export function useOptionalHostCapabilities(): HostCapabilitiesService | null {
  return useOptionalWebKernel()?.host.capabilities ?? null
}

/** True once a boot-time Host Plugin (`BrowserHostPlugin` / `MobileBridgeHostPlugin` / `MockHostPlugin`) is bound. */
export function useHostBound(): boolean {
  const kernel = useOptionalWebKernel()
  return useStore(kernel?.host.boundStore ?? fallbackBoundStore)
}

/**
 * Subscribes reactively to a slice of `HostMirrorSnapshot` with fine-grained selector equality
 * (defaults to `shallowEqual`). Zero React Context fan-out.
 */
export function useHostMirror(): HostMirrorSnapshot
export function useHostMirror<T>(
  selector: (snapshot: HostMirrorSnapshot) => T,
  isEqual?: (a: T, b: T) => boolean,
): T
export function useHostMirror<T = HostMirrorSnapshot>(
  selector?: (snapshot: HostMirrorSnapshot) => T,
  isEqual?: (a: T, b: T) => boolean,
): T {
  const kernel = useOptionalWebKernel()
  const store = kernel?.host.mirrorStore ?? fallbackMirrorStore
  if (!selector) {
    return useStore(store) as unknown as T
  }
  return useStore(store, selector, isEqual ?? shallowEqual)
}

/** Subscribes reactively to a single negotiated host capability boolean (re-renders only if that flag flips). */
export function useHostCapability(capability: string): boolean {
  const kernel = useOptionalWebKernel()
  const store = kernel?.host.capabilitiesStore ?? fallbackCapabilitiesStore
  return useStore(store, (caps) => caps.has(capability))
}
