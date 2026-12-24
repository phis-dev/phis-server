import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PhiBaseRole } from "@phis/contracts/access";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../../../../test/pg/harness";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "@/lib/auth";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import { createUserSession } from "@/db/user-sessions";
import { upsertUserSiteMembership } from "@/db/user-site-memberships";

import { listPhisSiteAddonCommands } from "@/lib/addons/site-commands";

import * as command from "./[commandId]/route";

/*
 * What a member's command call refuses, through the real guard, admission and database. The Add-on itself is
 * stood in: its manifest, its registry state per Site and its handler.
 */

const addon = vi.hoisted(() => {
  const entry = {
    manifest: {
      addonId: "@pgtest/commands",
      packageName: "@pgtest/commands",
      duties: [],
      capabilities: [],
      requiredCapabilities: [],
      sourceLocale: "en",
      commands: [
        { id: "staff", handler: "run", area: "admin", description: "", requires: [{ ladder: "@pgtest/commands", minLevel: "member" }] },
        { id: "levelled", handler: "run", area: "app", description: "", requires: [{ ladder: "@pgtest/commands", duty: 0 }] },
        { id: "fails", handler: "fail", area: "app", description: "", requires: [{ ladder: "@pgtest/commands", minLevel: "member" }] },
        { id: "unstated", handler: "run", area: "app", description: "" },
      ],
    },
    manifestDigest: "digest",
    load: async () => ({
      phisAddon: {
        commandHandlers: {
          run: async () => "ran",
          fail: async () => { throw new Error('relation "phis_addon_secret" does not exist'); },
        },
      },
    }),
  };
  return { entry, enabledOn: new Set<number>() };
});

vi.mock("server-only", () => ({}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: () => {},
}));
vi.mock("@/lib/addons/installed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/addons/installed")>()),
  getPhisAddonInstalledManifest: () => ({ "@pgtest/commands": addon.entry }),
  isPhisAddonRuntimeManifestCurrent: () => true,
}));
// The viewer's capability snapshot reads whole manifests; the stand-in has none to offer.
vi.mock("@/lib/addons/capability-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/addons/capability-snapshot")>()),
  listPhisSnapshotAddonIds: () => [],
}));
vi.mock("@/lib/addons/jobs", () => ({ requirePhisAddonServableEntry: () => addon.entry }));
vi.mock("@/lib/addons/registry-state", () => ({
  verifyPhisAddonRegistryState: async (_entry: unknown, siteId: number) => (addon.enabledOn.has(siteId) ? "ready" : "hidden"),
}));
vi.mock("@/lib/addons/capabilities", () => ({ buildPhisAddonCapabilities: () => ({}) }));

const configured = process.env.PHIS_PG_TEST === "1";

describe.skipIf(!configured)("running a command as oneself", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  const keys = new Map<number, string>();
  let customer: Record<string, string>;
  let elsewhere: Record<string, string>;
  let admin: Record<string, string>;

  async function signedIn(flags: number, on: PhiTestSite) {
    const userId = await createPhiTestUser(on);
    if (flags) await upsertUserSiteMembership({ userId, siteId: on.id, coreRoleFlags: flags });
    const session = await createUserSession({ userId, siteId: on.id, authMethodKeys: ["password"] });
    const csrf = "c".repeat(32);
    return {
      cookie: `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(session.id, session.secret)}; ${CSRF_COOKIE_NAME}=${csrf}`,
      "x-csrf-token": csrf,
    };
  }

  async function run(commandId: string, headers: Record<string, string>, on = site, body = JSON.stringify({ input: null })) {
    const response = await command.POST(new NextRequest(`https://site.test/api/site/addons/@pgtest/commands/commands/${commandId}`, {
      method: "POST",
      headers: { "user-agent": "phis-site/test", "x-phis-site-key": on.key, "x-phis-token": keys.get(on.id)!, ...headers },
      body,
    }), { params: Promise.resolve({ scope: "@pgtest", name: "commands", commandId }) });
    return { status: response.status, body: await response.json() };
  }

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("commands");
    other = await createPhiTestSite("commands-other");
    for (const each of [site, other]) {
      await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT DO NOTHING`, [each.id]);
      await pool.query(`UPDATE phis.sites SET flags = flags | $2 WHERE id = $1`, [each.id, SITE_FLAG_ACTIVE]);
      const key = randomBytes(32).toString("hex");
      keys.set(each.id, key);
      await pool.query(
        `INSERT INTO phis.site_credentials (id, site_id, secret_hash) VALUES ($1, $2, $3)`,
        [randomUUID(), each.id, createHash("sha256").update(key).digest()],
      );
    }
    customer = await signedIn(0, site);
    elsewhere = await signedIn(PhiBaseRole.Admin, other);
    admin = await signedIn(PhiBaseRole.Admin, site);
  });

  beforeEach(() => {
    resetApiV1SiteKeyCacheForTest();
    addon.enabledOn.clear();
    addon.enabledOn.add(site.id);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("refuses by Area and by requires", async () => {
    expect(await run("staff", customer)).toMatchObject({ status: 409, body: { code: "area_not_entered" } });
    expect(await run("levelled", customer)).toMatchObject({ status: 409, body: { code: "requires_not_held" } });
  });

  it("runs no command that states no requires, not even for an Admin, and lists none", async () => {
    for (const caller of [customer, admin]) {
      expect(await run("unstated", caller)).toMatchObject({ status: 409, body: { code: "requires_not_held" } });
    }
    const listed = await listPhisSiteAddonCommands(site.id, "@pgtest/commands", 0);
    expect(listed?.commands.map((entry) => entry.id)).toEqual(["staff", "levelled", "fails"]);
  });

  it("refuses a session of another Site, and nobody", async () => {
    expect((await run("fails", elsewhere)).status).toBe(401);
    expect((await run("fails", {})).status).toBe(401);
  });

  it("refuses where the Site does not have the Add-on, and an unknown command", async () => {
    expect((await run("nothing", customer)).status).toBe(409);
    addon.enabledOn.clear();
    const answer = await run("fails", admin);
    expect(answer.status).toBe(409);
    expect(answer.body.code).toBeUndefined();
  });

  it("answers a failed command with a fixed text", async () => {
    const answer = await run("fails", admin);
    expect(answer).toMatchObject({ status: 422, body: { ok: false } });
    expect(JSON.stringify(answer.body)).not.toContain("phis_addon_secret");
  });

  it("stops reading a body past 1 MiB", async () => {
    expect((await run("fails", admin, site, JSON.stringify({ input: "x".repeat(1_100_000) }))).status).toBe(413);
  });
});
