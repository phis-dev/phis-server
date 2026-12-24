import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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
} from "../../../../../../test/pg/harness";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, SESSION_COOKIE_NAME } from "@/lib/auth";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import { upsertUserSiteMembership } from "@/db/user-site-memberships";
import { createUserSession } from "@/db/user-sessions";
import {
  PHIS_SITE_WELL_KNOWN_MAX_BYTES,
  PHIS_SITE_WELL_KNOWN_MAX_FILES,
} from "@/db/site-well-known.mts";
import { runPhisSiteWellKnownCommand } from "@/cli/site-well-known.mts";

import { GET as LIST } from "./route";
import { DELETE as REMOVE, PUT as SET } from "./[...name]/route";
import { GET as READ } from "@/app/api/v1/site/well-known/[...name]/route";

/*
 * A Site's `.well-known` files through the real guard and the real database: who may write them, the rules of
 * a name, a size and a content type, the Site-key read and the operator's command.
 */

vi.mock("server-only", () => ({}));
const logged = vi.hoisted(() => [] as { level: string; event: string; meta?: object; userId?: number | null; siteKey?: string | null }[]);
vi.mock("@/lib/log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/log")>()),
  logRuntimeEvent: (level: string, event: string, data: { userId?: number; siteKey?: string; meta?: object }) => {
    logged.push({ level, event, userId: data.userId, siteKey: data.siteKey, meta: data.meta });
  },
}));

const configured = process.env.PHIS_PG_TEST === "1";

const ROLES = {
  admin: PhiBaseRole.Admin,
  maintainer: PhiBaseRole.Maintainer,
  publisher: PhiBaseRole.Publisher,
  author: PhiBaseRole.Author,
  builder: PhiBaseRole.Builder,
  customer: 0,
} as const;
type Person = keyof typeof ROLES;

