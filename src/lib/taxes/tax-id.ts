import type { PhisTaxIdCheck, PhisTaxIdType } from "@phis/contracts/taxes";

/**
 * Core's own check of a tax id at the level `format` (TAXES.md section 8): well formed for its country, and
 * its check digit right where this module knows the country's rule. Offline, in Core, whatever the profile's
 * engine. The level `registry` (VIES, the Swiss UID register) is the later step of section 19; its seam is
 * `phisTaxIdRegistryFor` below.
 */

export const PHIS_TAX_ID_TYPES: readonly PhisTaxIdType[] = ["eu_vat", "ch_vat"];

/**
 * The member states an `eu_vat` id is checked for, with the prefix the id carries (Greece's is `EL`) and the
 * shape of what follows it (the Commission's VIES formats). Northern Ireland's `XI` ids are not taken: the
 * customer's country there is `GB`, which this table does not name.
 */
const EU_VAT_FORMATS: Readonly<Record<string, { prefix: string; body: RegExp }>> = {
  AT: { prefix: "AT", body: /^U[0-9]{8}$/ },
  BE: { prefix: "BE", body: /^[01][0-9]{9}$/ },
  BG: { prefix: "BG", body: /^[0-9]{9,10}$/ },
  CY: { prefix: "CY", body: /^[0-9]{8}[A-Z]$/ },
  CZ: { prefix: "CZ", body: /^[0-9]{8,10}$/ },
  DE: { prefix: "DE", body: /^[0-9]{9}$/ },
  DK: { prefix: "DK", body: /^[0-9]{8}$/ },
  EE: { prefix: "EE", body: /^[0-9]{9}$/ },
  ES: { prefix: "ES", body: /^[A-Z0-9][0-9]{7}[A-Z0-9]$/ },
  FI: { prefix: "FI", body: /^[0-9]{8}$/ },
  FR: { prefix: "FR", body: /^[A-HJ-NP-Z0-9]{2}[0-9]{9}$/ },
  GR: { prefix: "EL", body: /^[0-9]{9}$/ },
  HR: { prefix: "HR", body: /^[0-9]{11}$/ },
  HU: { prefix: "HU", body: /^[0-9]{8}$/ },
  IE: { prefix: "IE", body: /^([0-9]{7}[A-W][A-I]?|[0-9][A-Z+*][0-9]{5}[A-W])$/ },
  IT: { prefix: "IT", body: /^[0-9]{11}$/ },
  LT: { prefix: "LT", body: /^([0-9]{9}|[0-9]{12})$/ },
  LU: { prefix: "LU", body: /^[0-9]{8}$/ },
  LV: { prefix: "LV", body: /^[0-9]{11}$/ },
  MT: { prefix: "MT", body: /^[0-9]{8}$/ },
  NL: { prefix: "NL", body: /^[0-9]{9}B[0-9]{2}$/ },
  PL: { prefix: "PL", body: /^[0-9]{10}$/ },
  PT: { prefix: "PT", body: /^[0-9]{9}$/ },
  RO: { prefix: "RO", body: /^[1-9][0-9]{1,9}$/ },
  SE: { prefix: "SE", body: /^[0-9]{10}01$/ },
  SI: { prefix: "SI", body: /^[1-9][0-9]{7}$/ },
  SK: { prefix: "SK", body: /^[1-9][0-9]{9}$/ },
};

const digits = (value: string) => [...value].map(Number);
const weighted = (values: readonly number[], weights: readonly number[]) => weights.reduce((sum, weight, index) => sum + weight * values[index]!, 0);

function luhn(value: string): boolean {
  let sum = 0;
  const list = digits(value).reverse();
  list.forEach((digit, index) => {
    if (index % 2 === 1) { const doubled = digit * 2; sum += doubled > 9 ? doubled - 9 : doubled; }
    else sum += digit;
  });
  return sum % 10 === 0;
}

function mod97(value: string): number {
  let rest = 0;
  for (const char of value) rest = (rest * 10 + Number(char)) % 97;
  return rest;
}

/**
 * The check digit rules this module knows, per country, over the id without its prefix. A country without
 * an entry is checked for its format only; an entry answers whether the check digit is right.
 */
