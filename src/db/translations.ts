import { createHash } from "crypto";
import type { Pool, PoolClient } from "pg";

import { getPool, withTransaction } from "@/lib/db";
import { requirePhiTranslationLocale } from "@/lib/locale";
import { toPhiIsoString } from "@/lib/helpers/timestamp";
import { phiPrepared } from "@/lib/db-prepared";
import { notePhiTranslationUse } from "@/db/translation-usage";
import {
  computePhiMessageHash,
  createPhiGlobalCollisionError,
  createPhiSiteCollisionError,
  ensurePhiGlobalMessageId,
  ensurePhiSiteMessageId,
  normalizePhiMessageHash,
} from "@/db/translation-message.mts";

type TranslationQueryClient = Pick<Pool | PoolClient, "query">;

/**
 * Marks the current transaction as the request path filling a translation no Site holds yet.
 *
 * The change-marker triggers (`phis.tr_touch_*_marker*` in 001_create_phis.pgsql) skip such a
 * transaction: what it adds was a miss everywhere, so no Site has anything to empty, and moving the
 * marker would take its row lock and serialize every concurrent fill of a Site. Every other write moves
 * the marker. Must run inside the transaction it marks.
 */
async function markTranslationFill(client: TranslationQueryClient) {
  await client.query("SELECT set_config('phis.translation_fill', 'on', true)");
}

async function inTranslationFill<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(async (client) => {
    await markTranslationFill(client);
    const result = await work(client);
    return result;
  });
}

export function computeExternalSourceHash(msg: string) {
  return createHash("sha256").update(msg).digest("hex");
}

export type ExternalTranslationUnit = {
  msgId: number;
  canonicalMsg: string;
};

/**
 * The external units for many sources at once: one statement for the batch.
 *
 * Asked one source at a time, a page with fifty strings in a non-canonical source language waited for
 * fifty statements in a row. The answer per source is the unit, null where there is none, or an Error
 * where the hash names another source.
 */
async function findExternalTranslationUnits(input: {
  siteId?: number;
  locale: string;
  ctx: string;
  entries: ReadonlyArray<{ source: string; sourceHash: string }>;
  database?: TranslationQueryClient;
}): Promise<Map<string, ExternalTranslationUnit | null | Error>> {
  const result = new Map<string, ExternalTranslationUnit | null | Error>();
  if (input.entries.length === 0) {
    return result;
  }
  const hashes = Array.from(new Set(input.entries.map((entry) => normalizePhiMessageHash(entry.sourceHash))));
  const pool = input.database ?? getPool();
  const { rows } = input.siteId == null
    ? await pool.query<{ msg_id: number; canonical_msg: string; source: string; source_hash: string }>(
        `SELECT lang.msg_id, msg.msg AS canonical_msg, lang.translation AS source,
                encode(lang.source_hash, 'hex') AS source_hash
         FROM phis.tr_lang lang
         JOIN phis.tr_msg msg ON msg.id = lang.msg_id
         WHERE lang.locale = $1
           AND lang.source_hash = ANY(ARRAY(SELECT decode(hash, 'hex') FROM unnest($2::text[]) AS hash))
           AND msg.ctx = $3`,
        [input.locale, hashes, input.ctx],
      )
    : await pool.query<{ msg_id: number; canonical_msg: string; source: string; source_hash: string }>(
        `SELECT lang.msg_id, msg.msg AS canonical_msg, lang.translation AS source,
                encode(lang.source_hash, 'hex') AS source_hash
         FROM phis.tr_site_lang lang
         JOIN phis.tr_site_msg msg ON msg.id = lang.msg_id
         WHERE msg.site_id = $1
           AND lang.locale = $2
           AND lang.source_hash = ANY(ARRAY(SELECT decode(hash, 'hex') FROM unnest($3::text[]) AS hash))
           AND msg.ctx = $4`,
        [input.siteId, input.locale, hashes, input.ctx],
      );
  // A unit read is a message read, in the store it belongs to (db/translation-usage.ts).
  notePhiTranslationUse(input.siteId == null ? "global" : "site", rows.map((row) => row.msg_id));
  for (const entry of input.entries) {
    const hash = normalizePhiMessageHash(entry.sourceHash);
    const candidates = rows.filter((row) => row.source_hash === hash);
    const exact = candidates.find((row) => row.source === entry.source);
    result.set(
      entry.source,
      exact
        ? { msgId: exact.msg_id, canonicalMsg: exact.canonical_msg }
        : candidates.length > 0
          ? new Error("Hash collision detected for an external translation source.")
          : null,
    );
  }
  return result;
}

/** One source's unit, inside the transaction that is about to create it if it is missing. */
async function findExternalTranslationUnit(input: {
  siteId?: number;
  locale: string;
  source: string;
  ctx: string;
  sourceHash: string;
  database?: TranslationQueryClient;
}): Promise<ExternalTranslationUnit | null> {
  const unit = (await findExternalTranslationUnits({
    siteId: input.siteId,
    locale: input.locale,
    ctx: input.ctx,
    entries: [{ source: input.source, sourceHash: input.sourceHash }],
    database: input.database,
  })).get(input.source) ?? null;
  if (unit instanceof Error) {
    throw unit;
  }
  return unit;
}

export function findGlobalExternalTranslationUnits(input: {
  locale: string;
  ctx: string;
  entries: ReadonlyArray<{ source: string; sourceHash: string }>;
}) {
  return findExternalTranslationUnits(input);
}

/**
 * The Site's external units for sources that each have a context of their own -- a product's title under
 * `[extern]product <n> title` -- in one statement, the TR route's batch included (all under one context):
 * per entry, in order, the unit, null where there is none, or an Error where the hash names another source.
 */
