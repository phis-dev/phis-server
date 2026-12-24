import { describe, expect, it } from "vitest";

import type { PhiAuthFactorRequirement } from "./contracts";
import { decideFactorRemoval, type RemovableFactor } from "./factor-removal";

const totp: RemovableFactor = { id: "totp", kind: "totp", confirmed: true, usable: true };
const pendingTotp: RemovableFactor = { id: "pending", kind: "totp", confirmed: false, usable: false };
const passkey: RemovableFactor = { id: "passkey", kind: "passkey", confirmed: true, usable: true };
const otherPasskey: RemovableFactor = { id: "passkey-2", kind: "passkey", confirmed: true, usable: true };
const emailCode: RemovableFactor = { id: "email", kind: "email-otp", confirmed: true, usable: true };
const stalePasskey: RemovableFactor = { id: "stale", kind: "passkey", confirmed: true, usable: false };

const decide = (
  factor: RemovableFactor,
  factors: RemovableFactor[],
  options: { requirement?: PhiAuthFactorRequirement; otherSignInMethod?: boolean } = {},
) => decideFactorRemoval({
  factor,
  factors,
  requirement: options.requirement ?? null,
  otherSignInMethod: options.otherSignInMethod ?? true,
});

describe("removing one's own factor", () => {
  it("always lets an unfinished TOTP enrollment go", () => {
    expect(decide(pendingTotp, [pendingTotp], { requirement: "second-factor", otherSignInMethod: false })).toBeNull();
  });

  it("keeps the last second factor where the Site requires one", () => {
    expect(decide(totp, [totp, pendingTotp], { requirement: "second-factor" })).toBe("last_required_factor");
    expect(decide(passkey, [passkey], { requirement: "second-factor" })).toBe("last_required_factor");
  });

  it("lets either kind go while the other kind still meets the requirement", () => {
    expect(decide(totp, [totp, passkey], { requirement: "second-factor" })).toBeNull();
    expect(decide(passkey, [totp, passkey], { requirement: "second-factor" })).toBeNull();
  });

  it("does not count a passkey of a host the Site has left as the remaining factor", () => {
    expect(decide(totp, [totp, stalePasskey], { requirement: "second-factor" })).toBe("last_required_factor");
  });

  it("counts the e-mail code as sufficient on level 2 and not on level 3", () => {
    expect(decide(totp, [totp, emailCode], { requirement: "second-factor" })).toBeNull();
    expect(decide(totp, [totp, emailCode], { requirement: "strong-second-factor" })).toBe("last_required_factor");
    expect(decide(emailCode, [emailCode], { requirement: "second-factor" })).toBe("last_required_factor");
    expect(decide(emailCode, [emailCode, passkey], { requirement: "strong-second-factor" })).toBeNull();
    expect(decide(emailCode, [emailCode], { requirement: "strong-second-factor" })).toBe("last_required_factor");
    expect(decide(emailCode, [emailCode])).toBeNull();
  });

  it("does not count an e-mail code the Site switched off", () => {
    expect(decide(totp, [totp, { ...emailCode, usable: false }], { requirement: "second-factor" }))
      .toBe("last_required_factor");
  });

  it("lets the last second factor go where the Site requires none", () => {
    expect(decide(totp, [totp])).toBeNull();
    expect(decide(passkey, [passkey])).toBeNull();
  });

  it("keeps the last passkey of an account that has no other way in", () => {
    expect(decide(passkey, [passkey, totp], { otherSignInMethod: false })).toBe("last_sign_in_method");
    expect(decide(passkey, [passkey, otherPasskey], { otherSignInMethod: false })).toBeNull();
    expect(decide(passkey, [passkey], { otherSignInMethod: true })).toBeNull();
  });

  it("lets a passkey that can no longer sign in go", () => {
    expect(decide(stalePasskey, [stalePasskey], { otherSignInMethod: false })).toBeNull();
  });
});
