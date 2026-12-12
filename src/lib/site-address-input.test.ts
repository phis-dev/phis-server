import { describe, expect, it } from "vitest";
import { PhisSiteAddressFlags } from "@phis/contracts/users";
import { readPhisSiteAddressFlags } from "./site-address-input";

describe("readPhisSiteAddressFlags", () => {
  it("accepts Contact beside a billing or shipping purpose", () => {
    const flags = PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.Contact;
    expect(readPhisSiteAddressFlags(flags)).toBe(flags);
    expect(readPhisSiteAddressFlags(PhisSiteAddressFlags.Shipping | PhisSiteAddressFlags.PaperDocuments | PhisSiteAddressFlags.Contact))
      .toBe(PhisSiteAddressFlags.Shipping | PhisSiteAddressFlags.PaperDocuments | PhisSiteAddressFlags.Contact);
  });

  it("still needs Billing or Shipping, as the table's purpose check does", () => {
    expect(() => readPhisSiteAddressFlags(PhisSiteAddressFlags.Contact)).toThrow(/neither a billing nor a shipping/u);
  });

  it("keeps Core's own bits to Core", () => {
    expect(() => readPhisSiteAddressFlags(PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.Removed)).toThrow(/Core keeps the rest/u);
    expect(() => readPhisSiteAddressFlags(PhisSiteAddressFlags.Billing | (1 << 8))).toThrow(/Core keeps the rest/u);
  });
});
