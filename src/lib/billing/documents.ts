import "server-only";

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  PHIS_BILLING_SETTLEMENTS_MAX, PhisBillingDocumentFlag, type PhisBillingCapabilityV1, type PhisBillingDeliveryChannel, type PhisBillingDocument,
  type PhisBillingDocumentIssueInput, type PhisBillingDocumentKind, type PhisBillingDocumentPreviewInput, type PhisBillingNumberSeries,
  type PhisBillingNumberedDocumentKind, type PhisBillingSettlementMethod,
} from "@phis/contracts/billing";
import { PhisSiteAddressFlags } from "@phis/contracts/users";
import { PhisPaymentDocumentFeatureFlag, type PhisPaymentProviderDocument } from "@phis/contracts/payments";
import type { PoolClient } from "pg";

import {
  enqueuePhisBillingDocumentChanged, findPhisBillingDocumentByIdempotency, findPhisBillingSettlementByKey, findPhisBillingSubjectId, findPhisBillingSubjectOfUser,
  findPhisProviderBillingDocument, insertPhisBillingSettlement, isPhisBillingSaleLinkOf, listPendingPhisProviderBillingDocumentIds,
  insertPhisBillingDocument, listExpiredPhisBillingDocuments, listPhisBillingDocuments, listStalePendingPhisBillingDocuments,
  deletePhisBillingDocument, readOpenPhisBillingSeriesByKey, readPhisBillingDocument, readPhisBillingRetentionYears,
  readPhisBillingSourceKinds, sumPhisBillingCredits, takePhisBillingSerial, writePhisBillingDocument, type PhisBillingDocumentFilter, type PhisStoredBillingDocument,
  type PhisStoredBillingSeries, type PhisStoredBillingSettlement,
  enqueuePhisBillingRenderTask, finishPhisBillingRenderTask, readPhisBillingRenderer, skipPhisBillingRenderTask, type PhisBillingRenderTask,
  enqueuePhisBillingDocumentMail, readCurrentPhisBillingAddress, readPhisBillingAddress, readPhisBillingSettingsRow, readPhisBillingSubjectUserId,
  type PhisBillingAddressEntry,
} from "@/db/billing.mts";
import { listPhisPaymentRefunds } from "@/db/payments.mts";
import { retryPhisPaymentRecordTasks } from "@/db/payment-records.mts";
import { readPhisPaymentSubscription, syncPhisPaymentSubscriptionPeriodDocument } from "@/db/payment-subscriptions.mts";
import { listEntitlementListenersOf } from "@/lib/addons/commerce-listeners";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { isPhisTaxReversalTakenBack, readPhisTaxTransaction } from "@/db/tax-ledger.mts";
import { getSiteByKey, getSiteIdentityById } from "@/db/sites";
import { getPool } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { withPoolTransaction } from "@/lib/db-transaction";
import { getPhisConfigSync } from "@/lib/config";
import type { PhisPaymentRecordCollector } from "@/lib/payments/records";
import { PhisPaymentError } from "@/lib/payments/validation";
import { assignPhisCustomerNumber } from "../customer-number.ts";
import {
  parsePhisBillingTemplate, phisBillingCalendarOf, phisBillingCounterYear, renderPhisBillingNumber,
} from "./number-template.ts";
import { PHIS_BILLING_DELIVERED_KINDS, PHIS_BILLING_DELIVERY_CHANNELS, phisBillingDeliveryChannel } from "./delivery-rules.ts";
import { phisBillingDerivePaymentState, phisBillingHasPaymentState } from "./payment-state.ts";
import { deletePhisBillingFile, phisBillingFileStorageKey, putPhisBillingFile, readPhisBillingFile } from "./store.ts";
import { phisBillingRendererGap } from "./renderer-rules.ts";
import {
  closePhisBillingSeriesOf, createPhisBillingSeriesOf, editPhisBillingSeriesOf, listPhisBillingSeriesOf, previewPhisBillingSeriesOf,
} from "./series.ts";
import { decodePhisBillingCursor, encodePhisBillingCursor } from "./cursor.ts";
import {
  PHIS_BILLING_KINDS, PHIS_BILLING_NUMBERED_KINDS, PHIS_BILLING_PAYMENT_STATES, PHIS_BILLING_RETENTION_YEARS_DEFAULT, PHIS_BILLING_SETTLEMENT_METHODS,
  PhisBillingError, phisBillingRetainUntil, readPhisBillingContent, readPhisBillingInstant, readPhisBillingIssuer, readPhisBillingMinor, readPhisBillingMoney,
  readPhisBillingText,
} from "./validation.ts";
import { isPhiPgError } from "@/lib/helpers/pg-error";

/**
 * Core's billing documents (`billing:v1`; PAYMENTS.md, billing documents): issuing, the file, voiding,
 * settlements and write-offs (the payment state follows from them), reading by the access rules, opening by a
 * short-lived signed address, the issuer's own reading of its file, the number series, and the archive of the
 * Provider's documents. Every write is one transaction and owes `billing-document.changed` in it.
 */

type Db = Pick<PoolClient, "query">;

/** Who asks: an Add-on through `billing:v1`, or Core's own route for a person; and the person acting, if any. */
export type PhisBillingActor = {
  siteId: number;
  addonId: string | null;
  actorUserId: number | null;
  /** The acting user holds the Site role Admin or Accountant (`PHI_ACCESS_BILLING`). */
  billingStaff: () => Promise<boolean>;
  /** The listeners of `billing-document.changed`: the enabled Add-ons that declare its handler. */
  listeners: () => readonly string[];
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_REFERENCES = 100;

async function siteTimeZone(siteId: number) {
  return (await getSiteIdentityById(siteId))?.timeZone ?? "UTC";
}

/** The Site's retention period in years (`phis site set --billing-retention-years`), fixed into each document at issue. */
async function siteRetentionYears(db: Db, siteId: number) {
  return readPhisBillingRetentionYears(db, siteId, PHIS_BILLING_RETENTION_YEARS_DEFAULT);
}

// ---- reading ----

/** The subject behind the acting person, read without creating one: a person without one has no documents. */
async function actingSubjectId(db: Db, actor: PhisBillingActor): Promise<number | null> {
  return actor.actorUserId === null ? null : findPhisBillingSubjectOfUser(db, actor.siteId, actor.actorUserId);
}

/** Whether the actor may read this document: its issuer or seller, its person (not detached), Admin or Accountant. */
async function mayRead(actor: PhisBillingActor, document: PhisStoredBillingDocument) {
  if (actor.addonId && (document.record.source.addonId === actor.addonId || document.record.consumerAddonId === actor.addonId)) return true;
  return mayOpen(actor, document);
}

/** Whether the acting person may open this document's file: its owner (not detached), Admin or Accountant. */
async function mayOpen(actor: PhisBillingActor, document: PhisStoredBillingDocument) {
  if (actor.actorUserId === null) return false;
  const own = document.subjectId !== null && (document.record.flags & PhisBillingDocumentFlag.Detached) === 0
    && document.subjectId === await actingSubjectId(getPool(), actor);
  return own || actor.billingStaff();
}

function readLimit(value: unknown) {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_LIMIT) throw new PhisBillingError("invalid_input", `limit is 1 to ${MAX_LIMIT}.`);
  return value as number;
}

function readKinds(value: unknown): PhisBillingDocumentKind[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some(kind => !PHIS_BILLING_KINDS.includes(kind))) throw new PhisBillingError("invalid_input", `kinds is a list of ${PHIS_BILLING_KINDS.join(", ")}.`);
  return [...new Set(value as PhisBillingDocumentKind[])];
}

/**
 * `billing:v1` `list`: by `subject` only for the acting person who is that subject or Admin or Accountant;
 * otherwise what this Add-on issued or sold. Every other filter narrows.
 */
export async function listPhisBillingDocumentsFor(actor: PhisBillingActor, input: Parameters<PhisBillingCapabilityV1["list"]>[0]) {
  const filter: PhisBillingDocumentFilter = { siteId: actor.siteId };
  if (input?.subject !== undefined) {
    if (typeof input.subject !== "string") throw new PhisBillingError("invalid_input", "subject is an entitlement subject.");
    const subjectId = await findPhisBillingSubjectId(getPool(), actor.siteId, input.subject);
    const own = subjectId !== null && subjectId === await actingSubjectId(getPool(), actor);
    if (!own && !await actor.billingStaff()) throw new PhisBillingError("forbidden", "Another person's documents are read only by that person, or by Admin or Accountant.");
    if (subjectId === null) return { documents: [], cursor: null };
    filter.subjectId = subjectId;
  } else {
    filter.addonId = actor.addonId;
  }
  if (input?.references !== undefined) {
    if (!Array.isArray(input.references) || input.references.length > MAX_REFERENCES || input.references.some(entry => typeof entry !== "string")) {
      throw new PhisBillingError("invalid_input", `references is a list of at most ${MAX_REFERENCES} references.`);
    }
    if (input.references.length === 0) return { documents: [], cursor: null };
    filter.references = input.references;
    // The references are this Add-on's own sales'.
    filter.consumerAddonId = actor.addonId;
  }
  if (input?.paymentId !== undefined) filter.paymentId = /^[0-9a-f-]{36}$/u.test(String(input.paymentId)) ? input.paymentId : "00000000-0000-0000-0000-000000000000";
  if (input?.subscriptionId !== undefined) filter.subscriptionId = /^[0-9a-f-]{36}$/u.test(String(input.subscriptionId)) ? input.subscriptionId : "00000000-0000-0000-0000-000000000000";
  if (input?.periodIndex !== undefined) {
    if (!Number.isInteger(input.periodIndex) || input.periodIndex < 0) throw new PhisBillingError("invalid_input", "periodIndex is a period's index.");
    filter.periodIndex = input.periodIndex;
  }
  filter.kinds = readKinds(input?.kinds);
  if (input?.paymentStates !== undefined) {
    if (!Array.isArray(input.paymentStates) || input.paymentStates.some(state => !PHIS_BILLING_PAYMENT_STATES.includes(state))) {
      throw new PhisBillingError("invalid_input", `paymentStates is a list of ${PHIS_BILLING_PAYMENT_STATES.join(", ")}.`);
    }
    filter.paymentStates = [...new Set(input.paymentStates)];
  }
  if (input?.dueBefore !== undefined) filter.dueBefore = readPhisBillingInstant(input.dueBefore, "dueBefore");
  if (input?.dueAfter !== undefined) filter.dueAfter = readPhisBillingInstant(input.dueAfter, "dueAfter");
  if (input?.issuedFrom !== undefined) filter.issuedFrom = readPhisBillingInstant(input.issuedFrom, "issuedFrom");
  if (input?.issuedTo !== undefined) filter.issuedTo = readPhisBillingInstant(input.issuedTo, "issuedTo");
  if (input?.number !== undefined) filter.number = readPhisBillingText(input.number, "number", 40);
  if (input?.correctsId !== undefined) filter.correctsId = /^[0-9a-f-]{36}$/u.test(String(input.correctsId)) ? input.correctsId : "00000000-0000-0000-0000-000000000000";
  if (input?.issuerAddonId !== undefined) filter.sourceAddonId = readPhisBillingText(input.issuerAddonId, "issuerAddonId", 255);
  const page = await listPhisBillingDocuments(getPool(), filter, { cursor: decodePhisBillingCursor(input?.cursor), limit: readLimit(input?.limit) });
  return { documents: page.documents.map(document => document.record), cursor: encodePhisBillingCursor(page.next) };
}

