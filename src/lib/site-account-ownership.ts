/*
 * An account is global: one address, one password, one set of linked sign-ins, whichever Sites it belongs
 * to. A Site Admin governs all of it only while it belongs to their Site alone -- the Admin role grants no
 * cross-Site authority (AUTHORIZATION.md §3). Once other Sites share it, this Site keeps what is its own,
 * the membership with its roles and enabled state, and the person keeps the rest.
 */
export function isPhiAccountOwnedBySite(account: { siteIds: readonly number[] }, siteId: number) {
  return account.siteIds.length === 1 && account.siteIds[0] === siteId;
}
