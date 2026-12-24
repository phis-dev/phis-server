import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  getPool: () => {
    throw new Error("an unverified hook reached the database");
  },
}));

import { PHIS_CORE_CAPABILITIES } from "@phis/contracts/addon";

import { buildPhisAddonCapabilities } from "./capabilities.ts";

/** A request nobody signed changes nothing, through any capability. */
const manifest = {
  addonId: "@acme/crm",
  requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.storage, PHIS_CORE_CAPABILITIES.secrets, PHIS_CORE_CAPABILITIES.users,
    PHIS_CORE_CAPABILITIES.emailProof],
  emailProofs: [{ purpose: "checkout", description: "d" }],
  users: { fields: ["address"], shared: {} },
} as never;

describe("an unverified hook", () => {
  const capabilities = buildPhisAddonCapabilities({
    manifest, manifestDigest: "d", siteId: 3, siteKey: "s", actorUserId: null, unauthenticated: true,
  });

  it("neither writes nor removes a stored object", async () => {
    await expect(capabilities.storage!.put({ key: "a", body: new ReadableStream(), byteSize: 1, contentType: "text/plain" }))
      .rejects.toThrow(/unverified hook/u);
    await expect(capabilities.storage!.remove("a")).rejects.toThrow(/unverified hook/u);
  });

  it("neither binds nor releases a secret instance", async () => {
    const ref = { kind: "key", id: "0b6f3a52-6a7f-4b38-9c43-2c1b9d3c1e11" };
    await expect(capabilities.secrets!.bindInstance(ref, "used")).rejects.toThrow(/unverified hook/u);
    await expect(capabilities.secrets!.releaseInstance(ref)).rejects.toThrow(/unverified hook/u);
  });

  it("has no code sent or judged", async () => {
    const target = { purpose: "checkout", subject: "s", address: "me@example.com" };
    await expect(capabilities.emailProof!.send({ ...target, locale: "en" })).rejects.toThrow(/unverified hook/u);
    await expect(capabilities.emailProof!.confirm({ ...target, code: "000000" })).rejects.toThrow(/unverified hook/u);
  });

  it("ends no address share", async () => {
    await expect(capabilities.users!.endAddressShare({ addressId: 5 })).rejects.toThrow(/unverified hook/u);
  });
});
