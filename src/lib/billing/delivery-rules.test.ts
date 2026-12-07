import { describe, expect, it } from "vitest";

import { phisBillingDeliveryChannel, type PhisBillingDeliveryFacts } from "./delivery-rules.ts";

/** How a document reaches its buyer (contracts 0.11.1, `PhisBillingDocumentIssueInput.delivery`): the order of the rules. */
const facts = (overrides: Partial<PhisBillingDeliveryFacts> = {}): PhisBillingDeliveryFacts => ({
  kind: "invoice", given: null, byHand: false, addressWantsPaper: false, levelChannel: null, invoiceChannel: null, siteChannel: "email", hasSubject: true,
  ...overrides,
});

describe("the channel a billing document is delivered by", () => {
  it("is the Site's setting where nothing else says one", () => {
    expect(phisBillingDeliveryChannel(facts())).toBe("email");
    expect(phisBillingDeliveryChannel(facts({ siteChannel: "paper" }))).toBe("paper");
  });

  it("is paper wherever the buyer's address asks for it, over every default", () => {
    expect(phisBillingDeliveryChannel(facts({ addressWantsPaper: true }))).toBe("paper");
    expect(phisBillingDeliveryChannel(facts({ addressWantsPaper: true, given: "email" }))).toBe("paper");
    expect(phisBillingDeliveryChannel(facts({ kind: "reminder", addressWantsPaper: true, levelChannel: "email", invoiceChannel: "email" }))).toBe("paper");
  });

  it("is what a person issuing by hand chose, even against the buyer's wish", () => {
    expect(phisBillingDeliveryChannel(facts({ addressWantsPaper: true, given: "email", byHand: true }))).toBe("email");
    // By hand without a choice: the wish holds.
    expect(phisBillingDeliveryChannel(facts({ addressWantsPaper: true, byHand: true }))).toBe("paper");
  });

  it("takes the issuer's given default over the level, the invoice and the Site", () => {
    expect(phisBillingDeliveryChannel(facts({ kind: "reminder", given: "email", levelChannel: "paper", invoiceChannel: "paper", siteChannel: "paper" }))).toBe("email");
    expect(phisBillingDeliveryChannel(facts({ given: "paper" }))).toBe("paper");
  });

  it("takes a reminder level's setting before the invoice's channel, and the invoice's before the Site's", () => {
    expect(phisBillingDeliveryChannel(facts({ kind: "reminder", levelChannel: "paper", invoiceChannel: "email" }))).toBe("paper");
    expect(phisBillingDeliveryChannel(facts({ kind: "reminder", invoiceChannel: "paper" }))).toBe("paper");
    expect(phisBillingDeliveryChannel(facts({ kind: "credit-note", invoiceChannel: "paper" }))).toBe("paper");
    // An invoice has no invoice to follow.
    expect(phisBillingDeliveryChannel(facts({ kind: "invoice", invoiceChannel: "paper" }))).toBe("email");
  });

  it("leaves a guest's document that is not on paper to its issuer", () => {
    expect(phisBillingDeliveryChannel(facts({ hasSubject: false }))).toBeNull();
    expect(phisBillingDeliveryChannel(facts({ hasSubject: false, addressWantsPaper: true }))).toBe("paper");
    expect(phisBillingDeliveryChannel(facts({ hasSubject: false, given: "paper" }))).toBe("paper");
  });

  it("is none for a receipt or a confirmation", () => {
    expect(phisBillingDeliveryChannel(facts({ kind: "receipt", addressWantsPaper: true }))).toBeNull();
    expect(phisBillingDeliveryChannel(facts({ kind: "confirmation" }))).toBeNull();
  });
});