export async function findSiteExternalTranslationUnitsByContext(input: {
  siteId: number;
  locale: string;
  entries: ReadonlyArray<{ source: string; sourceHash: string; ctx: string }>;
}): Promise<Array<ExternalTranslationUnit | null | Error>> {
  if (input.entries.length === 0) {
    return [];
  }
  const { rows } = await getPool().query<{ msg_id: number; canonical_msg: string; source: string; source_hash: string; ctx: string }>(
    `SELECT lang.msg_id, msg.msg AS canonical_msg, lang.translation AS source,
            encode(lang.source_hash, 'hex') AS source_hash, msg.ctx
     FROM phis.tr_site_lang lang
     JOIN phis.tr_site_msg msg ON msg.id = lang.msg_id
     WHERE msg.site_id = $1
       AND lang.locale = $2
       AND (lang.source_hash, msg.ctx) IN (
         SELECT decode(hash, 'hex'), ctx FROM unnest($3::text[], $4::text[]) AS wanted(hash, ctx)
       )`,
    [input.siteId, input.locale, input.entries.map((entry) => normalizePhiMessageHash(entry.sourceHash)), input.entries.map((entry) => entry.ctx)],
  );
  notePhiTranslationUse("site", rows.map((row) => row.msg_id));
  return input.entries.map((entry) => {
    const hash = normalizePhiMessageHash(entry.sourceHash);
    const candidates = rows.filter((row) => row.source_hash === hash && row.ctx === entry.ctx);
    const exact = candidates.find((row) => row.source === entry.source);
    return exact
      ? { msgId: exact.msg_id, canonicalMsg: exact.canonical_msg }
      : candidates.length > 0
        ? new Error("Hash collision detected for an external translation source.")
        : null;
  });
}

/**
 * The stored translations of the requested messages by hash: the translation, or the collision Error where
 * the catalogue holds another message under the same hash and context. The caller answers that message with
 * its source text and leaves the rest of the request alone.
 */
export async function getTranslations(
  locale: string,
  entries: Array<{ msg: string; hash: string }>,
  ctx: string,
) {
  const normalizedEntries = entries
    .map((entry) => ({
      msg: entry.msg,
      hash: normalizePhiMessageHash(entry.hash),
    }))
    .filter((entry) => entry.msg.trim());

  if (normalizedEntries.length === 0) {
    return new Map<string, string>();
  }

  const uniqueHashes = Array.from(new Set(normalizedEntries.map((entry) => entry.hash)));
  const pool = getPool();
  const { rows } = await pool.query<
    { id: number; msg_hash: string; translation: string; msg: string }
  >(
    // Compared as bytes, not as text: `encode(m.msg_hash, 'hex') = ANY(...)` computes the encoding for
    // every row of the context, and the index on the hash is never asked.
    `SELECT m.id, encode(m.msg_hash, 'hex') AS msg_hash, l.translation, m.msg
     FROM phis.tr_lang l
     JOIN phis.tr_msg m ON m.id = l.msg_id
     WHERE l.locale = $1
       AND m.ctx = $2
       AND m.msg_hash = ANY(ARRAY(SELECT decode(hash, 'hex') FROM unnest($3::text[]) AS hash))`,
    [locale, ctx, uniqueHashes],
  );

  const requestedMessageByHash = new Map(
    normalizedEntries.map((entry) => [entry.hash, entry.msg]),
  );
  const translationByHash = new Map<string, string | Error>();

  for (const row of rows) {
    const requestedMsg = requestedMessageByHash.get(row.msg_hash);
    // A stored message that shares the requested one's opening is that message's conflict alone; thrown,
    // it took every other string of the request down with it, and a reworded Widget label broke the Builder.
    if (requestedMsg && requestedMsg !== row.msg) {
      translationByHash.set(row.msg_hash, createPhiGlobalCollisionError(requestedMsg, ctx, row.msg_hash, row.msg));
      continue;
    }

    translationByHash.set(row.msg_hash, row.translation);
  }
  notePhiTranslationUse("global", rows.map((row) => row.id));

  return translationByHash;
}

/**
 * The stored change markers of the global store and of one Site's store, or null for a store nothing
 * has changed yet. Maintained by triggers in 001_create_phis.pgsql; read as text because only equality
 * means anything.
 */
/**
 * Which of these messages the global catalogue already holds, by hash.
 *
 * `getTranslations` starts at `tr_lang`, so it cannot tell "no translation for this locale" from "no
 * such message here" -- and that is the distinction a caller allowed to fill the catalogue but not to
 * extend it turns on (TRANSLATIONS.md, "Somebody else's strings in the global store"). Asked separately
 * rather than folded into that query: only the restricted path needs it, and only for what it missed.
 *
 * A hash whose stored message is a different text counts as absent. `msg_hash` covers the opening of a
 * message, so a collision is two messages to us and one key to the column; the requested one is not in
 * the catalogue, and treating it as present would fill in a translation under somebody else's text.
 */
export async function findGlobalMessageHashes(
  entries: Array<{ msg: string; hash: string }>,
  ctx: string,
) {
  const normalized = entries
    .map((entry) => ({ msg: entry.msg, hash: normalizePhiMessageHash(entry.hash) }))
    .filter((entry) => entry.msg.trim());
  if (normalized.length === 0) {
    return new Set<string>();
  }

  const { rows } = await getPool().query<{ msg_hash: string; msg: string }>(
    `SELECT encode(msg_hash, 'hex') AS msg_hash, msg
       FROM phis.tr_msg
      WHERE ctx = $1
        AND msg_hash = ANY(ARRAY(SELECT decode(hash, 'hex') FROM unnest($2::text[]) AS hash))`,
    [ctx, Array.from(new Set(normalized.map((entry) => entry.hash)))],
  );

  const storedByHash = new Map(rows.map((row) => [row.msg_hash, row.msg]));
  return new Set(
    normalized
      .filter((entry) => storedByHash.get(entry.hash) === entry.msg)
      .map((entry) => entry.hash),
  );
}

