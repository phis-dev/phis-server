/* What `POST /api/v1/auth/account/tokens` takes, read strictly: an unknown property or a wrong type is refused. */

import {
  PHI_MEMBER_TOKEN_DAYS_MAX,
  PHI_MEMBER_TOKEN_LABEL_MAX,
  PHI_MEMBER_TOKEN_SCOPE_MASK,
  type PhiMemberTokenCreateInput,
} from "@phis/contracts/member-token";

import { hasPhiControlCharacters } from "@/lib/helpers/control-characters";
import { isPhiRecord } from "@/lib/helpers/record";

const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** A label as stored: trimmed, not empty, one line without control characters, at most `PHI_MEMBER_TOKEN_LABEL_MAX`; else null. */
export function readPhiMemberTokenLabel(value: unknown) {
  const label = typeof value === "string" ? value.trim() : "";
  return label.length > 0 && label.length <= PHI_MEMBER_TOKEN_LABEL_MAX && !hasPhiControlCharacters(label)
    ? label
    : null;
}

export function isPhiMemberTokenScopeFlags(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    && (value & ~PHI_MEMBER_TOKEN_SCOPE_MASK) === 0;
}

export function isPhiMemberTokenDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= PHI_MEMBER_TOKEN_DAYS_MAX;
}

export function readPhiMemberTokenCreateInput(value: unknown): PhiMemberTokenCreateInput | null {
  if (!isPhiRecord(value) || !only(value, ["label", "scopeFlags", "days", "factor"])) return null;
  const label = readPhiMemberTokenLabel(value.label);
  const factor = value.factor;
  if (label === null || !isPhiMemberTokenScopeFlags(value.scopeFlags) || !isPhiMemberTokenDays(value.days)) return null;
  if (!isPhiRecord(factor)) return null;
  const base = { label, scopeFlags: value.scopeFlags, days: value.days };
  if (factor.method === "totp") {
    return only(factor, ["method", "code"]) && typeof factor.code === "string"
      ? { ...base, factor: { method: "totp", code: factor.code } }
      : null;
  }
  if (factor.method === "passkey") {
    return only(factor, ["method", "response"]) && isPhiRecord(factor.response)
      ? { ...base, factor: { method: "passkey", response: factor.response } }
      : null;
  }
  return null;
}
