import {
  PHIS_BILLING_PAYMENT_CODE_MAX_BYTES, type PhisBillingPaymentCode, type PhisBillingPaymentCodeScheme, type PhisBillingReferenceType,
} from "@phis/contracts/billing";

/**
 * How a merchant's invoice or reminder is paid by bank transfer, checked as Core keeps it
 * (`PhisBillingPaymentInstructions`): the IBAN by its check digits, the creditor reference by its own
 * (the Swiss QR reference's recursive modulo 10, ISO 11649's modulo 97), and a payment code by its scheme
 * -- its header, its byte limit (`PHIS_BILLING_PAYMENT_CODE_MAX_BYTES`), and that what it encodes is what the
 * document prints: the same IBAN, currency and reference. Core never draws or reads a code beyond that; the
 * issuer renders it, and Core keeps it so the code can be drawn again without the file.
 */

export const PHIS_BILLING_PAYMENT_CODE_SCHEMES: readonly PhisBillingPaymentCodeScheme[] = ["swiss-qr-bill", "epc-qr"];
export const PHIS_BILLING_REFERENCE_TYPES: readonly PhisBillingReferenceType[] = ["qr-reference", "iso11649", "none"];

/** The digits of an alphanumeric string for a modulo-97 check: A = 10 ... Z = 35. */
function mod97(value: string): number {
  let remainder = 0;
  for (const char of value) {
    const digits = /[0-9]/u.test(char) ? char : String(char.charCodeAt(0) - 55);
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

/** An IBAN without spaces whose check digits hold (ISO 13616). */
export function isPhisBillingIban(value: string): boolean {
  return /^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/u.test(value) && mod97(`${value.slice(4)}${value.slice(0, 4)}`) === 1;
}

/** A Swiss QR-IBAN: a CH or LI IBAN whose institution id lies in 30000-31999 (it requires a QR reference). */
export function isPhisBillingQrIban(iban: string): boolean {
  return /^(CH|LI)[0-9]{2}3[01][0-9]{3}/u.test(iban);
}

/** A Swiss QR reference: 27 digits, the last the recursive modulo 10 check digit of the first 26. */
export function isPhisBillingQrReference(value: string): boolean {
  if (!/^[0-9]{27}$/u.test(value)) return false;
  const table = [0, 9, 4, 6, 8, 2, 7, 1, 3, 5];
  let carry = 0;
  for (const digit of value.slice(0, 26)) carry = table[(carry + Number(digit)) % 10]!;
  return (10 - carry) % 10 === Number(value[26]);
}

/** An ISO 11649 creditor reference: `RF`, two check digits and 1 to 21 letters or digits, modulo 97 equal to 1. */
export function isPhisBillingIso11649(value: string): boolean {
  return /^RF[0-9]{2}[A-Z0-9]{1,21}$/u.test(value) && mod97(`${value.slice(4)}${value.slice(0, 4)}`) === 1;
}

/** A reference as printed, compared without the spaces it is printed in groups with. */
export const phisBillingCompactReference = (value: string) => value.replace(/ /gu, "").toUpperCase();

/** What the payment code is checked against: the document's own instructions. */
export type PhisBillingPaymentCodeFacts = {
  currency: string;
  iban: string | null;
  reference: string | null;
  referenceType: PhisBillingReferenceType;
};

/**
 * A payment code, or the reason it is not one. `null` for a sound one. A scheme Core does not know is refused
 * here: it cannot check what it does not know, and keeps nothing unchecked.
 */
export function phisBillingPaymentCodeIssue(code: PhisBillingPaymentCode, facts: PhisBillingPaymentCodeFacts): string | null {
  if (!PHIS_BILLING_PAYMENT_CODE_SCHEMES.includes(code.scheme)) return `scheme is one of ${PHIS_BILLING_PAYMENT_CODE_SCHEMES.join(", ")}.`;
  if (typeof code.payload !== "string" || code.payload.length === 0) return "payload is the code as encoded.";
  const max = PHIS_BILLING_PAYMENT_CODE_MAX_BYTES[code.scheme];
  if (Buffer.byteLength(code.payload, "utf8") > max) return `payload is at most ${max} bytes for ${code.scheme}.`;
  // Lines end in LF or CR LF; no other control character belongs in either scheme.
  if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/u.test(code.payload)) return "payload holds a control character.";
  const lines = code.payload.split(/\r?\n/u);
  return code.scheme === "swiss-qr-bill" ? swissQrIssue(lines, facts) : epcIssue(lines, facts);
}

/** Swiss Payment Standards, QR bill 2.x: header, IBAN, currency, reference type and reference, trailer. */
function swissQrIssue(lines: readonly string[], facts: PhisBillingPaymentCodeFacts): string | null {
  if (lines[0] !== "SPC" || lines[1] !== "0200" || lines[2] !== "1") return "a Swiss QR bill starts SPC, 0200, 1.";
  if (lines.length < 31 || lines[30] !== "EPD") return "a Swiss QR bill has its 31 fields and ends its payment part with EPD.";
  const iban = lines[3] ?? "";
  if (!isPhisBillingIban(iban) || !/^(CH|LI)/u.test(iban)) return "a Swiss QR bill names a Swiss or Liechtenstein IBAN.";
  if (facts.iban !== iban) return "a Swiss QR bill names the IBAN the document prints.";
  if (lines[19] !== facts.currency || (lines[19] !== "CHF" && lines[19] !== "EUR")) return "a Swiss QR bill is in CHF or EUR, the document's currency.";
  const types = { "qr-reference": "QRR", iso11649: "SCOR", none: "NON" } as const;
  if (lines[27] !== types[facts.referenceType]) return `a Swiss QR bill's reference type is ${types[facts.referenceType]}, as the document's referenceType.`;
  const reference = lines[28] ?? "";
  if (facts.referenceType === "none" ? reference !== "" : reference !== phisBillingCompactReference(facts.reference ?? "")) {
    return "a Swiss QR bill carries the reference the document prints.";
  }
  return null;
}

/** EPC069-12 SEPA credit transfer: header, version, character set, identification, IBAN, amount's currency, reference. */
function epcIssue(lines: readonly string[], facts: PhisBillingPaymentCodeFacts): string | null {
  if (lines[0] !== "BCD" || (lines[1] !== "001" && lines[1] !== "002") || !/^[1-8]$/u.test(lines[2] ?? "") || lines[3] !== "SCT") {
    return "an EPC code starts BCD, 001 or 002, a character set 1 to 8, and SCT.";
  }
  if (lines.length < 7 || lines.length > 12) return "an EPC code has 7 to 12 lines.";
  if (lines[1] === "001" && !lines[4]) return "an EPC code of version 001 names the BIC.";
  if (!lines[5]) return "an EPC code names the beneficiary.";
  const iban = lines[6] ?? "";
  if (!isPhisBillingIban(iban) || facts.iban !== iban) return "an EPC code names the IBAN the document prints.";
  if (facts.currency !== "EUR" || (lines[7] && !/^EUR[0-9]{1,9}(\.[0-9]{1,2})?$/u.test(lines[7]))) return "an EPC code is in EUR, the document's currency.";
  if (lines[9] && lines[10]) return "an EPC code carries a structured or an unstructured remittance, not both.";
  const structured = lines[9] ?? "";
  if (facts.referenceType === "iso11649" ? structured !== phisBillingCompactReference(facts.reference ?? "") : structured !== "") {
    return "an EPC code carries the ISO 11649 reference the document prints as its structured remittance, and no other.";
  }
  return null;
}
