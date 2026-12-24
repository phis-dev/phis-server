import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  isPhisEmailProofError,
  PHIS_CORE_CAPABILITIES,
  type PhisAddonHandler,
  type PhisAddonManifestV1,
  type PhisEmailProofCapabilityV1,
} from "@phis/contracts/addon";

import {
  activatePhiTestAddonForSite,
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../test/pg/harness";

/*
 * `email-proof:v1` against PostgreSQL, through the consumer it was made for: a guest's checkout, three
 * `internal` routes written against `@phis/contracts/addon` alone, which answer as the Shop's do. Driven
 * through the dispatcher with a real Site key and `X-Forwarded-For`; only the installed manifest and the mail
 * transport are replaced. Then the capability by itself: tries, limits and what a proof is bound to.
 */

const mail = vi.hoisted(() => ({
  sent: [] as Array<{ to: string; subject: string; text: string; html: string }>,
  down: false,
}));
const logged = vi.hoisted(() => [] as string[]);
const installed = vi.hoisted(() => ({ entries: {} as Record<string, unknown> }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/email", async (actual) => ({
  ...(await actual<typeof import("@/lib/email")>()),
  sendEmail: async (input: { to: string; subject: string; text: string; html: string }) => {
    if (mail.down) throw new Error("relay down");
    mail.sent.push(input);
    return "message-id";
  },
}));
vi.mock("@/lib/log", async (actual) => {
  const real = await actual<typeof import("@/lib/log")>();
  return {
    ...real,
    logRuntimeEvent: (...args: Parameters<typeof real.logRuntimeEvent>) => {
      logged.push(JSON.stringify(args));
      real.logRuntimeEvent(...args);
    },
  };
});
vi.mock("@/lib/addons/installed", async (actual) => ({
  ...(await actual<typeof import("@/lib/addons/installed")>()),
  getPhisAddonInstalledManifest: () => installed.entries,
  readPhisAddonServability: () => "ok",
  isPhisAddonRuntimeManifestCurrent: () => true,
}));
vi.mock("@/lib/addons/registry-state", () => ({ verifyPhisAddonRegistryState: async () => "ready" }));

import { dispatchPhisAddonRequest } from "./dispatcher";
import { buildPhisAddonCapabilities } from "./capabilities";
import { setPhisSiteEmailProofLimitWithDb, readPhisSiteEmailProofFiguresWithDb } from "@/db/email-proof-limits.mts";
import { prunePhiEmailProofs } from "@/db/email-proofs";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { resetRateLimitsForTest } from "@/lib/rate-limit";
import { attemptPhiNotificationNow } from "@/lib/notifications/deliver";
import { settlePhiEmailProofsLimitNotices } from "@/lib/notices/core-conditions";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";

const ADDON_ID = "@pgtest/guest-checkout";
const MAIL_LINE = "You need it to finish your order.";

const target = (email: string, proofKey: string) => ({ purpose: "checkout", subject: proofKey, address: email });
const answerJson = (status: number, body: unknown) => Response.json(body, { status });

const sendCode: PhisAddonHandler = async (context) => {
  const body = JSON.parse(new TextDecoder().decode(context.body)) as { email: string; proofKey: string };
  const result = await context.capabilities.emailProof!.send({ ...target(body.email, body.proofKey), locale: context.locale! });
  switch (result.status) {
    case "sent": return answerJson(202, { expiresAt: result.expiresAt, resendAfterSeconds: result.resendAfterSeconds });
    case "wait": return answerJson(429, { code: "too_soon", retryAfterSeconds: result.retryAfterSeconds });
    case "limited": return answerJson(429, { code: "too_many_requests", retryAfterSeconds: result.retryAfterSeconds });
    case "invalid_address": return answerJson(400, { code: "invalid_input" });
    case "failed": return answerJson(503, { code: "mail_not_sent" });
  }
};

