import "server-only";

import { getPool, withTransaction } from "@/lib/db";
import {
  discardPhiMediaAssets,
  type PhiDiscardedMediaObject,
  type PhiMediaDiscardResult,
} from "./media-discard-assets.mts";

/**
 * Taking Media Assets out of the database and writing down the objects they stood for.
 *
 * The store cannot take part in a transaction. Whatever order rows are removed in, the object is the
 * last step and the first that can fail on its own -- and the moment the Asset row is gone, the storage
 * key is gone with it, so nothing can name the object again. What is left is a file no query can find,
 * counted against nothing and indistinguishable from one still in use.
 *
 * So the key is written down in the same transaction that removes the row, and the removal that follows
 * clears the note. A note that survives is a retry, and the list of them is short enough to read
 * directly -- which is the difference that matters: the alternative is asking a Space which of its
 * files nothing points at, and that question costs the whole Space every time it is asked.
 */

export { discardPhiMediaAssets, type PhiDiscardedMediaObject, type PhiMediaDiscardResult };

/**
 * The same discard, in a transaction of its own, for a caller that has no client to lend it.
 *
 * A single-Asset deletion has nothing else to sit inside, and the transaction is still what makes the
 * note and the removed row one fact. It belongs here rather than at the caller because that is where
 * `BEGIN` is allowed to be written: the boundary in AGENTS.md puts database execution under `src/db/`,
 * and a transaction is execution.
 */
export async function discardPhiMediaAssetsInTransaction(
  input: { siteId: number; assetIds: readonly number[] },
): Promise<PhiMediaDiscardResult> {
  return withTransaction(async (client) => {
    const discarded = await discardPhiMediaAssets(client, input);
    return discarded;
  });
}

/**
 * The oldest notes still standing, for a caller about to talk to the store anyway.
 *
 * Bounded and ordered, because this is meant to be paid for by an ordinary request: an indexed read of
 * a handful of rows costs what it costs whether the list is empty or long, and the debt drains at the
 * rate things are deleted rather than waiting for somebody to run a command.
 */
export async function readPhiDiscardedMediaObjects(
  siteId: number,
  limit: number,
): Promise<PhiDiscardedMediaObject[]> {
  const { rows } = await getPool().query<{
    id: string; storage_profile_id: number; storage_key: string;
  }>(
    `SELECT id, storage_profile_id, storage_key
       FROM phis.media_discarded_objects
      WHERE site_id = $1
      ORDER BY discarded_at, id
      LIMIT $2`,
    [siteId, limit],
  );
  return rows.map((row) => ({
    id: String(row.id),
    storageProfileId: row.storage_profile_id,
    storageKey: row.storage_key,
  }));
}

/** Clears the notes for objects the store no longer has. */
export async function forgetPhiDiscardedMediaObjects(ids: readonly string[]) {
  if (ids.length === 0) {
    return 0;
  }
  const { rowCount } = await getPool().query(
    `DELETE FROM phis.media_discarded_objects WHERE id = ANY($1::bigint[])`,
    [ids],
  );
  return rowCount ?? 0;
}
