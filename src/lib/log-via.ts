/*
 * How the current request's person got in: `session`, `member-token:<id>` or `operator`, which the logger
 * writes as `meta.via` on every record of the request. A holder is entered at the request's start and filled
 * once who is asking is known, which happens deeper in the call chain than an `enterWith` would reach back
 * from. Apart from `log.ts`, so a test that replaces the logger keeps this.
 */

import { AsyncLocalStorage } from "node:async_hooks";

// On `globalThis` for the reason the log's Site scope is: the bundler may give each route its own copy.
const PHI_LOG_VIA_SCOPE_KEY = Symbol.for("phis.log.viaScope");
const scope: AsyncLocalStorage<{ via: string | null }> =
  ((globalThis as Record<symbol, unknown>)[PHI_LOG_VIA_SCOPE_KEY] as AsyncLocalStorage<{ via: string | null }> | undefined)
  ?? ((globalThis as Record<symbol, unknown>)[PHI_LOG_VIA_SCOPE_KEY] = new AsyncLocalStorage<{ via: string | null }>()) as AsyncLocalStorage<{ via: string | null }>;

/** Starts a request's record of how it got in. Call before the first `await` of the request. */
export function openPhiLogRequest() {
  scope.enterWith({ via: null });
}

export function notePhiLogVia(via: string) {
  const holder = scope.getStore();
  if (holder) holder.via = via;
}

export function readPhiLogVia() {
  return scope.getStore()?.via ?? null;
}
