import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { PhisBillingRendererProbe } from "@phis/contracts/billing-renderer";
import { PhisSupportTicketStatus } from "@phis/contracts/support";
import type {
  PhisBillingDocument, PhisBillingDocumentContent, PhisBillingDocumentKind, PhisBillingDocumentRendering, PhisBillingNumberedDocumentKind, PhisBillingNumberSeriesReset,
  PhisBillingPaymentState, PhisBillingSettlement, PhisBillingSettlementMethod,
} from "@phis/contracts/billing";
import { phisUuidParam } from "./uuid-param.mts";
import { escapePhiLike } from "../lib/helpers/sql-like.ts";
import { phisAddonReadyOnSiteSql } from "../lib/constants/server-addons.ts";

type Db = Pick<PoolClient, "query">;

/**
 * Core's billing documents and number series (`billing:v1`; DB.md, billing documents). Every statement of
 * them; what they mean is `src/lib/billing/`. Not `server-only`: the operator's CLI reads the same rows.
 */

/** The kinds as bits, as `billing_document_sources.kinds` and `billing_number_series.kinds` store them. */
export const PHIS_BILLING_KIND_BITS: Readonly<Record<PhisBillingDocumentKind, number>> = {
  invoice: 1, "credit-note": 2, reminder: 4, receipt: 8, confirmation: 16,
};

export function phisBillingKindsToBits(kinds: readonly PhisBillingDocumentKind[]): number {
  return kinds.reduce((bits, kind) => bits | PHIS_BILLING_KIND_BITS[kind], 0);
}

export function phisBillingKindsFromBits(bits: number): PhisBillingDocumentKind[] {
  return (Object.keys(PHIS_BILLING_KIND_BITS) as PhisBillingDocumentKind[]).filter(kind => (bits & PHIS_BILLING_KIND_BITS[kind]) !== 0);
}

// ---- sources: the operator's allow-list ----

export type PhisBillingSourceRow = { addonId: string; kinds: PhisBillingDocumentKind[]; grantedAt: string };

export async function listPhisBillingSources(db: Db, siteId: number): Promise<PhisBillingSourceRow[]> {
  const { rows } = await db.query<{ addon_id: string; kinds: number; granted_at: Date }>(
    "SELECT addon_id, kinds, granted_at FROM phis.billing_document_sources WHERE site_id = $1 ORDER BY addon_id", [siteId]);
  return rows.map(row => ({ addonId: row.addon_id, kinds: phisBillingKindsFromBits(row.kinds), grantedAt: row.granted_at.toISOString() }));
}

/** The kinds an Add-on may issue on a Site; `[]` where the operator allowed it none. */
export async function readPhisBillingSourceKinds(db: Db, siteId: number, addonId: string): Promise<PhisBillingDocumentKind[]> {
  const { rows } = await db.query<{ kinds: number }>("SELECT kinds FROM phis.billing_document_sources WHERE site_id = $1 AND addon_id = $2", [siteId, addonId]);
  return rows[0] ? phisBillingKindsFromBits(rows[0].kinds) : [];
}

/** Allows a source exactly these kinds, replacing what it was allowed before. */
export async function allowPhisBillingSource(db: Db, siteId: number, addonId: string, kinds: readonly PhisBillingDocumentKind[]) {
  await db.query(`INSERT INTO phis.billing_document_sources (site_id, addon_id, kinds) VALUES ($1, $2, $3)
    ON CONFLICT (site_id, addon_id) DO UPDATE SET kinds = EXCLUDED.kinds, granted_at = NOW()`, [siteId, addonId, phisBillingKindsToBits(kinds)]);
}

/** Takes the leave back; what the source issued stays, issued. */
export async function denyPhisBillingSource(db: Db, siteId: number, addonId: string): Promise<boolean> {
  const { rowCount } = await db.query("DELETE FROM phis.billing_document_sources WHERE site_id = $1 AND addon_id = $2", [siteId, addonId]);
  return (rowCount ?? 0) > 0;
}

// ---- number series ----

export type PhisStoredBillingSeries = {
  id: string; siteId: number; key: string; label: string; template: string; reset: PhisBillingNumberSeriesReset;
  kinds: PhisBillingNumberedDocumentKind[]; sources: string[]; flags: number; createdAt: string; closedAt: string | null;
};

type SeriesRow = { id: string; site_id: number; key: string; label: string; template: string; reset: PhisBillingNumberSeriesReset; kinds: number;
  flags: number; created_at: Date; closed_at: Date | null; sources: string[] | null };
const SERIES_COLUMNS = `s.id::text, s.site_id, s.key, s.label, s.template, s.reset, s.kinds, s.flags, s.created_at, s.closed_at,
  ARRAY(SELECT x.addon_id FROM phis.billing_series_sources x WHERE x.series_id = s.id ORDER BY x.addon_id) AS sources`;
const seriesFromRow = (row: SeriesRow): PhisStoredBillingSeries => ({
  id: row.id, siteId: row.site_id, key: row.key, label: row.label, template: row.template, reset: row.reset,
  kinds: phisBillingKindsFromBits(row.kinds) as PhisBillingNumberedDocumentKind[], sources: row.sources ?? [], flags: row.flags,
  createdAt: row.created_at.toISOString(), closedAt: row.closed_at?.toISOString() ?? null,
});

/** A Site's series, newest first; `open` only those that number, `source` only those it may number from. */
export async function listPhisBillingSeries(db: Db, siteId: number, filter: { open?: boolean; source?: string } = {}): Promise<PhisStoredBillingSeries[]> {
  const { rows } = await db.query<SeriesRow>(`SELECT ${SERIES_COLUMNS} FROM phis.billing_number_series s
    WHERE s.site_id = $1 AND (NOT $2::boolean OR (s.flags & 1) = 0)
      AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM phis.billing_series_sources x WHERE x.series_id = s.id AND x.addon_id = $3))
    ORDER BY s.created_at DESC, s.id DESC LIMIT 500`, [siteId, filter.open === true, filter.source ?? null]);
  return rows.map(seriesFromRow);
}

export async function readPhisBillingSeries(db: Db, siteId: number, id: string, lock = false): Promise<PhisStoredBillingSeries | null> {
  const { rows } = await db.query<SeriesRow>(`SELECT ${SERIES_COLUMNS} FROM phis.billing_number_series s
    WHERE s.site_id = $1 AND s.id = $2::uuid ${lock ? "FOR UPDATE OF s" : ""}`, [siteId, phisUuidParam(id)]);
  return rows[0] ? seriesFromRow(rows[0]) : null;
}

/** The open series of a key, locked for the issue that numbers from it; `null` where there is none. */
export async function readOpenPhisBillingSeriesByKey(db: Db, siteId: number, key: string, lock = false): Promise<PhisStoredBillingSeries | null> {
  const { rows } = await db.query<SeriesRow>(`SELECT ${SERIES_COLUMNS} FROM phis.billing_number_series s
    WHERE s.site_id = $1 AND s.key = $2 AND (s.flags & 1) = 0 ${lock ? "FOR UPDATE OF s" : ""}`, [siteId, key]);
  return rows[0] ? seriesFromRow(rows[0]) : null;
}

/** Serializes the writes of one key's series, before any row of it is locked. */
export async function lockPhisBillingSeriesKey(db: Db, siteId: number, key: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["billing-series", siteId, key])]);
}

/**
 * Where numbering by a template goes on, per counter period: behind the highest number any series of the Site
 * gave under the same template ($2), so a template a Site comes back to never prints a number twice. A series
 * that never started over ($3 `none`) counted all its years as one, so it stands for each year it numbered in,
 * and a new one that never starts over goes on behind every year. $1 Site, $4 time zone.
 */
const TEMPLATE_CONTINUATION_SQL = `SELECT period_year, MAX(next_value) AS next_value
  FROM (
    SELECT CASE WHEN $3::text = 'none' THEN 0 ELSE c.period_year END AS period_year, c.next_value
    FROM phis.billing_number_series s
    JOIN phis.billing_number_counters c ON c.series_id = s.id
    WHERE s.site_id = $1 AND s.template = $2 AND NOT ($3::text = 'yearly' AND s.reset = 'none')
    UNION ALL
    SELECT EXTRACT(YEAR FROM d.issued_at AT TIME ZONE $4)::smallint, c.next_value
    FROM phis.billing_number_series s
    JOIN phis.billing_number_counters c ON c.series_id = s.id
    JOIN phis.billing_documents d ON d.site_id = s.site_id AND d.series_id = s.id
    WHERE s.site_id = $1 AND s.template = $2 AND $3::text = 'yearly' AND s.reset = 'none'
  ) earlier
  GROUP BY period_year`;

