/**
 * A person's customer number on a Site: the Site's customer number prefix (`sites.customer_number_prefix`,
 * trimmed and in capitals) and the account id, seven digits at least (`PHI-0001234`). Derived, never stored
 * on the account (AGENTS.md); the registration mail tells it, and Core prints it on the billing documents it
 * issues (`PhisBillingDocument.customerNumber`). `null` where the Site has no prefix.
 */
export function formatCustomerNumber(prefix: string | null | undefined, userId: number): string | null {
  const normalized = prefix?.trim().toUpperCase() ?? "";
  return normalized ? `${normalized}-${String(userId).padStart(7, "0")}` : null;
}