const confirmCode: PhisAddonHandler = async (context) => {
  const body = JSON.parse(new TextDecoder().decode(context.body)) as { email: string; proofKey: string; code: string };
  const result = await context.capabilities.emailProof!.confirm({ ...target(body.email, body.proofKey), code: body.code });
  switch (result.status) {
    case "confirmed": return answerJson(200, { proof: result.proof, expiresAt: result.expiresAt });
    case "wrong": return answerJson(400, { code: "wrong_code" });
    case "expired": return answerJson(400, { code: "expired" });
    case "too_many_tries": return answerJson(429, { code: "too_many_attempts" });
    case "limited": return answerJson(429, { code: "too_many_requests", retryAfterSeconds: result.retryAfterSeconds });
  }
};

const order: PhisAddonHandler = async (context) => {
  const body = JSON.parse(new TextDecoder().decode(context.body)) as { email: string; proofKey: string; proof: string };
  const proven = await context.capabilities.emailProof!.check({ ...target(body.email, body.proofKey), proof: body.proof });
  return proven === null ? answerJson(400, { code: "email_unconfirmed" }) : answerJson(201, { placed: true });
};

function entryOf(addonId: string) {
  const route = (id: string, path: string, handler: string) =>
    ({ id, method: "POST", path, handler, auth: "internal", siteScoped: true, bodyLimitBytes: 4096 });
  const manifest = {
    manifestVersion: 1, name: "Guest checkout", addonId, packageName: addonId, packageVersion: "0.0.0",
    serverAbi: "^1", capabilities: [], serviceProviders: [], sourceLocale: "en",
    requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.emailProof],
    emailProofs: [
      { purpose: "checkout", description: "A guest confirms the email address an order is placed for.", mailLine: MAIL_LINE },
      { purpose: "booking", description: "A guest confirms the email address of a booking." },
    ],
    apiRoutes: [
      route("proof.send", "email-proof", "send"),
      route("proof.confirm", "email-proof/confirm", "confirm"),
      route("orders", "orders", "order"),
    ],
    hooks: [], jobs: [], commands: [], eventHandlers: [], schema: null, migrationVersion: 0,
  } as unknown as PhisAddonManifestV1;
  const phisAddon = { manifest, apiHandlers: { send: sendCode, confirm: confirmCode, order } };
  return { flags: 1, manifest, manifestDigest: "pgtest", load: async () => ({ phisAddon }) };
}

const configured = process.env.PHIS_PG_TEST === "1";