type TemplateContinuation = { siteId: number; template: string; reset: PhisBillingNumberSeriesReset; timeZone: string };
const continuationParams = (input: TemplateContinuation) => [input.siteId, input.template, input.reset, input.timeZone];

/** The serial a new series of this template would begin with in one counter period, read and not reserved. */
export async function peekPhisBillingTemplateSerial(db: Db, input: TemplateContinuation & { periodYear: number }): Promise<bigint> {
  const { rows } = await db.query<{ next_value: string }>(
    `SELECT next_value::text FROM (${TEMPLATE_CONTINUATION_SQL}) continuation WHERE period_year = $5`, [...continuationParams(input), input.periodYear]);
  return BigInt(rows[0]?.next_value ?? "1");
}

/** Begins a new series, which has no counters yet, behind the numbers its template already gave on the Site. */
export async function continuePhisBillingTemplate(db: Db, seriesId: string, input: TemplateContinuation) {
  await db.query(`INSERT INTO phis.billing_number_counters (series_id, period_year, next_value)
    SELECT $5::uuid, period_year, next_value FROM (${TEMPLATE_CONTINUATION_SQL}) continuation`, [...continuationParams(input), seriesId]);
}

export async function insertPhisBillingSeries(db: Db, series: Omit<PhisStoredBillingSeries, "createdAt" | "closedAt" | "flags">) {
  await db.query(`INSERT INTO phis.billing_number_series (id, site_id, key, label, template, reset, kinds) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [series.id, series.siteId, series.key, series.label, series.template, series.reset, phisBillingKindsToBits(series.kinds)]);
  await writePhisBillingSeriesSources(db, series.id, series.sources);
}

export async function writePhisBillingSeriesSources(db: Db, seriesId: string, sources: readonly string[]) {
  await db.query("DELETE FROM phis.billing_series_sources WHERE series_id = $1", [seriesId]);
  if (sources.length) {
    await db.query("INSERT INTO phis.billing_series_sources (series_id, addon_id) SELECT $1, unnest($2::text[])", [seriesId, [...new Set(sources)]]);
  }
}

export async function updatePhisBillingSeries(db: Db, id: string, input: { label: string; kinds: readonly PhisBillingNumberedDocumentKind[] }) {
  await db.query("UPDATE phis.billing_number_series SET label = $2, kinds = $3 WHERE id = $1", [id, input.label, phisBillingKindsToBits(input.kinds)]);
}

export async function closePhisBillingSeries(db: Db, id: string) {
  await db.query("UPDATE phis.billing_number_series SET flags = flags | 1, closed_at = NOW() WHERE id = $1 AND (flags & 1) = 0", [id]);
}

/**
 * The next serial of a series in one counter period, taken: the row is created at 1 where it is new, then
 * advanced under its row lock in the caller's transaction, which a rollback undoes -- no gap, no sequence.
 * Marks the series `Used`.
 */
export async function takePhisBillingSerial(db: Db, seriesId: string, periodYear: number): Promise<bigint> {
  await db.query(`INSERT INTO phis.billing_number_counters (series_id, period_year) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [seriesId, periodYear]);
  const { rows } = await db.query<{ taken: string }>(`UPDATE phis.billing_number_counters SET next_value = next_value + 1
    WHERE series_id = $1 AND period_year = $2 RETURNING (next_value - 1)::text AS taken`, [seriesId, periodYear]);
  await db.query("UPDATE phis.billing_number_series SET flags = flags | 2 WHERE id = $1", [seriesId]);
  return BigInt(rows[0]!.taken);
}

/** The next serials of many series and counter periods at once, by `<series id>:<period year>`; a counter not begun is absent. */
export async function peekPhisBillingSerials(db: Db, seriesIds: readonly string[]): Promise<Map<string, bigint>> {
  if (seriesIds.length === 0) return new Map();
  const { rows } = await db.query<{ series_id: string; period_year: number; next_value: string }>(
    "SELECT series_id::text, period_year, next_value::text FROM phis.billing_number_counters WHERE series_id = ANY($1::uuid[])", [seriesIds]);
  return new Map(rows.map(row => [`${row.series_id}:${row.period_year}`, BigInt(row.next_value)]));
}

/** The serial the next issue would take, read and not reserved. */
export async function peekPhisBillingSerial(db: Db, seriesId: string, periodYear: number): Promise<bigint> {
  const { rows } = await db.query<{ next_value: string }>("SELECT next_value::text FROM phis.billing_number_counters WHERE series_id = $1 AND period_year = $2",
    [seriesId, periodYear]);
  return BigInt(rows[0]?.next_value ?? "1");
}

// ---- documents ----

export type PhisStoredBillingDocument = {
  record: PhisBillingDocument;
  siteId: number;
  subjectId: number | null;
  providerReference: string | null;
  seriesId: string | null;
  seriesYear: number | null;
  storageKey: string | null;
  idempotencyKey: string | null;
  request: Record<string, unknown> | null;
  voidReason: string | null;
  /** The person who issued it by hand (`issuedBy`), as their subject's row. */
  issuedBySubjectId: number | null;
  /** The person who wrote it off (`writtenOff.recordedBy`), as their subject's row. */
  writtenOffBySubjectId: number | null;
  /** The key staff wrote it off under (Accounting's write-off route), so a repeat answers the document as it stands. */
  writtenOffKey: string | null;
  /**
   * The address book entry the buyer is addressed at (`PhisBillingDocumentIssueInput.buyerAddressId`), kept by
   * Core and never answered: its `PaperDocuments` wish decided the delivery, and Core's reminders follow it.
   */
  buyerAddressId: number | null;
};

type SettlementJson = { at: string; minor: string; method: PhisBillingSettlementMethod; paymentId: string | null; reference: string | null;
  recordedBy: string | null; recordedAt: string };

type DocumentRow = {
  id: string; site_id: number; kind: PhisBillingDocumentKind; number: string | null; customer_number: string | null; label: string; issuer_kind: "merchant" | "provider"; issuer_name: string;
  issuer_tax_id: string | null; source_kind: "provider" | "addon"; source_addon_id: string; consumer_addon_id: string; reference: string;
  subject_id: number | null; subject: string | null; payment_id: string | null; refund_id: string | null; subscription_id: string | null; period_index: number | null;
  corrects_id: string | null; tax_transaction_id: string | null; provider_reference: string | null; series_id: string | null; series_year: number | null; issued_at: Date; currency: string;
  total_minor: string; presentment_currency: string | null; presentment_minor: string | null; status: PhisBillingDocument["status"];
  content: PhisBillingDocumentContent | null; payment_state: PhisBillingDocument["paymentState"]; content_type: "application/pdf" | "text/html" | null;
  byte_size: string | null; sha256: string | null; storage_key: string | null; idempotency_key: string | null; request: Record<string, unknown> | null;
  void_reason: string | null; retain_until: Date; flags: number; created_at: Date; version: number;
  due_at: Date | null; credited_minor: string; issued_by_subject_id: number | null; issued_by: string | null; written_off_at: Date | null;
  written_off_reason: string | null; written_off_by_subject_id: number | null; written_off_by: string | null; written_off_key: string | null; settlements: SettlementJson[];
  render_state: PhisBillingDocumentRendering["state"] | null; render_renderer: string | null; render_attempts: number | null; render_error: string | null;
  render_next_attempt_at: Date | null;
  delivery_channel: "email" | "paper" | null; delivered_at: Date | null; buyer_address_id: number | null;
};

const DOCUMENT_COLUMNS = `d.id::text, d.site_id, d.kind, d.number, d.customer_number, d.label, d.issuer_kind, d.issuer_name, d.issuer_tax_id, d.source_kind, d.source_addon_id,
  d.consumer_addon_id, d.reference, d.subject_id, es.reference AS subject, d.payment_id::text, d.refund_id::text, d.subscription_id::text, d.period_index,
  d.corrects_id::text, d.tax_transaction_id::text, d.provider_reference, d.series_id::text, d.series_year, d.issued_at, d.currency, d.total_minor::text, d.presentment_currency,
  d.presentment_minor::text, d.status, d.content, d.payment_state, d.content_type, d.byte_size::text, d.sha256, d.storage_key, d.idempotency_key, d.request,
  d.void_reason, d.retain_until, d.flags, d.created_at, d.version, d.due_at, d.credited_minor::text, d.issued_by_subject_id, ib.reference AS issued_by,
  d.written_off_at, d.written_off_reason, d.written_off_by_subject_id, wb.reference AS written_off_by, d.written_off_key,
  rt.state AS render_state, rt.renderer_addon_id AS render_renderer, rt.attempts AS render_attempts, rt.last_error AS render_error,
  rt.next_attempt_at AS render_next_attempt_at, d.delivery_channel, d.delivered_at, d.buyer_address_id,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('at', s.at, 'minor', s.minor::text, 'method', s.method, 'paymentId', s.payment_id::text,
      'reference', s.reference, 'recordedBy', rb.reference, 'recordedAt', s.recorded_at) ORDER BY s.position)
    FROM phis.billing_settlements s LEFT JOIN phis.entitlement_subjects rb ON rb.id = s.recorded_by_subject_id WHERE s.document_id = d.id), '[]'::jsonb) AS settlements`;