export async function readTranslationChangeMarkers(siteId: number) {
  const { rows } = await getPool().query<{ global_marker: string | null; site_marker: string | null }>(phiPrepared(
    `SELECT (SELECT marker::text FROM phis.tr_marker WHERE scope = 'global') AS global_marker,
            (SELECT marker::text FROM phis.tr_site_marker WHERE site_id = $1) AS site_marker`,
    [siteId],
  ));
  return {
    global: rows[0]?.global_marker ?? null,
    site: rows[0]?.site_marker ?? null,
  };
}

/**
 * Stores what a provider answered for messages of one context and locale, creating missing messages: a
 * statement each to create and read them and one transaction for the fill, however many there are.
 *
 * Returns the messages refused because another one holds their hash; the rest of the batch is stored.
 */
export async function upsertTranslations(
  locale: string,
  ctx: string,
  entries: ReadonlyArray<{ msg: string; hash: string; translation: string }>,
): Promise<Array<{ msg: string; error: Error }>> {
  if (entries.length === 0) {
    return [];
  }
  const database = getPool();
  const normalized = entries.map((entry) => ({ ...entry, hash: normalizePhiMessageHash(entry.hash) }));
  const hashes = normalized.map((entry) => entry.hash);
  await database.query(
    `INSERT INTO phis.tr_msg (msg, msg_hash, ctx)
     SELECT input.msg, decode(input.hash, 'hex'), $3
     FROM unnest($1::text[], $2::text[]) AS input(msg, hash)
     ON CONFLICT (msg_hash, ctx) DO NOTHING`,
    [normalized.map((entry) => entry.msg), hashes, ctx],
  );
  const { rows } = await database.query<{ id: number; msg: string; msg_hash: string }>(
    `SELECT id, msg, encode(msg_hash, 'hex') AS msg_hash
     FROM phis.tr_msg
     WHERE ctx = $2
       AND msg_hash = ANY(ARRAY(SELECT decode(hash, 'hex') FROM unnest($1::text[]) AS hash))`,
    [hashes, ctx],
  );
  const stored = new Map(rows.map((row) => [row.msg_hash, row]));
  const failed: Array<{ msg: string; error: Error }> = [];
  const translationById = new Map<number, string>();
  for (const entry of normalized) {
    const row = stored.get(entry.hash);
    if (!row || row.msg !== entry.msg) {
      failed.push({ msg: entry.msg, error: createPhiGlobalCollisionError(entry.msg, ctx, entry.hash, row?.msg ?? "") });
      continue;
    }
    translationById.set(row.id, entry.translation);
  }
  if (translationById.size === 0) {
    return failed;
  }
  // A fill adds what was missing and nothing else. It runs past the change marker, so replacing a row
  // here -- one an editor wrote while the provider was being asked -- would change a translation every
  // Site keeps without telling any of them.
  await inTranslationFill((client) => client.query(
    `INSERT INTO phis.tr_lang (msg_id, locale, translation)
     SELECT input.msg_id, $1, input.translation
     FROM unnest($2::int[], $3::text[]) AS input(msg_id, translation)
     ON CONFLICT (msg_id, locale) DO NOTHING`,
    [locale, [...translationById.keys()], [...translationById.values()]],
  ));
  return failed;
}

export async function upsertTranslation(
  locale: string,
  msg: string,
  ctx: string,
  translation: string,
  msgHash: string,
) {
  const [refused] = await upsertTranslations(locale, ctx, [{ msg, hash: msgHash, translation }]);
  if (refused) {
    throw refused.error;
  }
}

export async function ensureGlobalExternalTranslationUnit(input: {
  sourceLocale: string;
  source: string;
  sourceHash: string;
  canonicalMsg: string;
  canonicalHash: string;
  ctx: string;
}) {
  const sourceHash = normalizePhiMessageHash(input.sourceHash);
  return withTransaction(async (client) => {
    await markTranslationFill(client);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`global:${input.sourceLocale}:${sourceHash}:${input.ctx}`],
    );
    const existingUnit = await findExternalTranslationUnit({
      locale: input.sourceLocale,
      source: input.source,
      ctx: input.ctx,
      sourceHash,
      database: client,
    });
    if (existingUnit) {
      return existingUnit.msgId;
    }
    const msgId = await ensureMessageId(
      input.canonicalMsg,
      input.ctx,
      normalizePhiMessageHash(input.canonicalHash),
      client,
    );
    const existing = await client.query<{ translation: string }>(
      `SELECT translation
       FROM phis.tr_lang
       WHERE msg_id = $1 AND locale = $2
       LIMIT 1`,
      [msgId, input.sourceLocale],
    );
    if (existing.rows[0] && existing.rows[0].translation !== input.source) {
      throw new Error("External source conflicts with an existing translation variant.");
    }
    await client.query(
      `INSERT INTO phis.tr_lang (msg_id, locale, translation, source_hash)
       VALUES ($1, $2, $3, decode($4, 'hex'))
       ON CONFLICT (msg_id, locale)
       DO UPDATE SET source_hash = EXCLUDED.source_hash, updated_at = NOW()`,
      [msgId, input.sourceLocale, input.source, sourceHash],
    );
    return msgId;
  });
}

async function ensureMessageId(
  msg: string,
  ctx: string,
  msgHash: string,
  database: TranslationQueryClient = getPool(),
) {
  return ensurePhiGlobalMessageId(database, msg, ctx, msgHash);
}

export async function ensureSiteMessageId(
  siteId: number,
  msg: string,
  ctx: string,
  database: TranslationQueryClient = getPool(),
) {
  return ensurePhiSiteMessageId(database, siteId, msg, ctx);
}

/**
 * The message ids of many Site messages at once, created where missing.
 *
 * The per-message form wrote and then read for every message, also when every one already existed: two
 * statements per string on every translation request, `2n + 1` for a page. Here a batch whose messages
 * are all known costs one statement, and one that is not costs three. The answer per message is what
 * `ensureSiteMessageId` would give -- the id, or the Error it would have thrown -- so one bad message
 * does not cost the batch.
 */