export async function getPhisBillingDocumentFor(actor: PhisBillingActor, documentId: unknown): Promise<PhisBillingDocument | null> {
  if (typeof documentId !== "string") return null;
  const document = await readPhisBillingDocument(getPool(), actor.siteId, documentId);
  return document && await mayRead(actor, document) ? document.record : null;
}

// ---- opening: a short-lived signed address ----

const OPEN_DEFAULT_TTL = 300;
const OPEN_MAX_TTL = 900;

function openKey() {
  const secret = getPhisConfigSync().auth?.transactionEncryptionKey?.trim() ?? "";
  if (!secret) throw new PhisBillingError("unavailable", "Missing auth.transactionEncryptionKey in runtime config; a document address cannot be signed without it.");
  return secret;
}

function signOpen(siteId: number, documentId: string, disposition: string, expires: number) {
  return createHmac("sha256", openKey()).update(`billing-document-open:${siteId}:${documentId}:${disposition}:${expires}`).digest("base64url");
}

/**
 * The address a document's file (or, without one, Core's view of its content) is served from, signed for
 * one document, one disposition and `ttlSeconds`. Needs an acting person who may open it; refused for a
 * document that is not `available`.
 */
export async function openPhisBillingDocument(actor: PhisBillingActor, input: { documentId: unknown; disposition: unknown; ttlSeconds?: unknown }) {
  if (input.disposition !== "inline" && input.disposition !== "attachment") throw new PhisBillingError("invalid_input", "disposition is inline or attachment.");
  const ttl = input.ttlSeconds === undefined ? OPEN_DEFAULT_TTL : input.ttlSeconds;
  if (!Number.isInteger(ttl) || (ttl as number) < 1 || (ttl as number) > OPEN_MAX_TTL) throw new PhisBillingError("invalid_input", `ttlSeconds is 1 to ${OPEN_MAX_TTL}.`);
  const document = typeof input.documentId === "string" ? await readPhisBillingDocument(getPool(), actor.siteId, input.documentId) : null;
  if (!document || !await mayOpen(actor, document)) throw new PhisBillingError("not_found", "No such document to open.");
  if (document.record.status !== "available") throw new PhisBillingError("invalid_state", "The document is not available.");
  const site = await getSiteIdentityById(actor.siteId);
  const full = site ? await getSiteByKey(site.key) : null;
  if (!full) throw new PhisBillingError("not_found", "No such Site.");
  const expires = Math.floor(Date.now() / 1000) + (ttl as number);
  const url = new URL(`/api/site/billing-documents/${document.record.id}/file`, full.publicBaseUrl);
  url.searchParams.set("d", input.disposition);
  url.searchParams.set("e", String(expires));
  url.searchParams.set("s", signOpen(actor.siteId, document.record.id, input.disposition, expires));
  return { url: url.href, expiresAt: new Date(expires * 1000).toISOString() };
}

/** Whether a signed address is one `openPhisBillingDocument` gave and still valid. */
export function verifyPhisBillingOpen(siteId: number, documentId: string, params: { d: string | null; e: string | null; s: string | null }): "inline" | "attachment" | null {
  if ((params.d !== "inline" && params.d !== "attachment") || !params.e || !/^[0-9]{1,12}$/.test(params.e) || !params.s) return null;
  const expires = Number(params.e);
  if (expires * 1000 < Date.now() || expires * 1000 > Date.now() + (OPEN_MAX_TTL + 60) * 1000) return null;
  const expected = Buffer.from(signOpen(siteId, documentId, params.d, expires));
  const given = Buffer.from(params.s);
  return expected.length === given.length && timingSafeEqual(expected, given) ? params.d : null;
}

// ---- issuing ----

function requireIssuer(actor: PhisBillingActor): string {
  if (!actor.addonId) throw new PhisBillingError("forbidden", "Only an Add-on issues documents.");
  return actor.addonId;
}

async function owe(db: Db, actor: PhisBillingActor, document: PhisStoredBillingDocument) {
  await enqueuePhisBillingDocumentChanged(db, document, actor.listeners());
}

/**
 * A person named as acting by hand (`issuedBy`, `recordedBy`): only ever the acting user's own subject, so an
 * Add-on cannot put a name to a document that is not the person in front of it. Its subject row; `null` for none.
 */
async function actingPersonSubjectId(db: Db, actor: PhisBillingActor, subject: unknown, field: string): Promise<number | null> {
  if (subject === undefined || subject === null) return null;
  if (typeof subject !== "string") throw new PhisBillingError("invalid_input", `${field} is an entitlement subject or null.`);
  const own = await actingSubjectId(db, actor);
  if (own === null || await findPhisBillingSubjectId(db, actor.siteId, subject) !== own) {
    throw new PhisBillingError("forbidden", `${field} is the acting user's own subject.`);
  }
  return own;
}

/** Re-derives a document's payment state from what it holds now; whether it moved. */
function rederive(document: PhisStoredBillingDocument): boolean {
  if (!document.record.paymentState) return false;
  const state = phisBillingDerivePaymentState(document.record);
  if (isDeepStrictEqual(state, document.record.paymentState)) return false;
  document.record.paymentState = state;
  return true;
}

/**
 * The seam to `payments:v1` (collection mode `invoice`): a merchant invoice naming a subscription period became
 * available, was voided, or its credit notes reached its total or no longer do -- in that transaction, the
 * payments side re-links the period to the invoice that now asks for it (`period.documentId`, the newest
 * available merchant invoice of the period that is not `Credited`) and counts the period's grace from that
 * invoice's due date (`syncPhisPaymentSubscriptionPeriodDocument`, which does nothing for a subscription under
 * another mode). Settling the period stays the consumer's call, `settlePeriodByDocument`, once the invoice is
 * `paid`.
 */
async function syncPeriodInvoice(db: Db, document: PhisStoredBillingDocument) {
  const link = document.record.subscription;
  if (document.record.kind !== "invoice" || document.record.source.kind !== "addon" || !link || link.periodIndex === null) return;
  await syncPhisPaymentSubscriptionPeriodDocument(db, {
    siteId: document.siteId, subscriptionId: link.subscriptionId, periodIndex: link.periodIndex,
    entitlementListeners: () => listEntitlementListenersOf(getPhisAddonInstalledManifest()),
  });
}

/**
 * An invoice after one of its credit notes was issued or voided: what they take off it, `Credited` once they
 * reach its total, and its payment state, which follows. Written and announced only where something moved.
 */
async function recredit(db: Db, actor: PhisBillingActor, invoiceId: string) {
  const invoice = await readPhisBillingDocument(db, actor.siteId, invoiceId, true);
  if (!invoice || invoice.record.kind !== "invoice") return;
  const credited = await sumPhisBillingCredits(db, invoice.record.id);
  const full = credited > BigInt(0) && credited >= BigInt(invoice.record.total.minor);
  const flags = full ? invoice.record.flags | PhisBillingDocumentFlag.Credited : invoice.record.flags & ~PhisBillingDocumentFlag.Credited;
  const changed = credited.toString() !== invoice.record.creditedMinor || flags !== invoice.record.flags;
  invoice.record.creditedMinor = credited.toString(); invoice.record.flags = flags;
  if (!rederive(invoice) && !changed) return;
  invoice.record.version += 1;
  await writePhisBillingDocument(db, invoice);
  await owe(db, actor, invoice);
  await syncPeriodInvoice(db, invoice);
}

/** What an issuer's manifest and the Site allow it, as `issue` and `preview` are handed them. */
export type PhisBillingIssueRules = {
  declaredKinds: readonly PhisBillingDocumentKind[];
  mayIssueFor: (consumerAddonId: string) => boolean;
  payRoutes: readonly string[];
};

