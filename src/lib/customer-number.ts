/**
 * A person's customer number on a Site: the Site's customer number prefix (`sites.customer_number_prefix`,
 * trimmed and in capitals) and the account id, seven digits at least (`PHI-0001234`). Derived, never stored
 * on the account (AGENTS.md); the registration mail tells it, Core prints it on the billing documents it
 * issues (`PhisBillingDocument.customerNumber`) and `users:v1` answers it. `null` where the Site has no prefix.
 */
export function formatCustomerNumber(prefix: string | null | undefined, userId: number): string | null {
  const normalized = normalizePrefix(prefix);
  return normalized ? `${normalized}-${String(userId).padStart(7, "0")}` : null;
}

/** The highest account id (`user_accounts.id`, INT). */
const USER_ID_MAX = 2_147_483_647;

/**
 * The account a typed customer number of this Site names, for a search that finds the person by it: the
 * Site's prefix in any case, the hyphen optional, then the digits (`PHI-0001234`, `phi1234`), surrounding
 * spaces ignored. `null` for anything else -- another Site's prefix, no prefix on the Site, text after the
 * digits, an id no account can have -- which then names nobody by number.
 */
export function parseCustomerNumber(prefix: string | null | undefined, input: string): number | null {
  const normalized = normalizePrefix(prefix);
  const value = input.trim().toUpperCase();
  if (!normalized || !value.startsWith(normalized)) return null;
  const digits = value.slice(normalized.length).replace(/^-/u, "");
  if (!/^[0-9]{1,10}$/u.test(digits)) return null;
  const userId = Number(digits);
  return userId >= 1 && userId <= USER_ID_MAX ? userId : null;
}

function normalizePrefix(prefix: string | null | undefined) {
  return prefix?.trim().toUpperCase() ?? "";
}
