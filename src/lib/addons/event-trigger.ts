import "server-only";

/**
 * Asking for the outbox to be drained, from below the Add-on machinery.
 *
 * The thread writer is the thing that knows a commit happened, and it lives in `src/db`. The deliverer
 * needs the loaded runtime and the capability builder, which reach back into `src/db/threads` -- so an
 * import from there to the deliverer would close a cycle through five modules. The import is made when
 * the drain runs instead, which is also the only moment the Add-on machinery is wanted at all.
 *
 * Nothing waits for it and nothing sees it fail. The row is already in the outbox; this is the attempt
 * that saves a person from waiting for the next `phis addon job run`, not the one that has to succeed.
 */
export function schedulePhisAddonEventDelivery(siteId: number) {
  void (async () => {
    const { drainPhisAddonEventsForSite } = await import("./event-delivery.ts");
    await drainPhisAddonEventsForSite(siteId, { afterCommit: true });
  })().catch(() => {
    // `drainPhisAddonEventsForSite` logs its own failures; what is left here is the import itself
    // failing, which would mean this build has no Add-on machinery at all.
  });
}

/**
 * After a write that may have moved what group rules give (`entitlement-group-rules.mts`): their owed
 * `entitlement.changed` written to the outbox for this Site, then the drain. Called after the commit, by the
 * membership, edge and retirement writes and the rules' own; the database layer marks the events owed because
 * it cannot read the listeners. Nothing waits for it: what is still owed is written by `entitlements.expire`.
 */
export function schedulePhisGroupRuleAnnouncement(siteId: number) {
  void (async () => {
    const [{ announcePhisGroupRuleEntitlements }, { listPhisEntitlementListeners }, { getPool }] = await Promise.all([
      import("@/db/entitlement-group-rules.mts"),
      import("./entitlements-capability.ts"),
      import("@/lib/db"),
    ]);
    const sites = await announcePhisGroupRuleEntitlements(getPool(), { listeners: listPhisEntitlementListeners(), siteId });
    if (sites.length > 0) schedulePhisAddonEventDelivery(siteId);
  })().catch(async (error: unknown) => {
    const { logRuntimeEvent } = await import("@/lib/log");
    logRuntimeEvent("error", "entitlement.group_rule.announce_failed", {
      message: error instanceof Error ? error.message : "The events of group rules could not be written.",
      meta: { siteId },
    });
  });
}