const DOCUMENT_FROM = `phis.billing_documents d LEFT JOIN phis.entitlement_subjects es ON es.id = d.subject_id
  LEFT JOIN phis.entitlement_subjects ib ON ib.id = d.issued_by_subject_id LEFT JOIN phis.entitlement_subjects wb ON wb.id = d.written_off_by_subject_id
  LEFT JOIN phis.billing_render_tasks rt ON rt.document_id = d.id`;

const iso = (value: string) => new Date(value).toISOString();

function documentFromRow(row: DocumentRow): PhisStoredBillingDocument {
  return {
    siteId: row.site_id, subjectId: row.subject_id, providerReference: row.provider_reference, seriesId: row.series_id, seriesYear: row.series_year,
    storageKey: row.storage_key, idempotencyKey: row.idempotency_key, request: row.request, voidReason: row.void_reason,
    issuedBySubjectId: row.issued_by_subject_id, writtenOffBySubjectId: row.written_off_by_subject_id, writtenOffKey: row.written_off_key,
    buyerAddressId: row.buyer_address_id,
    record: {
      id: row.id, kind: row.kind, number: row.number, customerNumber: row.customer_number, label: row.label,
      issuer: { kind: row.issuer_kind, name: row.issuer_name, taxId: row.issuer_tax_id },
      source: { kind: row.source_kind, addonId: row.source_addon_id },
      issuedAt: row.issued_at.toISOString(),
      total: { currency: row.currency, minor: row.total_minor },
      presentment: row.presentment_currency && row.presentment_minor !== null ? { currency: row.presentment_currency, minor: row.presentment_minor } : null,
      status: row.status,
      file: row.content_type && row.byte_size !== null && row.sha256 ? { contentType: row.content_type, byteSize: Number(row.byte_size), sha256: row.sha256 } : null,
      content: row.content, paymentState: row.payment_state, subject: row.subject,
      rendering: row.render_state === null ? null : {
        state: row.render_state, renderer: row.render_renderer, attempts: row.render_attempts ?? 0, error: row.render_error,
        nextAttemptAt: row.render_state === "pending" ? row.render_next_attempt_at?.toISOString() ?? null : null,
      },
      consumerAddonId: row.consumer_addon_id, reference: row.reference,
      payment: row.payment_id ? { paymentId: row.payment_id, refundId: row.refund_id } : null,
      subscription: row.subscription_id ? { subscriptionId: row.subscription_id, periodIndex: row.period_index } : null,
      taxTransactionId: row.tax_transaction_id, correctsId: row.corrects_id, retainUntil: row.retain_until.toISOString(), flags: row.flags, createdAt: row.created_at.toISOString(), version: row.version,
      settlements: row.settlements.map((entry): PhisBillingSettlement => ({ at: iso(entry.at), minor: entry.minor, method: entry.method, paymentId: entry.paymentId,
        reference: entry.reference, recordedBy: entry.recordedBy, recordedAt: iso(entry.recordedAt) })),
      writtenOff: row.written_off_at ? { at: row.written_off_at.toISOString(), reason: row.written_off_reason!, recordedBy: row.written_off_by } : null,
      dueAt: row.due_at?.toISOString() ?? null,
      creditedMinor: row.credited_minor,
      issuedBy: row.issued_by,
      delivery: row.delivery_channel ? { channel: row.delivery_channel, at: row.delivered_at?.toISOString() ?? null } : null,
    },
  };
}

export async function insertPhisBillingDocument(db: Db, document: PhisStoredBillingDocument) {
  const r = document.record;
  await db.query(`INSERT INTO phis.billing_documents (id, site_id, kind, number, label, issuer_kind, issuer_name, issuer_tax_id, source_kind, source_addon_id,
      consumer_addon_id, reference, subject_id, payment_id, refund_id, subscription_id, period_index, corrects_id, provider_reference, series_id, series_year,
      issued_at, currency, total_minor, presentment_currency, presentment_minor, status, content, payment_state, idempotency_key, request, retain_until, flags,
      tax_transaction_id, due_at, issued_by_subject_id, delivery_channel, delivered_at, buyer_address_id, customer_number)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::bigint, $25, $26::bigint, $27,
      $28::jsonb, $29::jsonb, $30, $31::jsonb, $32, $33, $34::uuid, $35, $36, $37, $38, $39, $40)`,
  [r.id, document.siteId, r.kind, r.number, r.label, r.issuer.kind, r.issuer.name, r.issuer.taxId, r.source.kind, r.source.addonId,
    r.consumerAddonId, r.reference, document.subjectId, r.payment?.paymentId ?? null, r.payment?.refundId ?? null, r.subscription?.subscriptionId ?? null,
    r.subscription?.periodIndex ?? null, r.correctsId, document.providerReference, document.seriesId, document.seriesYear, r.issuedAt, r.total.currency, r.total.minor,
    r.presentment?.currency ?? null, r.presentment?.minor ?? null, r.status, r.content === null ? null : JSON.stringify(r.content),
    r.paymentState === null ? null : JSON.stringify(r.paymentState), document.idempotencyKey, document.request === null ? null : JSON.stringify(document.request),
    r.retainUntil, r.flags, r.taxTransactionId, r.dueAt, document.issuedBySubjectId, r.delivery?.channel ?? null, r.delivery?.at ?? null,
    document.buyerAddressId, r.customerNumber]);
}

/**
 * Writes what may move of a document: its file, status, payment state, flags, subject (on detach), what credit
 * notes took off it, a write-off, its delivery and version. Settlements are rows of their own (`insertPhisBillingSettlement`).
 */
export async function writePhisBillingDocument(db: Db, document: PhisStoredBillingDocument) {
  const r = document.record;
  await db.query(`UPDATE phis.billing_documents SET status = $2, payment_state = $3::jsonb, flags = $4, subject_id = $5, content_type = $6, byte_size = $7,
      sha256 = $8, storage_key = $9, void_reason = $10, version = $11, credited_minor = $12::bigint, written_off_at = $13, written_off_reason = $14,
      written_off_by_subject_id = $15, written_off_key = $16, delivery_channel = $17, delivered_at = $18, updated_at = NOW() WHERE id = $1`,
  [r.id, r.status, r.paymentState === null ? null : JSON.stringify(r.paymentState), r.flags, document.subjectId, r.file?.contentType ?? null,
    r.file?.byteSize ?? null, r.file?.sha256 ?? null, document.storageKey, document.voidReason, r.version, r.creditedMinor, r.writtenOff?.at ?? null,
    r.writtenOff?.reason ?? null, document.writtenOffBySubjectId, document.writtenOffKey, r.delivery?.channel ?? null, r.delivery?.at ?? null]);
}

// ---- settlements: append-only, one row each ----

export type PhisStoredBillingSettlement = Omit<PhisBillingSettlement, "recordedBy" | "recordedAt"> & { recordedBySubjectId: number | null; idempotencyKey: string };

/** The settlement a key recorded on a document, to answer a repeat or refuse other content under it. */
export async function findPhisBillingSettlementByKey(db: Db, documentId: string, idempotencyKey: string): Promise<PhisStoredBillingSettlement | null> {
  const { rows } = await db.query<{ at: Date; minor: string; method: PhisBillingSettlementMethod; payment_id: string | null; reference: string | null;
    recorded_by_subject_id: number | null; idempotency_key: string }>(`SELECT at, minor::text, method, payment_id::text, reference, recorded_by_subject_id, idempotency_key
    FROM phis.billing_settlements WHERE document_id = $1 AND idempotency_key = $2`, [documentId, idempotencyKey]);
  const row = rows[0];
  return row ? { at: row.at.toISOString(), minor: row.minor, method: row.method, paymentId: row.payment_id, reference: row.reference,
    recordedBySubjectId: row.recorded_by_subject_id, idempotencyKey: row.idempotency_key } : null;
}

