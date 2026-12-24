/*
 * The text of a member token (`PHI_MEMBER_TOKEN_PATTERN`): `phismt_<id>_<secret>`. The id names the row, and
 * the row keeps the SHA-256 of the whole text, so no session cookie can ever match it and the text is
 * never stored.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { PHI_MEMBER_TOKEN_PATTERN, PHI_MEMBER_TOKEN_PREFIX } from "@phis/contracts/member-token";

export function hashPhiMemberToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest();
}

export function createPhiMemberTokenText() {
  const id = randomUUID();
  const token = `${PHI_MEMBER_TOKEN_PREFIX}_${id.replace(/-/gu, "")}_${randomBytes(32).toString("hex")}`;
  return { id, token, secretHash: hashPhiMemberToken(token) };
}

/** The row a token names, or null for anything that is no token. */
export function parsePhiMemberToken(token: string) {
  const match = PHI_MEMBER_TOKEN_PATTERN.exec(token);
  if (!match) return null;
  const hex = match[1]!;
  return {
    id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    secretHash: hashPhiMemberToken(token),
  };
}

export function matchesPhiMemberTokenHash(provided: Buffer, stored: Buffer) {
  return stored.length === provided.length && timingSafeEqual(provided, stored);
}
