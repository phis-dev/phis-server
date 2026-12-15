import "server-only";

import { randomUUID } from "node:crypto";

import { getPool, withTransaction } from "@/lib/db";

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
  // One key for both kinds of claim: an id a hook took while it had opted in to redelivery stays taken
  // when a later version of the Add-on drops the opt-in.
  const { rows } = await getPool().query<{ received_at: string }>(
    `INSERT INTO phis.addon_hook_deliveries (addon_id, delivery_id)
     SELECT $1::varchar, $2::varchar
      WHERE NOT EXISTS (
        SELECT 1 FROM phis.addon_hook_delivery_attempts
         WHERE addon_id = $1::varchar AND delivery_id = $2::varchar)
     ON CONFLICT (addon_id, delivery_id) DO NOTHING
     RETURNING received_at::text AS received_at`,
    [addonId, deliveryId],
  );
  // Keep PostgreSQL's full timestamp precision; a JavaScript Date would lose microseconds.
  return rows[0]?.received_at ?? null;
}

/**
 * Release this attempt's reservation of a hook without `deliveryRetry` after a failure -- a throw, a
 * non-2xx or invalid answer, a handler that never ran. Matched on the attempt's own `received_at`, so
 * stale cleanup cannot delete a later reservation.
 */
export async function releasePhisAddonHookDelivery(addonId: string, deliveryId: string, receivedAt: string) {
  await getPool().query(
    `DELETE FROM phis.addon_hook_deliveries
     WHERE addon_id = $1 AND delivery_id = $2 AND received_at = $3::timestamptz`,
    [addonId, deliveryId, receivedAt],
  );
}

/** `phis.addon_hook_delivery_attempts.state`: one value, not a set of yes/no columns. */
export const PhisAddonHookAttemptState = {
  /** An attempt holds the token until its lease runs out. */
  Running: 1,
  /** Released: the next signed delivery of the id takes a new token. */
  Failed: 2,
  /** 2xx or a permanent refusal: every later delivery of the id is a duplicate. */
  Completed: 3,
} as const;

export type PhisAddonHookAttemptClaim =
  /** This attempt holds the delivery; only `token` settles it. */
  | { outcome: "claimed"; token: string }
  /** Completed before, or claimed by a hook that had not opted in: acknowledge, do not handle. */
  | { outcome: "duplicate" }
  /** Another attempt holds an unexpired lease. Not done yet: the sender should ask again later. */
  | { outcome: "running"; retryAfterSeconds: number }
  /** The id was first claimed for another Site, hook or body. */
  | { outcome: "mismatch" };

/**
 * Takes a delivery of a hook with `deliveryRetry: "onFailure"`, after its signature held.
 *
 * The first claim binds the id to the Site, hook and body digest. A later one takes it over only where
 * the earlier attempt failed or its lease ran out, and only with the same binding; it gets a new token,
 * so the earlier attempt -- if it is still running somewhere -- settles nothing when it finishes.
 */