export async function ensureSiteMessageIds(
  siteId: number,
  msgs: readonly string[],
  ctx: string,
  database: TranslationQueryClient = getPool(),
): Promise<Map<string, number | Error>> {
  const unique = Array.from(new Set(msgs));
  const ids = await resolveSiteMessageIds(siteId, unique.map((msg) => ({ msg, ctx })), { database });
  return new Map(unique.map((msg, index) => [msg, ids[index] as number | Error]));
}

/**
 * `ensureSiteMessageIds` for messages that each have a context of their own -- a product's title under
 * `product <n> title` -- in the same statements for all of them, answered in order. With `create: false`
 * nothing is written and a message the store does not hold is null: for a caller that may answer recorded
 * texts and must not record new ones (`translations:v1`'s `translate`).
 */
export async function resolveSiteMessageIds(
  siteId: number,
  entries: ReadonlyArray<{ msg: string; ctx: string }>,
  options: { create?: boolean; database?: TranslationQueryClient } = {},
): Promise<Array<number | Error | null>> {
  if (entries.length === 0) {
    return [];
  }
  const database = options.database ?? getPool();
  const hashed = entries.map((entry) => ({ ...entry, hash: computePhiMessageHash(entry.msg) }));
  const keyOf = (hash: string, ctx: string) => `${ctx}\u0000${hash}`;

  const read = async (wanted: typeof hashed) => {
    const { rows } = await database.query<{ id: number; msg: string; msg_hash: string; ctx: string }>(
      `SELECT id, msg, encode(msg_hash, 'hex') AS msg_hash, ctx
       FROM phis.tr_site_msg
       WHERE site_id = $1
         AND (msg_hash, ctx) IN (SELECT decode(hash, 'hex'), ctx FROM unnest($2::text[], $3::text[]) AS wanted(hash, ctx))`,
      [siteId, wanted.map((entry) => entry.hash), wanted.map((entry) => entry.ctx)],
    );
    return new Map(rows.map((row) => [keyOf(row.msg_hash, row.ctx), row]));
  };

  const stored = await read(hashed);
  // Every one not stored, in order: where two share a hash, the first one written is the message.
  const missing = hashed.filter((entry) => !stored.has(keyOf(entry.hash, entry.ctx)));
  if (missing.length > 0 && options.create !== false) {
    await database.query(
      `INSERT INTO phis.tr_site_msg (site_id, msg, msg_hash, ctx)
       SELECT $1, input.msg, decode(input.hash, 'hex'), input.ctx
       FROM unnest($2::text[], $3::text[], $4::text[]) AS input(msg, hash, ctx)
       ON CONFLICT (site_id, msg_hash, ctx) DO NOTHING`,
      [siteId, missing.map((entry) => entry.msg), missing.map((entry) => entry.hash), missing.map((entry) => entry.ctx)],
    );
    for (const [key, row] of await read(missing)) {
      stored.set(key, row);
    }
  }

  return hashed.map((entry) => {
    const row = stored.get(keyOf(entry.hash, entry.ctx));
    if (!row) return options.create === false ? null : createPhiSiteCollisionError(siteId, entry.msg, entry.ctx, entry.hash, "");
    return row.msg === entry.msg ? row.id : options.create === false ? null : createPhiSiteCollisionError(siteId, entry.msg, entry.ctx, entry.hash, row.msg);
  });
}

export async function ensureSiteExternalTranslationUnit(input: {
  siteId: number;
  sourceLocale: string;
  source: string;
  sourceHash: string;
  canonicalMsg: string;
  ctx: string;
}) {
  const sourceHash = normalizePhiMessageHash(input.sourceHash);
  return withTransaction(async (client) => {
    await markTranslationFill(client);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`site:${input.siteId}:${input.sourceLocale}:${sourceHash}:${input.ctx}`],
    );
    const existingUnit = await findExternalTranslationUnit({
      siteId: input.siteId,
      locale: input.sourceLocale,
      source: input.source,
      ctx: input.ctx,
      sourceHash,
      database: client,
    });
    if (existingUnit) {
      return existingUnit.msgId;
    }
    const msgId = await ensureSiteMessageId(
      input.siteId,
      input.canonicalMsg,
      input.ctx,
      client,
    );
    const existing = await client.query<{ translation: string }>(
      `SELECT translation
       FROM phis.tr_site_lang
       WHERE msg_id = $1 AND locale = $2
       LIMIT 1`,
      [msgId, input.sourceLocale],
    );
    if (existing.rows[0] && existing.rows[0].translation !== input.source) {
      throw new Error("External source conflicts with an existing Site translation variant.");
    }
    await client.query(
      `INSERT INTO phis.tr_site_lang (msg_id, locale, translation, source_hash)
       VALUES ($1, $2, $3, decode($4, 'hex'))
       ON CONFLICT (msg_id, locale)
       DO UPDATE SET source_hash = EXCLUDED.source_hash, updated_at = NOW()`,
      [msgId, input.sourceLocale, input.source, sourceHash],
    );
    return msgId;
  });
}

export async function getSiteTranslations(msgIds: number[], locale: string) {
  const uniqueMsgIds = Array.from(new Set(msgIds.filter((msgId) => Number.isInteger(msgId) && msgId > 0)));
  if (uniqueMsgIds.length === 0) {
    return new Map<number, string>();
  }

  const pool = getPool();
  const { rows } = await pool.query<{ msg_id: number; translation: string }>(
    `SELECT msg_id, translation
     FROM phis.tr_site_lang
     WHERE msg_id = ANY($1::int[])
       AND locale = $2`,
    [uniqueMsgIds, locale],
  );
  notePhiTranslationUse("site", rows.map((row) => row.msg_id));

  return new Map(rows.map((row) => [row.msg_id, row.translation]));
}

export type ResolvedSiteMessageField = {
  msgId: number;
  source: string;
  value: string;
};

