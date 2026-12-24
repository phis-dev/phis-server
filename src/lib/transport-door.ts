/*
 * How Core knows which door a request came in by (AUTHENTICATION.md, "The transport host"). Pure but for the
 * per-process secret.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * Held on `globalThis`: Next bundles `instrumentation.ts`, which starts the listener, apart from the routes,
 * which read the mark.
 */
const PHI_TRANSPORT_DOOR_STATE = Symbol.for("phis.transport-door.mark");
const processState = globalThis as typeof globalThis & { [PHI_TRANSPORT_DOOR_STATE]?: string };

/**
 * The value the transport listener writes as `x-phis-transport-door`: made up by this process and told to
 * nobody, so only a request that came in on the transport port carries it.
 */
export function getPhiTransportDoorMark() {
  return (processState[PHI_TRANSPORT_DOOR_STATE] ??= randomBytes(32).toString("hex"));
}

export function isPhiTransportDoorMark(value: string | null) {
  const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();
  return value !== null && timingSafeEqual(digest(value), digest(getPhiTransportDoorMark()));
}
