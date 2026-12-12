import "server-only";

import { getPool } from "@/lib/db";

/**
 * Reservations and successful signed deliveries this server has already taken.
 *
 * A sender may retry when it is unsure a delivery arrived, and the retry carries the first attempt's
 * id. Recognising it here is what keeps one webhook from becoming two messages in somebody's thread,
 * and it is done once for every Add-on rather than in each handler.
 */

/**
 * Takes the delivery, or reports that it was already taken.
 *
 * The insert is the claim. Two instances handed the same retry at the same moment both reach this
 * statement, and exactly one of them inserts a row -- which is the answer the primary key gives for
 * free and that a read followed by a write would not.
 */
export async function claimPhisAddonHookDelivery(addonId: string, deliveryId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ received_at: string }>(
    `INSERT INTO phis.addon_hook_deliveries (addon_id, delivery_id)
     VALUES ($1, $2)
     ON CONFLICT (addon_id, delivery_id) DO NOTHING
     RETURNING received_at::text AS received_at`,
    [addonId, deliveryId],
  );
  // Keep PostgreSQL's full timestamp precision; a JavaScript Date would lose microseconds.
  return rows[0]?.received_at ?? null;
}

/** Release only this attempt's reservation; a later claim must survive stale cleanup. */
export async function releasePhisAddonHookDelivery(addonId: string, deliveryId: string, receivedAt: string) {
  await getPool().query(
    `DELETE FROM phis.addon_hook_deliveries
     WHERE addon_id = $1 AND delivery_id = $2 AND received_at = $3::timestamptz`,
    [addonId, deliveryId, receivedAt],
  );
}

/*
 * What removes these rows is the Core job `hook-deliveries.prune`, not anything here.
 *
 * Cleanup nobody is waiting for is the scheduler's, and the one function behind that job -- and behind
 * the same step of `phis maintain`, run by hand -- states the retention window (`src/db/maintenance.mts`).
 * A prune function here would be the second place that window is written down.
 */
