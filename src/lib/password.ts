import "server-only";

import { randomUUID } from "node:crypto";

import { hashPassword, verifyPasswordHash } from "./password-core";

export { hashPassword, verifyPasswordHash };

let absentHash: Promise<string> | null = null;

/**
 * The work of a password check where there is no hash to check against: an unknown account must take as
 * long to refuse as a wrong password, or the time tells which addresses have accounts.
 */
export async function verifyAbsentPassword(password: string) {
  absentHash ??= hashPassword(randomUUID());
  await verifyPasswordHash(await absentHash, password).catch(() => false);
}
