import type { PhisBillingDeliveryChannel, PhisBillingDocumentKind } from "@phis/contracts/billing";

/**
 * How a document reaches its buyer (`PhisBillingDocument.delivery`; PAYMENTS.md, billing documents): the rule
 * of `PhisBillingDocumentIssueInput.delivery`, pure so issuing, Core's dunning and the tests judge alike.
 */

export const PHIS_BILLING_DELIVERY_CHANNELS: readonly PhisBillingDeliveryChannel[] = ["email", "paper"];
/** The kinds Core delivers: those addressed to a buyer. A receipt, a confirmation and a Provider's document are delivered by nobody. */
export const PHIS_BILLING_DELIVERED_KINDS: readonly PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder"];

export type PhisBillingDeliveryFacts = {
  kind: PhisBillingDocumentKind;
  /** `delivery` as the issuer gave it; `null` for none. */
  given: PhisBillingDeliveryChannel | null;
  /** A person issues it by hand (`issuedBy`), with the buyer's wish in view. */
  byHand: boolean;
  /** The buyer's address entry carries `PhisSiteAddressFlags.PaperDocuments`. */
  addressWantsPaper: boolean;
  /** For a reminder Core issues: its level's setting, where one is set. */
  levelChannel: PhisBillingDeliveryChannel | null;
  /** For a credit note or a reminder: the channel of the invoice it refers to, where it has one. */
  invoiceChannel: PhisBillingDeliveryChannel | null;
  /** The Site's setting (`email` unless changed). */
  siteChannel: PhisBillingDeliveryChannel;
  hasSubject: boolean;
};

/**
 * The channel a document is delivered by, `null` where Core does not deliver it.
 *
 * Given by a person issuing by hand, it is taken as given. Otherwise the buyer's wish for paper wins over
 * everything; then the issuer's given default (the kind of goods it sold), else the level's setting, the
 * invoice's channel and the Site's setting, in that order. A document without a subject that is not on paper
 * by then is the issuer's to deliver (a guest's, whose e-mail address only the issuer holds).
 */
export function phisBillingDeliveryChannel(facts: PhisBillingDeliveryFacts): PhisBillingDeliveryChannel | null {
  if (!PHIS_BILLING_DELIVERED_KINDS.includes(facts.kind)) return null;
  if (facts.given !== null && facts.byHand) return facts.given;
  if (facts.addressWantsPaper) return "paper";
  const channel = facts.given
    ?? facts.levelChannel
    ?? (facts.kind === "credit-note" || facts.kind === "reminder" ? facts.invoiceChannel : null)
    ?? facts.siteChannel;
  return !facts.hasSubject && channel !== "paper" ? null : channel;
}
