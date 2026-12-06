import type { PhisBillingDocument, PhisBillingDocumentContent, PhisBillingDocumentKind } from "@phis/contracts/billing";

/**
 * Where a merchant document's payment stands, derived and never set (`billing:v1`, `paymentState`): from
 * its total, what credit notes took off it, its settlements and a write-off. One rule, used wherever any of
 * them moves, so the stored state can never be other than this answer.
 */

/**
 * Whether a document of this kind and content has a payment state at all: a merchant's invoice always; a
 * reminder only where it charges something of its own (a fee, interest) -- the debt itself stays the
 * invoice's. Every other document, and a Provider's, has none.
 */
export function phisBillingHasPaymentState(kind: PhisBillingDocumentKind, content: PhisBillingDocumentContent | null): boolean {
  if (!content) return false;
  return kind === "invoice" || (kind === "reminder" && content.lines.length > 0);
}

/**
 * The derived state. `paid` once the settlements reach what is still owed after credit notes -- which a
 * document fully credited, or issued for nothing, reaches at once; `partially-paid` with some settled;
 * `open` with nothing; `written-off` once written off, whatever was settled before. `at` is the latest
 * settlement's or the write-off's moment, the issue while nothing has happened.
 */
export function phisBillingDerivePaymentState(document: Pick<PhisBillingDocument, "total" | "creditedMinor" | "settlements" | "writtenOff" | "issuedAt">):
NonNullable<PhisBillingDocument["paymentState"]> {
  const paid = document.settlements.reduce((sum, settlement) => sum + BigInt(settlement.minor), BigInt(0));
  const latest = document.settlements.reduce<string | null>((at, settlement) => at === null || Date.parse(settlement.at) > Date.parse(at) ? settlement.at : at, null);
  if (document.writtenOff) return { state: "written-off", paidMinor: paid.toString(), at: document.writtenOff.at };
  const owed = BigInt(document.total.minor) - BigInt(document.creditedMinor);
  const state = paid >= owed ? "paid" : paid === BigInt(0) ? "open" : "partially-paid";
  return { state, paidMinor: paid.toString(), at: latest ?? document.issuedAt };
}