describe.skipIf(!configured)("email-proof:v1 against PostgreSQL", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  let key: string;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    installed.entries = { [ADDON_ID]: entryOf(ADDON_ID) };
    site = await createPhiTestSite("email-proof");
    other = await createPhiTestSite("email-proof-other");
    await pool.query(`UPDATE phis.sites SET flags = flags | $2 WHERE id = ANY($1::int[])`, [[site.id, other.id], SITE_FLAG_ACTIVE]);
    await activatePhiTestAddonForSite(site, ADDON_ID);
    key = randomBytes(32).toString("hex");
    await pool.query(`INSERT INTO phis.site_credentials (id, site_id, secret_hash) VALUES ($1, $2, $3)`,
      [randomUUID(), site.id, createHash("sha256").update(key).digest()]);
  });

  beforeEach(async () => {
    resetApiV1SiteKeyCacheForTest();
    resetRateLimitsForTest();
    mail.sent.length = 0;
    mail.down = false;
    logged.length = 0;
    await pool.query(`DELETE FROM phis.email_proofs WHERE site_id = ANY($1::int[])`, [[site.id, other.id]]);
    await pool.query(`DELETE FROM phis.site_email_proof_limits WHERE site_id = $1`, [site.id]);
  });

  afterAll(async () => {
    const ids = [site.id, other.id];
    await setPhisSiteEmailProofLimitWithDb(pool, site.id, 7);
    await dropPhiTestSites();
    // A Site's rows go with it.
    for (const table of ["email_proofs", "site_email_proof_limits"]) {
      const { rows } = await pool.query(`SELECT 1 FROM phis.${table} WHERE site_id = ANY($1::int[])`, [ids]);
      expect(rows).toEqual([]);
    }
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON_ID]);
    await closePhiTestPool();
  });

  async function post(path: string, body: unknown, visitor = "203.0.113.7") {
    const response = await dispatchPhisAddonRequest(
      new NextRequest(`http://localhost/api/addons/pgtest/guest-checkout/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "phis-site/test", "x-phis-site-key": site.key, "x-phis-token": key, "x-forwarded-for": visitor },
        body: JSON.stringify(body),
      }),
      "api",
      { scope: "pgtest", name: "guest-checkout", path: path.split("/") },
    );
    return { status: response.status, body: await response.json() };
  }

  /** The capability as a route (`visitor`) or a job (none) holds it. */
  function capability(input: { visitor?: string | null; on?: PhiTestSite; addonId?: string } = {}): PhisEmailProofCapabilityV1 {
    const on = input.on ?? site;
    return buildPhisAddonCapabilities({
      manifest: entryOf(input.addonId ?? ADDON_ID).manifest, manifestDigest: "pgtest", siteId: on.id, siteKey: on.key,
      actorUserId: null,
      ...(input.visitor === undefined ? {} : { visitor: { address: input.visitor } }),
    }).emailProof!;
  }

  // The code stands alone; the Site's key in the same mail ends in the test process's id, which has six digits too at times.
  const CODE = /(?<![\w-])\d{6}(?![\w-])/u;
  const lastCode = () => CODE.exec(mail.sent.at(-1)!.text)![0];
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
  const age = (seconds: number) => pool.query(
    `UPDATE phis.email_proofs SET created_at = created_at - make_interval(secs => $2),
            code_expires_at = code_expires_at - make_interval(secs => $2) WHERE site_id = $1`,
    [site.id, seconds],
  );
  const rowCount = async () => (await pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM phis.email_proofs WHERE site_id = $1`, [site.id])).rows[0]!.count;
  const outbox = async () => (await pool.query<{ id: string; recipient_address: string; locale: string; flags: number; sent: boolean; params: unknown }>(
    `SELECT id, recipient_address, locale, flags, sent_at IS NOT NULL AS sent, params
       FROM phis.notification_outbox WHERE site_id = $1 AND occasion = 'address_proof_code' ORDER BY id`, [site.id])).rows;

  async function proven(email: string, proofKey: string, on = capability({ visitor: null })) {
    expect((await on.send({ ...target(email, proofKey), locale: "en" })).status).toBe("sent");
    const confirmed = await on.confirm({ ...target(email, proofKey), code: lastCode() });
    expect(confirmed.status).toBe("confirmed");
    return (confirmed as { proof: string }).proof;
  }

  it("carries a guest from the address to the order", async () => {
    await pool.query(`DELETE FROM phis.notification_outbox WHERE site_id = $1`, [site.id]);
    const proofKey = randomUUID();
    const first = await post("email-proof", { email: " Guest@Example.invalid ", proofKey });
    expect(first).toMatchObject({ status: 202, body: { resendAfterSeconds: 60 } });
    expect(mail.sent).toHaveLength(1);
    const message = mail.sent[0]!;
    const code = lastCode();
    expect(message.to).toBe("guest@example.invalid");
    expect(message.subject).not.toContain(code);
    expect(message.text).toContain(MAIL_LINE);
    expect(message.html).not.toContain("<a ");

    expect(await post("email-proof", { email: "guest@example.invalid", proofKey })).toMatchObject({ status: 429, body: { code: "too_soon" } });
    expect(await post("orders", { email: "guest@example.invalid", proofKey, proof: "0".repeat(64) }))
      .toEqual({ status: 400, body: { code: "email_unconfirmed" } });
    expect(await post("email-proof/confirm", { email: "guest@example.invalid", proofKey, code: wrong(code) }))
      .toEqual({ status: 400, body: { code: "wrong_code" } });

    // The same code twice, at once: one proof.
    const [one, two] = await Promise.all([
      post("email-proof/confirm", { email: "guest@example.invalid", proofKey, code }),
      post("email-proof/confirm", { email: "guest@example.invalid", proofKey, code: ` ${code.slice(0, 3)} ${code.slice(3)}` }),
    ]);
    expect(one.status).toBe(200);
    expect(two.body).toEqual(one.body);
    expect(one.body.proof).toMatch(/^[A-Za-z0-9_-]{1,128}$/u);

    const placed = { email: "guest@example.invalid", proofKey, proof: one.body.proof };
    expect((await post("orders", placed)).status).toBe(201);
    // Not used up.
    expect((await post("orders", placed)).status).toBe(201);

    // Neither the outbox nor the log holds the code, the proof, the address of the visitor or the subject.
    const rows = await outbox();
    expect(rows).toEqual([expect.objectContaining({ recipient_address: "guest@example.invalid", locale: "en", sent: true, params: {} })]);
    const everything = `${JSON.stringify(rows)}${logged.join("")}`;
    for (const secret of [code, one.body.proof, proofKey, "203.0.113.7"]) expect(everything).not.toContain(secret);
    expect(logged.join("")).not.toContain("guest@example.invalid");
  });

  it("refuses the right code after five tries", async () => {
    const proofKey = randomUUID();
    const on = capability({ visitor: null });
    await on.send({ ...target("a@example.invalid", proofKey), locale: "en" });
    const code = lastCode();
    for (let index = 0; index < 4; index += 1) {
      expect(await on.confirm({ ...target("a@example.invalid", proofKey), code: wrong(code) })).toEqual({ status: "wrong" });
    }
    // The fifth, malformed, counts like any other.
    expect(await on.confirm({ ...target("a@example.invalid", proofKey), code: "abc" })).toEqual({ status: "wrong" });
    expect(await on.confirm({ ...target("a@example.invalid", proofKey), code })).toEqual({ status: "too_many_tries" });
  });

  it("lets a new code take the old one's place and leaves the proof it gave", async () => {
    const proofKey = randomUUID();
    const on = capability({ visitor: null });
    const proof = await proven("a@example.invalid", proofKey);
    const old = lastCode();
    await age(61);
    expect((await on.send({ ...target("a@example.invalid", proofKey), locale: "en" })).status).toBe("sent");
    if (lastCode() !== old) {
      expect(await on.confirm({ ...target("a@example.invalid", proofKey), code: old })).toEqual({ status: "wrong" });
    }
    // Asked from a job, which has no visitor.
    expect(await capability().check({ ...target("a@example.invalid", proofKey), proof })).not.toBeNull();
    await age(16 * 60);
    expect(await on.confirm({ ...target("a@example.invalid", proofKey), code: lastCode() })).toEqual({ status: "expired" });
  });

  it("gives a proof for exactly its Site, Add-on, purpose, subject and address", async () => {
    const proofKey = randomUUID();
    const proof = await proven("a@example.invalid", proofKey);
    const asked = { ...target("a@example.invalid", proofKey), proof };
    expect(await capability().check(asked)).not.toBeNull();
    expect(await capability().check({ ...asked, address: " A@EXAMPLE.invalid" })).not.toBeNull();
    expect(await capability().check({ ...asked, purpose: "booking" })).toBeNull();
    expect(await capability().check({ ...asked, subject: randomUUID() })).toBeNull();
    expect(await capability().check({ ...asked, address: "b@example.invalid" })).toBeNull();
    expect(await capability({ addonId: "@pgtest/other" }).check(asked)).toBeNull();
    expect(await capability({ on: other }).check(asked)).toBeNull();
    await pool.query(`UPDATE phis.email_proofs SET proof_expires_at = NOW() - interval '1 second' WHERE site_id = $1`, [site.id]);
    expect(await capability().check(asked)).toBeNull();
    // A job sends and judges nothing.
    await expect(capability().send({ ...target("a@example.invalid", proofKey), locale: "en" }))
      .rejects.toSatisfy(isPhisEmailProofError);
  });

  it("mails once where two sends meet", async () => {
    const proofKey = randomUUID();
    const on = capability({ visitor: null });
    const both = await Promise.all([1, 2].map(() => on.send({ ...target("a@example.invalid", proofKey), locale: "en" })));
    expect(both.map((result) => result.status).sort()).toEqual(["sent", "wait"]);
    expect(mail.sent).toHaveLength(1);
  });

  it("leaves no wait of a mail that did not go out, and counts it against the visitor only", async () => {
    await pool.query(`DELETE FROM phis.notification_outbox WHERE site_id = $1`, [site.id]);
    const proofKey = randomUUID();
    mail.down = true;
    expect(await post("email-proof", { email: "a@example.invalid", proofKey })).toEqual({ status: 503, body: { code: "mail_not_sent" } });
    expect((await readPhisSiteEmailProofFiguresWithDb(pool, site.id)).get(site.id)!.emailProofs24h).toBe(0);
    mail.down = false;
    expect((await post("email-proof", { email: "a@example.invalid", proofKey })).status).toBe(202);
    expect(await rowCount()).toBe(2);
    // The failed mail's outbox row finds nothing at the next drain and is dropped, its address kept.
    const failed = (await outbox()).find((row) => !row.sent)!;
    await pool.query(`UPDATE phis.notification_outbox SET next_attempt_at = NOW() WHERE id = $1`, [failed.id]);
    mail.sent.length = 0;
    expect(await attemptPhiNotificationNow(failed.id)).toBe("dropped");
    expect(mail.sent).toHaveLength(0);
    expect((await outbox()).find((row) => row.id === failed.id)).toMatchObject({ flags: 2, recipient_address: "a@example.invalid" });
  });

  it("lets a mailer that fails be tried only as often as the limits say, and names no address in the log", async () => {
    mail.down = true;
    const send = () => capability({ visitor: "198.51.100.20" }).send({ ...target(`${randomUUID()}@example.invalid`, "k"), locale: "en" });
    for (let round = 0; round < 2; round += 1) {
      resetRateLimitsForTest();
      for (let index = 0; index < 10; index += 1) expect((await send()).status).toBe("failed");
    }
    resetRateLimitsForTest();
    expect((await send()).status).toBe("limited");
    // The Site may have as many failed ones as it may send.
    await setPhisSiteEmailProofLimitWithDb(pool, site.id, 20);
    resetRateLimitsForTest();
    expect((await capability({ visitor: "198.51.100.21" })
      .send({ ...target("b@example.invalid", "k"), locale: "en" })).status).toBe("limited");
    expect(logged.join("")).toContain('"limit":"site-failed"');
    expect(logged.join("")).toContain("mail.failed");
    expect(logged.join("")).not.toContain("@example.invalid");
  });

  it("counts every visitor who cannot be told as one, and says so", async () => {
    const send = (address = `${randomUUID()}@example.invalid`) =>
      capability({ visitor: null }).send({ ...target(address, "k"), locale: "en" });
    for (let index = 0; index < 10; index += 1) expect((await send()).status).toBe("sent");
    expect((await send()).status).toBe("limited");
    resetRateLimitsForTest();
    for (let index = 0; index < 10; index += 1) expect((await send()).status).toBe("sent");
    resetRateLimitsForTest();
    expect((await send()).status).toBe("limited");
    expect(logged.join("")).toContain('"limit":"client"');
  });

  it("gives every spelling of one mailbox one budget and one code", async () => {
    const on = capability({ visitor: "198.51.100.30" });
    const proofKey = randomUUID();
    const spellings = ["a@bücher.example", "A@xn--bcher-kva.example", "a@ｂücher.example", "a@BÜCHER.example"];
    expect((await on.send({ ...target(spellings[0]!, proofKey), locale: "en" })).status).toBe("sent");
    for (const spelling of spellings) {
      expect((await on.send({ ...target(spelling, proofKey), locale: "en" })).status).toBe("wait");
    }
    for (let index = 0; index < 5; index += 1) {
      resetRateLimitsForTest();
      expect((await on.send({ ...target(spellings[index % 4]!, randomUUID()), locale: "en" })).status).toBe("sent");
    }
    resetRateLimitsForTest();
    expect((await on.send({ ...target(spellings[2]!, randomUUID()), locale: "en" })).status).toBe("limited");
    expect(await on.send({ ...target("a@b\u00adücher.example", randomUUID()), locale: "en" })).toEqual({ status: "invalid_address" });
    expect(new Set(mail.sent.map((message) => message.to))).toEqual(new Set(["a@xn--bcher-kva.example"]));
  });

  it("counts twenty guesses at once as five", async () => {
    const proofKey = randomUUID();
    const on = capability({ visitor: "198.51.100.31" });
    await on.send({ ...target("a@example.invalid", proofKey), locale: "en" });
    const code = lastCode();
    const answers = await Promise.all(Array.from({ length: 20 },
      () => on.confirm({ ...target("a@example.invalid", proofKey), code: wrong(code) })));
    expect(answers.filter((answer) => answer.status === "wrong")).toHaveLength(5);
    expect(answers.filter((answer) => answer.status === "too_many_tries")).toHaveLength(15);
    expect(await on.confirm({ ...target("a@example.invalid", proofKey), code })).toEqual({ status: "too_many_tries" });
    const { rows } = await pool.query(`SELECT attempts FROM phis.email_proofs WHERE site_id = $1`, [site.id]);
    expect(rows).toEqual([{ attempts: 5 }]);
  });

  it("mails exactly the Site's limit where twenty sends meet", async () => {
    await setPhisSiteEmailProofLimitWithDb(pool, site.id, 5);
    const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => capability({ visitor: `198.51.100.${100 + index}` })
      .send({ ...target(`${index}@example.invalid`, randomUUID()), locale: "en" })));
    expect(answers.filter((answer) => answer.status === "sent")).toHaveLength(5);
    expect(answers.filter((answer) => answer.status === "limited")).toHaveLength(15);
    expect(mail.sent).toHaveLength(5);
  });

  it("judges thirty codes a minute of one visitor, and drops the mail of a purpose no longer declared", async () => {
    const on = capability({ visitor: "198.51.100.32" });
    const asked = { ...target("a@example.invalid", "k"), code: "000000" };
    for (let index = 0; index < 30; index += 1) expect((await on.confirm(asked)).status).toBe("expired");
    expect((await on.confirm(asked)).status).toBe("limited");

    await pool.query(`DELETE FROM phis.notification_outbox WHERE site_id = $1`, [site.id]);
    await on.send({ ...target("a@example.invalid", "k"), locale: "en" });
    const [row] = await outbox();
    await pool.query(
      `UPDATE phis.notification_outbox SET sent_at = NULL, next_attempt_at = NOW(),
              params = jsonb_build_object('emailProofId', (SELECT id FROM phis.email_proofs WHERE site_id = $2))
        WHERE id = $1`, [row!.id, site.id]);
    const declared = installed.entries;
    installed.entries = {};
    mail.sent.length = 0;
    expect(await attemptPhiNotificationNow(row!.id)).toBe("dropped");
    installed.entries = declared;
    expect(mail.sent).toHaveLength(0);
  });

  it("answers and mails an address with an account like any other, in a language the Site offers", async () => {
    const userId = await createPhiTestUser(site);
    const { rows } = await pool.query<{ email_normalized: string }>(
      `SELECT email_normalized FROM phis.user_emails WHERE user_id = $1 LIMIT 1`, [userId]);
    await pool.query(`DELETE FROM phis.notification_outbox WHERE site_id = $1`, [site.id]);
    const on = capability({ visitor: null });
    for (const address of [rows[0]!.email_normalized, "nobody@example.invalid"]) {
      expect((await on.send({ ...target(address, randomUUID()), locale: "fr" })).status).toBe("sent");
    }
    expect((await outbox()).map((row) => row.locale)).toEqual(["en", "en"]);
    const withoutCode = (text: string) => text.replace(CODE, "");
    expect(withoutCode(mail.sent[0]!.text)).toBe(withoutCode(mail.sent[1]!.text));
  });

  it("stops one address at twelve mails a day, and one visitor's share of it at six", async () => {
    const send = async (visitor: string | null, address = "a@example.invalid") => {
      resetRateLimitsForTest();
      return capability({ visitor }).send({ ...target(address, randomUUID()), locale: "en" });
    };
    for (let index = 0; index < 6; index += 1) expect((await send("198.51.100.1")).status).toBe("sent");
    const stopped = await send("198.51.100.1", "a+tag@example.invalid");
    expect(stopped.status).toBe("limited");
    expect((stopped as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThanOrEqual(86_400 - 5);
    for (let index = 0; index < 6; index += 1) expect((await send("198.51.100.2")).status).toBe("sent");
    expect((await send("198.51.100.3")).status).toBe("limited");
    // A visitor nobody vouches for meets the address's limit too.
    expect((await send(null)).status).toBe("limited");
    expect((await send(null, "b@example.invalid")).status).toBe("sent");
    expect(logged.join("")).toContain('"limit":"client-address"');
    expect(logged.join("")).toContain('"limit":"address"');
  });

  it("stops a visitor at twenty mails an hour and at ten sends a minute", async () => {
    const send = () => capability({ visitor: "198.51.100.9" }).send({ ...target(`${randomUUID()}@example.invalid`, "k"), locale: "en" });
    for (let index = 0; index < 10; index += 1) expect((await send()).status).toBe("sent");
    expect((await send()).status).toBe("limited");
    expect(logged.join("")).toContain('"limit":"minute"');
    resetRateLimitsForTest();
    for (let index = 0; index < 10; index += 1) expect((await send()).status).toBe("sent");
    resetRateLimitsForTest();
    expect((await send()).status).toBe("limited");
    expect(logged.join("")).toContain('"limit":"client"');
  });

  it("keeps the Site's limit, which the operator sets, and tells the Admins at 80 %", async () => {
    const send = () => capability({ visitor: null }).send({ ...target(`${randomUUID()}@example.invalid`, "k"), locale: "en" });
    await setPhisSiteEmailProofLimitWithDb(pool, site.id, 5);
    for (let index = 0; index < 5; index += 1) expect((await send()).status).toBe("sent");
    expect((await send()).status).toBe("limited");
    expect((await readPhisSiteEmailProofFiguresWithDb(pool, site.id)).get(site.id))
      .toEqual({ emailProofsPerDay: 5, emailProofs24h: 5 });

    await settlePhiEmailProofsLimitNotices();
    const notices = () => pool.query<{ params: Record<string, string>; flags: number }>(
      `SELECT params, flags FROM phis.thread_notices WHERE site_id = $1 AND topic = 'email-proofs-limit-near'`, [site.id]);
    expect((await notices()).rows).toEqual([{ params: { sent: "5", limit: "5" }, flags: 0 }]);
    await setPhisSiteEmailProofLimitWithDb(pool, site.id, null);
    await settlePhiEmailProofsLimitNotices();
    expect((await notices()).rows[0]!.flags).not.toBe(0);

    await setPhisSiteEmailProofLimitWithDb(pool, site.id, 0);
    expect(await send()).toEqual({ status: "limited", retryAfterSeconds: 3600 });
  });

  it("prunes what is older than a day and keeps the rest", async () => {
    const on = capability({ visitor: null });
    await on.send({ ...target("a@example.invalid", "old"), locale: "en" });
    await age(25 * 3600);
    await on.send({ ...target("a@example.invalid", "new"), locale: "en" });
    await prunePhiEmailProofs();
    expect(await rowCount()).toBe(1);
  });
});