describe.skipIf(!configured)("a Site's .well-known files", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  const keys = new Map<number, string>();
  const cookies = {} as Record<Person | "otherAdmin", string>;
  const users = {} as Record<Person | "otherAdmin", number>;
  const directory = mkdtempSync(path.join(os.tmpdir(), "phis-well-known-"));

  async function signIn(userId: number, on: PhiTestSite) {
    const session = await createUserSession({ userId, siteId: on.id, authMethodKeys: ["password"] });
    return `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(session.id, session.secret)}`;
  }

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("wellknown");
    other = await createPhiTestSite("wellknown-other");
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
    for (const person of [...Object.keys(ROLES) as Person[], "otherAdmin" as const]) {
      const on = person === "otherAdmin" ? other : site;
      users[person] = await createPhiTestUser(on);
      await upsertUserSiteMembership({
        userId: users[person], siteId: on.id, coreRoleFlags: person === "otherAdmin" ? PhiBaseRole.Admin : ROLES[person],
      });
      cookies[person] = await signIn(users[person], on);
    }
  });

  beforeEach(async () => {
    resetApiV1SiteKeyCacheForTest();
    logged.length = 0;
    await pool.query(`DELETE FROM phis.site_well_known_files WHERE site_id = ANY($1::smallint[])`, [[site.id, other.id]]);
  });

  afterAll(async () => {
    rmSync(directory, { recursive: true, force: true });
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  function request(url: string, init: { method?: string; who?: Person | "otherAdmin" | null; on?: PhiTestSite; headers?: Record<string, string>; body?: string } = {}) {
    const on = init.on ?? site;
    const who = init.who === undefined ? "admin" : init.who;
    return new NextRequest(`https://site.test${url}`, {
      method: init.method ?? "GET",
      headers: {
        "user-agent": "phis-site/test",
        "x-phis-site-key": on.key,
        "x-phis-token": keys.get(on.id)!,
        ...(who ? { cookie: cookies[who] } : {}),
        ...init.headers,
      },
      body: init.body,
    });
  }

  const context = (name: string) => ({ params: Promise.resolve({ name: name.split("/") }) });

  async function put(name: string, content: string | Buffer, options: Parameters<typeof request>[1] & { contentType?: string; raw?: unknown } = {}) {
    const { contentType, raw, ...init } = options;
    const response = await SET(request(`/api/site/admin/well-known/${name}`, {
      ...init,
      method: "PUT",
      body: JSON.stringify(raw ?? { contentBase64: Buffer.from(content).toString("base64"), ...(contentType ? { contentType } : {}) }),
    }), context(name));
    return { status: response.status, body: await response.json() };
  }

  async function list(options: Parameters<typeof request>[1] = {}) {
    const response = await LIST(request("/api/site/admin/well-known", options));
    return { status: response.status, body: await response.json() };
  }

  async function remove(name: string, options: Parameters<typeof request>[1] = {}) {
    const response = await REMOVE(request(`/api/site/admin/well-known/${name}`, { ...options, method: "DELETE" }), context(name));
    return { status: response.status, body: await response.json() };
  }

  const read = (name: string, options: Parameters<typeof request>[1] = {}) =>
    READ(request(`/api/v1/site/well-known/${name}`, { who: null, ...options }), context(name));

  it("lets an Admin and a Maintainer add, replace, list and remove, and logs who did", async () => {
    for (const who of ["admin", "maintainer"] as const) {
      logged.length = 0;
      const made = await put("security.txt", "Contact: mailto:a@example.invalid\n", { who });
      expect(made).toMatchObject({ status: 201, body: { file: { name: "security.txt", contentType: "text/plain; charset=utf-8", bytes: 34 } } });
      expect(await put("security.txt", "Contact: mailto:b@example.invalid\n", { who })).toMatchObject({ status: 200 });
      expect((await list({ who })).body).toEqual({ files: [expect.objectContaining({ name: "security.txt" })] });
      expect((await remove("security.txt", { who })).status).toBe(200);
      expect(await remove("security.txt", { who })).toMatchObject({ status: 404, body: { code: "not_found" } });
      expect(logged.filter((entry) => entry.event.startsWith("site.well_known."))).toEqual(
        ["set", "set", "removed"].map((act) => ({
          level: "warn",
          event: `site.well_known.${act}`,
          userId: users[who],
          siteKey: site.key,
          meta: expect.objectContaining({ name: "security.txt", bytes: 34, contentType: "text/plain; charset=utf-8" }),
        })),
      );
      expect(JSON.stringify(logged)).not.toContain("example.invalid");
    }
  });

  it("refuses everybody else, another Site's Admin included, and writes nothing", async () => {
    await put("keep.txt", "kept");
    for (const who of ["publisher", "author", "builder", "customer", "otherAdmin", null] as const) {
      // Another Site's session is no session on this one.
      const status = who === "otherAdmin" || who === null ? 401 : 403;
      expect((await put("new.txt", "x", { who })).status, `${who}`).toBe(status);
      expect((await list({ who })).status, `${who}`).toBe(status);
      expect((await remove("keep.txt", { who })).status, `${who}`).toBe(status);
    }
    expect((await list()).body.files.map((file: { name: string }) => file.name)).toEqual(["keep.txt"]);
  });

  it("is bound to the Site of the request, and opens to no member token and no cross-origin write", async () => {
    await put("mine.txt", "one");
    await put("mine.txt", "two", { who: "otherAdmin", on: other });
    expect((await list()).body.files).toHaveLength(1);
    expect(await (await read("mine.txt")).text()).toBe("one");
    expect(await (await read("mine.txt", { on: other })).text()).toBe("two");
    const token = `phismt_${"1".repeat(32)}_${"2".repeat(64)}`;
    expect(await put("t.txt", "x", { headers: { "x-phis-member-token": token } })).toMatchObject({ status: 403, body: { code: "member_token_route" } });
    expect((await read("mine.txt", { headers: { "x-phis-member-token": token } })).status).toBe(403);
    expect((await put("t.txt", "x", { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
    expect((await read("mine.txt", { headers: { "x-phis-token": keys.get(other.id)! } })).status).toBe(403);
  });

  it("takes subfolders and refuses the names outside the rule and the reserved ones", async () => {
    expect((await put("pki-validation/file.txt", "proof")).status).toBe(201);
    expect(await (await read("pki-validation/file.txt")).text()).toBe("proof");
    expect((await read("pki-validation")).status).toBe(404);
    expect((await put("a/b/c/d.txt", "deep")).status).toBe(201);
    for (const name of ["a/b/c/d/e.txt", "..", "a/../b.txt", "./a.txt", ".hidden", "a//b.txt", "a b.txt", "a%2fb.txt", "-x", `${"n".repeat(125)}.txt`, ""]) {
      expect(await put(name, "x", { contentType: "text/plain; charset=utf-8" }), name).toMatchObject({ status: 400, body: { code: "invalid_name" } });
    }
    expect((await put(`${"n".repeat(124)}.txt`, "x")).status).toBe(201);
    for (const name of ["acme-challenge", "acme-challenge/token", "ACME-Challenge/token", "change-password"]) {
      expect(await put(name, "x", { contentType: "text/plain; charset=utf-8" }), name).toMatchObject({ status: 400, body: { code: "reserved_name" } });
    }
    expect((await put("x/acme-challenge.txt", "x")).status).toBe(201);
  });

  it("fixes the content type by the name, or wants one of the four", async () => {
    const octet = "application/octet-stream";
    expect((await put("apple-app-site-association", '{"applinks":{}}')).body.file.contentType).toBe("application/json");
    expect((await put("assetlinks.json", "[]", { contentType: "application/json" })).body.file.contentType).toBe("application/json");
    expect((await put("x.xml", '<?xml version="1.0"?><a/>')).body.file.contentType).toBe("application/xml");
    expect((await put("blob", Buffer.from([0, 255, 1]), { contentType: octet })).body.file.contentType).toBe(octet);
    const served = await read("blob");
    expect(Buffer.from(await served.arrayBuffer())).toEqual(Buffer.from([0, 255, 1]));
    expect(served.headers.get("content-type")).toBe(octet);
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");

    expect(await put("plain", "x")).toMatchObject({ status: 400, body: { code: "content_type_required" } });
    for (const contentType of ["text/html", "image/svg+xml", "application/javascript", "text/plain"]) {
      expect(await put("plain", "x", { contentType }), contentType).toMatchObject({ status: 400, body: { code: "invalid_content_type" } });
    }
    expect(await put("a.json", "[]", { contentType: octet })).toMatchObject({ status: 400, body: { code: "invalid_content_type" } });
    for (const content of ["{", "\ufeff{}", Buffer.from([0x22, 0xff, 0x22])]) {
      expect(await put("apple-app-site-association", content)).toMatchObject({ status: 400, body: { code: "invalid_json" } });
    }
    expect(await put("a.txt", Buffer.from([0xff, 0xfe]))).toMatchObject({ status: 400, body: { code: "invalid_text" } });
    for (const content of [
      '<html xmlns="http://www.w3.org/1999/xhtml"/>', "<svg/>", '<x:script xmlns:x="u"/>', "<!DOCTYPE a><a/>",
      '<?xml-stylesheet href="a.xsl"?><a/>',
    ]) {
      expect(await put("a.xml", content), content).toMatchObject({ status: 400, body: { code: "markup_refused" } });
    }
  });

  it("holds the limits of size, count and body", async () => {
    const type = { contentType: "application/octet-stream" };
    expect((await put("full", Buffer.alloc(PHIS_SITE_WELL_KNOWN_MAX_BYTES, 1), type)).status).toBe(201);
    for (const size of [PHIS_SITE_WELL_KNOWN_MAX_BYTES + 1, PHIS_SITE_WELL_KNOWN_MAX_BYTES * 2]) {
      expect(await put("over", Buffer.alloc(size, 1), type)).toMatchObject({ status: 413, body: { code: "file_too_large" } });
    }
    expect(await put("empty.txt", "")).toMatchObject({ status: 400, body: { code: "empty_file" } });
    for (const raw of [[], {}, { contentBase64: "no base64" }, { contentBase64: "QQ==", name: "a" }, { contentBase64: "QQ==", contentType: 1 }]) {
      expect(await put("a.txt", "", { raw }), JSON.stringify(raw)).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    }
    const rest = await Promise.all(Array.from({ length: PHIS_SITE_WELL_KNOWN_MAX_FILES + 2 }, (_, index) => put(`f${index}.txt`, "x")));
    expect(rest.filter((answer) => answer.status === 201)).toHaveLength(PHIS_SITE_WELL_KNOWN_MAX_FILES - 1);
    expect(rest.filter((answer) => answer.status === 409).map((answer) => answer.body.code)).toEqual(Array(3).fill("too_many_files"));
    // A file that is there is replaced at the limit.
    expect((await put("full", "y", type)).status).toBe(200);
  });

  it("answers the Site's key alone on the read route", async () => {
    await put("a.json", "{}");
    const found = await read("a.json");
    expect(found.status).toBe(200);
    expect(await found.text()).toBe("{}");
    const missing = await read("b.json");
    expect([missing.status, await missing.json()]).toEqual([404, { error: "not_found" }]);
    expect((await read("a.json", { headers: { "x-phis-token": "f".repeat(64) } })).status).toBe(403);
    expect((await read("a.json", { headers: { "x-phis-transport-address": "203.0.113.7" } })).status).toBe(200);
  });

  it("is kept by the operator's command, with --json", async () => {
    const printed: unknown[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = path.join(directory, "assetlinks.json");
    writeFileSync(file, "[]");
    const run = (action: string, extra: { name?: string; file?: string; contentType?: string } = {}) => runPhisSiteWellKnownCommand({
      action, pool, site, name: extra.name, file: extra.file, contentType: extra.contentType,
      json: true, printJson: (value) => printed.push(value),
    });
    await run("set", { name: "assetlinks.json", file });
    await run("list");
    expect(await (await read("assetlinks.json")).text()).toBe("[]");
    await run("remove", { name: "assetlinks.json" });
    const entry = expect.objectContaining({ name: "assetlinks.json", contentType: "application/json", bytes: 2 });
    expect(printed).toEqual([
      { ok: true, action: "site.well-known.set", site: site.key, file: entry },
      { ok: true, action: "site.well-known.list", site: site.key, files: [entry] },
      { ok: true, action: "site.well-known.remove", site: site.key, file: entry },
    ]);
    expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual(["site.well_known.set", "site.well_known.removed"]);
    errors.mockRestore();

    await expect(run("remove", { name: "assetlinks.json" })).rejects.toThrow("has no file");
    await expect(run("set", { name: "acme-challenge/x", file })).rejects.toThrow("reserved");
    await expect(run("set", { name: "a.txt" })).rejects.toThrow("Missing --file.");
    writeFileSync(file, Buffer.alloc(PHIS_SITE_WELL_KNOWN_MAX_BYTES + 1));
    await expect(run("set", { name: "a.txt", file })).rejects.toThrow("at most");
    await expect(run("show")).rejects.toThrow("use set, list or remove");
  });
});