const EU_VAT_CHECKS: Readonly<Record<string, (body: string) => boolean>> = {
  AT(body) {
    const d = digits(body.slice(1));
    let sum = 0;
    for (let i = 0; i < 7; i += 1) {
      if (i % 2 === 0) sum += d[i]!;
      else { const doubled = d[i]! * 2; sum += Math.trunc(doubled / 10) + (doubled % 10); }
    }
    return (10 - ((sum + 4) % 10)) % 10 === d[7];
  },
  BE: body => 97 - (Number(body.slice(0, 8)) % 97) === Number(body.slice(8)),
  DE(body) {
    // ISO 7064 MOD 11,10.
    const d = digits(body);
    let product = 10;
    for (let i = 0; i < 8; i += 1) {
      let sum = (d[i]! + product) % 10;
      if (sum === 0) sum = 10;
      product = (2 * sum) % 11;
    }
    const check = 11 - product;
    return (check === 10 ? 0 : check) === d[8];
  },
  DK: body => weighted(digits(body), [2, 7, 6, 5, 4, 3, 2, 1]) % 11 === 0,
  FI(body) {
    const d = digits(body);
    const rest = weighted(d, [7, 9, 10, 5, 8, 4, 2]) % 11;
    if (rest === 1) return false;
    return (rest === 0 ? 0 : 11 - rest) === d[7];
  },
  FR(body) {
    // Only the numeric key has a published rule; an alphanumeric key is checked for its format.
    if (!/^[0-9]{2}/.test(body)) return true;
    return (12 + 3 * (Number(body.slice(2)) % 97)) % 97 === Number(body.slice(0, 2));
  },
  IT: body => luhn(body),
  LU: body => Number(body.slice(0, 6)) % 89 === Number(body.slice(6)),
  NL(body) {
    // The number of a company (weights 9..2, the ninth digit), or since 2020 a sole proprietor's (ISO 7064 MOD 97-10 over "NL" and the id).
    const d = digits(body.slice(0, 9));
    const company = weighted(d, [9, 8, 7, 6, 5, 4, 3, 2]) % 11;
    if (company !== 10 && company === d[8]) return true;
    const numeric = `2321${body.slice(0, 9)}11${body.slice(10)}`;
    return mod97(numeric) === 1;
  },
  PL(body) {
    const d = digits(body);
    const check = weighted(d, [6, 5, 7, 2, 3, 4, 5, 6, 7]) % 11;
    return check !== 10 && check === d[9];
  },
  PT(body) {
    const d = digits(body);
    const check = 11 - (weighted(d, [9, 8, 7, 6, 5, 4, 3, 2]) % 11);
    return (check >= 10 ? 0 : check) === d[8];
  },
  SE: body => luhn(body.slice(0, 10)),
  SI(body) {
    const d = digits(body);
    const check = 11 - (weighted(d, [8, 7, 6, 5, 4, 3, 2]) % 11);
    if (check === 11) return false;
    return (check === 10 ? 0 : check) === d[7];
  },
};

/** The Swiss UID (`CHE-123.456.789`): eight digits weighted 5,4,3,2,7,6,5,4 and a check digit modulo 11. */
function chUidValid(body: string): boolean {
  const d = digits(body);
  const check = 11 - (weighted(d, [5, 4, 3, 2, 7, 6, 5, 4]) % 11);
  if (check === 10) return false;
  return (check === 11 ? 0 : check) === d[8];
}

/** What an id is reduced to before it is checked and kept: upper case, without blanks, dots and dashes. */
function compact(value: string) {
  return value.toUpperCase().replace(/[\s.\-]/g, "");
}

/**
 * The countries a `ch_vat` id is taken for: Switzerland and Liechtenstein form one VAT area (owner, 2026-12-06,
 * answer 4). Liechtenstein's own five-digit MWST number is not taken: no official text could be read that
 * settles its format (llv.li refuses automated reading), so a customer in Liechtenstein is checked against the
 * Swiss UID, which a Liechtenstein firm may also hold (see TAXES.md section 8).
 */
const CH_VAT_COUNTRIES: readonly string[] = ["CH", "LI"];

/**
 * The format check: the id as Core keeps it (compact, upper case) and whether it is well formed with a right
 * check digit for `country`. An id of another country than the one named is `invalid`: a reverse charge is
 * decided for the customer's country, and the id has to be of it -- a `ch_vat` id is of the VAT area CH/LI.
 */
export function checkPhisTaxIdFormat(type: PhisTaxIdType, value: string, country: string): { value: string; result: "valid" | "invalid" } {
  let id = compact(value);
  if (type === "ch_vat") {
    // A Swiss UID as printed for VAT carries the register's suffix ("MWST", "TVA", "IVA", "VAT").
    id = id.replace(/(MWST|TVA|IVA|VAT)$/, "");
    const valid = CH_VAT_COUNTRIES.includes(country) && /^CHE[0-9]{9}$/.test(id) && chUidValid(id.slice(3));
    return { value: id, result: valid ? "valid" : "invalid" };
  }
  const format = EU_VAT_FORMATS[country];
  if (!format || !id.startsWith(format.prefix)) return { value: id, result: "invalid" };
  const body = id.slice(format.prefix.length);
  const check = EU_VAT_CHECKS[country];
  return { value: id, result: format.body.test(body) && (!check || check(body)) ? "valid" : "invalid" };
}

/**
 * Which registry answers for a tax id of this type and country, as Core's settings name it (owner, decision
 * 3: whether registry checks run and which registry answers for which countries is configured by an
 * administrator in Core's Settings). This release names none: VIES and the Swiss UID register are the later
 * step of TAXES.md section 19, so a check asked at `registry` answers at `format`, which the contract allows
 * ("Lower than asked where Core's settings name no registry for the country").
 */
export function phisTaxIdRegistryFor(_type: PhisTaxIdType, _country: string): NonNullable<PhisTaxIdCheck["registry"]>["source"] | null {
  return null;
}
