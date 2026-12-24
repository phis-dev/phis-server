import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Every refusal below comes before anything is read.
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  getPool: () => {
    throw new Error("a refused call reached the database");
  },
  withTransaction: () => {
    throw new Error("a refused call reached the database");
  },
}));

import { isPhisEmailProofError } from "@phis/contracts/email-proof";

import { buildPhisAddonEmailProofCapability } from "./email-proof-capability.ts";

const target = { purpose: "checkout", subject: "s", address: "me@example.com" };
const build = (input: { unauthenticated?: boolean; visitor?: { address: string | null } }) =>
  buildPhisAddonEmailProofCapability({
    addonId: "@acme/shop", siteId: 1, siteKey: "s", unauthenticated: false,
    declared: [{ purpose: "checkout", description: "d" }], ...input,
  });

async function refusal(call: Promise<unknown>) {
  const error = await call.then(() => null, (thrown: unknown) => thrown);
  expect(isPhisEmailProofError(error), String(error)).toBe(true);
  return (error as { code: string }).code;
}

describe("email-proof:v1, who may call", () => {
  it("sends and judges only while a route is handled: not from a job, a command, an event or a verified hook", async () => {
    const capability = build({});
    expect(await refusal(capability.send({ ...target, locale: "en" }))).toBe("forbidden");
    expect(await refusal(capability.confirm({ ...target, code: "000000" }))).toBe("forbidden");
  });

  it("answers an unverified hook nothing", async () => {
    const capability = build({ unauthenticated: true, visitor: { address: null } });
    expect(await refusal(capability.send({ ...target, locale: "en" }))).toBe("forbidden");
    expect(await refusal(capability.confirm({ ...target, code: "000000" }))).toBe("forbidden");
    expect(await refusal(capability.check({ ...target, proof: "x" }))).toBe("forbidden");
  });

  it("throws for what only the Add-on's author can cause", async () => {
    const capability = build({ visitor: { address: null } });
    for (const over of [{ purpose: "other" }, { subject: "" }, { subject: "s".repeat(201) }, { address: 1 }, { locale: "no locale" }, { locale: 1 }]) {
      expect(await refusal(capability.send({ ...target, locale: "en", ...over } as never)), JSON.stringify(over)).toBe("invalid_input");
    }
    expect(await refusal(capability.confirm({ ...target, code: 1 } as never))).toBe("invalid_input");
    expect(await refusal(capability.check({ ...target, proof: null } as never))).toBe("invalid_input");
  });

  it("answers what a visitor can cause", async () => {
    const capability = build({ visitor: { address: null } });
    expect(await capability.send({ ...target, address: "nobody", locale: "en" })).toEqual({ status: "invalid_address" });
    expect(await capability.confirm({ ...target, address: "nobody", code: "000000" })).toEqual({ status: "expired" });
    expect(await capability.check({ ...target, address: "nobody", proof: "x" })).toBeNull();
    // A malformed proof, from a job as from a route, without a look at the database.
    expect(await build({}).check({ ...target, proof: "not-a-proof" })).toBeNull();
  });
});