/** An issue's input read and checked as far as it can be without the Site's records. */
type PreparedIssue = {
  issuer: string; numbered: boolean; ownNumber: string | null; label: string; reference: string; consumerAddonId: string; issuedAt: string;
  merchant: PhisBillingDocument["issuer"]; content: NonNullable<PhisBillingDocument["content"]>; corrects: boolean;
  payment: PhisBillingDocument["payment"]; subscription: PhisBillingDocument["subscription"]; taxTransactionId: string | null; hasState: boolean;
  settled: ReturnType<typeof readSettlementInput> | null;
  /** `delivery` as given; `null` for none. */
  delivery: PhisBillingDeliveryChannel | null;
  buyerAddressId: number | null;
};

/**
 * What `issue` and `preview` check before they read the Site's records: the kind against the manifest and the
 * operator's allow-list, the input's shape, the content, the payment route, the delivery. A preview has no
 * idempotency key, file or own number, and needs no recorded tax yet (it comes before the tax is recorded).
 */
async function prepareIssue(actor: PhisBillingActor, input: PhisBillingDocumentIssueInput, rules: PhisBillingIssueRules, mode: "issue" | "preview"): Promise<PreparedIssue> {
  const issuer = requireIssuer(actor);
  const preview = mode === "preview";
  if (!input || typeof input !== "object") throw new PhisBillingError("invalid_input", `${mode} takes a document.`);
  // The buyer's customer number is Core's to set at issue, from the subject and the Site's prefix: never an issuer's.
  if (Object.hasOwn(input, "customerNumber")) {
    throw new PhisBillingError("invalid_input", "customerNumber is set by Core from the document's subject; an issuer names none.");
  }
  if (!PHIS_BILLING_KINDS.includes(input.kind)) throw new PhisBillingError("invalid_input", `kind is one of ${PHIS_BILLING_KINDS.join(", ")}.`);
  const numbered = PHIS_BILLING_NUMBERED_KINDS.includes(input.kind);
  if (!rules.declaredKinds.includes(input.kind)) throw new PhisBillingError("forbidden", `The manifest of ${issuer} does not declare that it issues ${input.kind} (billing.issues).`);
  const allowed = await readPhisBillingSourceKinds(getPool(), actor.siteId, issuer);
  if (!allowed.includes(input.kind)) throw new PhisBillingError("forbidden", `${issuer} is not allowed to issue ${input.kind} on this Site (phis billing source allow).`);
  if (preview && (input.number !== undefined || input.idempotencyKey !== undefined || input.file !== undefined)) {
    throw new PhisBillingError("invalid_input", "A preview takes no number, idempotency key or file: nothing is issued.");
  }
  if (numbered ? typeof input.series !== "string" || input.number !== undefined : input.series !== undefined) {
    throw new PhisBillingError("invalid_input", numbered ? "An invoice, credit note or reminder names its series and no number of its own." : "A receipt or confirmation names no series.");
  }
  const ownNumber = input.number === undefined ? null : readPhisBillingText(input.number, "number", 40);
  if (!preview) readPhisBillingText(input.idempotencyKey, "idempotencyKey", 255);
  const label = readPhisBillingText(input.label, "label");
  const reference = readPhisBillingText(input.reference, "reference", 255);
  const consumerAddonId = input.consumerAddonId ?? issuer;
  if (consumerAddonId !== issuer && !rules.mayIssueFor(consumerAddonId)) {
    throw new PhisBillingError("forbidden", `${consumerAddonId} does not name ${issuer} in its manifest's billing.issuedBy.`);
  }
  const issuedAt = input.issuedAt === undefined ? new Date().toISOString() : readPhisBillingInstant(input.issuedAt, "issuedAt");
  const merchant = readPhisBillingIssuer(input.issuer, "merchant");
  const content = readPhisBillingContent(input.content, input.kind);
  if (content.payment?.payRoute && !rules.payRoutes.includes(content.payment.payRoute)) {
    throw new PhisBillingError("invalid_input", `content.payment.payRoute names no GET route of ${issuer} for a signed-in person (auth site-user).`);
  }
  if (!preview) {
    if (input.file !== "follows" && input.file !== "render" && input.file !== "none") throw new PhisBillingError("invalid_input", "file is follows, render or none.");
    if (input.file === "none" && numbered) throw new PhisBillingError("invalid_input", "An invoice, credit note or reminder is issued with its file (file: follows).");
  }
  const corrects = input.kind === "credit-note" || input.kind === "reminder";
  if (corrects !== (typeof input.correctsId === "string")) throw new PhisBillingError("invalid_input", corrects ? `A ${input.kind} names the invoice it refers to (correctsId).` : "Only a credit note or a reminder names a document it refers to.");
  const payment = input.payment == null ? null : { paymentId: readPhisBillingText(input.payment.paymentId, "payment.paymentId", 64), refundId: input.payment.refundId == null ? null : readPhisBillingText(input.payment.refundId, "payment.refundId", 64) };
  const subscription = input.subscription == null ? null : {
    subscriptionId: readPhisBillingText(input.subscription.subscriptionId, "subscription.subscriptionId", 64),
    periodIndex: input.subscription.periodIndex === null ? null : Number.isInteger(input.subscription.periodIndex) && input.subscription.periodIndex >= 0
      ? input.subscription.periodIndex : (() => { throw new PhisBillingError("invalid_input", "subscription.periodIndex is a period's index or null."); })(),
  };
  /*
   * A document never prints a tax the ledger does not hold (design/TAXES.md section 13): where any tax line is
   * not zero it names the recorded tax transaction, whose taxes Core compares per jurisdiction and rate below.
   * One without tax may name one too (a reverse-charged invoice), and is compared the same way. A preview
   * comes before the tax is recorded: it prints the issuer's statement, and a transaction given is compared.
   */
  const taxTransactionId = input.taxTransactionId == null ? null : readPhisBillingText(input.taxTransactionId, "taxTransactionId", 64);
  if (!preview && taxTransactionId === null && content.totals.taxes.some(entry => entry.tax.minor !== "0")) {
    throw new PhisBillingError("invalid_input", "A document that prints tax names the recorded tax transaction (taxTransactionId).");
  }
  const hasState = phisBillingHasPaymentState(input.kind, content);
  const settled = input.settlement == null ? null : (() => {
    if (!hasState) throw new PhisBillingError("invalid_input", "Only a document with a payment state is issued with a settlement.");
    const read = readSettlementInput(input.settlement);
    if (BigInt(read.minor) > BigInt(content.totals.total.minor)) throw new PhisBillingError("invalid_input", "The settlement is more than the document's total.");
    return read;
  })();
  const delivery = input.delivery == null ? null : input.delivery;
  if (delivery !== null) {
    if (!PHIS_BILLING_DELIVERY_CHANNELS.includes(delivery)) throw new PhisBillingError("invalid_input", `delivery is ${PHIS_BILLING_DELIVERY_CHANNELS.join(" or ")}, or null.`);
    if (!PHIS_BILLING_DELIVERED_KINDS.includes(input.kind)) throw new PhisBillingError("invalid_input", "Only an invoice, a credit note or a reminder states how it is delivered.");
    if (delivery === "email" && input.subject == null) throw new PhisBillingError("invalid_input", "A document without a subject is not delivered by e-mail: Core holds no address for a guest.");
  }
  const buyerAddressId = input.buyerAddressId == null ? null : input.buyerAddressId;
  if (buyerAddressId !== null && (!Number.isSafeInteger(buyerAddressId) || buyerAddressId < 1)) throw new PhisBillingError("invalid_input", "buyerAddressId is an entry of the Site's address book, or null.");
  return { issuer, numbered, ownNumber, label, reference, consumerAddonId, issuedAt, merchant, content, corrects, payment, subscription, taxTransactionId,
    hasState, settled, delivery, buyerAddressId };
}

/** What the Site's records say of an issue, checked: whose it is, who issues it, its links, its invoice, its series, its delivery. */
type CheckedIssue = {
  subjectId: number | null; issuedBySubjectId: number | null; corrected: PhisStoredBillingDocument | null; series: PhisStoredBillingSeries | null;
  buyerAddressId: number | null; delivery: PhisBillingDocument["delivery"]; customerNumber: string | null;
};

/**
 * The checks of `issue` and `preview` against the Site's records, in the caller's transaction: the subject,
 * `issuedBy`, the payment and subscription links, the invoice a credit note or reminder refers to, the printed
 * tax, the series (locked for `issue`, which numbers from it next), the delivery -- the buyer's address
 * entry (theirs, or a guest's for a document without a subject) and the channel it leads to -- and the buyer's
 * customer number.
 */
