import { describe, expect, it } from "vitest";

import { PHI_MICROSOFT_CONSUMER_TENANT_ID } from "./contracts";
import { isMicrosoftEmailVerified } from "./provider-flow";

describe("whether Microsoft vouches for an email", () => {
  it("trusts a personal account's address, which Microsoft confirmed when the account was made", () => {
    expect(isMicrosoftEmailVerified({ tid: PHI_MICROSOFT_CONSUMER_TENANT_ID, email: "a@example.com" })).toBe(true);
  });

  it("does not trust a work account's address on its own, which a tenant admin can set to anything", () => {
    expect(isMicrosoftEmailVerified({ tid: "11111111-2222-3333-4444-555555555555", email: "ceo@victim.example" })).toBe(false);
    // Microsoft sends no email_verified; one in a work tenant's token would be the tenant's word, not Microsoft's.
    expect(isMicrosoftEmailVerified({ tid: "11111111-2222-3333-4444-555555555555", email_verified: true })).toBe(false);
  });

  it("trusts a work account's address where Microsoft says the tenant owns its domain", () => {
    expect(isMicrosoftEmailVerified({ tid: "11111111-2222-3333-4444-555555555555", xms_edov: true })).toBe(true);
    expect(isMicrosoftEmailVerified({ tid: "11111111-2222-3333-4444-555555555555", xms_edov: false })).toBe(false);
  });
});
