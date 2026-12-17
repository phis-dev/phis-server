import "server-only";

import {
  decryptAuthTransactionPayload,
  encryptAuthTransactionPayload,
} from "@/lib/site-auth/transaction-crypto";

type AppleName = { firstName: string | null; lastName: string | null };

/** The name Apple posted, sealed for the one hop between its form-post callback and the GET after it. */
export function sealAppleName(name: AppleName) {
  const sealed = encryptAuthTransactionPayload({ firstName: name.firstName, lastName: name.lastName });
  return [sealed.iv, sealed.authTag, sealed.ciphertext].map((part) => part.toString("base64url")).join(".");
}

export function openAppleName(value: string | undefined): AppleName | null {
  const parts = value?.split(".") ?? [];
  if (parts.length !== 3) return null;
  try {
    const [iv, authTag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url")) as [Buffer, Buffer, Buffer];
    const payload = decryptAuthTransactionPayload({ ciphertext, iv, authTag });
    const read = (field: unknown) => (typeof field === "string" && field ? field : null);
    const firstName = read(payload.firstName);
    const lastName = read(payload.lastName);
    return firstName || lastName ? { firstName, lastName } : null;
  } catch {
    return null;
  }
}