export async function claimPhisAddonHookDeliveryAttempt(input: {
  addonId: string;
  deliveryId: string;
  siteId: number;
  hookId: string;
  bodySha256: Buffer;
  leaseMs: number;
}): Promise<PhisAddonHookAttemptClaim> {
  const token = randomUUID();
  return await withTransaction(async (client) => {
    // A claim taken before the hook opted in has no outcome on record; it is never replayed.
    const legacy = await client.query(
      `SELECT 1 FROM phis.addon_hook_deliveries WHERE addon_id = $1 AND delivery_id = $2`,
      [input.addonId, input.deliveryId],
    );
    if ((legacy.rowCount ?? 0) > 0) return { outcome: "duplicate" };

    const inserted = await client.query(
      `INSERT INTO phis.addon_hook_delivery_attempts
         (addon_id, delivery_id, site_id, hook_id, body_sha256, state, token, lease_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + make_interval(secs => $8::double precision / 1000))
       ON CONFLICT (addon_id, delivery_id) DO NOTHING`,
      [input.addonId, input.deliveryId, input.siteId, input.hookId, input.bodySha256,
        PhisAddonHookAttemptState.Running, token, input.leaseMs],
    );
    if ((inserted.rowCount ?? 0) > 0) return { outcome: "claimed", token };

    const { rows } = await client.query<{
      site_id: number; hook_id: string; body_sha256: Buffer; state: number; lease_seconds: number | null;
    }>(
      `SELECT site_id, hook_id, body_sha256, state,
              CEIL(EXTRACT(EPOCH FROM (lease_until - NOW())))::int AS lease_seconds
         FROM phis.addon_hook_delivery_attempts
        WHERE addon_id = $1 AND delivery_id = $2
          FOR UPDATE`,
      [input.addonId, input.deliveryId],
    );
    const row = rows[0];
    if (!row) {
      // Pruned between the two statements: the window is a month, so this is a delivery nobody retries.
      return { outcome: "duplicate" };
    }
    if (row.site_id !== input.siteId || row.hook_id !== input.hookId || !row.body_sha256.equals(input.bodySha256)) {
      return { outcome: "mismatch" };
    }
    if (row.state === PhisAddonHookAttemptState.Completed) return { outcome: "duplicate" };
    if (row.state === PhisAddonHookAttemptState.Running && (row.lease_seconds ?? 0) > 0) {
      return { outcome: "running", retryAfterSeconds: Math.max(1, row.lease_seconds ?? 1) };
    }
    await client.query(
      `UPDATE phis.addon_hook_delivery_attempts
          SET state = $3, token = $4,
              lease_until = NOW() + make_interval(secs => $5::double precision / 1000),
              attempts = attempts + 1
        WHERE addon_id = $1 AND delivery_id = $2`,
      [input.addonId, input.deliveryId, PhisAddonHookAttemptState.Running, token, input.leaseMs],
    );
    return { outcome: "claimed", token };
  });
}

/**
 * Settles an attempt when its handler has really ended -- also one that ran past `timeoutMs`: `complete`
 * after a 2xx or a permanent refusal, `release` after a throw, an invalid answer or a retryable status.
 * Only the token the claim handed out settles; answers whether it still held.
 */
export async function settlePhisAddonHookDeliveryAttempt(input: {
  addonId: string;
  deliveryId: string;
  token: string;
  settlement: "complete" | "release";
}): Promise<boolean> {
  const complete = input.settlement === "complete";
  const { rowCount } = await getPool().query(
    `UPDATE phis.addon_hook_delivery_attempts
        SET state = $4, token = NULL, lease_until = NULL,
            completed_at = CASE WHEN $5::boolean THEN NOW() ELSE NULL END
      WHERE addon_id = $1 AND delivery_id = $2 AND token = $3::uuid AND state = $6`,
    [input.addonId, input.deliveryId, input.token,
      complete ? PhisAddonHookAttemptState.Completed : PhisAddonHookAttemptState.Failed,
      complete, PhisAddonHookAttemptState.Running],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Keeps an attempt's lease while its handler still runs past `timeoutMs`: the timeout ends Core's wait,
 * not the attempt, which settles only when the handler does. Never shortens a lease; answers whether the
 * token still holds (false: settled, or taken over after the lease ran out -- stop renewing).
 */
export async function renewPhisAddonHookDeliveryAttempt(input: {
  addonId: string;
  deliveryId: string;
  token: string;
  leaseMs: number;
}): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE phis.addon_hook_delivery_attempts
        SET lease_until = GREATEST(lease_until, NOW() + make_interval(secs => $4::double precision / 1000))
      WHERE addon_id = $1 AND delivery_id = $2 AND token = $3::uuid AND state = $5`,
    [input.addonId, input.deliveryId, input.token, input.leaseMs, PhisAddonHookAttemptState.Running],
  );
  return (rowCount ?? 0) > 0;
}

/*
 * What removes these rows is the Core job `hook-deliveries.prune`, not anything here.
 *
 * Cleanup nobody is waiting for is the scheduler's, and the one function behind that job -- and behind
 * the same step of `phis maintain`, run by hand -- states the retention window (`src/db/maintenance.mts`).
 * A prune function here would be the second place that window is written down.
 */
