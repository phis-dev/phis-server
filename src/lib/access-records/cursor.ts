/**
 * The cursor of `access-log:v1` `read`: base64url of `<tx>:<id>`, the writing transaction (an `xid8`, as text)
 * and the row id. Opaque to the consumer; a cursor this cannot read answers from the oldest record with `Gap`.
 */
export function encodePhisAccessCursor(tx: string, id: string): string {
  return Buffer.from(`${tx}:${id}`, "utf8").toString("base64url");
}

export function decodePhisAccessCursor(cursor: string): { tx: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const match = /^(\d{1,20}):(\d{1,19})$/u.exec(text);
  return match ? { tx: match[1]!, id: match[2]! } : null;
}
