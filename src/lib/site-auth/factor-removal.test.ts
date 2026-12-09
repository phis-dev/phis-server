import { describe, expect, it } from "vitest";

import { decideFactorRemoval, type RemovableFactor } from "./factor-removal";

const totp: RemovableFactor = { id: "totp", kind: "totp", confirmed: true, usable: true };
const pendingTotp: RemovableFactor = { id: "pending", kind: "totp", confirmed: false, usable: false };
const passkey: RemovableFactor = { id: "passkey", kind: "passkey", confirmed: true, usable: true };
const otherPasskey: RemovableFactor = { id: "passkey-2", kind: "passkey", confirmed: true, usable: true };
const stalePasskey: RemovableFactor = { id: "stale", kind: "passkey", confirmed: true, usable: false };

const decide = (
  factor: RemovableFactor,
  factors: RemovableFactor[],
  options: { secondFactorRequired?: boolean; otherSignInMethod?: boolean } = {},
) => decideFactorRemoval({
  factor,
  factors,
  secondFactorRequired: options.secondFactorRequired ?? false,
  otherSignInMethod: options.otherSignInMethod ?? true,
});

describe("removing one's own factor", () => {
  it("always lets an unfinished TOTP enrollment go", () => {
    expect(decide(pendingTotp, [pendingTotp], { secondFactorRequired: true, otherSignInMethod: false })).toBeNull();
  });

  it("keeps the last second factor where the Site requires one", () => {
    expect(decide(totp, [totp, pendingTotp], { secondFactorRequired: true })).toBe("last_required_factor");
    expect(decide(passkey, [passkey], { secondFactorRequired: true })).toBe("last_required_factor");
  });

  it("lets either kind go while the other kind still meets the requirement", () => {
    expect(decide(totp, [totp, passkey], { secondFactorRequired: true })).toBeNull();
    expect(decide(passkey, [totp, passkey], { secondFactorRequired: true })).toBeNull();
  });

  it("does not count a passkey of a host the Site has left as the remaining factor", () => {
    expect(decide(totp, [totp, stalePasskey], { secondFactorRequired: true })).toBe("last_required_factor");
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