/** Appends a settlement as the document's next one, under the document's row lock the caller holds. */
export async function insertPhisBillingSettlement(db: Db, documentId: string, settlement: PhisStoredBillingSettlement) {
  await db.query(`INSERT INTO phis.billing_settlements (document_id, position, idempotency_key, at, minor, method, payment_id, reference, recorded_by_subject_id)
    SELECT $1, COALESCE(MAX(position), 0) + 1, $2, $3, $4::bigint, $5, $6::uuid, $7, $8 FROM phis.billing_settlements WHERE document_id = $1`,
  [documentId, settlement.idempotencyKey, settlement.at, settlement.minor, settlement.method, settlement.paymentId, settlement.reference, settlement.recordedBySubjectId]);
}

export async function readPhisBillingDocument(db: Db, siteId: number, id: string, lock = false): Promise<PhisStoredBillingDocument | null> {
  if (!/^[0-9a-f-]{36}$/u.test(id)) return null;
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM} WHERE d.site_id = $1 AND d.id = $2::uuid ${lock ? "FOR UPDATE OF d" : ""}`, [siteId, id]);
  return rows[0] ? documentFromRow(rows[0]) : null;
}

export async function findPhisBillingDocumentByIdempotency(db: Db, siteId: number, sourceAddonId: string, key: string): Promise<PhisStoredBillingDocument | null> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["billing-issue", siteId, sourceAddonId, key])]);
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1 AND d.source_addon_id = $2 AND d.idempotency_key = $3`, [siteId, sourceAddonId, key]);
  return rows[0] ? documentFromRow(rows[0]) : null;
}

export async function findPhisProviderBillingDocument(db: Db, siteId: number, sourceAddonId: string, providerReference: string, lock = false): Promise<PhisStoredBillingDocument | null> {
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1 AND d.source_addon_id = $2 AND d.provider_reference = $3 ${lock ? "FOR UPDATE OF d" : ""}`, [siteId, sourceAddonId, providerReference]);
  return rows[0] ? documentFromRow(rows[0]) : null;
}

/** What credit notes that are not voided already took back of an invoice, in minor units. */
export async function sumPhisBillingCredits(db: Db, invoiceId: string): Promise<bigint> {
  const { rows } = await db.query<{ total: string | null }>(`SELECT SUM(total_minor)::text AS total FROM phis.billing_documents
    WHERE corrects_id = $1 AND kind = 'credit-note' AND status <> 'voided'`, [invoiceId]);
  return BigInt(rows[0]?.total ?? "0");
}

export type PhisBillingDocumentFilter = {
  siteId: number;
  /** Only this person's, and never a detached one. */
  subjectId?: number | null;
  /** Only what this Add-on issued or sold (`billing:v1` machine reads). */
  addonId?: string | null;
  references?: readonly string[] | null;
  /** With `references`: only the sales of this consumer. */
  consumerAddonId?: string | null;
  sourceAddonId?: string | null;
  issuerKind?: "merchant" | "provider" | null;
  issuerName?: string | null;
  paymentId?: string | null;
  subscriptionId?: string | null;
  periodIndex?: number | null;
  kinds?: readonly PhisBillingDocumentKind[] | null;
  statuses?: readonly PhisBillingDocument["status"][] | null;
  /** `paymentState.state` one of these; a document without a payment state never matches. */
  paymentStates?: readonly PhisBillingPaymentState[] | null;
  issuedFrom?: string | null;
  issuedTo?: string | null;
  /** `due_at` before (exclusive) and at or after; a document without a due date never matches either. */
  dueBefore?: string | null;
  dueAfter?: string | null;
  /** The number exactly as printed. */
  number?: string | null;
  /** The credit notes and reminders of one invoice. */
  correctsId?: string | null;
  /** Number, reference or label, case-insensitively. */
  search?: string | null;
};

/** Newest first, `limit` at a time from `cursor`; the cursor is the last row's `issued_at` and id. */
export async function listPhisBillingDocuments(db: Db, filter: PhisBillingDocumentFilter, page: { cursor: { issuedAt: string; id: string } | null; limit: number }) {
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1
      AND ($2::int IS NULL OR (d.subject_id = $2 AND (d.flags & 4) = 0))
      AND ($3::text IS NULL OR d.source_addon_id = $3 OR d.consumer_addon_id = $3)
      AND ($4::text[] IS NULL OR d.reference = ANY($4::text[]))
      AND ($5::text IS NULL OR d.consumer_addon_id = $5)
      AND ($6::text IS NULL OR d.source_addon_id = $6)
      AND ($7::text IS NULL OR d.issuer_kind = $7)
      AND ($8::text IS NULL OR d.issuer_name ILIKE '%' || $8 || '%')
      AND ($9::uuid IS NULL OR d.payment_id = $9)
      AND ($10::uuid IS NULL OR d.subscription_id = $10)
      AND ($11::int IS NULL OR d.period_index = $11)
      AND ($12::text[] IS NULL OR d.kind = ANY($12::text[]))
      AND ($13::text[] IS NULL OR d.status = ANY($13::text[]))
      AND ($14::text[] IS NULL OR d.payment_state->>'state' = ANY($14::text[]))
      AND ($15::timestamptz IS NULL OR d.issued_at >= $15)
      AND ($16::timestamptz IS NULL OR d.issued_at < $16)
      AND ($17::text IS NULL OR d.number ILIKE '%' || $17 || '%' OR d.reference ILIKE '%' || $17 || '%' OR d.label ILIKE '%' || $17 || '%')
      AND ($18::timestamptz IS NULL OR (d.issued_at, d.id) < ($18::timestamptz, $19::uuid))
      AND ($21::timestamptz IS NULL OR d.due_at < $21)
      AND ($22::timestamptz IS NULL OR d.due_at >= $22)
      AND ($23::text IS NULL OR d.number = $23)
      AND ($24::uuid IS NULL OR d.corrects_id = $24)
    ORDER BY d.issued_at DESC, d.id DESC
    LIMIT $20`,
  [filter.siteId, filter.subjectId ?? null, filter.addonId ?? null, filter.references ?? null, filter.consumerAddonId ?? null, filter.sourceAddonId ?? null,
    filter.issuerKind ?? null, filter.issuerName == null ? null : escapePhiLike(filter.issuerName), filter.paymentId ?? null, filter.subscriptionId ?? null, filter.periodIndex ?? null,
    filter.kinds ?? null, filter.statuses ?? null, filter.paymentStates ?? null, filter.issuedFrom ?? null, filter.issuedTo ?? null, filter.search == null ? null : escapePhiLike(filter.search),
    page.cursor?.issuedAt ?? null, page.cursor?.id ?? null, page.limit + 1, filter.dueBefore ?? null, filter.dueAfter ?? null, filter.number ?? null,
    filter.correctsId ?? null]);
  const documents = rows.slice(0, page.limit).map(documentFromRow);
  const last = documents.at(-1);
  return { documents, next: rows.length > page.limit && last ? { issuedAt: last.record.issuedAt, id: last.record.id } : null };
}

