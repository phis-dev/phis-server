import type { Pool, PoolClient } from "pg";

/**
 * The Site's nesting lock (`site-group-nesting.mts`): exclusive for an edge write and for a group rule's write
 * (`entitlement-group-rules.mts`), shared for a membership or retirement write, so cycle, depth, recompute and
 * the entries group rules give always see one graph. Released at the end of the transaction.
 *
 * On its own so the group rules, which the recompute calls, can take it without importing the recompute back.
 */
export async function lockPhiGroupNesting(db: Pick<Pool | PoolClient, "query">, siteId: number, mode: "shared" | "exclusive") {
  await db.query(
    `SELECT ${mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock"}(hashtext('phis.site_group_nesting'), $1)`,
    [siteId],
  );
}
