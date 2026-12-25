/**
 * SemVer + numeric multi-segment version comparison (compatible with both AA Server versions and
 * Electron SemVer / prerelease tags such as `3.0.0-alpha.1 < 3.0.0-alpha.2 < 3.0.0`).
 */

type ParsedVersion = {
  release: bigint[];
  pre: string[];
};

function parseVersion(value: string): ParsedVersion | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  const match =
    /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)|((?:a|b|rc|dev)\d+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      trimmed,
    );
  if (!match) return null;
  const suffix = match[2] ?? match[3]?.replace(/(\D+)(\d+)$/, "$1.$2");
  return {
    release: match[1]!.split(".").map(BigInt),
    pre: suffix ? suffix.split(".") : [],
  };
}

export function isPrereleaseVersion(value: string): boolean {
  const parsed = parseVersion(value);
  return Boolean(parsed && parsed.pre.length > 0);
}

/** Extracts the leading prerelease channel name (e.g. `beta` from `3.0.0-beta.4`), or `null` for stable versions. */
export function prereleaseChannelOf(value: string): string | null {
  const parsed = parseVersion(value);
  const first = parsed?.pre[0]?.trim().toLowerCase();
  if (!first || /^\d+$/.test(first)) return null;
  return first;
}

/**
 * Compares two version strings. Returns `1` if `left > right`, `-1` if `left < right`, `0` if equal,
 * or `null` if either string is not a supported version format.
 */
export function compareUpdateVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  const len = Math.max(a.release.length, b.release.length);
  for (let i = 0; i < len; i++) {
    const diff = (a.release[i] ?? 0n) - (b.release[i] ?? 0n);
    if (diff !== 0n) return diff > 0n ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) {
    return a.pre.length ? -1 : b.pre.length ? 1 : 0;
  }
  const preLen = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < preLen; i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const xNum = BigInt(x);
      const yNum = BigInt(y);
      if (xNum === yNum) continue;
      return xNum > yNum ? 1 : -1;
    }
    if (xn !== yn) return xn ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}
