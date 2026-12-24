import { randomInt, timingSafeEqual } from "node:crypto";

/*
 * The six digits of an e-mail code: how one is made and how a typed one is compared. The second factor's
 * codes (`site-auth/email-code.ts`) and the codes of `email-proof:v1` (`email-proofs/service.ts`) are bound to
 * different things and kept in different tables; only this is the same for both.
 */

export const PHI_EMAIL_CODE_DIGITS = 6;

export function createPhiEmailCode(): string {
  return String(randomInt(0, 10 ** PHI_EMAIL_CODE_DIGITS)).padStart(PHI_EMAIL_CODE_DIGITS, "0");
}

/** Whether what was typed is the code. Spaces in it are ignored; the comparison takes the same time either way. */
export function isSamePhiEmailCode(given: unknown, expected: string): boolean {
  const typed = Buffer.from(typeof given === "string" ? given.replace(/\s/g, "") : "", "utf8");
  const code = Buffer.from(expected, "utf8");
  return typed.length === code.length && timingSafeEqual(typed, code);
}