/** The credit notes and reminders that refer to a document, oldest first. */
export async function listPhisBillingCorrections(db: Db, siteId: number, documentId: string): Promise<PhisStoredBillingDocument[]> {
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1 AND d.corrects_id = $2::uuid ORDER BY d.issued_at, d.id LIMIT 200`, [siteId, documentId]);
  return rows.map(documentFromRow);
}

/**
 * Issued documents still waiting for their file since before `before`: what the job voids. Never one Core is
 * still rendering: it waits for its renderer however long that takes.
 */
export async function listStalePendingPhisBillingDocuments(db: Db, before: Date, limit: number): Promise<{ siteId: number; id: string }[]> {
  const { rows } = await db.query<{ site_id: number; id: string }>(`SELECT d.site_id, d.id::text FROM phis.billing_documents d
    WHERE d.status = 'pending' AND d.source_kind = 'addon' AND d.created_at < $1
      AND NOT EXISTS (SELECT 1 FROM phis.billing_render_tasks t WHERE t.document_id = d.id AND t.state = 'pending')
    ORDER BY d.created_at LIMIT $2`, [before, limit]);
  return rows.map(row => ({ siteId: row.site_id, id: row.id }));
}

/** Documents whose retention has ended: what the job removes, file first. */
/**
 * Whether another document of the Site carries `number`, in any case: two series, or an issuer's own numbers
 * and a Provider's, may print the same one, and a file is named by the number in lower case, so its file is
 * then named with its id as well (`lib/billing/store.ts`).
 */
export async function isPhisBillingNumberShared(db: Db, siteId: number, number: string, documentId: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM phis.billing_documents WHERE site_id = $1 AND lower(number) = lower($2) AND id <> $3 LIMIT 1",
    [siteId, number, documentId]);
  return rows.length > 0;
}

export async function listExpiredPhisBillingDocuments(db: Db, now: Date, limit: number): Promise<{ siteId: number; id: string; storageKey: string | null; byteSize: number | null }[]> {
  const { rows } = await db.query<{ site_id: number; id: string; storage_key: string | null; byte_size: string | null }>(`SELECT site_id, id::text, storage_key, byte_size::text
    FROM phis.billing_documents d WHERE retain_until <= $1
      AND NOT EXISTS (SELECT 1 FROM phis.billing_documents c WHERE c.corrects_id = d.id)
    ORDER BY retain_until LIMIT $2`, [now, limit]);
  return rows.map(row => ({ siteId: row.site_id, id: row.id, storageKey: row.storage_key, byteSize: row.byte_size === null ? null : Number(row.byte_size) }));
}

export async function deletePhisBillingDocument(db: Db, id: string) {
  await db.query("DELETE FROM phis.billing_documents WHERE id = $1", [id]);
}

/** The person behind an entitlement subject of a Site, for the subject a document names. */
export async function findPhisBillingSubjectId(db: Db, siteId: number, subject: string): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>("SELECT id FROM phis.entitlement_subjects WHERE site_id = $1 AND reference = $2", [siteId, subject]);
  return rows[0]?.id ?? null;
}

/** A person's subject on a Site, where they have one; `null` where they never had a document to own. */
export async function findPhisBillingSubjectOfUser(db: Db, siteId: number, userId: number): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>("SELECT id FROM phis.entitlement_subjects WHERE site_id = $1 AND user_id = $2", [siteId, userId]);
  return rows[0]?.id ?? null;
}

/**
 * The display names of the members behind entitlement subjects of a Site, for the people who recorded a
 * settlement or a write-off by hand: the profile's display name, else first and last name, else `#<user id>`.
 * A subject that is nobody on the Site, or whose person is no member of it any more, is not in the map.
 */
export async function readPhisBillingSubjectNames(db: Db, siteId: number, subjects: readonly string[]): Promise<Map<string, string>> {
  if (subjects.length === 0) return new Map();
  const { rows } = await db.query<{ reference: string; name: string }>(
    `SELECT s.reference, COALESCE(NULLIF(TRIM(p.display_name), ''), NULLIF(TRIM(CONCAT_WS(' ', p.first_name, p.last_name)), ''), '#' || s.user_id::text) AS name
     FROM phis.entitlement_subjects s
     JOIN phis.user_site_memberships m ON m.site_id = s.site_id AND m.user_id = s.user_id
     LEFT JOIN phis.user_profiles p ON p.user_id = s.user_id
     WHERE s.site_id = $1 AND s.reference = ANY($2::text[])`,
    [siteId, [...new Set(subjects)]],
  );
  return new Map(rows.map(row => [row.reference, row.name]));
}

/**
 * Owes `billing-document.changed` to its source Add-on and, where different, its consumer Add-on, among
 * `listeners` (the enabled Add-ons that declare the handler) ready on the Site. No state travels.
 */
export async function enqueuePhisBillingDocumentChanged(db: Db, document: PhisStoredBillingDocument, listeners: readonly string[]) {
  const recipients = [...new Set([document.record.source.addonId, document.record.consumerAddonId])].filter(addonId => listeners.includes(addonId));
  if (recipients.length === 0) return;
  await db.query(`INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload)
    SELECT $1::smallint, installed.addon_id, 'billing-document.changed', 'billing-document', $3::jsonb
    FROM phis.site_server_addons installed
    WHERE installed.site_id = $1 AND installed.addon_id = ANY($2::text[]) AND ${phisAddonReadyOnSiteSql("installed")}
    ORDER BY installed.addon_id`,
  [document.siteId, recipients, JSON.stringify({ documentId: document.record.id, reference: document.record.reference, version: document.record.version })]);
}

// ---- Core's private billing store, and how long it keeps a document ----

/** The Site's retention period of billing documents in years; the default where the operator set none. */
export async function readPhisBillingRetentionYears(db: Db, siteId: number, fallback: number): Promise<number> {
  const { rows } = await db.query<{ retention_years: number }>("SELECT retention_years FROM phis.billing_storage WHERE site_id = $1", [siteId]);
  return rows[0]?.retention_years ?? fallback;
}

/** Sets the Site's retention period; documents issued before keep the `retain_until` they were given. */
export async function setPhisBillingRetentionYears(db: Db, siteId: number, years: number) {
  await db.query(`INSERT INTO phis.billing_storage (site_id, retention_years) VALUES ($1, $2)
    ON CONFLICT (site_id) DO UPDATE SET retention_years = EXCLUDED.retention_years`, [siteId, years]);
}

export type PhisBillingStorageUsage = { bytes: number; objects: number; quotaBytes: number | null; quotaObjects: number | null };

export async function readPhisBillingStorage(db: Db, siteId: number): Promise<PhisBillingStorageUsage> {
  const { rows } = await db.query<{ bytes: string; objects: number; quota_bytes: string | null; quota_objects: number | null }>(
    "SELECT bytes::text, objects, quota_bytes::text, quota_objects FROM phis.billing_storage WHERE site_id = $1", [siteId]);
  const row = rows[0];
  return { bytes: Number(row?.bytes ?? 0), objects: row?.objects ?? 0, quotaBytes: row?.quota_bytes == null ? null : Number(row.quota_bytes), quotaObjects: row?.quota_objects ?? null };
}

/** Books (or, negative, gives back) bytes and objects; `over-quota` where a positive booking would pass the ceiling. */
export async function bookPhisBillingStorage(db: Db, siteId: number, bytes: number, objects: number): Promise<"booked" | "over-quota"> {
  await db.query("INSERT INTO phis.billing_storage (site_id) VALUES ($1) ON CONFLICT DO NOTHING", [siteId]);
  const { rowCount } = await db.query(`UPDATE phis.billing_storage SET bytes = GREATEST(bytes + $2::bigint, 0), objects = GREATEST(objects + $3, 0)
    WHERE site_id = $1 AND ($2::bigint <= 0 OR quota_bytes IS NULL OR bytes + $2::bigint <= quota_bytes)
      AND ($3 <= 0 OR quota_objects IS NULL OR objects + $3 <= quota_objects)`, [siteId, bytes, objects]);
  return (rowCount ?? 0) > 0 ? "booked" : "over-quota";
}

/** The store's own ceiling; `undefined` leaves one as it is, `null` lifts it. */
export async function setPhisBillingStorageQuota(db: Db, siteId: number, quota: { bytes?: number | null; objects?: number | null }) {
  await db.query("INSERT INTO phis.billing_storage (site_id) VALUES ($1) ON CONFLICT DO NOTHING", [siteId]);
  await db.query(`UPDATE phis.billing_storage SET quota_bytes = CASE WHEN $2::boolean THEN $3::bigint ELSE quota_bytes END,
      quota_objects = CASE WHEN $4::boolean THEN $5::int ELSE quota_objects END WHERE site_id = $1`,
  [siteId, quota.bytes !== undefined, quota.bytes ?? null, quota.objects !== undefined, quota.objects ?? null]);
}

/** The requester of a support ticket and whether it is still open (before Resolved): what the Supporter's document list asks. */
export async function readPhisBillingTicketRequester(db: Db, siteId: number, ticketId: number): Promise<{ requesterUserId: number | null; open: boolean } | null> {
  const { rows } = await db.query<{ requester_user_id: number | null; status: number }>(
    "SELECT requester_user_id, status FROM phis.support_tickets WHERE site_id = $1 AND id = $2", [siteId, ticketId]);
  return rows[0] ? { requesterUserId: rows[0].requester_user_id, open: rows[0].status < PhisSupportTicketStatus.Resolved } : null;
}

/** Whether a payment or subscription of the Site belongs to this Add-on's sales: what an issued document may link to. */
export async function isPhisBillingSaleLinkOf(db: Db, siteId: number, consumerAddonId: string, link: { paymentId?: string; subscriptionId?: string }): Promise<boolean> {
  const { rowCount } = link.paymentId !== undefined
    ? await db.query("SELECT 1 FROM phis.payments WHERE site_id = $1 AND id = $2::uuid AND consumer_addon_id = $3", [siteId, phisUuidParam(link.paymentId), consumerAddonId])
    : await db.query("SELECT 1 FROM phis.payment_subscriptions WHERE site_id = $1 AND id = $2::uuid AND consumer_addon_id = $3", [siteId, phisUuidParam(link.subscriptionId), consumerAddonId]);
  return (rowCount ?? 0) > 0;
}

/** A payment's Provider documents still `pending` for its capture (`refundId` null) or one refund, locked. */
export async function listPendingPhisProviderBillingDocumentIds(db: Db, siteId: number, paymentId: string, refundId: string | null): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(`SELECT id::text FROM phis.billing_documents WHERE site_id = $1 AND payment_id = $2::uuid
    AND refund_id IS NOT DISTINCT FROM $3::uuid AND source_kind = 'provider' AND status = 'pending' FOR UPDATE`, [siteId, phisUuidParam(paymentId), refundId]);
  return rows.map(row => row.id);
}

