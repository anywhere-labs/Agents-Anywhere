// Per-directory request sequence & context guard for FileBrowser subdirectory expansion (P2-6).
//
// Invariants:
// - Each subdirectory expansion gets a monotonic per-path `seq` plus the active `(epoch, showHidden,
//   deviceId, rootPath)` context snapshot.
// - Toggling `showHidden`, reloading/switching the root directory, switching devices, or collapsing
//   a directory invalidates prior in-flight subdirectory requests so stale responses NEVER overwrite
//   newer filtered listings, collapse reopened folders, or clear a newer loading indicator in `finally`.

export interface SubdirGuardContext {
  showHidden: boolean
  deviceId: string | null
  rootPath: string | null
}

export interface SubdirRequestToken {
  readonly path: string
  readonly seq: number
  readonly epoch: number
  readonly showHidden: boolean
  readonly deviceId: string | null
  readonly rootPath: string | null
}

export class SubdirLoadGuard {
  private epoch = 0
  private showHidden: boolean
  private deviceId: string | null
  private rootPath: string | null
  private readonly seqByPath = new Map<string, number>()

  constructor(initial: Partial<SubdirGuardContext> = {}) {
    this.showHidden = Boolean(initial.showHidden)
    this.deviceId = initial.deviceId ?? null
    this.rootPath = initial.rootPath ?? null
  }

  getContext(): SubdirGuardContext {
    return {
      showHidden: this.showHidden,
      deviceId: this.deviceId,
      rootPath: this.rootPath,
    }
  }

  /**
   * Updates `(showHidden, deviceId, rootPath)`. If any context dimension changed, bumps `epoch`
   * and clears all per-path sequences so every earlier in-flight subdirectory load becomes stale.
   * Returns `true` when the context changed and in-flight requests were invalidated.
   */
  syncContext(patch: Partial<SubdirGuardContext>): boolean {
    const nextHidden = patch.showHidden !== undefined ? patch.showHidden : this.showHidden
    const nextDeviceId = patch.deviceId !== undefined ? patch.deviceId : this.deviceId
    const nextRootPath = patch.rootPath !== undefined ? patch.rootPath : this.rootPath

    if (
      nextHidden === this.showHidden &&
      nextDeviceId === this.deviceId &&
      nextRootPath === this.rootPath
    ) {
      return false
    }

    this.showHidden = nextHidden
    this.deviceId = nextDeviceId
    this.rootPath = nextRootPath
    this.invalidateAll()
    return true
  }

  /** Invalidates every active subdirectory request across all paths (e.g., on full root reload). */
  invalidateAll(): number {
    this.epoch += 1
    this.seqByPath.clear()
    return this.epoch
  }

  /** Invalidates any in-flight request for a single path (e.g., when the user collapses it). */
  invalidatePath(path: string): number {
    const next = (this.seqByPath.get(path) ?? 0) + 1
    this.seqByPath.set(path, next)
    return next
  }

  /** Starts a new tracked expansion request for `path` under the current context. */
  begin(path: string): SubdirRequestToken {
    const seq = (this.seqByPath.get(path) ?? 0) + 1
    this.seqByPath.set(path, seq)
    return {
      path,
      seq,
      epoch: this.epoch,
      showHidden: this.showHidden,
      deviceId: this.deviceId,
      rootPath: this.rootPath,
    }
  }

  /**
   * Returns true ONLY if `token` is still the active request for `token.path` AND matches the
   * current `(epoch, showHidden, deviceId, rootPath)`.
   */
  isCurrent(token: SubdirRequestToken): boolean {
    return (
      token.epoch === this.epoch &&
      token.showHidden === this.showHidden &&
      token.deviceId === this.deviceId &&
      token.rootPath === this.rootPath &&
      this.seqByPath.get(token.path) === token.seq
    )
  }
}

export interface RunGuardedSubdirExpandParams<TEntry> {
  guard: SubdirLoadGuard
  path: string
  readDir: (path: string, showHidden: boolean) => Promise<{ entries: TEntry[] }>
  onStartLoading: (path: string) => void
  onCommitEntries: (path: string, entries: TEntry[]) => void
  onError: (path: string, err: unknown) => void
  onClearLoading: (path: string) => void
}

/**
 * Shared execution wrapper for expanding a subdirectory in `FileBrowser`:
 * ensures stale out-of-order responses or errors after a `showHidden` toggle / collapse / reload
 * are discarded and NEVER clear a newer loading indicator in `finally`.
 */
export async function runGuardedSubdirExpand<TEntry>(
  params: RunGuardedSubdirExpandParams<TEntry>
): Promise<{ applied: boolean; token: SubdirRequestToken }> {
  const { guard, path, readDir, onStartLoading, onCommitEntries, onError, onClearLoading } = params
  const token = guard.begin(path)
  onStartLoading(path)
  try {
    const res = await readDir(path, token.showHidden)
    if (!guard.isCurrent(token)) {
      return { applied: false, token }
    }
    onCommitEntries(path, res.entries)
    return { applied: true, token }
  } catch (err) {
    if (guard.isCurrent(token)) {
      onError(path, err)
    }
    return { applied: false, token }
  } finally {
    if (guard.isCurrent(token)) {
      onClearLoading(path)
    }
  }
}