async function checkIssue(db: Db, actor: PhisBillingActor, input: PhisBillingDocumentIssueInput, prepared: PreparedIssue, lock: boolean): Promise<CheckedIssue> {
  const { issuer, consumerAddonId, content, payment, subscription, taxTransactionId } = prepared;
  const subjectId = input.subject == null ? null : await findPhisBillingSubjectId(db, actor.siteId, input.subject);
  if (input.subject != null && subjectId === null) throw new PhisBillingError("invalid_input", "subject is nobody on this Site.");
  const issuedBySubjectId = await actingPersonSubjectId(db, actor, input.issuedBy, "issuedBy");
  if (payment && !await isPhisBillingSaleLinkOf(db, actor.siteId, consumerAddonId, { paymentId: payment.paymentId })) {
    throw new PhisBillingError("invalid_input", "payment is not a payment of this sale's Add-on.");
  }
  if (subscription && !await isPhisBillingSaleLinkOf(db, actor.siteId, consumerAddonId, { subscriptionId: subscription.subscriptionId })) {
    throw new PhisBillingError("invalid_input", "subscription is not a subscription of this sale's Add-on.");
  }
  let corrected: PhisStoredBillingDocument | null = null;
  if (prepared.corrects) {
    corrected = await readPhisBillingDocument(db, actor.siteId, input.correctsId!, lock);
    if (!corrected || corrected.record.kind !== "invoice" || corrected.record.status === "voided" || corrected.record.consumerAddonId !== consumerAddonId) {
      throw new PhisBillingError("invalid_input", "correctsId is not an invoice of this sale's Add-on that was issued.");
    }
    if (corrected.record.total.currency !== content.currency) throw new PhisBillingError("invalid_input", "A credit note or reminder is in its invoice's currency.");
    if (input.kind === "reminder") {
      // A reminder asks for what is still owed: never of a written-off invoice, never more than it and its credits leave.
      if (corrected.record.writtenOff) throw new PhisBillingError("invalid_state", "A written-off invoice is not reminded of.");
      const owed = BigInt(corrected.record.total.minor) - BigInt(corrected.record.creditedMinor);
      if (BigInt(content.reminder!.openMinor) > owed) throw new PhisBillingError("invalid_input", "content.reminder.openMinor is more than the invoice and its credit notes leave.");
    }
    if (input.kind === "credit-note") {
      const credited = await sumPhisBillingCredits(db, corrected.record.id);
      if (credited + BigInt(content.totals.total.minor) > BigInt(corrected.record.total.minor)) {
        throw new PhisBillingError("invalid_input", "The credit notes of an invoice never pass its total.");
      }
    }
  }
  if (taxTransactionId !== null) await checkPrintedTax(db, actor.siteId, { kind: input.kind, issuer, consumerAddonId, content, payment, corrected, taxTransactionId, lock });
  let series: PhisStoredBillingSeries | null = null;
  if (prepared.numbered) {
    series = await readOpenPhisBillingSeriesByKey(db, actor.siteId, input.series!, lock);
    if (!series || !series.sources.includes(issuer) || !series.kinds.includes(input.kind as PhisBillingNumberedDocumentKind)) {
      throw new PhisBillingError("forbidden", `There is no open series "${input.series}" that ${issuer} may number ${input.kind} from.`);
    }
  }
  const address = await buyerAddressOf(db, actor.siteId, { kind: input.kind, given: prepared.buyerAddressId, subjectId, corrected });
  const channel = phisBillingDeliveryChannel({
    kind: input.kind, given: prepared.delivery, byHand: issuedBySubjectId !== null,
    addressWantsPaper: address !== null && (address.flags & PhisSiteAddressFlags.PaperDocuments) !== 0,
    levelChannel: null, invoiceChannel: corrected?.record.delivery?.channel ?? null,
    siteChannel: (await readPhisBillingSettingsRow(db, actor.siteId))?.deliveryChannel ?? "email", hasSubject: subjectId !== null,
  });
  return { subjectId, issuedBySubjectId, corrected, series, buyerAddressId: address?.id ?? null, delivery: channel === null ? null : { channel, at: null },
    customerNumber: await customerNumberOf(db, actor.siteId, { kind: input.kind, subjectId, corrected }) };
}

/**
 * The buyer's customer number a document is issued with (`PhisBillingDocument.customerNumber`): an invoice's
 * its subject's (`assignPhisCustomerNumber`), given in this transaction where they have none yet -- `issue`
 * keeps it, `preview` rolls it back; a credit note's and a reminder's the one of the invoice they refer to,
 * as it was printed there. `null` for a receipt or a confirmation, an invoice without a subject, and where
 * the person has none and the Site no open customer number series.
 */
async function customerNumberOf(db: Db, siteId: number, input: { kind: PhisBillingDocumentKind; subjectId: number | null;
  corrected: PhisStoredBillingDocument | null }): Promise<string | null> {
  if (input.kind === "credit-note" || input.kind === "reminder") return input.corrected!.record.customerNumber;
  if (input.kind !== "invoice" || input.subjectId === null) return null;
  const userId = await readPhisBillingSubjectUserId(db, siteId, input.subjectId);
  if (userId === null) throw new Error(`Subject ${input.subjectId} is nobody on Site ${siteId}.`);
  return assignPhisCustomerNumber(db, siteId, userId);
}

/**
 * The address entry a document is addressed at: the one given -- the subject's own, or a guest's for a
 * document without a subject -- and for a credit note or a reminder the current version of it, or of the
 * invoice's where none is given. `null` where there is none.
 */
async function buyerAddressOf(db: Db, siteId: number, input: { kind: PhisBillingDocumentKind; given: number | null; subjectId: number | null;
  corrected: PhisStoredBillingDocument | null }): Promise<PhisBillingAddressEntry | null> {
  const follows = input.kind === "credit-note" || input.kind === "reminder";
  const id = input.given ?? (follows ? input.corrected?.buyerAddressId ?? null : null);
  if (id === null) return null;
  const entry = follows ? await readCurrentPhisBillingAddress(db, siteId, id) : await readPhisBillingAddress(db, siteId, id);
  if (input.given === null) return entry;
  const ownerUserId = input.subjectId === null ? null : await readPhisBillingSubjectUserId(db, siteId, input.subjectId);
  if (!entry || entry.userId !== ownerUserId) {
    throw new PhisBillingError("invalid_input", input.subjectId === null
      ? "buyerAddressId is a guest's entry of the Site's address book for a document without a subject."
      : "buyerAddressId is an entry of the subject's own in the Site's address book.");
  }
  return entry;
}

/**
 * Owes what a document that just became available still needs to reach its buyer: Core's mail for one
 * delivered by e-mail to a person who is not detached. In the caller's transaction; the mail goes out with
 * the next run of `notifications.deliver`, which records the delivery once the mail was handed over.
 */
async function oweDelivery(db: Db, document: PhisStoredBillingDocument) {
  const { record } = document;
  if (record.status !== "available" || record.delivery?.channel !== "email" || record.delivery.at !== null) return;
  if (document.subjectId === null || (record.flags & PhisBillingDocumentFlag.Detached) !== 0) return;
  await enqueuePhisBillingDocumentMail(db, { siteId: document.siteId, subjectId: document.subjectId, documentId: record.id, version: record.version, locale: record.content?.locale ?? "en" });
}

/**
 * `billing:v1` `issue`. `mayIssueFor` says whether the Add-on whose sale it documents names the issuer in
 * its manifest's `billing.issuedBy`; `declaredKinds` what the issuer's manifest states it issues; `payRoutes`
 * the ids of its `GET` `site-user` routes, the only ones `content.payment.payRoute` may name.
 */
export async function issuePhisBillingDocument(actor: PhisBillingActor, input: PhisBillingDocumentIssueInput, rules: PhisBillingIssueRules): Promise<PhisBillingDocument> {
  const prepared = await prepareIssue(actor, input, rules, "issue");
  const { issuer, ownNumber, label, reference, consumerAddonId, issuedAt, merchant, content, payment, subscription, taxTransactionId, hasState, settled } = prepared;
  const idempotencyKey = input.idempotencyKey;
  const request = { kind: input.kind, series: input.series ?? null, number: ownNumber, label, subject: input.subject ?? null, consumerAddonId, reference,
    issuedAt: input.issuedAt === undefined ? null : issuedAt, issuer: merchant, content, correctsId: input.correctsId ?? null, payment, subscription,
    taxTransactionId, issuedBy: input.issuedBy ?? null, file: input.file,
    // Only where given: a document issued without one keeps the request it always had.
    ...(settled ? { settlement: { at: settled.at, minor: settled.minor, method: settled.given.method, paymentId: settled.paymentId, reference: settled.reference, recordedBy: settled.given.recordedBy ?? null } } : {}),
    ...(prepared.delivery !== null ? { delivery: prepared.delivery } : {}),
    ...(prepared.buyerAddressId !== null ? { buyerAddressId: prepared.buyerAddressId } : {}) };
  const timeZone = await siteTimeZone(actor.siteId);
  if (input.file === "render") {
    // Refused before a number is taken: the issuer learns at once that it must attach its own file.
    const renderer = await readPhisBillingRenderer(getPool(), actor.siteId);
    if (!renderer) throw new PhisBillingError("invalid_state", "This Site has no billing renderer selected (phis billing renderer set); attach the file instead.");
    const gap = phisBillingRendererGap(renderer.probe, content);
    if (gap) throw new PhisBillingError("invalid_state", gap);
  }

  const document = await withPoolTransaction(getPool(), async db => {
    const previous = await findPhisBillingDocumentByIdempotency(db, actor.siteId, issuer, idempotencyKey);
    if (previous) {
      if (!isDeepStrictEqual(previous.request, request)) throw new PhisBillingError("idempotency_conflict", "This idempotency key issued another document.");
      return previous;
    }
    const checked = await checkIssue(db, actor, input, prepared, true);
    const { subjectId, issuedBySubjectId, corrected, series } = checked;
    const calendar = phisBillingCalendarOf(new Date(issuedAt), timeZone);
    let number = ownNumber;
    let seriesYear: number | null = null;
    if (series) {
      seriesYear = phisBillingCounterYear(series.reset, calendar);
      number = renderPhisBillingNumber(parsePhisBillingTemplate(series.template, series.reset), await takePhisBillingSerial(db, series.id, seriesYear), calendar);
    }
    const stored: PhisStoredBillingDocument = {
      siteId: actor.siteId, subjectId, providerReference: null, seriesId: series?.id ?? null, seriesYear, storageKey: null, idempotencyKey, request, voidReason: null,
      issuedBySubjectId, writtenOffBySubjectId: null, writtenOffKey: null, buyerAddressId: checked.buyerAddressId,
      record: {
        id: randomUUID(), kind: input.kind, number, customerNumber: checked.customerNumber, label, issuer: merchant, source: { kind: "addon", addonId: issuer }, issuedAt,
        total: { ...content.totals.total }, presentment: null, status: input.file === "none" ? "available" : "pending", file: null, content,
        rendering: input.file === "render" ? { state: "pending", renderer: null, attempts: 0, error: null, nextAttemptAt: new Date().toISOString() } : null,
        paymentState: null, settlements: [], writtenOff: null, dueAt: content.payment?.dueAt ?? null, creditedMinor: "0",
        subject: input.subject ?? null, consumerAddonId, reference, payment, subscription, taxTransactionId, correctsId: corrected?.record.id ?? null,
        issuedBy: issuedBySubjectId === null ? null : input.issuedBy!,
        retainUntil: phisBillingRetainUntil(issuedAt, timeZone, await siteRetentionYears(db, actor.siteId)), flags: 0, createdAt: new Date().toISOString(), version: 1,
        delivery: checked.delivery,
      },
    };
    if (hasState) stored.record.paymentState = phisBillingDerivePaymentState(stored.record);
    try { await insertPhisBillingDocument(db, stored); }
    catch (error) {
      if (isPhiPgError(error, "23505")) throw new PhisBillingError("invalid_input", "This number is already used by a document of the issuer.");
      throw error;
    }
    if (settled) {
      // Paid at issue: recorded in this transaction, before the render task can be claimed, so the rendering prints it as paid.
      if (settled.paymentId !== null && !await isPhisBillingSaleLinkOf(db, actor.siteId, consumerAddonId, { paymentId: settled.paymentId })) {
        throw new PhisBillingError("invalid_input", "settlement.paymentId is not a payment of this sale's Add-on.");
      }
      const recordedBySubjectId = await actingPersonSubjectId(db, actor, settled.given.recordedBy, "settlement.recordedBy");
      await insertPhisBillingSettlement(db, stored.record.id, {
        at: settled.at, minor: settled.minor, method: settled.given.method as PhisBillingSettlementMethod, paymentId: settled.paymentId, reference: settled.reference,
        recordedBySubjectId, idempotencyKey: `issue:${idempotencyKey}`,
      });
      const withSettlement = (await readPhisBillingDocument(db, actor.siteId, stored.record.id, true))!;
      rederive(withSettlement);
      await writePhisBillingDocument(db, withSettlement);
      stored.record = withSettlement.record;
    }
    if (input.file === "render") await enqueuePhisBillingRenderTask(db, actor.siteId, stored.record.id);
    await owe(db, actor, stored);
    await oweDelivery(db, stored);
    if (corrected && input.kind === "credit-note") await recredit(db, actor, corrected.record.id);
    return stored;
  });
  return document.record;
}