/** The numbers of documents of a Site by id, for list rows that name the invoice a credit note or reminder refers to. */
export async function readPhisBillingDocumentNumbers(db: Db, siteId: number, ids: readonly string[]): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.query<{ id: string; number: string | null }>(
    "SELECT id::text, number FROM phis.billing_documents WHERE site_id = $1 AND id = ANY($2::uuid[])", [siteId, [...new Set(ids)]]);
  return new Map(rows.map(row => [row.id, row.number]));
}

// ---- the Site's billing renderer, and Core's rendering of a document ----

/** The installed renderer a Site prints with (`phis billing renderer set`), its recorded probe and the branding handed along. */
export type PhisBillingRendererSelection = {
  siteId: number;
  providerAddonId: string;
  providerKey: string;
  probe: PhisBillingRendererProbe;
  probedAt: string;
  logoAssetId: number | null;
  accentColor: string | null;
  updatedAt: string;
};

type RendererRow = { site_id: number; provider_addon_id: string; provider_key: string; probe: PhisBillingRendererProbe; probed_at: Date;
  logo_asset_id: number | null; accent_color: string | null; updated_at: Date };

const rendererFromRow = (row: RendererRow): PhisBillingRendererSelection => ({ siteId: row.site_id, providerAddonId: row.provider_addon_id,
  providerKey: row.provider_key, probe: row.probe, probedAt: row.probed_at.toISOString(), logoAssetId: row.logo_asset_id, accentColor: row.accent_color,
  updatedAt: row.updated_at.toISOString() });

/** The Site's renderer; `null` where none is selected (Core renders nothing). */
export async function readPhisBillingRenderer(db: Db, siteId: number): Promise<PhisBillingRendererSelection | null> {
  const { rows } = await db.query<RendererRow>(`SELECT site_id, provider_addon_id, provider_key, probe, probed_at, logo_asset_id, accent_color, updated_at
    FROM phis.billing_renderers WHERE site_id = $1`, [siteId]);
  return rows[0] ? rendererFromRow(rows[0]) : null;
}

/** Selects the Site's renderer with the probe it just answered, replacing a selection there was. */
export async function writePhisBillingRenderer(db: Db, selection: Omit<PhisBillingRendererSelection, "probedAt" | "updatedAt">): Promise<PhisBillingRendererSelection> {
  const { rows } = await db.query<RendererRow>(`INSERT INTO phis.billing_renderers (site_id, provider_addon_id, provider_key, probe, probed_at, logo_asset_id, accent_color)
    VALUES ($1, $2, $3, $4::jsonb, NOW(), $5, $6)
    ON CONFLICT (site_id) DO UPDATE SET provider_addon_id = EXCLUDED.provider_addon_id, provider_key = EXCLUDED.provider_key, probe = EXCLUDED.probe,
      probed_at = NOW(), logo_asset_id = EXCLUDED.logo_asset_id, accent_color = EXCLUDED.accent_color, updated_at = NOW()
    RETURNING site_id, provider_addon_id, provider_key, probe, probed_at, logo_asset_id, accent_color, updated_at`,
  [selection.siteId, selection.providerAddonId, selection.providerKey, JSON.stringify(selection.probe), selection.logoAssetId, selection.accentColor]);
  return rendererFromRow(rows[0]!);
}

/** Records what the selected renderer answered when it was probed again. */
export async function recordPhisBillingRendererProbe(db: Db, siteId: number, probe: PhisBillingRendererProbe) {
  await db.query("UPDATE phis.billing_renderers SET probe = $2::jsonb, probed_at = NOW(), updated_at = NOW() WHERE site_id = $1", [siteId, JSON.stringify(probe)]);
}

/**
 * The Site's published Theme as Core keeps it (`phis.sites.theme`, written when a Theme revision is published),
 * which a document's branding is derived from (`readPhisBillingThemeBranding`); `null` where it has none.
 */
export async function readPhisBillingSiteTheme(db: Db, siteId: number): Promise<unknown> {
  const { rows } = await db.query<{ theme: unknown }>("SELECT theme FROM phis.sites WHERE id = $1", [siteId]);
  return rows[0]?.theme ?? null;
}

/** Removes the Site's selection; documents still waiting for a rendering keep waiting with the reason shown. */
export async function deletePhisBillingRenderer(db: Db, siteId: number): Promise<boolean> {
  return ((await db.query("DELETE FROM phis.billing_renderers WHERE site_id = $1", [siteId])).rowCount ?? 0) > 0;
}

/** One document Core still renders, taken under a lease. */
export type PhisBillingRenderTask = {
  documentId: string;
  siteId: number;
  siteKey: string;
  timeZone: string;
  attempts: number;
  leaseToken: string;
};

/** Owes the rendering of a document issued with `file: "render"`, in the issuing transaction. */
export async function enqueuePhisBillingRenderTask(db: Db, siteId: number, documentId: string) {
  await db.query("INSERT INTO phis.billing_render_tasks (document_id, site_id) VALUES ($1, $2) ON CONFLICT (document_id) DO NOTHING", [documentId, siteId]);
}

/**
 * The renderings whose next attempt has come, each under a lease so a second run leaves it alone; `SKIP
 * LOCKED` keeps two Instances from waiting on each other. `documentId` takes that one only (the attempt right
 * after `issue`).
 */
export async function claimDuePhisBillingRenderTasks(db: Db, limit: number, leaseSeconds: number, documentId: string | null = null): Promise<PhisBillingRenderTask[]> {
  const token = randomUUID();
  const { rows } = await db.query<{ document_id: string; site_id: number; site_key: string; time_zone: string; attempts: number }>(`UPDATE phis.billing_render_tasks t
    SET lease_token = $1, lease_until = NOW() + make_interval(secs => $2)
    FROM phis.sites s
    WHERE s.id = t.site_id AND t.document_id IN (
      SELECT document_id FROM phis.billing_render_tasks
      WHERE state = 'pending' AND next_attempt_at <= NOW() AND (lease_until IS NULL OR lease_until <= NOW()) AND ($4::uuid IS NULL OR document_id = $4::uuid)
      ORDER BY next_attempt_at, document_id LIMIT $3 FOR UPDATE SKIP LOCKED)
    RETURNING t.document_id::text, t.site_id, s.key AS site_key, s.time_zone, t.attempts`, [token, leaseSeconds, limit, documentId]);
  return rows.map(row => ({ documentId: row.document_id, siteId: row.site_id, siteKey: row.site_key, timeZone: row.time_zone, attempts: row.attempts,
    leaseToken: token }));
}

/**
 * What became of one attempt, written only by the run that holds the lease. `rendered`: the file stored is
 * the renderer's. `retry`: asked again at `next`, the reason kept for staff. `skipped`: nothing to render any
 * more (the issuer's own file, a withdrawn document). Every outcome but `skipped` counts an attempt.
 */
export async function finishPhisBillingRenderTask(db: Db, task: Pick<PhisBillingRenderTask, "documentId" | "leaseToken">,
  outcome: { state: "rendered"; renderer: string } | { state: "retry"; next: Date; error: string } | { state: "skipped" }) {
  await db.query(`UPDATE phis.billing_render_tasks SET lease_token = NULL, lease_until = NULL, state = $3::text, renderer_addon_id = $4,
      attempts = attempts + CASE WHEN $3::text = 'skipped' THEN 0 ELSE 1 END, next_attempt_at = COALESCE($5::timestamptz, next_attempt_at),
      last_error = $6, updated_at = NOW()
    WHERE document_id = $1::uuid AND lease_token = $2`,
  [task.documentId, task.leaseToken, outcome.state === "retry" ? "pending" : outcome.state, outcome.state === "rendered" ? outcome.renderer : null,
    outcome.state === "retry" ? outcome.next : null, outcome.state === "retry" ? outcome.error.slice(0, 500) : null]);
}