export async function getResolvedSiteMessageFields(siteId: number, msgIds: number[], locale: string) {
  const uniqueMsgIds = Array.from(new Set(msgIds.filter((msgId) => Number.isInteger(msgId) && msgId > 0)));
  if (uniqueMsgIds.length === 0) {
    return new Map<number, ResolvedSiteMessageField>();
  }

  const pool = getPool();
  const { rows } = await pool.query<{
    id: number;
    msg: string;
    translation: string | null;
  }>(
    `SELECT msg.id, msg.msg, lang.translation
     FROM phis.tr_site_msg msg
     LEFT JOIN phis.tr_site_lang lang
       ON lang.msg_id = msg.id
      AND lang.locale = $2
     WHERE msg.id = ANY($1::int[])
       AND msg.site_id = $3`,
    [uniqueMsgIds, locale, siteId],
  );
  // Read in the source language too: a field shows its message whether or not it has a translation.
  notePhiTranslationUse("site", rows.map((row) => row.id));

  return new Map(
    rows.map((row) => [
      row.id,
      {
        msgId: row.id,
        source: row.msg,
        value: row.translation?.trim() ? row.translation : row.msg,
      } satisfies ResolvedSiteMessageField,
    ]),
  );
}

export async function upsertSiteTranslations(
  entries: Array<{ msgId: number; locale: string; translation: string }>,
) {
  const normalizedEntries = entries.filter(
    (entry) => Number.isInteger(entry.msgId) && entry.msgId > 0 && entry.locale.trim() && entry.translation,
  );
  if (normalizedEntries.length === 0) {
    return;
  }

  // As for the global store: a fill adds the misses and leaves every existing row, an editor's included.
  await inTranslationFill((client) => client.query(
    `INSERT INTO phis.tr_site_lang (msg_id, locale, translation)
     SELECT *
     FROM UNNEST($1::int[], $2::varchar(8)[], $3::text[])
     ON CONFLICT (msg_id, locale) DO NOTHING`,
    [
      normalizedEntries.map((entry) => entry.msgId),
      normalizedEntries.map((entry) => entry.locale),
      normalizedEntries.map((entry) => entry.translation),
    ],
  ));
}

export type SiteTranslationListRow = {
  id: string;
  msgId: number;
  locale: string;
  source: string;
  sourceContext: string;
  translation: string;
  createdAt: string | null;
  updatedAt: string | null;
  /** The day the message was last read (`tr_site_msg_usage`, YYYY-MM-DD), null where none was noted. */
  lastUsedOn: string | null;
  protected: boolean;
};

export type SiteTranslationEditorStatus = "all" | "missing" | "translated";

export type SiteTranslationEditorRow = Omit<SiteTranslationListRow, "translation"> & {
  translation: string | null;
  hasTranslation: boolean;
};

export type SiteTranslationContextRow = {
  context: string;
  count: number;
};

/**
 * What a translation list can be sorted by (`?sortKey=&sortOrder=ascend|descend`, as the users list asks).
 * A closed list: the key names a SQL expression here, never the request's own text. The message id is the
 * last tiebreaker, so a page boundary never moves between two reads.
 */
export const SITE_TRANSLATION_SORT_KEYS = ["source", "sourceContext", "translation", "createdAt", "updatedAt", "lastUsedOn", "status"] as const;
export type SiteTranslationSortKey = (typeof SITE_TRANSLATION_SORT_KEYS)[number];
export type SiteTranslationSort = { key: string | null; order: string | null };

function buildSiteTranslationOrderBy(sort: SiteTranslationSort | undefined, fallback: string, allowed: readonly SiteTranslationSortKey[]) {
  const key = allowed.find((entry) => entry === sort?.key);
  if (!key) return fallback;
  const direction = sort?.order === "descend" ? "DESC" : "ASC";
  const expression: Record<SiteTranslationSortKey, string> = {
    source: "msg.msg",
    sourceContext: "msg.ctx",
    translation: "lang.translation",
    createdAt: "msg.created_at",
    updatedAt: "lang.updated_at",
    lastUsedOn: "usage.last_used_on",
    status: "(lang.msg_id IS NOT NULL AND NULLIF(BTRIM(lang.translation), '') IS NOT NULL)",
  };
  return `${expression[key]} ${direction} NULLS LAST, msg.id ${direction}`;
}

