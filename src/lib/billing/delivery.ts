import "server-only";

import { PhisBillingDocumentFlag, type PhisBillingDocument } from "@phis/contracts/billing";
import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";

import {
  enqueuePhisBillingDocumentChanged, enqueuePhisBillingDocumentMail, readPhisBillingDocument, writePhisBillingDocument, type PhisStoredBillingDocument,
} from "@/db/billing.mts";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { getPool } from "@/lib/db";
import { withPoolTransaction } from "@/lib/db-transaction";
import { escapeHtml } from "@/lib/email-templates";
import { PHI_CANONICAL_SOURCE_LOCALE, normalizeLocale } from "@/lib/locale";
import { translateWithCache } from "@/lib/translations";

import { listPhisBillingListeners } from "./capability.ts";
import { phisBillingWithRecorderNames } from "./routes.ts";
import { readPhisBillingFile } from "./store.ts";
import { PhisBillingError } from "./validation.ts";

/**
 * How Core delivers billing documents (`PhisBillingDocument.delivery`; PAYMENTS.md, billing documents,
 * delivery): the mail that hands a document on e-mail to its person (Core's occasion `billing_document`, sent
 * by `notifications.deliver` with the PDF attached), the record that it went out, and Accounting's own
 * writes -- a document on paper marked as gone out, a document still to go out moved between e-mail and the
 * list "to print". Every write owes `billing-document.changed` where `delivery.at` was set.
 */

/** The occasion Core's mail of a billing document is written down under (`notification_outbox.occasion`). */
export const PHIS_BILLING_DOCUMENT_OCCASION = "billing_document";

/** Why a mail of a document is not sent after all: nothing to retry, the drain settles it. */
export type PhisBillingMailDrop = { drop: string };

export type PhisBillingMail = {
  subject: string;
  text: string;
  html: string;
  attachments: { filename: string; contentType: string; content: Uint8Array }[];
  documentId: string;
};

/** Core's words of the mail, translated like Core's mail templates; `%n` filled in afterwards. */
const WORDS = {
  subject: {
    invoice: "Your invoice %1 from %2",
    "credit-note": "Your credit note %1 from %2",
    reminder: "Reminder %1 from %2",
  },
  salutation: "Hello %1,",
  body: {
    invoice: "Please find attached your invoice %1 of %2.",
    "credit-note": "Please find attached your credit note %1 of %2.",
    reminder: "Please find attached our reminder %1 concerning invoice %2.",
  },
  due: "Please pay %1 by %2.",
  closing: "Kind regards",
} as const;

function fill(text: string, values: readonly string[]) {
  return text.replace(/%(\d+)/gu, (token, digits: string) => values[Number(digits) - 1] ?? token);
}

function money(minor: string, currency: string, locale: string) {
  const exponent = PHIS_PAYMENT_CURRENCY_EXPONENTS[currency as keyof typeof PHIS_PAYMENT_CURRENCY_EXPONENTS] ?? 2;
  const value = Number(minor) / 10 ** exponent;
  try { return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent }).format(value); }
  catch { return `${currency} ${value.toFixed(exponent)}`; }
}

function day(instant: string, locale: string, timeZone: string) {
  try { return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone }).format(new Date(instant)); }
  catch { return instant.slice(0, 10); }
}

/** A file name for the attachment: the number, or the id, in characters every mail program saves. */
function filenameOf(document: PhisBillingDocument) {
  return `${(document.number ?? document.id).replace(/[^A-Za-z0-9._-]+/gu, "-")}.pdf`;
}

/**
 * The mail of one document as the drain sends it, or why it is not sent: the document is gone, withdrawn,
 * detached, went out already, or is no longer to go by e-mail (staff moved it to the list "to print"). A
 * file missing from the store throws, and the mail is asked again.
 */
export async function composePhisBillingDocumentMail(input: {
  siteId: number;
  siteKey: string;
  timeZone: string;
  params: Readonly<Record<string, unknown>>;
  locale: string;
  recipientName: string;
}): Promise<PhisBillingMail | PhisBillingMailDrop> {
  const documentId = typeof input.params.documentId === "string" ? input.params.documentId : "";
  const stored = documentId ? await readPhisBillingDocument(getPool(), input.siteId, documentId) : null;
  if (!stored) return { drop: "The billing document is gone." };
  const document = stored.record;
  if (document.delivery?.channel !== "email") return { drop: "The billing document is no longer delivered by e-mail." };
  if (document.delivery.at !== null) return { drop: "The billing document went out already." };
  if (document.status !== "available" || (document.flags & PhisBillingDocumentFlag.Detached) !== 0) return { drop: "The billing document is not available to its person." };
  if (!stored.storageKey || !document.file || document.file.contentType !== "application/pdf") throw new Error("The billing document has no PDF in Core's store yet.");
  const body = await readPhisBillingFile(input.siteId, input.siteKey, stored.storageKey);
  if (!body) throw new Error("The billing document's file is not in the Site's storage.");
  const content = new Uint8Array(await new Response(body).arrayBuffer());

  const locale = normalizeLocale(input.locale);
  const translate = (msg: string, ctx: string) => locale === PHI_CANONICAL_SOURCE_LOCALE ? Promise.resolve(msg) : translateWithCache({ locale, msg, ctx });
  const kind = document.kind as keyof typeof WORDS.subject;
  if (!Object.hasOwn(WORDS.subject, kind)) return { drop: "Core delivers no document of this kind." };
  const number = document.number ?? "";
  const seller = document.content?.seller.name ?? document.issuer.name;
  const corrected = document.correctsId ? await readPhisBillingDocument(getPool(), input.siteId, document.correctsId) : null;
  const total = money(document.total.minor, document.total.currency, locale);
  const payment = document.content?.payment ?? null;
  // A reminder asks for what is open of its invoice and what it charges itself.
  const owed = document.kind === "reminder" && document.content?.reminder
    ? (BigInt(document.content.reminder.openMinor) + BigInt(document.total.minor)).toString() : document.total.minor;
  const [subject, salutation, line, due, closing] = await Promise.all([
    translate(WORDS.subject[kind], "billing document email subject"),
    translate(WORDS.salutation, "email salutation"),
    translate(WORDS.body[kind], "billing document email body"),
    payment && document.kind !== "credit-note" ? translate(WORDS.due, "billing document email due date") : Promise.resolve(null),
    translate(WORDS.closing, "billing document email closing"),
  ]);
  const paragraphs = [
    fill(salutation, [input.recipientName]),
    fill(line, [number, document.kind === "reminder" ? corrected?.record.number ?? "" : total]),
    ...(due && payment ? [fill(due, [money(owed, document.total.currency, locale), day(payment.dueAt, locale, input.timeZone)])] : []),
    `${closing}\n${seller}`,
  ];
  return {
    documentId: document.id,
    subject: fill(subject, [number, seller]),
    text: paragraphs.join("\n\n"),
    html: paragraphs.map(paragraph => `<p>${escapeHtml(paragraph).replace(/\n/gu, "<br>")}</p>`).join(""),
    attachments: [{ filename: filenameOf(document), contentType: "application/pdf", content }],
  };
}

