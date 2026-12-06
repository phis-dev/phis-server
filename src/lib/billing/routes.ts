import "server-only";

import { NextResponse } from "next/server";
import type { PhisBillingDocument, PhisBillingDocumentKind, PhisBillingSettlement } from "@phis/contracts/billing";

import { readPhisBillingDocumentNumbers, readPhisBillingSubjectNames } from "@/db/billing.mts";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { getPool } from "@/lib/db";

import { PhisBillingError } from "./validation.ts";
import { PHIS_BILLING_KINDS } from "./validation.ts";

/**
 * What the Billing routes of the Site API share: the refusal of `billing:v1` as an answer, and the list
 * fields a reader sees without the content.
 */

export function phisBillingErrorResponse(error: unknown) {
  if (error instanceof PhisBillingError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  throw error;
}

/**
 * A list row: a document without its structured content (all a Supporter sees; `dueAt` is the document's
 * own), with `correctsNumber`, the number of the invoice a credit note or reminder refers to (else null), and
 * `payPath`, where the person pays it online (else null; only in the person's own list).
 */
export type PhisBillingListRow = Omit<PhisBillingDocument, "content"> & { correctsNumber: string | null; payPath: string | null };

export function phisBillingListFields(document: PhisBillingDocument, correctsNumber: string | null = null, payPath: string | null = null): PhisBillingListRow {
  const { content: _content, ...fields } = document;
  return { ...fields, correctsNumber, payPath };
}

/**
 * Where the person pays a document online (`content.payment.payRoute`, `billing:v1`): the issuing Add-on's
 * route, with the document's id as `documentId`, while the document is available, still open, and its issuer
 * installed with that route a `GET` for a signed-in person. `null` otherwise -- the page then offers no "Pay
 * online" rather than a link that fails.
 */
export function phisBillingPayPath(document: PhisBillingDocument): string | null {
  const routeId = document.content?.payment?.payRoute;
  const state = document.paymentState?.state;
  if (!routeId || document.status !== "available" || document.source.kind !== "addon" || (state !== "open" && state !== "partially-paid")) return null;
  const route = getPhisAddonInstalledManifest()[document.source.addonId]?.manifest.apiRoutes?.find(entry => entry.id === routeId);
  const [scope, name] = document.source.addonId.replace(/^@/u, "").split("/");
  if (!route || route.method !== "GET" || route.auth !== "site-user" || !scope || !name) return null;
  const path = route.path.split("/").filter(Boolean);
  // A route that takes a parameter in its path cannot be linked by the document's id alone.
  if (path.some(segment => segment.startsWith(":"))) return null;
  return `/api/v1/addons/${encodeURIComponent(scope)}/${encodeURIComponent(name)}${path.length ? `/${path.join("/")}` : ""}?documentId=${encodeURIComponent(document.id)}`;
}

/** List rows for a page of documents, the corrected invoices' numbers read in one statement; `payLinks` for the person's own list. */
export async function phisBillingListRows(siteId: number, documents: readonly PhisBillingDocument[], options: { payLinks?: boolean } = {}): Promise<PhisBillingListRow[]> {
  const numbers = await readPhisBillingDocumentNumbers(getPool(), siteId, documents.flatMap(document => document.correctsId ? [document.correctsId] : []));
  return documents.map(document => phisBillingListFields(document, document.correctsId ? numbers.get(document.correctsId) ?? null : null,
    options.payLinks ? phisBillingPayPath(document) : null));
}

type PhisBillingRecorded = Pick<PhisBillingDocument, "settlements" | "writtenOff">;

/**
 * A document as Accounting's answers carry it: each settlement and the write-off with `recordedByName`, the
 * display name of the member `recordedBy` names (`null` where it names nobody, or nobody who is still a member).
 */
export type PhisBillingWithRecorderNames<T extends PhisBillingRecorded> = Omit<T, "settlements" | "writtenOff"> & {
  settlements: (PhisBillingSettlement & { recordedByName: string | null })[];
  writtenOff: (NonNullable<PhisBillingDocument["writtenOff"]> & { recordedByName: string | null }) | null;
};

/** Accounting's documents with the names of the people who recorded their settlements and write-offs, read in one statement. */
export async function phisBillingWithRecorderNames<T extends PhisBillingRecorded>(siteId: number, documents: readonly T[]): Promise<PhisBillingWithRecorderNames<T>[]> {
  const subjects = documents.flatMap(document => [...document.settlements.map(entry => entry.recordedBy), document.writtenOff?.recordedBy ?? null])
    .filter((subject): subject is string => subject !== null);
  const names = await readPhisBillingSubjectNames(getPool(), siteId, subjects);
  const nameOf = (subject: string | null) => (subject === null ? null : names.get(subject) ?? null);
  return documents.map(document => ({
    ...document,
    settlements: document.settlements.map(entry => ({ ...entry, recordedByName: nameOf(entry.recordedBy) })),
    writtenOff: document.writtenOff ? { ...document.writtenOff, recordedByName: nameOf(document.writtenOff.recordedBy) } : null,
  }));
}

/** `kinds=invoice,receipt` as a list; `null` for none given. */
export function readPhisBillingKindsParam(value: string | null): PhisBillingDocumentKind[] | null {
  if (!value) return null;
  const kinds = value.split(",").map(entry => entry.trim()).filter(Boolean);
  if (kinds.some(kind => !PHIS_BILLING_KINDS.includes(kind as PhisBillingDocumentKind))) throw new PhisBillingError("invalid_input", `kinds is a list of ${PHIS_BILLING_KINDS.join(", ")}.`);
  return kinds as PhisBillingDocumentKind[];
}

/** `year=2026` as the instants it spans, in UTC; `null` for none given. */
export function readPhisBillingYearParam(value: string | null): { from: string; to: string } | null {
  if (!value) return null;
  if (!/^[0-9]{4}$/.test(value)) throw new PhisBillingError("invalid_input", "year is four digits.");
  const year = Number(value);
  return { from: new Date(Date.UTC(year, 0, 1)).toISOString(), to: new Date(Date.UTC(year + 1, 0, 1)).toISOString() };
}

export function readPhisBillingLimitParam(value: string | null): number {
  if (!value) return 50;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new PhisBillingError("invalid_input", "limit is 1 to 100.");
  return limit;
}

export function encodePhisBillingCursor(cursor: { issuedAt: string; id: string } | null) {
  return cursor ? Buffer.from(`${cursor.issuedAt}|${cursor.id}`).toString("base64url") : null;
}

export function decodePhisBillingCursor(value: string | null): { issuedAt: string; id: string } | null {
  if (!value) return null;
  const [issuedAt, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
  if (!issuedAt || !id || !Number.isFinite(Date.parse(issuedAt)) || !/^[0-9a-f-]{36}$/u.test(id)) throw new PhisBillingError("invalid_input", "cursor is the one a listing answered.");
  return { issuedAt, id };
}