/**
 * The document `preview` renders: what `issue` would store now, checked as `issue` checks it, without a
 * number -- nothing is taken from or reserved in its series -- and with the payment state it would have at
 * issue. Nothing is written: the checks run in a transaction that is rolled back.
 */
export async function preparePhisBillingPreview(actor: PhisBillingActor, input: PhisBillingDocumentPreviewInput, rules: PhisBillingIssueRules)
: Promise<{ record: PhisBillingDocument; corrected: PhisBillingDocument | null }> {
  const prepared = await prepareIssue(actor, input as PhisBillingDocumentIssueInput, rules, "preview");
  const timeZone = await siteTimeZone(actor.siteId);
  let result: { record: PhisBillingDocument; corrected: PhisBillingDocument | null } | null = null;
  try {
    await withPoolTransaction(getPool(), async db => {
      const checked = await checkIssue(db, actor, input as PhisBillingDocumentIssueInput, prepared, false);
      if (prepared.settled?.given.recordedBy != null) await actingPersonSubjectId(db, actor, prepared.settled.given.recordedBy, "settlement.recordedBy");
      const { content } = prepared;
      const record: PhisBillingDocument = {
        id: randomUUID(), kind: input.kind, number: null, customerNumber: checked.customerNumber, label: prepared.label, issuer: prepared.merchant,
        source: { kind: "addon", addonId: prepared.issuer },
        issuedAt: prepared.issuedAt, total: { ...content.totals.total }, presentment: null, status: "pending", file: null, content, rendering: null,
        paymentState: null, writtenOff: null, dueAt: content.payment?.dueAt ?? null, creditedMinor: "0",
        settlements: prepared.settled ? [{ at: prepared.settled.at, minor: prepared.settled.minor, method: prepared.settled.given.method as PhisBillingSettlementMethod,
          paymentId: prepared.settled.paymentId, reference: prepared.settled.reference, recordedBy: prepared.settled.given.recordedBy ?? null, recordedAt: new Date().toISOString() }] : [],
        subject: input.subject ?? null, consumerAddonId: prepared.consumerAddonId, reference: prepared.reference, payment: prepared.payment,
        subscription: prepared.subscription, taxTransactionId: prepared.taxTransactionId, correctsId: checked.corrected?.record.id ?? null,
        issuedBy: checked.issuedBySubjectId === null ? null : input.issuedBy!, retainUntil: phisBillingRetainUntil(prepared.issuedAt, timeZone, await siteRetentionYears(db, actor.siteId)),
        flags: 0, createdAt: new Date().toISOString(), version: 1, delivery: checked.delivery,
      };
      if (prepared.hasState) record.paymentState = phisBillingDerivePaymentState(record);
      result = { record, corrected: checked.corrected?.record ?? null };
      // Nothing of a preview is kept, not even what a check read under a lock.
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  return result!;
}

const ROLLBACK = Symbol("preview");

/** A tax rate as printed, compared without trailing zeros ("8.10" is "8.1"). */
const plainRate = (rate: string) => rate.includes(".") ? rate.replace(/0+$/u, "").replace(/\.$/u, "") : rate;

/**
 * The recorded tax a merchant's document names (`PhisBillingDocumentIssueInput.taxTransactionId`): a sale of
 * this sale's Add-on or of the issuer for an invoice, receipt or confirmation; for a credit note a reversal of
 * the sale its invoice names that was not taken back (`reinstate`); for a reminder the sale of its own taxed lines (a fee), never its invoice's -- in
 * the document's currency, of the payment
 * the document names where both name one. Its `totals.taxes` equal the transaction's tax per jurisdiction, and
 * per jurisdiction and rate wherever the transaction states a rate (a tax service may state none).
 */
async function checkPrintedTax(db: Db, siteId: number, input: {
  kind: PhisBillingDocumentKind; issuer: string; consumerAddonId: string; content: NonNullable<PhisBillingDocument["content"]>;
  payment: PhisBillingDocument["payment"]; corrected: PhisStoredBillingDocument | null; taxTransactionId: string; lock: boolean;
}) {
  const invalid = (message: string) => new PhisBillingError("invalid_input", message);
  // A credit note locks its reversal, so that none is issued on one being taken back at the same time.
  const stored = await readPhisTaxTransaction(db, siteId, input.taxTransactionId, null, input.lock && input.kind === "credit-note");
  if (!stored || (stored.consumerAddonId !== input.consumerAddonId && stored.consumerAddonId !== input.issuer)) {
    throw invalid("taxTransactionId is not a recorded tax of this sale's Add-on or of the issuer.");
  }
  const transaction = stored.record;
  if (transaction.currency !== input.content.currency) throw invalid("The recorded tax is in another currency than the document.");
  if (input.kind === "credit-note") {
    if (transaction.kind !== "reversal" || !input.corrected?.record.taxTransactionId || transaction.reversesId !== input.corrected.record.taxTransactionId) {
      throw invalid("A credit note prints a reversal of the sale its invoice names.");
    }
    if (await isPhisTaxReversalTakenBack(db, transaction.id)) throw invalid("A credit note prints no reversal that was taken back.");
  } else if (transaction.kind !== "sale") throw invalid("Only a credit note prints a reversal; no document prints a reinstatement.");
  if (input.kind === "reminder" && input.corrected?.record.taxTransactionId === transaction.id) throw invalid("A reminder prints the tax of its own lines, never its invoice's.");
  if (input.payment && transaction.payment && (input.payment.paymentId !== transaction.payment.paymentId || input.payment.refundId !== transaction.payment.refundId)) {
    throw invalid("The recorded tax belongs to another payment or refund than the document.");
  }
  const add = (sums: Map<string, bigint>, key: string, minor: string) => { if (minor !== "0") sums.set(key, (sums.get(key) ?? BigInt(0)) + BigInt(minor)); };
  const recordedByJurisdiction = new Map<string, bigint>(); const printedByJurisdiction = new Map<string, bigint>();
  const recordedByRate = new Map<string, bigint>(); const printedByRate = new Map<string, bigint>();
  for (const addition of transaction.additions.filter(entry => entry.kind === "tax")) {
    add(recordedByJurisdiction, addition.jurisdiction ?? "", addition.minor);
    if (addition.rate !== null) add(recordedByRate, `${addition.jurisdiction ?? ""}|${plainRate(addition.rate)}`, addition.minor);
  }
  for (const entry of input.content.totals.taxes) {
    add(printedByJurisdiction, entry.jurisdiction ?? "", entry.tax.minor);
    // An entry without a rate is compared by its jurisdiction alone; where the recorded tax states a rate, so must the print.
    if (entry.rate !== null) add(printedByRate, `${entry.jurisdiction ?? ""}|${plainRate(entry.rate)}`, entry.tax.minor);
  }
  const same = (a: Map<string, bigint>, b: Map<string, bigint>) => a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
  if (!same(recordedByJurisdiction, printedByJurisdiction) || [...recordedByRate].some(([key, value]) => printedByRate.get(key) !== value)) {
    throw invalid("content.totals.taxes are not the recorded tax per jurisdiction and rate.");
  }
}

/** How a write finds its document: an issuer's own (`billing:v1`), or any merchant document for staff (Accounting). */
export type PhisBillingDocumentLocator = (db: Db, actor: PhisBillingActor, documentId: unknown) => Promise<PhisStoredBillingDocument>;

/**
 * Accounting's reach, for Admin and Accountant (the route's guard): any document an Add-on issued on the
 * Site, under its row lock; `not_found` for a Provider's or none. Staff record what the issuer would.
 */
export const phisBillingStaffDocument: PhisBillingDocumentLocator = async (db, actor, documentId) => {
  const document = typeof documentId === "string" ? await readPhisBillingDocument(db, actor.siteId, documentId, true) : null;
  if (!document || document.record.source.kind !== "addon") throw new PhisBillingError("not_found", "No such merchant document.");
  return document;
};

/** A document of this issuer's, under its row lock; `not_found` for anybody else's. */
async function issuedBy(db: Db, actor: PhisBillingActor, documentId: unknown) {
  const issuer = requireIssuer(actor);
  const document = typeof documentId === "string" ? await readPhisBillingDocument(db, actor.siteId, documentId, true) : null;
  if (!document || document.record.source.kind !== "addon" || document.record.source.addonId !== issuer) throw new PhisBillingError("not_found", "No such document of this issuer.");
  // A reminder Core issued on the merchant's behalf names the issuer's source, and is still staff's alone.
  if ((document.record.flags & PhisBillingDocumentFlag.IssuedByCore) !== 0) {
    throw new PhisBillingError("forbidden", "A reminder Core issued is settled, written off or withdrawn by staff in Accounting only.");
  }
  return document;
}

/**
 * `billing:v1` `attachFile`: the PDF of a `pending` issued document, once; size and digest checked as it is
 * stored. Of a document Core renders, too, while no rendering is stored: the issuer's own file wins and the
 * rendering is skipped. Where another file got there first, what was just stored is removed again.
 */
export async function attachPhisBillingFile(actor: PhisBillingActor, input: Parameters<import("@phis/contracts/billing").PhisBillingCapabilityV1["attachFile"]>[0]) {
  if (input?.contentType !== "application/pdf") throw new PhisBillingError("invalid_input", "An issued document's file is a PDF.");
  const before = await withPoolTransaction(getPool(), db => issuedBy(db, actor, input.documentId));
  if (before.record.status !== "pending" || before.storageKey) throw new PhisBillingError("invalid_state", "Only a pending document takes its file, once.");
  const site = await getSiteIdentityById(actor.siteId);
  if (!site) throw new PhisBillingError("not_found", "No such Site.");
  const storageKey = await phisBillingFileStorageKey({ siteId: actor.siteId, siteKey: site.key, timeZone: site.timeZone, document: before.record,
    rendered: false, contentType: "application/pdf" });
  let stored: { byteSize: number; sha256: string };
  try {
    stored = await putPhisBillingFile({ siteId: actor.siteId, siteKey: site.key, storageKey, contentType: "application/pdf", body: input.body,
      declared: { byteSize: input.byteSize, sha256: typeof input.sha256 === "string" ? input.sha256.toLowerCase() : "" } });
  } catch (error) {
    throw error instanceof PhisBillingError ? error : new PhisBillingError("invalid_input", error instanceof Error ? error.message : "The file could not be stored.");
  }
  let document: PhisStoredBillingDocument;
  try {
    document = await withPoolTransaction(getPool(), async db => {
      const current = await issuedBy(db, actor, input.documentId);
      if (current.record.status !== "pending" || current.storageKey) throw new PhisBillingError("invalid_state", "Only a pending document takes its file, once.");
      current.storageKey = storageKey;
      current.record.file = { contentType: "application/pdf", byteSize: stored.byteSize, sha256: stored.sha256 };
      current.record.status = "available"; current.record.version += 1;
      await writePhisBillingDocument(db, current);
      await skipPhisBillingRenderTask(db, current.record.id);
      if (current.record.rendering?.state === "pending") current.record.rendering = { ...current.record.rendering, state: "skipped", nextAttemptAt: null };
      await owe(db, actor, current);
      await oweDelivery(db, current);
      await syncPeriodInvoice(db, current);
      return current;
    });
  } catch (error) {
    // Only where the document holds another object: a file under this same key may be one that won.
    const now = await readPhisBillingDocument(getPool(), actor.siteId, before.record.id).catch(() => null);
    if (now?.storageKey !== storageKey) await deletePhisBillingFile(actor.siteId, site.key, storageKey, stored.byteSize).catch(() => {});
    throw error;
  }
  return document.record;
}

/** `billing:v1` `void`: an issued document still `pending` is withdrawn; its number stays used. */
export async function voidPhisBillingDocument(actor: PhisBillingActor, input: { documentId: unknown; reason: unknown }) {
  const reason = readPhisBillingText(input?.reason, "reason", 500);
  return (await withPoolTransaction(getPool(), async db => {
    const document = await issuedBy(db, actor, input.documentId);
    if (document.record.status === "voided") return document;
    if (document.record.status !== "pending") throw new PhisBillingError("invalid_state", "An available document is never withdrawn; a credit note corrects it.");
    voidDocument(document, reason);
    await writePhisBillingDocument(db, document);
    await skipPhisBillingRenderTask(db, document.record.id);
    if (document.record.rendering?.state === "pending") document.record.rendering = { ...document.record.rendering, state: "skipped", nextAttemptAt: null };
    await owe(db, actor, document);
    await syncPeriodInvoice(db, document);
    if (document.record.kind === "credit-note" && document.record.correctsId) await recredit(db, actor, document.record.correctsId);
    return document;
  })).record;
}

function voidDocument(document: PhisStoredBillingDocument, reason: string) {
  document.record.status = "voided"; document.record.flags |= PhisBillingDocumentFlag.Voided; document.record.version += 1;
  document.voidReason = reason;
}

/** A document of this issuer's that has a payment state and can still move: neither voided nor given up. */
function requireSettleable(document: PhisStoredBillingDocument) {
  if (!document.record.paymentState) {
    throw new PhisBillingError("invalid_state", "Only a merchant's invoice, or a reminder that charges something of its own, has a payment state.");
  }
  if (document.record.status === "voided" || document.record.status === "failed") throw new PhisBillingError("invalid_state", "A voided document has no payment state.");
}

/** A settlement as given, checked for its shape (`recordSettlement` and the `settlement` of `issue`). */
function readSettlementInput(given: Parameters<PhisBillingCapabilityV1["recordSettlement"]>[0]["settlement"]) {
  const at = readPhisBillingInstant(given.at, "settlement.at");
  const minor = readPhisBillingMinor(given.minor, "settlement.minor");
  if (minor === "0") throw new PhisBillingError("invalid_input", "settlement.minor is more than nothing.");
  if (!PHIS_BILLING_SETTLEMENT_METHODS.includes(given.method)) throw new PhisBillingError("invalid_input", `settlement.method is one of ${PHIS_BILLING_SETTLEMENT_METHODS.join(", ")}.`);
  const paymentId = given.paymentId == null ? null : readPhisBillingText(given.paymentId, "settlement.paymentId", 64);
  // `payment` is exactly a payment through payments:v1, whatever its method, and names it.
  if ((given.method === "payment") !== (paymentId !== null)) throw new PhisBillingError("invalid_input", "settlement.paymentId names the payment of a settlement by payment, and only of one.");
  const reference = given.reference == null ? null : readPhisBillingText(given.reference, "settlement.reference", 255);
  return { given, at, minor, paymentId, reference };
}

/**
 * `billing:v1` `recordSettlement`: money received for a merchant document, by its issuer, appended and never
 * changed; the payment state follows. The same key answers the document as it stands and refuses another
 * settlement. Refused past the open amount (`total - creditedMinor`), on a written-off document, past
 * `PHIS_BILLING_SETTLEMENTS_MAX`, and with a `recordedBy` that is not the acting user's.
 */
export async function recordPhisBillingSettlement(actor: PhisBillingActor, input: Parameters<PhisBillingCapabilityV1["recordSettlement"]>[0],
  locate: PhisBillingDocumentLocator = issuedBy) {
  if (!input || typeof input !== "object" || !input.settlement || typeof input.settlement !== "object") throw new PhisBillingError("invalid_input", "recordSettlement takes { documentId, settlement, idempotencyKey }.");
  const idempotencyKey = readPhisBillingText(input.idempotencyKey, "idempotencyKey", 255);
  const { given, at, minor, paymentId, reference } = readSettlementInput(input.settlement);
  return (await withPoolTransaction(getPool(), async db => {
    const document = await locate(db, actor, input.documentId);
    const recordedBySubjectId = await actingPersonSubjectId(db, actor, given.recordedBy, "settlement.recordedBy");
    const settlement: PhisStoredBillingSettlement = { at, minor, method: given.method as PhisBillingSettlementMethod, paymentId, reference, recordedBySubjectId, idempotencyKey };
    const previous = await findPhisBillingSettlementByKey(db, document.record.id, idempotencyKey);
    if (previous) {
      if (!isDeepStrictEqual(previous, settlement)) throw new PhisBillingError("idempotency_conflict", "This idempotency key recorded another settlement.");
      return document;
    }
    requireSettleable(document);
    if (document.record.writtenOff) throw new PhisBillingError("invalid_state", "A written-off document takes no settlement.");
    if (document.record.settlements.length >= PHIS_BILLING_SETTLEMENTS_MAX) throw new PhisBillingError("invalid_state", `A document takes at most ${PHIS_BILLING_SETTLEMENTS_MAX} settlements.`);
    const paid = document.record.settlements.reduce((sum, entry) => sum + BigInt(entry.minor), BigInt(0));
    if (paid + BigInt(minor) > BigInt(document.record.total.minor) - BigInt(document.record.creditedMinor)) {
      throw new PhisBillingError("invalid_input", "The settlements would pass what is open of the document.");
    }
    if (paymentId !== null && !await isPhisBillingSaleLinkOf(db, actor.siteId, document.record.consumerAddonId, { paymentId })) {
      throw new PhisBillingError("invalid_input", "settlement.paymentId is not a payment of this sale's Add-on.");
    }
    await insertPhisBillingSettlement(db, document.record.id, settlement);
    const stored = (await readPhisBillingDocument(db, actor.siteId, document.record.id, true))!;
    rederive(stored);
    stored.record.version += 1;
    await writePhisBillingDocument(db, stored);
    await owe(db, actor, stored);
    return stored;
  })).record;
}

/**
 * `billing:v1` `writeOff`: what is still open of a merchant document is given up, by its issuer; the payment
 * state becomes `written-off`. Core reverses no tax -- an issuer whose settings reduce the tax for a bad debt
 * calls `taxes.reverse` itself. Refused on a document that is paid or written off already.
 */
export async function writeOffPhisBillingDocument(actor: PhisBillingActor, input: Parameters<PhisBillingCapabilityV1["writeOff"]>[0],
  staff: { locate: PhisBillingDocumentLocator; idempotencyKey: string } | null = null) {
  const reason = readPhisBillingText(input?.reason, "reason", 500);
  const at = readPhisBillingInstant(input?.at, "at");
  const key = staff ? readPhisBillingText(staff.idempotencyKey, "idempotencyKey", 255) : null;
  return (await withPoolTransaction(getPool(), async db => {
    const document = await (staff?.locate ?? issuedBy)(db, actor, input.documentId);
    const recordedBySubjectId = await actingPersonSubjectId(db, actor, input.recordedBy, "recordedBy");
    // Staff's repeat under the same key answers the document as it stands.
    if (key !== null && document.record.writtenOff && document.writtenOffKey === key) return document;
    requireSettleable(document);
    if (document.record.writtenOff) throw new PhisBillingError("invalid_state", "The document is written off already.");
    if (document.record.paymentState!.state === "paid") throw new PhisBillingError("invalid_state", "A paid document has nothing open to write off.");
    document.record.writtenOff = { at, reason, recordedBy: recordedBySubjectId === null ? null : input.recordedBy! };
    document.writtenOffBySubjectId = recordedBySubjectId;
    document.writtenOffKey = key;
    rederive(document);
    document.record.version += 1;
    await writePhisBillingDocument(db, document);
    await owe(db, actor, document);
    return document;
  })).record;
}

/**
 * `billing:v1` `readFile`: the stored file of an `available` document as it was stored, for the Add-on that
 * issued it or whose sale it documents, without an acting user. `null` for a document this caller may not
 * read this way, and for one without a file; refused (`invalid_state`) while it is not `available`.
 */
export async function readPhisBillingDocumentFile(actor: PhisBillingActor, documentId: unknown) {
  const document = typeof documentId === "string" ? await readPhisBillingDocument(getPool(), actor.siteId, documentId) : null;
  if (!document || !actor.addonId || (document.record.source.addonId !== actor.addonId && document.record.consumerAddonId !== actor.addonId)) return null;
  if (document.record.status !== "available") throw new PhisBillingError("invalid_state", "The document is not available.");
  if (!document.record.file || !document.storageKey) return null;
  const site = await getSiteIdentityById(actor.siteId);
  if (!site) throw new PhisBillingError("not_found", "No such Site.");
  const body = await readPhisBillingFile(actor.siteId, site.key, document.storageKey);
  if (!body) throw new PhisBillingError("unavailable", "The document's file is not in the Site's storage.");
  const { contentType, byteSize, sha256 } = document.record.file;
  return { contentType, byteSize, sha256, body };
}

// ---- number series: `series.ts`, bound to the pool and the Site's time zone here ----

export async function listPhisBillingSeriesRecords(siteId: number, filter: { open?: boolean; source?: string } = {}): Promise<PhisBillingNumberSeries[]> {
  return listPhisBillingSeriesOf(getPool(), siteId, await siteTimeZone(siteId), filter);
}

export async function previewPhisBillingSeries(siteId: number, input: { template: unknown; reset: unknown }): Promise<{ next: string }> {
  return previewPhisBillingSeriesOf(getPool(), siteId, await siteTimeZone(siteId), input);
}

export async function createPhisBillingSeries(siteId: number, input: Parameters<typeof createPhisBillingSeriesOf>[3], issuers: readonly string[]): Promise<PhisBillingNumberSeries> {
  return createPhisBillingSeriesOf(getPool(), siteId, await siteTimeZone(siteId), input, issuers);
}

export async function editPhisBillingSeries(siteId: number, id: unknown, input: Parameters<typeof editPhisBillingSeriesOf>[4], issuers: readonly string[]): Promise<PhisBillingNumberSeries | null> {
  return editPhisBillingSeriesOf(getPool(), siteId, await siteTimeZone(siteId), id, input, issuers);
}

export async function closePhisBillingSeriesById(siteId: number, id: unknown): Promise<PhisBillingNumberSeries | null> {
  return closePhisBillingSeriesOf(getPool(), siteId, await siteTimeZone(siteId), id);
}

// ---- the Provider's documents (`payments.records.collect`) ----

function validateProviderDocument(value: PhisPaymentProviderDocument): PhisPaymentProviderDocument {
  try {
    if (!value || typeof value !== "object" || !["invoice", "receipt", "credit-note"].includes(value.kind) || (value.state !== "ready" && value.state !== "pending")) throw new Error();
    readPhisBillingText(value.reference, "reference", 255);
    if (value.number !== null) readPhisBillingText(value.number, "number", 40);
    const issuer = value.issuer?.kind === "provider" ? readPhisBillingIssuer(value.issuer, "provider") : readPhisBillingIssuer(value.issuer, "merchant");
    const total = readPhisBillingMoney(value.total, "total");
    const presentment = value.presentment === null ? null : readPhisBillingMoney(value.presentment, "presentment");
    if (value.refund !== null && (typeof value.refund?.reference !== "string" || !value.refund.reference)) throw new Error();
    return { ...value, issuer, total, presentment, issuedAt: readPhisBillingInstant(value.issuedAt, "issuedAt") };
  } catch { throw new PhisPaymentError("provider_unavailable", "Provider returned an invalid document."); }
}

/**
 * One documents task: lists the Provider's documents of the payment, records the new ones `pending` by
 * their reference, fetches what is `ready` into the store and marks it `available`. `done` once every kind
 * the method declared `Fetchable` for the capture (invoice, receipt) or the refund (credit note) is there
 * and available; otherwise asked again.
 */
export function phisProviderDocumentCollector(listeners: () => readonly string[]): PhisPaymentRecordCollector {
  return async ({ task, payment, profile, provider, signal }) => {
    if (!provider.listDocuments || !provider.fetchDocument) throw new PhisPaymentError("unsupported_operation", "The Provider declares documents and does not list them.");
    const declared: PhisPaymentProviderDocument["kind"][] = (payment.features.documents?.kinds ?? [])
      .filter(kind => (kind.flags & PhisPaymentDocumentFeatureFlag.Fetchable) !== 0).map(kind => kind.kind);
    const wanted: PhisPaymentProviderDocument["kind"][] = task.refundId === null ? declared.filter(kind => kind !== "credit-note") : declared.filter(kind => kind === "credit-note");
    if (wanted.length === 0) return "done";
    const call = () => AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    // db-boundary-exempt: the Provider executes a PSP HTTP call and receives no database handle.
    const listed = (await provider.listDocuments({ binding: payment.binding!, signal: call() })).map(validateProviderDocument);
    const refunds = await listPhisPaymentRefunds(getPool(), payment.record.id);
    const refundOf = (document: PhisPaymentProviderDocument) => document.refund === null ? null
      : refunds.find(refund => refund.binding?.reference === document.refund!.reference)?.record.id ?? "unknown";
    const mine = listed.filter(document => wanted.includes(document.kind) && refundOf(document) === task.refundId);
    const site = await getSiteIdentityById(payment.siteId);
    if (!site) throw new PhisPaymentError("not_found", "The payment's Site is gone.");
    const timeZone = site.timeZone;
    const subscription = payment.record.subscriptionId ? await readPhisPaymentSubscription(getPool(), payment.siteId, payment.record.subscriptionId) : null;
    const actor: PhisBillingActor = { siteId: payment.siteId, addonId: null, actorUserId: null, billingStaff: async () => false, listeners };
    // A payment brought to nothing by a code has documents only where the Provider keeps one.
    let complete = (task.refundId === null && payment.record.capturedMinor === "0" && mine.length === 0)
      || wanted.every(kind => mine.some(document => document.kind === kind));
    for (const listedDocument of mine) {
      let stored = await withPoolTransaction(getPool(), async db => {
        const existing = await findPhisProviderBillingDocument(db, payment.siteId, profile.providerAddonId, listedDocument.reference, true);
        if (existing) return existing;
        const document: PhisStoredBillingDocument = {
          siteId: payment.siteId, subjectId: payment.documentSubject ? await findPhisBillingSubjectId(db, payment.siteId, payment.documentSubject) : null,
          providerReference: listedDocument.reference, seriesId: null, seriesYear: null, storageKey: null, idempotencyKey: null, request: null, voidReason: null,
          issuedBySubjectId: null, writtenOffBySubjectId: null, writtenOffKey: null, buyerAddressId: null,
          record: {
            id: randomUUID(), kind: listedDocument.kind, number: listedDocument.number,
            // The Provider's file is all there is: Core prints nothing on it.
            customerNumber: null, label: payment.documentLabel ?? (subscription?.record.recurring.description ?? "Payment"),
            issuer: { kind: listedDocument.issuer.kind, name: listedDocument.issuer.name, taxId: listedDocument.issuer.taxId },
            source: { kind: "provider", addonId: profile.providerAddonId }, issuedAt: listedDocument.issuedAt, total: listedDocument.total,
            presentment: listedDocument.presentment, status: "pending", file: null, content: null, rendering: null, paymentState: null, subject: payment.documentSubject,
            settlements: [], writtenOff: null, dueAt: null, creditedMinor: "0", issuedBy: null,
            consumerAddonId: payment.consumerAddonId,
            // The sale's reference: a subscription's number for its periods and changes, the payment's own otherwise.
            reference: subscription?.record.reference ?? payment.record.reference,
            payment: { paymentId: payment.record.id, refundId: task.refundId },
            subscription: subscription ? { subscriptionId: subscription.record.id, periodIndex: payment.record.periodIndex } : null,
            // What the Provider's document prints is the payment's recorded tax (a sale), or its refund's (a reversal).
            taxTransactionId: task.refundId === null ? payment.record.taxTransactionId
              : refunds.find(refund => refund.record.id === task.refundId)?.record.taxTransactionId ?? null,
            correctsId: null, retainUntil: phisBillingRetainUntil(listedDocument.issuedAt, timeZone, await siteRetentionYears(db, payment.siteId)), flags: 0,
            createdAt: new Date().toISOString(), version: 1,
            // A Provider's document is delivered by the Provider's own way, never by Core.
            delivery: null,
          },
        };
        await insertPhisBillingDocument(db, document);
        await owe(db, actor, document);
        return document;
      });
      if (stored.record.status === "available") continue;
      if (listedDocument.state !== "ready") { complete = false; continue; }
      const file = await provider.fetchDocument({ binding: payment.binding!, reference: listedDocument.reference, signal: call() });
      if (!file || (file.contentType !== "application/pdf" && file.contentType !== "text/html") || !(file.body instanceof ReadableStream)) {
        throw new PhisPaymentError("provider_unavailable", "Provider answered a document file of another type.");
      }
      const storageKey = await phisBillingFileStorageKey({ siteId: payment.siteId, siteKey: site.key, timeZone, document: stored.record,
        rendered: false, contentType: file.contentType });
      const written = await putPhisBillingFile({ siteId: payment.siteId, siteKey: site.key, storageKey, contentType: file.contentType, body: file.body, declared: null });
      stored = await withPoolTransaction(getPool(), async db => {
        const current = (await findPhisProviderBillingDocument(db, payment.siteId, profile.providerAddonId, listedDocument.reference, true))!;
        if (current.record.status !== "pending") return current;
        current.storageKey = storageKey;
        current.record.file = { contentType: file.contentType, byteSize: written.byteSize, sha256: written.sha256 };
        current.record.status = "available"; current.record.version += 1;
        await writePhisBillingDocument(db, current);
        await owe(db, actor, current);
        return current;
      });
    }
    return complete ? "done" : "partial";
  };
}

/** A task given up: its Provider documents still `pending` become `failed`, listed for staff to retry. */
export async function failPhisProviderDocuments(siteId: number, paymentId: string, refundId: string | null, listeners: () => readonly string[]) {
  await withPoolTransaction(getPool(), async db => {
    const actor: PhisBillingActor = { siteId, addonId: null, actorUserId: null, billingStaff: async () => false, listeners };
    for (const id of await listPendingPhisProviderBillingDocumentIds(db, siteId, paymentId, refundId)) {
      const document = (await readPhisBillingDocument(db, siteId, id, true))!;
      document.record.status = "failed"; document.record.version += 1;
      await writePhisBillingDocument(db, document);
      await owe(db, actor, document);
    }
  });
}

/** Issued documents still `pending` after 24 hours are voided, reason "not completed" (bounded per run). */
export async function voidIncompletePhisBillingDocuments(listeners: () => readonly string[], limit = 100): Promise<number> {
  const stale = await listStalePendingPhisBillingDocuments(getPool(), new Date(Date.now() - 24 * 3_600_000), limit);
  let voided = 0;
  const withdrawn: { siteId: number; reminder: PhisBillingDocument }[] = [];
  for (const entry of stale) {
    await withPoolTransaction(getPool(), async db => {
      const document = await readPhisBillingDocument(db, entry.siteId, entry.id, true);
      if (!document || document.record.status !== "pending") return;
      voidDocument(document, "not completed");
      await writePhisBillingDocument(db, document);
      const actor: PhisBillingActor = { siteId: entry.siteId, addonId: null, actorUserId: null, billingStaff: async () => false, listeners };
      await owe(db, actor, document);
      await syncPeriodInvoice(db, document);
      if (document.record.kind === "credit-note" && document.record.correctsId) await recredit(db, actor, document.record.correctsId);
      voided += 1;
      if ((document.record.flags & PhisBillingDocumentFlag.IssuedByCore) !== 0 && document.record.taxTransactionId) withdrawn.push({ siteId: entry.siteId, reminder: document.record });
    });
  }
  // A reminder Core issued and withdrew again: the tax it recorded for its fee is reversed, as nobody else would.
  for (const { siteId, reminder } of withdrawn) {
    const site = await getSiteIdentityById(siteId);
    if (!site) continue;
    try {
      const { reversePhisBillingReminderTax } = await import("./dunning-tax.ts");
      await reversePhisBillingReminderTax({ siteId: site.id, siteKey: site.key, reminder, signal: AbortSignal.timeout(60_000) });
    } catch {
      // Idempotent per reminder; staff see the open tax in Accounting > Taxes. Nothing else of the void depends on it.
    }
  }
  return voided;
}

/**
 * Removes what has outlived its retention -- the file first, then the record -- bounded per run. A record a
 * correction refers to waits until that correction is gone, so corrections go first. A record that cannot be
 * removed does not keep the others.
 */
export async function removeExpiredPhisBillingDocuments(limit = 200): Promise<number> {
  const expired = await listExpiredPhisBillingDocuments(getPool(), new Date(), limit);
  let removed = 0;
  for (const entry of expired) {
    try {
      const site = await getSiteIdentityById(entry.siteId);
      if (entry.storageKey && entry.byteSize !== null && site) await deletePhisBillingFile(entry.siteId, site.key, entry.storageKey, entry.byteSize);
      await deletePhisBillingDocument(getPool(), entry.id);
      removed += 1;
    } catch (error) {
      logRuntimeEvent("warn", "billing.retention.remove_failed", {
        message: "An expired billing document could not be removed; the next run tries again.",
        error: normalizeLogThrowable(error),
        meta: { documentId: entry.id },
      });
    }
  }
  return removed;
}

/** Staff's retry of a document whose fetching was given up: it is `pending` again and its task starts over. */
export async function retryPhisProviderDocument(siteId: number, documentId: unknown, listeners: () => readonly string[]): Promise<PhisBillingDocument | null> {
  if (typeof documentId !== "string") return null;
  return withPoolTransaction(getPool(), async db => {
    const document = await readPhisBillingDocument(db, siteId, documentId, true);
    if (!document) return null;
    if (document.record.source.kind !== "provider" || document.record.status !== "failed" || !document.record.payment) {
      throw new PhisBillingError("invalid_state", "Only a Provider's document whose fetching was given up is retried.");
    }
    document.record.status = "pending"; document.record.version += 1;
    await writePhisBillingDocument(db, document);
    await owe(db, { siteId, addonId: null, actorUserId: null, billingStaff: async () => false, listeners }, document);
    await retryPhisPaymentRecordTasks(db, siteId, document.record.payment.paymentId, "documents");
    return document.record;
  });
}

// ---- Core's rendering of an issued document (`file: "render"`) ----

/**
 * Stores a rendering of a document Core renders, under the run's lease: the bytes under a key of their own
 * (an issuer's file racing it never shares the object), then, where the document still waits for its file,
 * `available` with the rendering `rendered`. Where the issuer's own file or a withdrawal got there first, the
 * rendering is removed again and `skipped`. Answers which of the two it was.
 */
export async function storeRenderedPhisBillingFile(task: Pick<PhisBillingRenderTask, "documentId" | "siteId" | "siteKey" | "timeZone" | "leaseToken">, rendered: {
  renderer: string; body: Uint8Array; sha256: string;
}, listeners: () => readonly string[]): Promise<"rendered" | "skipped"> {
  const actor: PhisBillingActor = { siteId: task.siteId, addonId: null, actorUserId: null, billingStaff: async () => false, listeners };
  const before = await readPhisBillingDocument(getPool(), task.siteId, task.documentId);
  if (!before || before.record.status !== "pending" || before.storageKey) {
    await finishPhisBillingRenderTask(getPool(), task, { state: "skipped" });
    return "skipped";
  }
  const storageKey = await phisBillingFileStorageKey({ siteId: task.siteId, siteKey: task.siteKey, timeZone: task.timeZone, document: before.record,
    rendered: true, contentType: "application/pdf" });
  const stored = await putPhisBillingFile({ siteId: task.siteId, siteKey: task.siteKey, storageKey, contentType: "application/pdf",
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(rendered.body); controller.close(); } }), declared: { byteSize: rendered.body.byteLength, sha256: rendered.sha256 } });
  const outcome = await withPoolTransaction(getPool(), async db => {
    const current = await readPhisBillingDocument(db, task.siteId, task.documentId, true);
    if (!current || current.record.status !== "pending" || current.storageKey) {
      await finishPhisBillingRenderTask(db, task, { state: "skipped" });
      return "skipped" as const;
    }
    current.storageKey = storageKey;
    current.record.file = { contentType: "application/pdf", byteSize: stored.byteSize, sha256: stored.sha256 };
    current.record.status = "available"; current.record.version += 1;
    await writePhisBillingDocument(db, current);
    await finishPhisBillingRenderTask(db, task, { state: "rendered", renderer: rendered.renderer });
    await owe(db, actor, current);
    await oweDelivery(db, current);
    await syncPeriodInvoice(db, current);
    return "rendered" as const;
  });
  if (outcome === "skipped") await deletePhisBillingFile(task.siteId, task.siteKey, storageKey, stored.byteSize).catch(() => {});
  return outcome;
}
