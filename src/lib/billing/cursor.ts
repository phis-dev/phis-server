import { PhisBillingError } from "./validation.ts";

/** A billing listing's cursor, as `billing:v1` and the Site API answer it: the last document's issue instant and id. */
export function encodePhisBillingCursor(cursor: { issuedAt: string; id: string } | null) {
  return cursor ? Buffer.from(`${cursor.issuedAt}|${cursor.id}`).toString("base64url") : null;
}

export function decodePhisBillingCursor(value: unknown): { issuedAt: string; id: string } | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 200) throw new PhisBillingError("invalid_input", "cursor is the one a listing answered.");
  const [issuedAt, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
  if (!issuedAt || !id || !Number.isFinite(Date.parse(issuedAt)) || !/^[0-9a-f-]{36}$/u.test(id)) throw new PhisBillingError("invalid_input", "cursor is the one a listing answered.");
  return { issuedAt, id };
}