export async function listSiteTranslationRows(input: {
  siteId: number;
  locale: string;
  page: number;
  pageSize: number;
  search?: string | null;
  sort?: SiteTranslationSort;
}) {
  const siteId = input.siteId;
  const locale = input.locale.trim();
  const page = Math.max(1, Math.trunc(input.page) || 1);
  const pageSize = Math.max(1, Math.min(100, Math.trunc(input.pageSize) || 25));
  const offset = (page - 1) * pageSize;
  const search = input.search?.trim() ?? "";

  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }

  if (!locale) {
    throw new Error("A valid locale is required.");
  }

  const params: Array<number | string> = [siteId, locale];
  const searchWhere = search
    ? `AND (
         msg.msg ILIKE $3
         OR msg.ctx ILIKE $3
         OR lang.translation ILIKE $3
       )`
    : "";
  if (search) {
    params.push(`%${search}%`);
  }
  const limitParamIndex = params.length + 1;
  const offsetParamIndex = params.length + 2;
  params.push(pageSize, offset);

  const pool = getPool();
  const [rowsResult, totalsResult] = await Promise.all([
    pool.query<{
      msg_id: number;
      locale: string;
      source: string;
      source_context: string;
      translation: string;
      created_at: string | Date | null;
      updated_at: string | Date | null;
      last_used_on: string | null;
      protected: boolean;
    }>(
      `SELECT
         msg.id AS msg_id,
         lang.locale,
         msg.msg AS source,
         msg.ctx AS source_context,
         lang.translation,
         msg.created_at,
         lang.updated_at,
         to_char(usage.last_used_on, 'YYYY-MM-DD') AS last_used_on,
         (lang.source_hash IS NOT NULL) AS protected
       FROM phis.tr_site_lang lang
       JOIN phis.tr_site_msg msg ON msg.id = lang.msg_id
       LEFT JOIN phis.tr_site_msg_usage usage ON usage.msg_id = msg.id
       WHERE msg.site_id = $1
         AND lang.locale = $2
         ${searchWhere}
       ORDER BY ${buildSiteTranslationOrderBy(
         input.sort,
         "lang.updated_at DESC NULLS LAST, msg.created_at DESC NULLS LAST, msg.id DESC",
         ["source", "sourceContext", "translation", "createdAt", "updatedAt", "lastUsedOn"],
       )}
       LIMIT $${limitParamIndex}
       OFFSET $${offsetParamIndex}`,
      params,
    ),
    pool.query<{ filtered_total: string | number; locale_total: string | number }>(
      `SELECT
         COUNT(*) FILTER (
           WHERE $3::text = ''
             OR msg.msg ILIKE $3
             OR msg.ctx ILIKE $3
             OR lang.translation ILIKE $3
         ) AS filtered_total,
         COUNT(*) AS locale_total
       FROM phis.tr_site_lang lang
       JOIN phis.tr_site_msg msg ON msg.id = lang.msg_id
       WHERE msg.site_id = $1
         AND lang.locale = $2`,
      [siteId, locale, search ? `%${search}%` : ""],
    ),
  ]);
  const rows = rowsResult.rows;
  const totals = totalsResult.rows[0];

  return {
    rows: rows.map((row): SiteTranslationListRow => ({
      id: `${row.msg_id}:${row.locale}`,
      msgId: row.msg_id,
      locale: row.locale,
      source: row.source,
      sourceContext: row.source_context,
      translation: row.translation,
      createdAt: toPhiIsoString(row.created_at),
      updatedAt: toPhiIsoString(row.updated_at),
      lastUsedOn: row.last_used_on,
      protected: row.protected,
    })),
    total: Number(totals?.filtered_total ?? 0),
    localeTotal: Number(totals?.locale_total ?? 0),
    page,
    pageSize,
  };
}

export async function listSiteTranslationContexts(siteIdInput: number) {
  const siteId = siteIdInput;
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }

  const pool = getPool();
  const { rows } = await pool.query<{ source_context: string; total_count: string | number }>(
    `SELECT ctx AS source_context, COUNT(*) AS total_count
     FROM phis.tr_site_msg
     WHERE site_id = $1
     GROUP BY ctx
     ORDER BY ctx ASC`,
    [siteId],
  );

  return rows.map((row): SiteTranslationContextRow => ({
    context: row.source_context,
    count: Number(row.total_count ?? 0),
  }));
}

export async function listSiteTranslationEditorRows(input: {
  siteId: number;
  locale: string;
  page: number;
  pageSize: number;
  context?: string | null;
  search?: string | null;
  status?: SiteTranslationEditorStatus | null;
  sort?: SiteTranslationSort;
}) {
  const siteId = input.siteId;
  const locale = input.locale.trim();
  const page = Math.max(1, Math.trunc(input.page) || 1);
  const pageSize = Math.max(1, Math.min(100, Math.trunc(input.pageSize) || 25));
  const offset = (page - 1) * pageSize;
  const context = input.context?.trim() ?? "";
  const search = input.search?.trim() ?? "";
  const status = input.status ?? "all";

  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }

  if (!locale) {
    throw new Error("A valid locale is required.");
  }

  const params: Array<number | string> = [siteId, locale];
  const whereParts: string[] = ["msg.site_id = $1"];

  if (context) {
    params.push(context);
    whereParts.push(`msg.ctx = $${params.length}`);
  }

  if (search) {
    params.push(`%${search}%`);
    whereParts.push(`(
      msg.msg ILIKE $${params.length}
      OR msg.ctx ILIKE $${params.length}
      OR lang.translation ILIKE $${params.length}
    )`);
  }

  if (status === "missing") {
    whereParts.push("(lang.msg_id IS NULL OR NULLIF(BTRIM(lang.translation), '') IS NULL)");
  } else if (status === "translated") {
    whereParts.push("(lang.msg_id IS NOT NULL AND NULLIF(BTRIM(lang.translation), '') IS NOT NULL)");
  }

  const limitParamIndex = params.length + 1;
  const offsetParamIndex = params.length + 2;
  params.push(pageSize, offset);

  const pool = getPool();
  const { rows } = await pool.query<{
    msg_id: number;
    locale: string | null;
    source: string;
    source_context: string;
    translation: string | null;
    has_translation: boolean;
    created_at: string | Date | null;
    updated_at: string | Date | null;
    last_used_on: string | null;
    protected: boolean;
    total_count: string | number;
  }>(
    `SELECT
       msg.id AS msg_id,
       COALESCE(lang.locale, $2) AS locale,
       msg.msg AS source,
       msg.ctx AS source_context,
       lang.translation,
       (lang.msg_id IS NOT NULL AND NULLIF(BTRIM(lang.translation), '') IS NOT NULL) AS has_translation,
       msg.created_at,
       lang.updated_at,
       to_char(usage.last_used_on, 'YYYY-MM-DD') AS last_used_on,
       (lang.source_hash IS NOT NULL) AS protected,
       COUNT(*) OVER() AS total_count
     FROM phis.tr_site_msg msg
     LEFT JOIN phis.tr_site_lang lang ON lang.msg_id = msg.id AND lang.locale = $2
     LEFT JOIN phis.tr_site_msg_usage usage ON usage.msg_id = msg.id
     WHERE ${whereParts.join("\n       AND ")}
     ORDER BY ${buildSiteTranslationOrderBy(
       input.sort,
       `CASE WHEN lang.msg_id IS NULL OR NULLIF(BTRIM(lang.translation), '') IS NULL THEN 0 ELSE 1 END ASC,
       COALESCE(lang.updated_at, msg.created_at) DESC NULLS LAST,
       msg.id DESC`,
       SITE_TRANSLATION_SORT_KEYS,
     )}
     LIMIT $${limitParamIndex}
     OFFSET $${offsetParamIndex}`,
    params,
  );

  return {
    rows: rows.map((row): SiteTranslationEditorRow => ({
      id: `${row.msg_id}:${row.locale ?? locale}`,
      msgId: row.msg_id,
      locale: row.locale ?? locale,
      source: row.source,
      sourceContext: row.source_context,
      translation: row.translation,
      hasTranslation: row.has_translation,
      createdAt: toPhiIsoString(row.created_at),
      updatedAt: toPhiIsoString(row.updated_at),
      lastUsedOn: row.last_used_on,
      protected: row.protected,
    })),
    total: Number(rows[0]?.total_count ?? 0),
    page,
    pageSize,
  };
}