async function owe(db: Parameters<typeof writePhisBillingDocument>[0], document: PhisStoredBillingDocument) {
  await enqueuePhisBillingDocumentChanged(db, document, listPhisBillingListeners());
}

/**
 * Records that Core handed a document's mail over: `delivery.at` now, where it is still to go out by e-mail.
 * Owes `billing-document.changed`. Called by the drain once the mail was accepted.
 */
export async function markPhisBillingDocumentMailed(siteId: number, documentId: string): Promise<void> {
  const moved = await withPoolTransaction(getPool(), async db => {
    const document = await readPhisBillingDocument(db, siteId, documentId, true);
    if (!document || document.record.delivery?.channel !== "email" || document.record.delivery.at !== null) return false;
    document.record.delivery = { channel: "email", at: new Date().toISOString() };
    document.record.version += 1;
    await writePhisBillingDocument(db, document);
    await owe(db, document);
    return true;
  });
  if (moved) schedulePhisAddonEventDelivery(siteId);
}

/** What staff do with a document's delivery (`POST .../billing-documents/:id/delivery`). */
export const PHIS_BILLING_DELIVERY_ACTIONS = ["sent", "email", "paper"] as const;
export type PhisBillingDeliveryAction = (typeof PHIS_BILLING_DELIVERY_ACTIONS)[number];

/**
 * Accounting's write to a document's delivery, Admin and Accountant: `sent` -- it went out now (printed and
 * posted, packed with the goods, or handed over otherwise) and leaves the list "to print"; `email` -- a
 * document still to go out is sent by Core by e-mail instead (only to a person, not detached); `paper` -- a
 * document still to go out by e-mail goes to the list "to print" instead. Once it went out, nothing changes
 * any more: `sent` answers it as it stands, the other two are refused. Only a merchant's document Core delivers.
 */
export async function changePhisBillingDeliveryByStaff(staff: { siteId: number }, documentId: string, input: unknown) {
  const action = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>).action : undefined;
  if (typeof action !== "string" || !(PHIS_BILLING_DELIVERY_ACTIONS as readonly string[]).includes(action)) {
    throw new PhisBillingError("invalid_input", `action is ${PHIS_BILLING_DELIVERY_ACTIONS.join(", ")}.`);
  }
  const result = await withPoolTransaction(getPool(), async db => {
    const document = await readPhisBillingDocument(db, staff.siteId, documentId, true);
    if (!document || document.record.source.kind !== "addon") throw new PhisBillingError("not_found", "No such merchant document.");
    const delivery = document.record.delivery;
    if (!delivery) throw new PhisBillingError("invalid_state", "Core does not deliver this document: its issuer does, or it was issued before Core delivered documents.");
    if (document.record.status === "voided" || document.record.status === "failed") throw new PhisBillingError("invalid_state", "A withdrawn document is not delivered.");
    if (delivery.at !== null) {
      if (action === "sent") return { document, moved: false };
      throw new PhisBillingError("invalid_state", "The document went out already; how it went is kept.");
    }
    if (action === "sent") {
      if (document.record.status !== "available") throw new PhisBillingError("invalid_state", "The document has no file yet; it goes out once it is available.");
      document.record.delivery = { channel: delivery.channel, at: new Date().toISOString() };
    } else if (action === "email") {
      if (document.subjectId === null || (document.record.flags & PhisBillingDocumentFlag.Detached) !== 0) {
        throw new PhisBillingError("invalid_state", "A document without a person is not sent by e-mail: Core holds no address for it.");
      }
      if (delivery.channel === "email") return { document, moved: false };
      document.record.delivery = { channel: "email", at: null };
    } else {
      if (delivery.channel === "paper") return { document, moved: false };
      document.record.delivery = { channel: "paper", at: null };
    }
    document.record.version += 1;
    await writePhisBillingDocument(db, document);
    if (action === "sent") await owe(db, document);
    if (action === "email" && document.record.status === "available") {
      await enqueuePhisBillingDocumentMail(db, { siteId: staff.siteId, subjectId: document.subjectId!, documentId: document.record.id,
        version: document.record.version, locale: document.record.content?.locale ?? "en" });
    }
    return { document, moved: action === "sent" };
  });
  if (result.moved) schedulePhisAddonEventDelivery(staff.siteId);
  const [named] = await phisBillingWithRecorderNames(staff.siteId, [result.document.record]);
  return { document: named! };
}
