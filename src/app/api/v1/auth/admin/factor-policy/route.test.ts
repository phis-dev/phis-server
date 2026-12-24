import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import type { PhiAuthFactorPolicy } from "@/lib/site-auth/contracts";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/site-auth/admin-sections", () => ({
  requireAuthAdminSectionWrite: async (request: NextRequest) => ({
    ok: true,
    context: { siteId: 7, siteKey: "example", userId: 1 },
    body: await request.json(),
  }),
  buildAuthAdminSectionSettings: async () => ({ factorPolicy: { answered: true } }),
}));
vi.mock("@/db/site-auth", () => ({ saveSiteAuthFactorSection: mocks.save }));

import { PATCH } from "./route";

const patch = (body: unknown) => PATCH(new NextRequest("https://server.test/api/v1/auth/admin/factor-policy", {
  method: "PATCH",
  body: JSON.stringify(body),
}));

const body = {
  staffRequirement: null,
  staffGraceUntil: null,
  customersRequirement: null,
  customersGraceUntil: null,
  emailCode: true,
  recoveryCodes: true,
};
const ahead = new Date(Date.now() + 30 * 86_400_000).toISOString();
const passed = new Date(Date.now() - 86_400_000).toISOString();

/** The rules a save writes over the stored ones. */
async function saved(change: Partial<Record<keyof typeof body, unknown>>, current: PhiAuthFactorPolicy = { rules: [] }) {
  mocks.save.mockClear();
  const response = await patch({ ...body, ...change });
  expect(response.status).toBe(200);
  const input = mocks.save.mock.calls[0]![1] as { factorPolicy: (value: PhiAuthFactorPolicy) => PhiAuthFactorPolicy };
  return input.factorPolicy(current).rules;
}

const level2 = { audienceFlags: 1, requirement: "second-factor" as const, interim: null, graceUntil: null };

beforeEach(() => {
  mocks.save.mockReset();
});

describe("PATCH admin/factor-policy", () => {
  it("stores one rule per audience, staff first, and hands both switches to one write", async () => {
    expect(await saved({ customersRequirement: "second-factor", staffRequirement: "strong-second-factor" })).toEqual([
      { audienceFlags: 1, requirement: "strong-second-factor", interim: null, graceUntil: null },
      { audienceFlags: 2, requirement: "second-factor", interim: null, graceUntil: null },
    ]);
    await patch({ ...body, emailCode: false, recoveryCodes: false });
    expect(mocks.save).toHaveBeenLastCalledWith(7, expect.objectContaining({ emailCode: false, recoveryCodes: false }));
    expect(mocks.save).toHaveBeenCalledTimes(2);
  });

  it("keeps level 2 in force until the date of a raise to level 3, also when saved again", async () => {
    const raise = { staffRequirement: "strong-second-factor", staffGraceUntil: ahead };
    const first = await saved(raise, { rules: [level2] });
    expect(first).toEqual([{ audienceFlags: 1, requirement: "strong-second-factor", interim: "second-factor", graceUntil: ahead }]);
    expect(await saved(raise, { rules: first })).toEqual(first);
    // A level 2 whose own date has passed is in force too; one whose date is ahead is not.
    expect((await saved(raise, { rules: [{ ...level2, graceUntil: passed }] }))[0]!.interim).toBe("second-factor");
    expect((await saved(raise, { rules: [{ ...level2, graceUntil: ahead }] }))[0]!.interim).toBeNull();
  });

  it("has no interim without a level 2 to keep, or without a date ahead", async () => {
    expect((await saved({ staffRequirement: "strong-second-factor", staffGraceUntil: ahead }))[0]!.interim).toBeNull();
    for (const staffGraceUntil of [null, passed]) {
      expect((await saved({ staffRequirement: "strong-second-factor", staffGraceUntil }, { rules: [level2] }))[0]!.interim)
        .toBeNull();
    }
  });

  it("never drops level 2 silently when a rule in force is saved with a date ahead", async () => {
    const strong = { audienceFlags: 1, requirement: "strong-second-factor" as const, interim: null, graceUntil: null };
    // A level 3 in force, without a date or with one passed, keeps level 2 until the new date.
    for (const current of [strong, { ...strong, graceUntil: passed }]) {
      expect((await saved({ staffRequirement: "strong-second-factor", staffGraceUntil: ahead }, { rules: [current] }))[0]!.interim)
        .toBe("second-factor");
    }
    // Lowered to level 2 while level 2 is in force: it binds now, the date is not taken.
    const raised = { ...strong, interim: "second-factor" as const, graceUntil: ahead };
    for (const current of [raised, strong, level2]) {
      expect(await saved({ staffRequirement: "second-factor", staffGraceUntil: ahead }, { rules: [current] }))
        .toEqual([level2]);
    }
    // With nothing in force, a level 2 takes its date.
    for (const current of [{ rules: [] }, { rules: [{ ...level2, graceUntil: ahead }] }]) {
      expect((await saved({ staffRequirement: "second-factor", staffGraceUntil: ahead }, current))[0]!.graceUntil).toBe(ahead);
    }
  });

  it("answers what the settings read answers", async () => {
    expect(await (await patch(body)).json()).toEqual({ factorPolicy: { answered: true } });
  });

  it.each([
    ["a requirement that is none of the three", { ...body, staffRequirement: "optional" }],
    ["a date that is no instant", { ...body, staffRequirement: "second-factor", staffGraceUntil: "soon" }],
    ["a date without a requirement", { ...body, customersGraceUntil: ahead }],
    ["a missing field", { ...body, customersRequirement: undefined }],
    ["a missing switch", { ...body, emailCode: undefined }],
    ["a switch that is no boolean", { ...body, recoveryCodes: "yes" }],
    ["a field of the old shape", { ...body, required: true }],
  ])("rejects %s", async (_name, input) => {
    const response = await patch(input);

    expect(response.status).toBe(400);
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
