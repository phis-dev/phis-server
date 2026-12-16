import { formatPhisMoney } from "@phis/contracts/payments";
import type { PhisBillingDocument, PhisBillingDocumentLine, PhisBillingParty } from "@phis/contracts/billing";
import type { PhisTaxability } from "@phis/contracts/taxes";

/**
 * Core's simple page of an issued document's content, for a document issued without a file (`billing:v1`):
 * what was issued, printed plainly in the document's locale. Every value is escaped; the page holds no script
 * and loads nothing.
 *
 * What it prints is what the content states, no more: a seller without a tax number prints nothing in its
 * place; the buyer's customer number stands below the buyer's address where Core set one; a line or tax entry that is not taxable says why by its taxability (the legal wording stays the
 * issuer's template, in `notes`); a reminder states its level, the invoice it refers to and what is open of it
 * before its own lines (a fee, interest); a document with payment terms ends with them.
 */

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]!);

type Words = {
  taxability: Record<Exclude<PhisTaxability, "taxable">, string>;
  reminder: (level: number) => string;
  refersTo: string; open: string; due: string; reference: string; total: string; tax: string; net: string; customerNumber: string;
};

const WORDS: Record<"en" | "de", Words> = {
  en: {
    taxability: { "reverse-charge": "Reverse charge", exempt: "Exempt from VAT", "zero-rated": "Zero-rated", "outside-scope": "Outside the scope of VAT",
      "not-registered": "No VAT charged" },
    reminder: (level) => `Reminder ${level}`, refersTo: "Invoice", open: "Open amount", due: "Due", reference: "Reference", total: "Total", tax: "VAT", net: "Net",
    customerNumber: "Customer number",
  },
  de: {
    taxability: { "reverse-charge": "Steuerschuldnerschaft des Leistungsempfängers", exempt: "Von der Steuer befreit", "zero-rated": "Steuersatz 0 %",
      "outside-scope": "Nicht steuerbar", "not-registered": "Ohne Mehrwertsteuer" },
    reminder: (level) => `${level}. Mahnung`, refersTo: "Rechnung", open: "Offener Betrag", due: "Fällig am", reference: "Referenz", total: "Total", tax: "MWST", net: "Netto",
    customerNumber: "Kundennummer",
  },
};

const wordsFor = (locale: string): Words => (locale.toLowerCase().startsWith("de") ? WORDS.de : WORDS.en);

function money(minor: string, currency: string, locale: string) {
  try { return formatPhisMoney({ currency, minor }, locale); } catch { return `${currency} ${minor}`; }
}

function party(value: PhisBillingParty | null, customerNumber: string | null = null) {
  if (!value) return "";
  // A seller (or buyer) without a tax number states null, and nothing is printed in its place.
  const lines = [value.name, ...value.addressLines, [value.postalCode, value.city].filter(Boolean).join(" "), value.country, value.taxId ?? ""].filter(Boolean);
  // The buyer's customer number below the address, where Core set one (`PhisBillingDocument.customerNumber`).
  return `<address>${lines.map(escape).join("<br>")}${customerNumber ?? ""}</address>`;
}

/** A discount is subtracted: printed with a minus, the amount itself a magnitude. */
const signed = (line: PhisBillingDocumentLine, text: string) => (line.kind === "discount" ? `&minus;${text}` : text);

export function renderPhisBillingContentPage(document: PhisBillingDocument, options: { correctsNumber?: string | null } = {}): string {
  const content = document.content!;
  const locale = content.locale;
  const words = wordsFor(locale);
  const date = (instant: string) => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(instant));
  const note = (taxability: PhisTaxability) => (taxability === "taxable" ? "" : words.taxability[taxability]);
  const rows = content.lines.map(line => {
    const why = note(line.taxability);
    return `<tr><td>${escape(line.description)}${why ? `<br><small>${escape(why)}</small>` : ""}</td>`
      + `<td class="n">${escape(line.quantity)}${line.unit ? ` ${escape(line.unit)}` : ""}</td>`
      + `<td class="n">${signed(line, escape(money(line.unitMinor, content.currency, locale)))}</td>`
      + `<td class="n">${signed(line, escape(money(line.lineMinor, content.currency, locale)))}</td></tr>`;
  }).join("");
  const taxes = content.totals.taxes.map(tax => {
    const why = note(tax.taxability);
    const label = why ? `${escape(why)}${tax.jurisdiction ? ` (${escape(tax.jurisdiction)})` : ""}`
      : `${escape(words.tax)}${tax.rate === null ? "" : ` ${escape(tax.rate)} %`}${tax.jurisdiction ? ` (${escape(tax.jurisdiction)})` : ""}`;
    return `<tr><td colspan="2">${label}</td><td class="n">${escape(money(tax.base.minor, content.currency, locale))}</td>`
      + `<td class="n">${escape(money(tax.tax.minor, content.currency, locale))}</td></tr>`;
  }).join("");
  const net = content.totals.taxes.length
    ? `<tr><td colspan="3">${escape(words.net)}</td><td class="n">${escape(money(content.totals.net.minor, content.currency, locale))}</td></tr>` : "";
  const reminder = content.reminder
    ? `<p class="r"><strong>${escape(words.reminder(content.reminder.level))}</strong>`
      + `${options.correctsNumber ? ` &middot; ${escape(words.refersTo)} ${escape(options.correctsNumber)}` : ""}`
      + `<br>${escape(words.open)}: ${escape(money(content.reminder.openMinor, content.currency, locale))}</p>` : "";
  const payment = content.payment;
  const terms = payment
    ? `<p class="p">${escape(words.due)}: ${escape(date(payment.dueAt))}`
      + `${payment.iban ? `<br>IBAN ${escape(payment.iban.replace(/(.{4})(?=.)/gu, "$1 "))}` : ""}${payment.bic ? `<br>BIC ${escape(payment.bic)}` : ""}`
      + `${payment.reference ? `<br>${escape(words.reference)} ${escape(payment.reference)}` : ""}</p>` : "";
  return `<!doctype html><html lang="${escape(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(document.label)}</title><style>
body{font:14px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#222}
table{width:100%;border-collapse:collapse;margin:1rem 0}td{padding:.3rem .4rem;border-bottom:1px solid #ddd}.n{text-align:right;white-space:nowrap}
header{display:flex;justify-content:space-between;gap:1rem}address{font-style:normal}h1{font-size:1.3rem}small{color:#555}
</style></head><body><header>${party(content.seller)}${party(content.buyer, document.customerNumber
  ? `<br><small>${escape(words.customerNumber)} ${escape(document.customerNumber)}</small>` : null)}</header>
<h1>${escape(document.label)}${document.number ? ` ${escape(document.number)}` : ""}</h1><p>${escape(date(document.issuedAt))}</p>
${reminder}<table>${rows}${net}${taxes}<tr><td colspan="3"><strong>${escape(words.total)}</strong></td><td class="n"><strong>${escape(money(content.totals.total.minor, content.currency, locale))}</strong></td></tr></table>
${terms}${content.notes ? `<p>${escape(content.notes)}</p>` : ""}</body></html>`;
}
