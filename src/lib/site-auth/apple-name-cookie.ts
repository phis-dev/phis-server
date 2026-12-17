import "server-only";

import { createHash } from "node:crypto";

import {
  decryptAuthTransactionPayload,
  encryptAuthTransactionPayload,
} from "@/lib/site-auth/transaction-crypto";

type AppleName = { firstName: string | null; lastName: string | null };

/** A hash, not the state itself: the state is the flow's secret and the cookie is only sealed, not short of readers. */
function hashFlowState(state: string) {
  return createHash("sha256").update(state).digest("base64url");
}

/**
 * The name Apple posted, sealed for the one hop between its form-post callback and the GET after it.
 *
 * Bound to the flow by the OAuth `state` it arrived with: the POST cannot say whose browser it is (the flow
 * cookie is left off a cross-site POST), so anybody could post a name there, and an unbound cookie would be
 * taken by whichever flow's GET came next from that browser.
 */
export function sealAppleName(name: AppleName, state: string) {
  const sealed = encryptAuthTransactionPayload({
    firstName: name.firstName,
    lastName: name.lastName,
    stateHash: hashFlowState(state),
  });
  return [sealed.iv, sealed.authTag, sealed.ciphertext].map((part) => part.toString("base64url")).join(".");
}

/** The name, only where it was sealed for this flow's `state`. */
export function openAppleName(value: string | undefined, state: string): AppleName | null {
  if (!state) return null;
  const parts = value?.split(".") ?? [];
  if (parts.length !== 3) return null;
  try {
    const [iv, authTag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url")) as [Buffer, Buffer, Buffer];
    const payload = decryptAuthTransactionPayload({ ciphertext, iv, authTag });
    if (payload.stateHash !== hashFlowState(state)) return null;
    const read = (field: unknown) => (typeof field === "string" && field ? field : null);
    const firstName = read(payload.firstName);
    const lastName = read(payload.lastName);
    return firstName || lastName ? { firstName, lastName } : null;
  } catch {
    return null;
  }
}
