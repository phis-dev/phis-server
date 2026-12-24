/*
 * Add-ons a Site Admin asked the operator for (`phis.site_addon_requests`). Plain `.mts` with the queryable
 * passed in, so the operator's `phis addon requests` and the server share it.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { PhisSiteAddonRequestFlag, type PhisSiteAddonRequestView } from "@phis/contracts/addon";

type Queryable = Pick<Pool | PoolClient, "query">;

type RequestRow = {
  id: string;
  addon_id: string;
  note: string;
  answer: string | null;
  requested_by: number | null;
  requester_name: string | null;
  created_at: Date | string;
  closed_at: Date | string | null;
  flags: number;
};

export type PhisSiteAddonRequestRecord = Omit<PhisSiteAddonRequestView, "name">;

const COLUMNS = `request.id, request.addon_id, request.note, request.answer, request.requested_by,
  request.created_at, request.closed_at, request.flags,
  COALESCE(profile.display_name, NULLIF(concat_ws(' ', profile.first_name, profile.last_name), ''),
           account.email_normalized) AS requester_name`;

const iso = (value: Date | string) => new Date(value).toISOString();

function mapRequest(row: RequestRow): PhisSiteAddonRequestRecord {
  return {
    id: row.id,
    addonId: row.addon_id,
    note: row.note,
    answer: row.answer,
    requestedBy: row.requested_by === null ? null : { userId: row.requested_by, name: row.requester_name ?? "" },
    createdAt: iso(row.created_at),
    closedAt: row.closed_at === null ? null : iso(row.closed_at),
    flags: row.flags,
  };
}

export const PHIS_SITE_ADDON_REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The bounds of one Site: open requests, requests made within 24 hours, and the rows a list answers. */
export const PHIS_SITE_ADDON_REQUESTS_OPEN_MAX = 10;
export const PHIS_SITE_ADDON_REQUESTS_PER_DAY_MAX = 20;
export const PHIS_SITE_ADDON_REQUESTS_LISTED_MAX = 100;
export const PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX = 500;

/** The Site's newest requests, open and closed, at most `PHIS_SITE_ADDON_REQUESTS_LISTED_MAX`. */
export async function listPhisSiteAddonRequestsWithDb(db: Queryable, siteId: number) {
  const { rows } = await db.query<RequestRow>(
    `SELECT ${COLUMNS} FROM phis.site_addon_requests AS request
     LEFT JOIN phis.user_account_directory AS account ON account.id = request.requested_by
     LEFT JOIN phis.user_profiles AS profile ON profile.user_id = request.requested_by
     WHERE request.site_id = $1
     ORDER BY request.created_at DESC, request.id
     LIMIT ${PHIS_SITE_ADDON_REQUESTS_LISTED_MAX}`,
    [siteId],
  );
  return rows.map(mapRequest);
}

/**
 * For the operator: the open ones, or with `all` every one, of one Site or of all -- the newest
 * `PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX`, oldest of them first.
 */
export async function listPhisOperatorAddonRequestsWithDb(db: Queryable, input: { siteId: number | null; all: boolean }) {
  const { rows } = await db.query<RequestRow & { site_key: string }>(
    `SELECT ${COLUMNS}, site.key AS site_key FROM phis.site_addon_requests AS request
     JOIN phis.sites AS site ON site.id = request.site_id
     LEFT JOIN phis.user_account_directory AS account ON account.id = request.requested_by
     LEFT JOIN phis.user_profiles AS profile ON profile.user_id = request.requested_by
     WHERE ($1::smallint IS NULL OR request.site_id = $1::smallint) AND ($2 OR request.closed_at IS NULL)
     ORDER BY request.created_at DESC, request.id DESC
     LIMIT ${PHIS_OPERATOR_ADDON_REQUESTS_LISTED_MAX}`,
    [input.siteId, input.all],
  );
  return rows.reverse().map((row) => ({ site: row.site_key, ...mapRequest(row) }));
}

/**
 * A new open request, or why none: `already_requested` where one for this Add-on is open, `too_many_open` or
 * `too_many_today` at the Site's bounds. Takes a client inside a transaction: the Site's requests are locked
 * for it, so two calls cannot both take the last place.
 */