/**
 * Ends a rendering that is still pending without one, whoever holds its lease: the issuer attached its own
 * file or withdrew the document. In the caller's transaction; a run still rendering finds it settled.
 */
export async function skipPhisBillingRenderTask(db: Db, documentId: string) {
  await db.query(`UPDATE phis.billing_render_tasks SET state = 'skipped', lease_token = NULL, lease_until = NULL, updated_at = NOW()
    WHERE document_id = $1::uuid AND state = 'pending'`, [documentId]);
}

/** Asks a pending rendering again now (`phis billing renderer retry`); `false` where the document has none pending. */
export async function retryPhisBillingRenderTask(db: Db, siteId: number, documentId: string): Promise<boolean> {
  const { rowCount } = await db.query(`UPDATE phis.billing_render_tasks SET next_attempt_at = NOW(), updated_at = NOW()
    WHERE site_id = $1 AND document_id = $2::uuid AND state = 'pending'`, [siteId, phisUuidParam(documentId)]);
  return (rowCount ?? 0) > 0;
}

// ---- delivery: the buyer's address entry, Core's mail, Accounting's list "to print" ----

/** An entry of the Site's address book as a billing document reads it: whose it is, its flags and its text. */
export type PhisBillingAddressEntry = {
  id: number; userId: number | null; flags: number; companyName: string | null; name: string; line1: string; line2: string | null;
  postalCode: string | null; city: string; region: string | null; country: string;
};

type AddressEntryRow = { id: number; user_id: number | null; flags: number; company_name: string | null; name: string; line1: string; line2: string | null;
  postal_code: string | null; city: string; region: string | null; country: string };
const addressEntryFromRow = (row: AddressEntryRow): PhisBillingAddressEntry => ({ id: row.id, userId: row.user_id, flags: row.flags,
  companyName: row.company_name, name: row.name, line1: row.line1, line2: row.line2, postalCode: row.postal_code, city: row.city, region: row.region,
  country: row.country });

/** One entry of the Site's address book by id, whatever its flags; `null` for none on this Site. */
export async function readPhisBillingAddress(db: Db, siteId: number, id: number): Promise<PhisBillingAddressEntry | null> {
  const { rows } = await db.query<AddressEntryRow>(`SELECT id, user_id, flags, company_name, name, line1, line2, postal_code, city, region, country
    FROM phis.site_addresses WHERE site_id = $1 AND id = $2`, [siteId, id]);
  return rows[0] ? addressEntryFromRow(rows[0]) : null;
}

/**
 * The current version of an entry: the newest of the versions that follow it (`replaces_id`) that is not
 * `Superseded` -- what a reminder is addressed at and whose wish it follows. The entry itself where nothing
 * follows it; `null` for none on this Site.
 */
export async function readCurrentPhisBillingAddress(db: Db, siteId: number, id: number): Promise<PhisBillingAddressEntry | null> {
  const { rows } = await db.query<AddressEntryRow>(`WITH RECURSIVE chain(id, depth) AS (
      SELECT id, 0 FROM phis.site_addresses WHERE site_id = $1 AND id = $2
      UNION ALL
      SELECT a.id, chain.depth + 1 FROM phis.site_addresses a JOIN chain ON a.replaces_id = chain.id WHERE chain.depth < 100
    )
    SELECT a.id, a.user_id, a.flags, a.company_name, a.name, a.line1, a.line2, a.postal_code, a.city, a.region, a.country
    FROM chain JOIN phis.site_addresses a ON a.id = chain.id
    ORDER BY (a.flags & 16) = 0 DESC, chain.depth DESC LIMIT 1`, [siteId, id]);
  return rows[0] ? addressEntryFromRow(rows[0]) : null;
}

/** The person behind a subject row of a Site; `null` for none. */
export async function readPhisBillingSubjectUserId(db: Db, siteId: number, subjectId: number): Promise<number | null> {
  const { rows } = await db.query<{ user_id: number }>("SELECT user_id FROM phis.entitlement_subjects WHERE site_id = $1 AND id = $2", [siteId, subjectId]);
  return rows[0]?.user_id ?? null;
}

/**
 * Owes the mail that hands a document to its person (Core's occasion `billing_document`), in the transaction
 * that made it available (or in which staff chose e-mail for it): to the user behind the subject, while they
 * are a member of the Site, once per document and version (the dedupe key). The address is resolved when the mail is sent. Answers the row's id, `null`
 * where nobody is to be written to or the mail is owed already.
 */
export async function enqueuePhisBillingDocumentMail(db: Db, input: { siteId: number; subjectId: number; documentId: string; version: number; locale: string }): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(`INSERT INTO phis.notification_outbox (site_id, provider_id, occasion, flags, recipient_user_id, locale, params, dedupe_key)
    SELECT $1::smallint, '@phis/server/core', 'billing_document', 0, s.user_id, $3, $4::jsonb, $5
    FROM phis.entitlement_subjects s JOIN phis.user_site_memberships m ON m.user_id = s.user_id AND m.site_id = s.site_id
    WHERE s.site_id = $1 AND s.id = $2
    ON CONFLICT (site_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id::text`,
  [input.siteId, input.subjectId, input.locale, JSON.stringify({ documentId: input.documentId }), `billing-document:${input.documentId}:${input.version}`]);
  return rows[0]?.id ?? null;
}

/**
 * Accounting's list "to print": the Site's available documents on paper that have not gone out, oldest
 * first, `limit` at a time from `cursor` (the last row's `issued_at` and id).
 */