export async function upsertSiteTranslationForSite(input: {
  siteId: number;
  msgId: number;
  locale: string;
  translation: string;
}) {
  const siteId = input.siteId;
  const msgId = input.msgId;
  const locale = input.locale.trim();
  const translation = input.translation.trim();

  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  if (!Number.isInteger(msgId) || msgId <= 0) {
    throw new Error("A valid message id is required.");
  }
  if (!locale || !translation) {
    throw new Error("A valid locale and translation are required.");
  }

  const pool = getPool();
  const { rowCount } = await pool.query(
    `INSERT INTO phis.tr_site_lang (msg_id, locale, translation)
     SELECT msg.id, $3, $4
     FROM phis.tr_site_msg msg
     WHERE msg.site_id = $1
       AND msg.id = $2
     ON CONFLICT (msg_id, locale)
     DO UPDATE SET translation = EXCLUDED.translation,
                   updated_at = NOW()
     WHERE phis.tr_site_lang.source_hash IS NULL`,
    [siteId, msgId, locale, translation],
  );

  return (rowCount ?? 0) > 0;
}

/** The most rows one bulk write takes; the editor sends a page of them, not a store. */
export const PHI_SITE_TRANSLATION_BULK_LIMIT = 200;

/**
 * Writes a page of Site translations in one statement, and answers how many rows it touched.
 *
 * The editor's bulk action used to make one round trip per row with no upper bound. Rows naming the
 * same message and locale twice are collapsed to the last, since one statement may touch a row once;
 * a message that is not this Site's, or a translation with a source hash of its own, is left alone as
 * the single write leaves it.
 */
export async function upsertSiteTranslationsForSite(
  siteId: number,
  rows: readonly { msgId: number; locale: string; translation: string }[],
) {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  if (rows.length > PHI_SITE_TRANSLATION_BULK_LIMIT) {
    throw new Error(`At most ${PHI_SITE_TRANSLATION_BULK_LIMIT} translations are written at once.`);
  }
  const unique = new Map<string, { msgId: number; locale: string; translation: string }>();
  for (const row of rows) {
    const locale = row.locale.trim();
    const translation = row.translation.trim();
    if (!Number.isInteger(row.msgId) || row.msgId <= 0 || !locale || !translation) {
      continue;
    }
    unique.set(`${row.msgId}\u0000${locale}`, { msgId: row.msgId, locale, translation });
  }
  if (unique.size === 0) {
    return 0;
  }
  const entries = [...unique.values()];
  const { rowCount } = await getPool().query(
    `INSERT INTO phis.tr_site_lang (msg_id, locale, translation)
     SELECT msg.id, input.locale, input.translation
     FROM UNNEST($2::int[], $3::text[], $4::text[]) AS input(msg_id, locale, translation)
     JOIN phis.tr_site_msg msg
       ON msg.id = input.msg_id
      AND msg.site_id = $1
     ON CONFLICT (msg_id, locale)
     DO UPDATE SET translation = EXCLUDED.translation,
                   updated_at = NOW()
     WHERE phis.tr_site_lang.source_hash IS NULL`,
    [siteId, entries.map((row) => row.msgId), entries.map((row) => row.locale), entries.map((row) => row.translation)],
  );
  return rowCount ?? 0;
}

/**
 * The translations `phis site import` brings, in one transaction: the messages found or created with
 * `resolveSiteMessageIds`, then every answer in one statement. Added and changed, never deleted; an answer
 * with a source hash of its own (a translated source) is left as the single write leaves it, and an equal
 * one is not touched. Answers how many rows changed. A message colliding with another under its hash fails
 * the whole write, as it fails `ensureSiteMessageId`.
 */
export async function importSiteTranslations(
  siteId: number,
  entries: ReadonlyArray<{ msg: string; ctx: string; translations: Readonly<Record<string, string>> }>,
) {
  if (entries.length === 0) {
    return 0;
  }
  return withTransaction(async (client) => {
    const ids = await resolveSiteMessageIds(siteId, entries.map((entry) => ({ msg: entry.msg, ctx: entry.ctx })), {
      database: client,
    });
    const rows = new Map<string, { msgId: number; locale: string; translation: string }>();
    entries.forEach((entry, index) => {
      const id = ids[index];
      if (id instanceof Error) throw id;
      if (typeof id !== "number") throw new Error(`The message [${entry.ctx}] ${entry.msg} was not stored.`);
      for (const [locale, text] of Object.entries(entry.translations)) {
        const translation = text.trim();
        if (translation) rows.set(`${id}\u0000${locale}`, { msgId: id, locale: locale.trim(), translation });
      }
    });
    if (rows.size === 0) {
      return 0;
    }
    const values = [...rows.values()];
    const { rowCount } = await client.query(
      `INSERT INTO phis.tr_site_lang (msg_id, locale, translation)
       SELECT msg.id, input.locale, input.translation
       FROM UNNEST($2::int[], $3::text[], $4::text[]) AS input(msg_id, locale, translation)
       JOIN phis.tr_site_msg msg
         ON msg.id = input.msg_id
        AND msg.site_id = $1
       ON CONFLICT (msg_id, locale)
       DO UPDATE SET translation = EXCLUDED.translation,
                     updated_at = NOW()
       WHERE phis.tr_site_lang.source_hash IS NULL
         AND phis.tr_site_lang.translation IS DISTINCT FROM EXCLUDED.translation`,
      [siteId, values.map((row) => row.msgId), values.map((row) => row.locale), values.map((row) => row.translation)],
    );
    return rowCount ?? 0;
  });
}

