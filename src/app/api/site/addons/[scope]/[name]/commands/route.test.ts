import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ roleFlags: 0, signedIn: true, list: vi.fn(), run: vi.fn(), actor: vi.fn() }));

vi.mock("@/lib/api-v1-site-request", () => ({
  requirePhisSiteRequest: async () => ({ site: { id: 7, key: "acme", publicBaseUrl: null, timeZone: "UTC" }, error: null }),
}));
vi.mock("@/db/site-request-actor", () => ({
  getSiteRequestActorFromRequest: async () => (mocks.signedIn
    ? {
        session: { userId: 3 },
        siteRole: { enabled: true, roleClaims: [{ providerId: "@phis/server/core", flags: mocks.roleFlags }], groupClaims: [], levelClaims: [] },
      }
    : null),
}));
vi.mock("@/db/user-sessions", async (original) => ({ ...await original<typeof import("@/db/user-sessions")>(), touchSession: async () => {} }));
vi.mock("@/lib/addons/site-commands", async (original) => ({
  ...await original<typeof import("@/lib/addons/site-commands")>(),
  listPhisSiteAddonCommands: mocks.list,
}));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => ({ "@acme/shop": {} }) }));
vi.mock("@/lib/addons/command-actor", () => ({ resolvePhisCommandActor: mocks.actor }));
vi.mock("@/lib/addons/commands", () => ({
  PhisAddonCommandError: class extends Error {
    code?: string;
  },
  runPhisAddonCommand: mocks.run,
}));
vi.mock("@/lib/log", async (original) => ({ ...await original<typeof import("@/lib/log")>(), logRuntimeEvent: () => undefined }));

import { PhisAddonCommandError } from "@/lib/addons/commands";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";

import { POST } from "./[commandId]/route";
import { GET } from "./route";

const { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff } = PhiBaseRole;
const ROLES = { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff, none: 0 };
const base = "http://core.test/api/site/addons/%40acme/shop/commands";
const names = { scope: "%40acme", name: "shop" };

const list = (params = names) => GET(new NextRequest(base), { params: Promise.resolve(params) });
const run = (body: unknown = { input: { a: 1 } }, params = names) => POST(
  new NextRequest(`${base}/close`, { method: "POST", body: JSON.stringify(body) }),
  { params: Promise.resolve({ ...params, commandId: "close" }) },
);

beforeEach(() => {
  mocks.signedIn = true;
  mocks.roleFlags = Admin;
  mocks.list.mockReset().mockResolvedValue({ commands: [] });
  mocks.actor.mockReset().mockResolvedValue({ ok: true, id: 3, email: "m@acme.test" });
  mocks.run.mockReset().mockResolvedValue({ ok: true, runId: "r1", result: null });
});

describe("GET an Add-on's commands", () => {
  it("is every Staff member's and no customer's", async () => {
    for (const [role, flags] of Object.entries(ROLES)) {
      mocks.roleFlags = flags;
      expect([role, (await list()).status]).toEqual([role, role === "none" ? 403 : 200]);
    }
    mocks.signedIn = false;
    expect((await list()).status).toBe(401);
  });

  it("lists for the key's Site and the signed-in member, and 404 where the Site has no such Add-on", async () => {
    await list();
    expect(mocks.list).toHaveBeenCalledWith(7, "@acme/shop", 3);
    mocks.list.mockResolvedValueOnce(null);
    expect((await list()).status).toBe(404);
  });
});

describe("POST one command", () => {
  it("lets any signed-in member ask; who may run it is the command's own rule", async () => {
    for (const [role, flags] of Object.entries(ROLES)) {
      mocks.roleFlags = flags;
      expect([role, (await run()).status]).toEqual([role, 200]);
    }
    mocks.signedIn = false;
    expect((await run()).status).toBe(401);
    expect(mocks.run).toHaveBeenCalledTimes(Object.keys(ROLES).length);
  });

  it("runs on the key's Site as the signed-in member, whatever the body names", async () => {
    await run({ input: { a: 1 }, siteKey: "other", actorUserId: 99, as: "boss@acme.test" });
    expect(mocks.actor).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), "3");
    expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({
      addonId: "@acme/shop", commandId: "close", site: expect.objectContaining({ id: 7, key: "acme" }), actorUserId: 3, input: { a: 1 },
      member: true,
    }));
  });

  it("answers 409 where the command's rule refuses, 422 where it ran and refused, 404 for no such Add-on", async () => {
    mocks.run.mockRejectedValueOnce(Object.assign(new PhisAddonCommandError("not held"), { code: "requires_not_held" }));
    const refused = await run();
    expect([refused.status, await refused.json()]).toEqual([409, { error: "not held", code: "requires_not_held" }]);
    mocks.run.mockResolvedValueOnce({ ok: false, runId: "r2", error: "no" });
    expect((await run()).status).toBe(422);
    expect((await run({ input: 1 }, { scope: "%40acme", name: "other" })).status).toBe(404);
    expect((await run("text")).status).toBe(400);
  });
});
