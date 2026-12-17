import { PHIS_ACCESS_FIELDS, PhisAccessFieldBit, type PhisAccessField } from "@phis/contracts/access-log";

/**
 * The stored forms of `access-log:v1` (SERVER_ADDONS.md), shared by the server and the CLI: the optional
 * fields a grant names, as bits (`PhisAccessFieldBit`, the order of `PHIS_ACCESS_FIELDS`).
 */

/** Every optional field at once, the mask the grants table checks against. */
export const PHIS_ACCESS_FIELD_ALL_BITS = PHIS_ACCESS_FIELDS.reduce((mask, field) => mask | PhisAccessFieldBit[field], 0);

export function isPhisAccessField(value: unknown): value is PhisAccessField {
  return typeof value === "string" && (PHIS_ACCESS_FIELDS as readonly string[]).includes(value);
}

export function phisAccessFieldBitsOf(fields: readonly PhisAccessField[]): number {
  return fields.reduce((mask, field) => mask | PhisAccessFieldBit[field], 0);
}

/** The fields of a mask, in the contract's order. */
export function phisAccessFieldsOf(bits: number): PhisAccessField[] {
  return PHIS_ACCESS_FIELDS.filter((field) => (bits & PhisAccessFieldBit[field]) !== 0);
}