export async function updateSiteTranslation(input: {
  siteId: number;
  msgId: number;
  locale: string;
  translation: string;
}) {
  const siteId = input.siteId;
  const msgId = input.msgId;
  const locale = input.locale.trim();
  const translation = input.translation.trim();

  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  if (!Number.isInteger(msgId) || msgId <= 0) {
    throw new Error("A valid message id is required.");
  }
  if (!locale || !translation) {
    throw new Error("A valid locale and translation are required.");
  }

  const pool = getPool();
  const { rows } = await pool.query<{
    translation: string;
    updated_at: string | Date;
  }>(
    `UPDATE phis.tr_site_lang lang
     SET translation = $4,
         updated_at = NOW()
     FROM phis.tr_site_msg msg
     WHERE lang.msg_id = msg.id
       AND msg.site_id = $1
       AND lang.msg_id = $2
       AND lang.locale = $3
       AND lang.source_hash IS NULL
     RETURNING lang.translation, lang.updated_at`,
    [siteId, msgId, locale, translation],
  );

  const updated = rows[0];
  return updated
    ? { translation: updated.translation, updatedAt: toPhiIsoString(updated.updated_at) }
    : null;
}

export async function deleteSiteTranslation(input: {
  siteId: number;
  msgId: number;
  locale: string;
}) {
  const siteId = input.siteId;
  const msgId = input.msgId;
  const locale = input.locale.trim();

  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  if (!Number.isInteger(msgId) || msgId <= 0) {
    throw new Error("A valid message id is required.");
  }
  if (!locale) {
    throw new Error("A valid locale is required.");
  }

  const pool = getPool();
  const { rowCount } = await pool.query(
    `DELETE FROM phis.tr_site_lang lang
     USING phis.tr_site_msg msg
     WHERE lang.msg_id = msg.id
       AND msg.site_id = $1
       AND lang.msg_id = $2
       AND lang.locale = $3
       AND lang.source_hash IS NULL`,
    [siteId, msgId, locale],
  );

  return (rowCount ?? 0) > 0;
}

export async function deleteSiteTranslations(input: {
  siteId: number;
  rows: readonly { msgId: number; locale: string }[];
}) {
  const siteId = input.siteId;
  const rows = input.rows.map((row) => ({
    msgId: row.msgId,
    locale: row.locale.trim(),
  }));

  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  if (rows.length === 0 || rows.some((row) =>
    !Number.isInteger(row.msgId) || row.msgId <= 0 || !row.locale)) {
    throw new Error("Valid translation row identities are required.");
  }

  const pool = getPool();
  const { rowCount } = await pool.query(
    `DELETE FROM phis.tr_site_lang lang
     USING phis.tr_site_msg msg,
           UNNEST($2::INT[], $3::TEXT[]) AS selected(msg_id, locale)
     WHERE lang.msg_id = msg.id
       AND msg.site_id = $1
       AND lang.msg_id = selected.msg_id
       AND lang.locale = selected.locale
       AND lang.source_hash IS NULL`,
    [siteId, rows.map((row) => row.msgId), rows.map((row) => row.locale)],
  );

  return rowCount ?? 0;
}

export async function deleteSiteTranslatedVariantsForLocale(
  siteIdInput: number,
  localeInput: string,
) {
  const siteId = siteIdInput;
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }

  if (!localeInput.trim()) {
    throw new Error("A valid locale is required.");
  }
  // The spelling the rows were written under; lowercasing never met `pt-BR` or `zh-Hans`.
  const locale = requirePhiTranslationLocale(localeInput);

  const pool = getPool();
  const existing = await pool.query<{ id: number }>(
    `SELECT id
     FROM phis.sites
     WHERE id = $1
     LIMIT 1`,
    [siteId],
  );

  if (!existing.rows[0]) {
    throw new Error("Site not found.");
  }

  const { rowCount } = await pool.query(
    `DELETE FROM phis.tr_site_lang lang
     USING phis.tr_site_msg msg
     WHERE lang.msg_id = msg.id
       AND msg.site_id = $1
       AND lang.locale = $2
       AND lang.source_hash IS NULL`,
    [siteId, locale],
  );

  return rowCount ?? 0;
}

export async function deleteSiteExternalTranslationUnit(input: {
  siteId: number;
  msgId: number;
}) {
  if (!Number.isInteger(input.siteId) || input.siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  if (!Number.isInteger(input.msgId) || input.msgId <= 0) {
    throw new Error("A valid message id is required.");
  }

  const pool = getPool();
  const { rows } = await pool.query<{ external: boolean; referenced: boolean }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM phis.tr_site_lang lang
         WHERE lang.msg_id = msg.id AND lang.source_hash IS NOT NULL
       ) AS external,
       EXISTS (
         SELECT 1 FROM phis.site_content_version_text content_text
         WHERE content_text.msg_id = msg.id
       ) AS referenced
     FROM phis.tr_site_msg msg
     WHERE msg.site_id = $1 AND msg.id = $2
     LIMIT 1`,
    [input.siteId, input.msgId],
  );

  if (!rows[0]?.external) {
    return { deleted: false, reason: "not_external" as const };
  }
  if (rows[0].referenced) {
    return { deleted: false, reason: "content_reference" as const };
  }

  const { rowCount } = await pool.query(
    `DELETE FROM phis.tr_site_msg
     WHERE site_id = $1 AND id = $2`,
    [input.siteId, input.msgId],
  );
  return (rowCount ?? 0) > 0
    ? { deleted: true, reason: null }
    : { deleted: false, reason: "not_found" as const };
}
