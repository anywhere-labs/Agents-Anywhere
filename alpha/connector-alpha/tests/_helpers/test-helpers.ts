/**
 * Shared test harness helpers for Connector Alpha tests.
 * Consolidates temp dir management, strict-mode toggling, deferred gates,
 * event-loop flushing, and deterministic polling waiters.
 */

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type test from "node:test";

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function enableStrictMode(t: test.TestContext): void {
  const prev = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prev;
  });
}

/**
 * Yields across a few Node event-loop turns (`setImmediate`) without wall-clock `setTimeout` delays.
 */
export async function flushTurns(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Polls `fn()` until it returns a truthy value (or throws on timeout).
 * Supports both `(fn, label, timeoutMs)` and `(fn, timeoutMs, label)` argument orders
 * so existing callers remain concise and readable.
 */
export async function waitFor<T>(
  fn: () => T | Promise<T>,
  labelOrTimeout: string | number = "condition",
  timeoutOrLabel?: number | string,
  pollMs = 10,
): Promise<NonNullable<T>> {
  const label =
    typeof labelOrTimeout === "string"
      ? labelOrTimeout
      : typeof timeoutOrLabel === "string"
        ? timeoutOrLabel
        : "condition";
  const timeoutMs =
    typeof labelOrTimeout === "number"
      ? labelOrTimeout
      : typeof timeoutOrLabel === "number"
        ? timeoutOrLabel
        : 5_000;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  const finalValue = await fn();
  if (finalValue) return finalValue as NonNullable<T>;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

/**
 * Boolean-returning variant of `waitFor` for assertions like `assert.equal(await waitUntil(...), true)`.
 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  pollMs = 10,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  return Boolean(await predicate());
}