export async function listPhisBillingDocumentsToPrint(db: Db, siteId: number, page: { cursor: { issuedAt: string; id: string } | null; limit: number }) {
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1 AND d.delivery_channel = 'paper' AND d.delivered_at IS NULL AND d.status = 'available'
      AND ($2::timestamptz IS NULL OR (d.issued_at, d.id) > ($2::timestamptz, $3::uuid))
    ORDER BY d.issued_at, d.id LIMIT $4`, [siteId, page.cursor?.issuedAt ?? null, page.cursor?.id ?? null, page.limit + 1]);
  const documents = rows.slice(0, page.limit).map(documentFromRow);
  const last = documents.at(-1);
  return { documents, next: rows.length > page.limit && last ? { issuedAt: last.record.issuedAt, id: last.record.id } : null };
}

// ---- the Site's billing settings and Core's dunning ----

/** One dunning level as stored (`billing_settings.dunning_levels`). */
export type PhisStoredBillingDunningLevel = {
  graceDays: number;
  /** The fee per currency, in minor units; a currency without one is charged nothing. */
  fees: Record<string, string>;
  delivery: "email" | "paper" | null;
  /** 1 = Disabled (the first level only), 2 = Interest. */
  flags: number;
};

export type PhisStoredBillingSettings = {
  siteId: number;
  deliveryChannel: "email" | "paper";
  dunningSeriesKey: string | null;
  /** Percent a year, as a decimal string ("5", "9.12"); `null`: no interest. */
  dunningInterestRate: string | null;
  /** `PhisBillingDunningFlag`: 1 = FeeTaxable. */
  dunningFlags: number;
  dunningLevels: PhisStoredBillingDunningLevel[];
  /** The Site's payment term for invoices in days (0 to 90); 30 by default. */
  dueDays: number;
  /** 0 while the Site never saved any. */
  version: number;
  updatedAt: string | null;
  updatedByUserId: number | null;
};

type SettingsRow = { site_id: number; delivery_channel: "email" | "paper"; dunning_series_key: string | null; dunning_interest_rate: string | null; dunning_flags: number;
  dunning_levels: PhisStoredBillingDunningLevel[]; due_days: number; version: number; updated_at: Date; updated_by_user_id: number | null };
const SETTINGS_COLUMNS = "site_id, delivery_channel, dunning_series_key, dunning_interest_rate::text, dunning_flags, dunning_levels, due_days, version, updated_at, updated_by_user_id";
const settingsFromRow = (row: SettingsRow): PhisStoredBillingSettings => ({ siteId: row.site_id, deliveryChannel: row.delivery_channel,
  dunningSeriesKey: row.dunning_series_key,
  // NUMERIC(7,4) answers "5.0000": as entered, without trailing zeros.
  dunningInterestRate: row.dunning_interest_rate === null ? null : row.dunning_interest_rate.replace(/\.?0+$/u, ""),
  dunningFlags: row.dunning_flags, dunningLevels: row.dunning_levels, dueDays: row.due_days, version: row.version, updatedAt: row.updated_at.toISOString(), updatedByUserId: row.updated_by_user_id });

/** The Site's billing settings as saved; `null` where it never saved any (the defaults hold). */
export async function readPhisBillingSettingsRow(db: Db, siteId: number): Promise<PhisStoredBillingSettings | null> {
  const { rows } = await db.query<SettingsRow>(`SELECT ${SETTINGS_COLUMNS} FROM phis.billing_settings WHERE site_id = $1`, [siteId]);
  return rows[0] ? settingsFromRow(rows[0]) : null;
}

/**
 * Saves the Site's billing settings over the version the writer read (0: none saved yet); `null` where another
 * write came first.
 */
export async function writePhisBillingSettingsRow(db: Db, settings: Omit<PhisStoredBillingSettings, "version" | "updatedAt">, expectedVersion: number)
: Promise<PhisStoredBillingSettings | null> {
  const values = [settings.siteId, settings.deliveryChannel, settings.dunningSeriesKey, settings.dunningInterestRate, JSON.stringify(settings.dunningLevels),
    settings.updatedByUserId, settings.dunningFlags, settings.dueDays];
  const { rows } = expectedVersion === 0
    ? await db.query<SettingsRow>(`INSERT INTO phis.billing_settings (site_id, delivery_channel, dunning_series_key, dunning_interest_rate, dunning_levels, updated_by_user_id,
          dunning_flags, due_days)
        VALUES ($1, $2, $3, $4::numeric, $5::jsonb, $6, $7, $8) ON CONFLICT (site_id) DO NOTHING RETURNING ${SETTINGS_COLUMNS}`, values)
    : await db.query<SettingsRow>(`UPDATE phis.billing_settings SET delivery_channel = $2, dunning_series_key = $3, dunning_interest_rate = $4::numeric,
        dunning_levels = $5::jsonb, updated_by_user_id = $6, dunning_flags = $7, due_days = $8, version = version + 1, updated_at = NOW()
        WHERE site_id = $1 AND version = $9 RETURNING ${SETTINGS_COLUMNS}`, [...values, expectedVersion]);
  return rows[0] ? settingsFromRow(rows[0]) : null;
}

/**
 * The invoices Core's dunning looks at, `limit` at a time after `after`: of Sites whose dunning names a series,
 * every merchant invoice that is available, open or partly paid, neither voided nor ended, and due before
 * `now`. Whether one is reminded of now is decided under its lock (`lib/billing/dunning.ts`).
 */
export async function listPhisBillingDunningCandidates(db: Db, now: Date, limit: number, after: { siteId: number; dueAt: string; id: string } | null)
: Promise<{ siteId: number; dueAt: string; id: string }[]> {
  const { rows } = await db.query<{ site_id: number; due_at: Date; id: string }>(`SELECT d.site_id, d.due_at, d.id::text FROM phis.billing_documents d
    JOIN phis.billing_settings s ON s.site_id = d.site_id AND s.dunning_series_key IS NOT NULL
    WHERE d.kind = 'invoice' AND d.source_kind = 'addon' AND d.status = 'available' AND (d.flags & 17) = 0 AND d.due_at IS NOT NULL AND d.due_at < $1
      AND d.payment_state->>'state' IN ('open', 'partially-paid')
      AND ($2::smallint IS NULL OR (d.site_id, d.due_at, d.id) > ($2::smallint, $3::timestamptz, $4::uuid))
    ORDER BY d.site_id, d.due_at, d.id LIMIT $5`, [now, after?.siteId ?? null, after?.dueAt ?? null, after?.id ?? null, limit]);
  return rows.map(row => ({ siteId: row.site_id, dueAt: row.due_at.toISOString(), id: row.id }));
}

/** The reminders of invoices, oldest first, voided ones included: Core counts the levels of those that are not. */
export async function listPhisBillingRemindersOf(db: Db, siteId: number, invoiceIds: readonly string[]): Promise<PhisStoredBillingDocument[]> {
  if (invoiceIds.length === 0) return [];
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1 AND d.corrects_id = ANY($2::uuid[]) AND d.kind = 'reminder' ORDER BY d.issued_at, d.id LIMIT 1000`, [siteId, [...new Set(invoiceIds)]]);
  return rows.map(documentFromRow);
}

/**
 * Accounting's dunning list: the Site's merchant invoices still open past their due date -- `running` those
 * Core still reminds of, `ended` those whose dunning ended (`DunningEnded`) -- longest overdue first, `limit` at
 * a time from `cursor` (the last row's due date and id).
 */
export async function listPhisBillingDunningInvoices(db: Db, siteId: number, filter: { state: "running" | "ended"; now: Date },
  page: { cursor: { dueAt: string; id: string } | null; limit: number }) {
  const { rows } = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM}
    WHERE d.site_id = $1 AND d.kind = 'invoice' AND d.source_kind = 'addon' AND d.status = 'available' AND d.due_at IS NOT NULL
      AND d.payment_state->>'state' IN ('open', 'partially-paid')
      AND CASE WHEN $2::text = 'ended' THEN (d.flags & 16) <> 0 ELSE (d.flags & 17) = 0 AND d.due_at < $3 END
      AND ($4::timestamptz IS NULL OR (d.due_at, d.id) > ($4::timestamptz, $5::uuid))
    ORDER BY d.due_at, d.id LIMIT $6`, [siteId, filter.state, filter.now, page.cursor?.dueAt ?? null, page.cursor?.id ?? null, page.limit + 1]);
  const documents = rows.slice(0, page.limit).map(documentFromRow);
  const last = documents.at(-1);
  return { documents, next: rows.length > page.limit && last ? { dueAt: last.record.dueAt!, id: last.record.id } : null };
}

// ---- the tax Core records for a reminder fee (`lib/billing/dunning-tax.ts`) ----

/**
 * The records of a reminder fee's tax for one invoice and level, oldest first: `key` and every attempt after it
 * (`<key>:<n>`), each with whether a reversal that did not fail takes it back.
 */
export async function listPhisBillingFeeTaxRecords(db: Db, siteId: number, consumerAddonId: string, key: string)
: Promise<{ idempotencyKey: string; transactionId: string; state: string; reversed: boolean }[]> {
  const { rows } = await db.query<{ idempotency_key: string; transaction_id: string; state: string; reversed: boolean }>(`SELECT o.idempotency_key, o.transaction_id::text,
      o.state, EXISTS (SELECT 1 FROM phis.tax_operations r WHERE r.action = 'reverse' AND r.reverses_id = o.transaction_id AND r.state <> 'failed') AS reversed
    FROM phis.tax_operations o
    WHERE o.site_id = $1 AND o.consumer_addon_id = $2 AND o.action = 'record' AND (o.idempotency_key = $3 OR o.idempotency_key LIKE $3 || ':%')
    ORDER BY o.created_at, o.id`, [siteId, consumerAddonId, key]);
  return rows.map(row => ({ idempotencyKey: row.idempotency_key, transactionId: row.transaction_id, state: row.state, reversed: row.reversed }));
}

/**
 * Recorded reminder-fee taxes no document carries and nothing reverses, recorded before `before`: what a run
 * recorded and then did not issue the reminder for, and could not take back in that run. Derived from the
 * ledger and the documents; no mark of its own.
 */
export async function listPhisBillingOrphanFeeTaxes(db: Db, before: Date, limit: number): Promise<{ siteId: number; consumerAddonId: string; transactionId: string }[]> {
  const { rows } = await db.query<{ site_id: number; consumer_addon_id: string; transaction_id: string }>(`SELECT o.site_id, o.consumer_addon_id, o.transaction_id::text
    FROM phis.tax_operations o
    WHERE o.action = 'record' AND o.state = 'succeeded' AND o.idempotency_key LIKE 'phis-dunning:%:fee-tax%' AND o.created_at < $1
      AND NOT EXISTS (SELECT 1 FROM phis.billing_documents d WHERE d.site_id = o.site_id AND d.tax_transaction_id = o.transaction_id)
      AND NOT EXISTS (SELECT 1 FROM phis.tax_operations r WHERE r.action = 'reverse' AND r.reverses_id = o.transaction_id AND r.state <> 'failed')
    ORDER BY o.created_at LIMIT $2`, [before, limit]);
  return rows.map(row => ({ siteId: row.site_id, consumerAddonId: row.consumer_addon_id, transactionId: row.transaction_id }));
}