export async function createPhisSiteAddonRequestWithDb(
  client: Queryable,
  input: { siteId: number; addonId: string; userId: number; note: string },
): Promise<
  | { ok: true; request: PhisSiteAddonRequestRecord }
  | { ok: false; reason: "already_requested" | "too_many_open" | "too_many_today" }
> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('phis.site_addon_requests'), $1::int)`, [input.siteId]);
  const { rows: [held] } = await client.query<{ same: number; open: number; today: number }>(
    `SELECT COUNT(*) FILTER (WHERE closed_at IS NULL AND addon_id = $2)::int AS same,
            COUNT(*) FILTER (WHERE closed_at IS NULL)::int AS open,
            COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS today
     FROM phis.site_addon_requests WHERE site_id = $1`,
    [input.siteId, input.addonId],
  );
  if (held!.same > 0) return { ok: false, reason: "already_requested" };
  if (held!.open >= PHIS_SITE_ADDON_REQUESTS_OPEN_MAX) return { ok: false, reason: "too_many_open" };
  if (held!.today >= PHIS_SITE_ADDON_REQUESTS_PER_DAY_MAX) return { ok: false, reason: "too_many_today" };
  const { rows } = await client.query<RequestRow>(
    `WITH made AS (
       INSERT INTO phis.site_addon_requests (id, site_id, addon_id, requested_by, note)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *
     )
     SELECT ${COLUMNS} FROM made AS request
     LEFT JOIN phis.user_account_directory AS account ON account.id = request.requested_by
     LEFT JOIN phis.user_profiles AS profile ON profile.user_id = request.requested_by`,
    [randomUUID(), input.siteId, input.addonId, input.userId, input.note],
  );
  return { ok: true, request: mapRequest(rows[0]!) };
}

export async function withdrawPhisSiteAddonRequestWithDb(
  db: Queryable,
  input: { siteId: number; id: string },
): Promise<"withdrawn" | "closed" | "not_found"> {
  if (!PHIS_SITE_ADDON_REQUEST_ID_PATTERN.test(input.id)) return "not_found";
  const updated = await db.query(
    `UPDATE phis.site_addon_requests SET flags = $3, closed_at = NOW()
     WHERE id = $1 AND site_id = $2 AND closed_at IS NULL`,
    [input.id, input.siteId, PhisSiteAddonRequestFlag.Withdrawn],
  );
  if ((updated.rowCount ?? 0) > 0) return "withdrawn";
  const found = await db.query(
    `SELECT 1 FROM phis.site_addon_requests WHERE id = $1 AND site_id = $2`,
    [input.id, input.siteId],
  );
  return found.rows.length > 0 ? "closed" : "not_found";
}

/**
 * The operator's answer to an open request: a text the Site Admin reads. `decline` closes it as declined;
 * without, it stays open. False where no open request has that id.
 */
export async function answerPhisSiteAddonRequestWithDb(
  db: Queryable,
  input: { id: string; text: string | null; decline: boolean },
) {
  if (!PHIS_SITE_ADDON_REQUEST_ID_PATTERN.test(input.id)) return false;
  const { rowCount } = await db.query(
    `UPDATE phis.site_addon_requests
     SET answer = COALESCE($2, answer),
         flags = CASE WHEN $3 THEN $4::int ELSE flags END,
         closed_at = CASE WHEN $3 THEN NOW() ELSE closed_at END
     WHERE id = $1 AND closed_at IS NULL`,
    [input.id, input.text, input.decline, PhisSiteAddonRequestFlag.Declined],
  );
  return (rowCount ?? 0) > 0;
}

/** Enabling the Add-on for the Site closes its open request as fulfilled. Answers how many it closed. */
export async function fulfilPhisSiteAddonRequestsWithDb(db: Queryable, input: { siteId: number; addonId: string }) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_addon_requests SET flags = $3, closed_at = NOW()
     WHERE site_id = $1 AND addon_id = $2 AND closed_at IS NULL`,
    [input.siteId, input.addonId, PhisSiteAddonRequestFlag.Fulfilled],
  );
  return rowCount ?? 0;
}
