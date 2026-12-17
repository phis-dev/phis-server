import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/site-auth/transaction-crypto", async () => {
  const real = await vi.importActual<typeof import("@/lib/site-auth/transaction-crypto")>("@/lib/site-auth/transaction-crypto");
  const key = "11".repeat(32);
  return {
    encryptAuthTransactionPayload: (payload: Record<string, unknown>) => real.encryptAuthTransactionPayloadWithKey(payload, key),
    decryptAuthTransactionPayload: (input: { ciphertext: Buffer; iv: Buffer; authTag: Buffer }) =>
      real.decryptAuthTransactionPayloadWithKey(input, key),
  };
});

import { openAppleName, sealAppleName } from "./apple-name-cookie";

describe("the Apple name cookie", () => {
  const name = { firstName: "Ada", lastName: "Lovelace" };

  it("opens for the state it was sealed with", () => {
    expect(openAppleName(sealAppleName(name, "state-a"), "state-a")).toEqual(name);
  });

  it("does not open for another flow's state, or for none", () => {
    const sealed = sealAppleName(name, "state-a");
    expect(openAppleName(sealed, "state-b")).toBeNull();
    expect(openAppleName(sealed, "")).toBeNull();
  });

  it("does not carry the state in the clear", () => {
    expect(Buffer.from(sealAppleName(name, "state-a").split(".")[2]!, "base64url").toString()).not.toContain("state-a");
  });
});
