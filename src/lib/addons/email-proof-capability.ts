import "server-only";

import {
  PHIS_EMAIL_PROOF_SUBJECT_MAX,
  type PhisAddonEmailProofDescriptor,
  type PhisEmailProofCapabilityV1,
  type PhisEmailProofErrorCode,
  type PhisEmailProofTarget,
} from "@phis/contracts/email-proof";

import { LOCALE_PATTERN } from "@/lib/addons/notifications-capability";
import { normalizePhiEmailProofAddress } from "@/lib/email-proofs/address";
import {
  checkPhiEmailProof,
  confirmPhiEmailProofCode,
  sendPhiEmailProofCode,
  type PhiEmailProofBinding,
} from "@/lib/email-proofs/service";

/**
 * `email-proof:v1`, bound: the Site and the Add-on are closed over, the purposes are the manifest's, and the
 * visitor is the one of the route being handled. What a visitor can cause is an answer; what only the Add-on's
 * author can cause throws.
 */

function refuse(code: PhisEmailProofErrorCode, message: string): never {
  throw Object.assign(new Error(message), { name: "PhisEmailProofError" as const, code });
}

function readString(value: unknown, name: string): string {
  if (typeof value !== "string") refuse("invalid_input", `${name} must be a string.`);
  return value;
}

export function buildPhisAddonEmailProofCapability(input: {
  addonId: string;
  siteId: number;
  siteKey: string | null;
  declared: readonly PhisAddonEmailProofDescriptor[];
  unauthenticated: boolean;
  /** The visitor of the route being handled; `address` null where no proxy vouches for one. Absent: no route. */
  visitor?: { address: string | null };
}): PhisEmailProofCapabilityV1 {
  const { addonId, siteId, siteKey, unauthenticated, visitor } = input;
  const purposes = new Set(input.declared.map((entry) => entry.purpose));

  /** The binding of a call, with a null address where what was typed is none. */
  const bind = (call: PhisEmailProofTarget): Omit<PhiEmailProofBinding, "address"> & { address: string | null } => {
    if (unauthenticated) refuse("forbidden", "An unverified hook may not use email-proof:v1.");
    if (typeof call !== "object" || call === null) refuse("invalid_input", "The call takes an object.");
    const purpose = readString(call.purpose, "purpose");
    if (!purposes.has(purpose)) refuse("invalid_input", `${addonId} declares no e-mail proof purpose "${purpose}".`);
    const subject = readString(call.subject, "subject");
    if (!subject || subject.length > PHIS_EMAIL_PROOF_SUBJECT_MAX) {
      refuse("invalid_input", `subject must be 1 to ${PHIS_EMAIL_PROOF_SUBJECT_MAX} characters.`);
    }
    return { siteId, siteKey, addonId, purpose, subject, address: normalizePhiEmailProofAddress(readString(call.address, "address")) };
  };
  const route = () => {
    if (unauthenticated) refuse("forbidden", "An unverified hook may not use email-proof:v1.");
    if (!visitor) refuse("forbidden", "A confirmation code is sent and judged only while a route is being handled.");
    return visitor;
  };

  return Object.freeze({
    async send(call) {
      const { address: clientAddress } = route();
      const binding = bind(call);
      const locale = readString(call.locale, "locale");
      if (!LOCALE_PATTERN.test(locale)) refuse("invalid_input", "locale is not a language tag.");
      if (binding.address === null) return { status: "invalid_address" };
      return sendPhiEmailProofCode({ ...binding, address: binding.address }, { locale, clientAddress });
    },
    async confirm(call) {
      const { address: clientAddress } = route();
      const binding = bind(call);
      const code = readString(call.code, "code");
      // No code was ever sent to what is no address.
      if (binding.address === null) return { status: "expired" };
      return confirmPhiEmailProofCode({ ...binding, address: binding.address }, { code, clientAddress });
    },
    async check(call) {
      const binding = bind(call);
      const proof = readString(call.proof, "proof");
      if (binding.address === null) return null;
      return checkPhiEmailProof({ ...binding, address: binding.address }, proof);
    },
  } satisfies PhisEmailProofCapabilityV1);
}
