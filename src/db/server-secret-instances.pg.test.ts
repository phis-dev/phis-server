import { createCipheriv, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  PHIS_ADDON_EVENTS,
  PHIS_CORE_CAPABILITIES,
  PhisAddonSecretFieldFlag,
  PhisAddonSecretKindFlag,
  isPhisSecretInstanceError,
  type PhisAddonSecretKind,
  type PhisSecretInstanceErrorCode,
} from "@phis/contracts/addon";
import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => ({}) }));

import { buildPhisAddonSecretsCapability } from "@/lib/addons/secrets-capability";
import type { PhiSecretKeyring } from "@/lib/secrets/crypto";
import type { PhisSecretInstanceActor, PhisSecretInstanceManifest } from "@/lib/secrets/instances";
import {
  createPhisSecretInstanceWithDb,
  deletePhisSecretInstanceWithDb,
  grantPhisSecretInstanceWithDb,
  listPhisSecretInstancesWithDb,
  listPhisSecretKindViewsWithDb,
  purgeUnusedPhisSecretInstancesWithDb,
  replacePhisSecretInstanceWithDb,
  revokePhisSecretInstanceGrantWithDb,
  withdrawPhisSecretInstanceWithDb,
  type PhisSecretInstanceScope,
} from "./server-secret-instances.mts";
import {
  countPhisSecretsBelowKeyVersionWithDb,
  readPhisSecretWithDb,
  reencryptPhisSecretsWithDb,
  writePhisSecretWithDb,
} from "./server-secrets-store.mts";
import { ensurePhisSiteIdentityWithDb, signWithPhisSiteIdentityWithDb } from "./site-identity.mts";
import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  enablePhiTestAddonForSite,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

/**
 * Secret instances against PostgreSQL: who may do what, one answer (`missing`) for everything the reader
 * cannot read, grants, the binding of a value to its row, the purge, the audit trail, the event -- and the
 * key rotation every secret row goes through, from the format before AAD to the current key.
 */

const OWNER = "@pgtest/secret-owner";
const CONSUMER = "@pgtest/secret-consumer";
const STRANGER = "@pgtest/secret-stranger";
const CANARY = "pgtest-canary-plaintext-7f3a";

const keyring: PhiSecretKeyring = { current: { keyHex: randomBytes(32).toString("hex"), version: 2 }, previous: [] };

const relay: PhisAddonSecretKind = {
  key: "smtp.relay", label: "SMTP relay", description: "From the relay provider.",
  flags: PhisAddonSecretKindFlag.ManagerMayManage | PhisAddonSecretKindFlag.Shareable,
  fields: [
    { name: "username", label: "User", flags: PhisAddonSecretFieldFlag.Public },
    { name: "password", label: "Password", flags: 0 },
    { name: "clientCert", label: "Client certificate", flags: PhisAddonSecretFieldFlag.Optional | PhisAddonSecretFieldFlag.Multiline },
  ],
};
const vault: PhisAddonSecretKind = {
  key: "vault.token", label: "Vault", description: "From the vault.", flags: 0,
  fields: [{ name: "token", label: "Token", flags: 0 }],
};

const handler = [{ id: "on-secret", event: PHIS_ADDON_EVENTS.secretInstanceChanged, handler: "onSecret" }];
const manifests = new Map<string, PhisSecretInstanceManifest>([
  [OWNER, { addonId: OWNER, name: "Owner", secretKinds: [relay, vault], requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.secrets], eventHandlers: handler }],
  [CONSUMER, { addonId: CONSUMER, name: "Consumer", secretUses: [{ from: OWNER, kind: relay.key }, { from: OWNER, kind: vault.key }], requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.secrets], eventHandlers: handler }],
  // Declares a kind of the same key as its own: still never reads the owner's instances.
  [STRANGER, { addonId: STRANGER, name: "Stranger", secretKinds: [relay], requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.secrets] }],
]);

function userActor(userId: number, roleFlags: number, levels: { ladder: string; level: number }[] = []): PhisSecretInstanceActor {
  return {
    kind: "user",
    userId,
    subject: {
      roleClaims: roleFlags ? [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags: roleFlags }] : [],
      levelClaims: levels.map((entry) => ({ ladder: entry.ladder as `@${string}/${string}`, level: entry.level, duties: 0 })),
    },
  };
}

async function refusal(work: Promise<unknown>): Promise<PhisSecretInstanceErrorCode> {
  try {
    await work;
  } catch (error) {
    if (isPhisSecretInstanceError(error)) return error.code;
    throw error;
  }
  throw new Error("not refused");
}

describe("secret instances", () => {
  let site: PhiTestSite;
  let otherSite: PhiTestSite;
  let admin: PhisSecretInstanceActor;
  let manager: PhisSecretInstanceActor;
  let editor: PhisSecretInstanceActor;
  const scopeFor = (actor: PhisSecretInstanceActor, target = site): PhisSecretInstanceScope => ({
    site: { id: target.id, key: target.key }, actor, manifests, listeners: [OWNER, CONSUMER],
  });
  const operator = () => scopeFor({ kind: "operator" });
  const capabilityOf = (addonId: string, target = site) => buildPhisAddonSecretsCapability({
    addonId, siteId: target.id, siteKey: target.key, manifest: manifests.get(addonId)!,
    ownerKind: (owner, key) => manifests.get(owner)?.secretKinds?.find((kind) => kind.key === key) ?? null,
    keyring: () => keyring,
  });
  const create = (scope: PhisSecretInstanceScope, fields: Record<string, string> = { username: "relay-user", password: CANARY }, kind = relay.key) =>
    createPhisSecretInstanceWithDb(getPool(), scope, keyring, { addonId: OWNER, kind, label: "Main relay", fields });
  let pool: Awaited<ReturnType<typeof requirePhiTestDatabase>>;
  const getPool = () => pool;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("secret-instances");
    otherSite = await createPhiTestSite("secret-instances-other");
    for (const addonId of [OWNER, CONSUMER, STRANGER]) {
      await enablePhiTestAddonForSite(site, addonId);
      await enablePhiTestAddonForSite(otherSite, addonId);
    }
    admin = userActor(await createPhiTestUser(site), PhiBaseRole.Admin);
    manager = userActor(await createPhiTestUser(site), PhiBaseRole.Maintainer, [{ ladder: OWNER, level: 15 }]);
    editor = userActor(await createPhiTestUser(site), PhiBaseRole.Maintainer, [{ ladder: OWNER, level: 7 }]);
  });

  // The pool is closed once, after the rotation below.
  afterAll(async () => {
    await dropPhiTestSites();
  });

  it("creates an instance whose secret fields are sealed rows and whose public fields are plain, audited and announced", async () => {
    const { value: info, announced } = await create(operator(), { username: "relay-user", password: CANARY, clientCert: "-----BEGIN-----\nx" });
    expect(info).toMatchObject({ kind: relay.key, label: "Main relay", ownerAddonId: OWNER, version: 1, state: "active",
      publicFields: { username: "relay-user" }, boundLabel: null, grantedTo: [], rotatedAt: null, lastReadAt: null });
    expect(announced).toBe(true);
    const uuid32 = info.id.replaceAll("-", "");
    const { rows } = await pool.query<{ reference: string; key_version: number; row: string }>(
      `SELECT reference, key_version, s::text AS row FROM phis.server_secrets s WHERE site_id = $1 AND reference LIKE $2 ORDER BY reference`,
      [site.id, `%:i.${uuid32}.%`],
    );
    expect(rows.map((row) => row.reference)).toEqual([
      `site:${site.key}:addon:${OWNER}:i.${uuid32}.clientcert`,
      `site:${site.key}:addon:${OWNER}:i.${uuid32}.password`,
    ]);
    expect(rows.every((row) => row.key_version === 2 && !row.row.includes(CANARY))).toBe(true);
    const { rows: instance } = await pool.query<{ row: string }>(`SELECT i::text AS row FROM phis.server_secret_instances i WHERE id = $1`, [info.id]);
    expect(instance[0]!.row).not.toContain(CANARY);
    const { rows: audit } = await pool.query(`SELECT action, actor_user_id, version, kind FROM phis.server_secret_audit WHERE instance_id = $1`, [info.id]);
    expect(audit).toEqual([{ action: 1, actor_user_id: null, version: 1, kind: relay.key }]);
    const { rows: events } = await pool.query<{ addon_id: string; payload: Record<string, unknown> }>(
      `SELECT addon_id, payload FROM phis.addon_event_outbox WHERE site_id = $1 AND subject_kind = 'secret-instance' AND payload->>'id' = $2`,
      [site.id, info.id],
    );
    expect(events).toEqual([{ addon_id: OWNER, payload: { id: info.id, secretKind: relay.key, action: "created", version: 1 } }]);
    expect(JSON.stringify(events)).not.toContain(CANARY);

    const read = await capabilityOf(OWNER).readInstance({ kind: relay.key, id: info.id });
    expect(read).toEqual({ state: "active", version: 1, fields: { username: "relay-user", password: CANARY, clientCert: "-----BEGIN-----\nx" } });
    const { rows: touched } = await pool.query(`SELECT last_read_at IS NOT NULL AS read FROM phis.server_secret_instances WHERE id = $1`, [info.id]);
    expect(touched[0]).toEqual({ read: true });
  });

  it("answers missing for another Add-on, another Site, another kind and an ungranted consumer -- and an id that is no UUID", async () => {
    const { value: info } = await create(operator());
    const missing = { state: "missing" };
    expect(await capabilityOf(STRANGER).readInstance({ kind: relay.key, id: info.id })).toEqual(missing);
    expect(await capabilityOf(OWNER, otherSite).readInstance({ kind: relay.key, id: info.id })).toEqual(missing);
    expect(await capabilityOf(OWNER).readInstance({ kind: vault.key, id: info.id })).toEqual(missing);
    expect(await capabilityOf(CONSUMER).readInstance({ kind: relay.key, id: info.id })).toEqual(missing);
    expect(await capabilityOf(OWNER).readInstance({ kind: relay.key, id: randomBytes(16).toString("hex") })).toEqual(missing);
    expect(await capabilityOf(OWNER).readInstance({ kind: relay.key, id: "' OR 1=1 --" })).toEqual(missing);
    expect(await refusal(capabilityOf(STRANGER).bindInstance({ kind: relay.key, id: info.id }, "x"))).toBe("not_found");
    expect((await capabilityOf(STRANGER).listInstances()).map((entry) => entry.id)).not.toContain(info.id);
  });

  it("lets a granted consumer read exactly the granted instance until the grant is revoked", async () => {
    const { value: info } = await create(operator());
    const { value: notGranted } = await create(operator());
    expect(await refusal(grantPhisSecretInstanceWithDb(pool, scopeFor(manager), info.id, CONSUMER))).toBe("forbidden");
    expect(await refusal(grantPhisSecretInstanceWithDb(pool, scopeFor(admin), info.id, STRANGER))).toBe("invalid");
    expect(await refusal(grantPhisSecretInstanceWithDb(pool, scopeFor(admin), info.id, OWNER))).toBe("invalid");
    const granted = await grantPhisSecretInstanceWithDb(pool, scopeFor(admin), info.id, CONSUMER);
    expect(granted.value).toMatchObject({ instanceId: info.id, granteeAddonId: CONSUMER });
    expect((await grantPhisSecretInstanceWithDb(pool, scopeFor(admin), info.id, CONSUMER)).announced).toBe(false);

    const consumer = capabilityOf(CONSUMER);
    expect(await consumer.readInstance({ kind: relay.key, id: info.id })).toMatchObject({ state: "active", fields: { password: CANARY } });
    expect(await consumer.readInstance({ kind: relay.key, id: notGranted.id })).toEqual({ state: "missing" });
    const listed = await consumer.listInstances({ kind: relay.key });
    expect(listed.map((entry) => entry.id)).toEqual([info.id]);
    expect(listed[0]!.grantedTo).toEqual([]);
    expect((await capabilityOf(OWNER).listInstances()).find((entry) => entry.id === info.id)!.grantedTo).toEqual([CONSUMER]);

    // A kind that is not Shareable is never granted.
    const { value: token } = await create(operator(), { token: CANARY }, vault.key);
    expect(await refusal(grantPhisSecretInstanceWithDb(pool, scopeFor(admin), token.id, CONSUMER))).toBe("forbidden");

    expect((await revokePhisSecretInstanceGrantWithDb(pool, scopeFor(admin), info.id, CONSUMER)).value).toEqual({ revoked: true });
    expect((await revokePhisSecretInstanceGrantWithDb(pool, scopeFor(admin), info.id, CONSUMER)).value).toEqual({ revoked: false });
    expect(await consumer.readInstance({ kind: relay.key, id: info.id })).toEqual({ state: "missing" });
    const { rows } = await pool.query<{ action: number; grantee_addon_id: string | null }>(
      `SELECT action, grantee_addon_id FROM phis.server_secret_audit WHERE instance_id = $1 ORDER BY id`, [info.id]);
    expect(rows).toEqual([{ action: 1, grantee_addon_id: null }, { action: 5, grantee_addon_id: CONSUMER }, { action: 6, grantee_addon_id: CONSUMER }]);
  });

  it("holds the authority matrix: Admin everything, a Manager its ManagerMayManage kinds short of delete and grant, nobody else anything", async () => {
    // Manager: create, replace, withdraw a ManagerMayManage kind; never an Admin-only kind.
    const { value: managed } = await create(scopeFor(manager));
    expect(managed.version).toBe(1);
    expect(await refusal(create(scopeFor(manager), { token: "t" }, vault.key))).toBe("forbidden");
    expect((await replacePhisSecretInstanceWithDb(pool, scopeFor(manager), keyring, managed.id, { fields: { username: "u2", password: "p2" } })).value.version).toBe(2);
    expect(await refusal(deletePhisSecretInstanceWithDb(pool, scopeFor(manager), managed.id))).toBe("forbidden");
    expect(await refusal(grantPhisSecretInstanceWithDb(pool, scopeFor(manager), managed.id, CONSUMER))).toBe("forbidden");
    expect((await withdrawPhisSecretInstanceWithDb(pool, scopeFor(manager), managed.id)).value.state).toBe("withdrawn");

    // An Admin-only instance is invisible to the Manager: not_found, and absent from the list.
    const { value: adminOnly } = await create(scopeFor(admin), { token: "t" }, vault.key);
    expect(await refusal(withdrawPhisSecretInstanceWithDb(pool, scopeFor(manager), adminOnly.id))).toBe("not_found");
    expect((await listPhisSecretInstancesWithDb(pool, scopeFor(manager))).every((entry) => entry.kind === relay.key)).toBe(true);
    expect((await listPhisSecretInstancesWithDb(pool, scopeFor(admin))).some((entry) => entry.id === adminOnly.id)).toBe(true);
    // An Add-on switched off for the Site takes its instances out of the Manager's list, not the Admin's.
    await pool.query("UPDATE phis.site_server_addons SET flags = flags & ~1 WHERE site_id = $1 AND addon_id = $2", [site.id, OWNER]);
    expect(await listPhisSecretInstancesWithDb(pool, scopeFor(manager))).toEqual([]);
    expect((await listPhisSecretInstancesWithDb(pool, scopeFor(admin))).some((entry) => entry.id === managed.id)).toBe(true);
    await pool.query("UPDATE phis.site_server_addons SET flags = flags | 1 WHERE site_id = $1 AND addon_id = $2", [site.id, OWNER]);
    expect((await listPhisSecretKindViewsWithDb(pool, scopeFor(manager))).map((view) => `${view.addonId} ${view.kind.key} ${view.flags}`))
      .toEqual([`${OWNER} ${relay.key} 1`]);
    expect((await listPhisSecretKindViewsWithDb(pool, scopeFor(admin), { addonId: OWNER })).map((view) => [view.kind.key, view.flags, view.consumers]))
      .toEqual([[relay.key, 3, [CONSUMER]], [vault.key, 1, [CONSUMER]]]);

    // An Editor of the ladder and a Maintainer: nothing at all.
    expect(await refusal(create(scopeFor(editor)))).toBe("forbidden");
    expect(await listPhisSecretInstancesWithDb(pool, scopeFor(editor))).toEqual([]);
    expect(await listPhisSecretKindViewsWithDb(pool, scopeFor(editor))).toEqual([]);
    expect(await refusal(withdrawPhisSecretInstanceWithDb(pool, scopeFor(editor), adminOnly.id))).toBe("not_found");

    // The Admin deletes; the audit names who acted.
    expect((await deletePhisSecretInstanceWithDb(pool, scopeFor(admin), adminOnly.id)).value).toEqual({ deleted: true, id: adminOnly.id });
    const { rows } = await pool.query<{ action: number; actor_user_id: number | null }>(
      `SELECT action, actor_user_id FROM phis.server_secret_audit WHERE instance_id = $1 ORDER BY id`, [adminOnly.id]);
    expect(rows.map((row) => row.action)).toEqual([1, 4]);
    expect(rows.every((row) => row.actor_user_id === (admin as { userId: number }).userId)).toBe(true);
  });

  it("replaces the whole set: a cleared optional field is gone, the version rises, a withdrawn instance is not replaced", async () => {
    const owner = capabilityOf(OWNER);
    const { value: info } = await create(operator(), { username: "a", password: "p1", clientCert: "c1" });
    await replacePhisSecretInstanceWithDb(pool, operator(), keyring, info.id, { label: "Renamed", fields: { username: "b", password: "p2", clientCert: "" } });
    expect(await owner.readInstance({ kind: relay.key, id: info.id })).toEqual({ state: "active", version: 2, fields: { username: "b", password: "p2" } });
    expect((await listPhisSecretInstancesWithDb(pool, operator())).find((entry) => entry.id === info.id)).toMatchObject({ label: "Renamed", version: 2 });
    expect(await refusal(replacePhisSecretInstanceWithDb(pool, operator(), keyring, info.id, { fields: { username: "b" } }))).toBe("invalid");
    expect(await refusal(replacePhisSecretInstanceWithDb(pool, operator(), keyring, info.id, { fields: { username: "b", password: "p" }, extra: 1 }))).toBe("invalid");

    await withdrawPhisSecretInstanceWithDb(pool, operator(), info.id);
    expect(await owner.readInstance({ kind: relay.key, id: info.id })).toEqual({ state: "withdrawn", version: 2 });
    const { rows } = await pool.query(`SELECT 1 FROM phis.server_secrets WHERE reference LIKE $1`, [`%:i.${info.id.replaceAll("-", "")}.%`]);
    expect(rows).toEqual([]);
    expect(await refusal(replacePhisSecretInstanceWithDb(pool, operator(), keyring, info.id, { fields: { username: "c", password: "p3" } }))).toBe("conflict");
    expect((await withdrawPhisSecretInstanceWithDb(pool, operator(), info.id)).announced).toBe(false);
  });

  it("refuses a value moved from one instance's row to another's: unreadable, never missing", async () => {
    const owner = capabilityOf(OWNER);
    const { value: first } = await create(operator(), { username: "a", password: "first-secret" });
    const { value: second } = await create(operator(), { username: "b", password: "second-secret" });
    const reference = (id: string) => `site:${site.key}:addon:${OWNER}:i.${id.replaceAll("-", "")}.password`;
    await pool.query(
      `UPDATE phis.server_secrets t SET ciphertext = f.ciphertext, iv = f.iv, auth_tag = f.auth_tag
         FROM phis.server_secrets f WHERE f.reference = $1 AND t.reference = $2`,
      [reference(first.id), reference(second.id)],
    );
    expect(await owner.readInstance({ kind: relay.key, id: first.id })).toMatchObject({ state: "active", fields: { password: "first-secret" } });
    const error = await owner.readInstance({ kind: relay.key, id: second.id }).catch((thrown: unknown) => thrown);
    expect(isPhisSecretInstanceError(error) && error.code).toBe("unreadable");
    expect((error as Error).message).not.toContain("secret-");
  });

  it("deletes an unbound instance only, keeps the audit, and a bound one after it was released", async () => {
    const owner = capabilityOf(OWNER);
    const { value: info } = await create(operator());
    await owner.bindInstance({ kind: relay.key, id: info.id }, "Profile main");
    expect((await listPhisSecretInstancesWithDb(pool, operator())).find((entry) => entry.id === info.id)!.boundLabel).toBe("Profile main");
    expect(await refusal(deletePhisSecretInstanceWithDb(pool, operator(), info.id))).toBe("conflict");
    await owner.releaseInstance({ kind: relay.key, id: info.id });
    expect((await deletePhisSecretInstanceWithDb(pool, operator(), info.id)).value.deleted).toBe(true);
    expect(await owner.readInstance({ kind: relay.key, id: info.id })).toEqual({ state: "missing" });
    const { rows } = await pool.query(`SELECT action FROM phis.server_secret_audit WHERE instance_id = $1 ORDER BY id`, [info.id]);
    expect(rows).toEqual([{ action: 1 }, { action: 4 }]);
    expect(await refusal(deletePhisSecretInstanceWithDb(pool, operator(), info.id))).toBe("not_found");
  });

  it("purges what nobody bound or read for seven days, audited, and leaves what was bound or read", async () => {
    const owner = capabilityOf(OWNER);
    const { value: abandoned } = await create(operator());
    const { value: bound } = await create(operator());
    const { value: read } = await create(operator());
    const { value: fresh } = await create(operator());
    await owner.bindInstance({ kind: relay.key, id: bound.id }, "Profile");
    await owner.releaseInstance({ kind: relay.key, id: bound.id });
    await owner.readInstance({ kind: relay.key, id: read.id });
    await pool.query(
      `UPDATE phis.server_secret_instances SET created_at = NOW() - INTERVAL '8 days' WHERE id = ANY($1::uuid[])`,
      [[abandoned.id, bound.id, read.id]],
    );
    const dry = await purgeUnusedPhisSecretInstancesWithDb(pool, { dryRun: true, listeners: [OWNER] });
    expect(dry.cleared).toBe(0);
    const result = await purgeUnusedPhisSecretInstancesWithDb(pool, { listeners: [OWNER] });
    expect(result.cleared).toBeGreaterThanOrEqual(1);
    expect(result.siteIds).toContain(site.id);
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM phis.server_secret_instances WHERE id = ANY($1::uuid[])`, [[abandoned.id, bound.id, read.id, fresh.id]]);
    expect(rows.map((row) => row.id).sort()).toEqual([bound.id, read.id, fresh.id].sort());
    const { rows: audit } = await pool.query(`SELECT action, actor_user_id FROM phis.server_secret_audit WHERE instance_id = $1 ORDER BY id`, [abandoned.id]);
    expect(audit).toEqual([{ action: 1, actor_user_id: null }, { action: 7, actor_user_id: null }]);
    const { rows: gone } = await pool.query(`SELECT 1 FROM phis.server_secrets WHERE reference LIKE $1`, [`%:i.${abandoned.id.replaceAll("-", "")}.%`]);
    expect(gone).toEqual([]);
  });

  it("refuses a write while the current key is still version 1", async () => {
    const legacy: PhiSecretKeyring = { current: { keyHex: randomBytes(32).toString("hex"), version: 1 }, previous: [] };
    await expect(createPhisSecretInstanceWithDb(pool, operator(), legacy, { addonId: OWNER, kind: relay.key, label: "x", fields: { username: "u", password: "p" } }))
      .rejects.toThrow(/rotate-key/u);
  });
});

describe("the key rotation", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("secret-rotation");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  /** A row as an installation before release 0.14 sealed it: version 1, no AAD. */
  async function writeLegacy(pool: Awaited<ReturnType<typeof requirePhiTestDatabase>>, reference: string, value: string, keyHex: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyHex, "hex"), iv);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    await pool.query(
      `INSERT INTO phis.server_secrets (reference, site_id, key_version, ciphertext, iv, auth_tag) VALUES ($1, $2, 1, $3, $4, $5)`,
      [reference, site.id, ciphertext, iv, cipher.getAuthTag()],
    );
  }

  it("moves version 1 rows (no AAD) and version 2 rows to the current key, Site identity keys too, and leaves the unreadable", async () => {
    const pool = await requirePhiTestDatabase();
    const v1 = { keyHex: randomBytes(32).toString("hex"), version: 1 };
    const v2 = { keyHex: randomBytes(32).toString("hex"), version: 2 };
    const v3 = { keyHex: randomBytes(32).toString("hex"), version: 3 };
    const legacyRef = `site:${site.key}:core:legacy-one`;
    const boundRef = `site:${site.key}:core:bound-two`;
    const brokenRef = `site:${site.key}:core:broken`;
    await writeLegacy(pool, legacyRef, "from-0.13", v1.keyHex);
    await writePhisSecretWithDb(pool, { reference: boundRef, value: "from-0.14", key: v2, siteId: site.id });
    await writeLegacy(pool, brokenRef, "lost", randomBytes(32).toString("hex"));
    const identity = await ensurePhisSiteIdentityWithDb(pool, site.id, () => ({ current: v2, previous: [] }));

    // After rotate-key: v3 current, v1 and v2 previous. Everything still reads.
    const rotated: PhiSecretKeyring = { current: v3, previous: [v1, v2] };
    expect(await readPhisSecretWithDb(pool, legacyRef, rotated)).toBe("from-0.13");
    expect(await readPhisSecretWithDb(pool, boundRef, rotated)).toBe("from-0.14");
    expect(await countPhisSecretsBelowKeyVersionWithDb(pool, 3, { siteIds: [site.id] })).toEqual([
      { place: "server_secrets", keyVersion: 1, count: 2 },
      { place: "server_secrets", keyVersion: 2, count: 1 },
      { place: "site_identity_keys", keyVersion: 2, count: 1 },
    ]);

    const result = await reencryptPhisSecretsWithDb(pool, rotated, { batchSize: 1, siteIds: [site.id] });
    expect(result).toEqual({ secrets: 2, identityKeys: 1, unreadable: [brokenRef] });
    expect(await countPhisSecretsBelowKeyVersionWithDb(pool, 3, { siteIds: [site.id] })).toEqual([
      { place: "server_secrets", keyVersion: 1, count: 1 },
    ]);
    // Twice is once: nothing more moves.
    expect(await reencryptPhisSecretsWithDb(pool, rotated, { siteIds: [site.id] })).toEqual({ secrets: 0, identityKeys: 0, unreadable: [brokenRef] });

    // The previous keys dropped: the moved rows read with the current key alone, bound to their place.
    const current: PhiSecretKeyring = { current: v3, previous: [] };
    expect(await readPhisSecretWithDb(pool, legacyRef, current)).toBe("from-0.13");
    expect(await readPhisSecretWithDb(pool, boundRef, current)).toBe("from-0.14");
    const signed = await signWithPhisSiteIdentityWithDb(pool, { siteId: site.id, addonId: "@pgtest/identity", purpose: "licence.activate", payload: "x" }, () => current);
    expect(signed.kid).toBe(identity.kid);
    await pool.query(
      `UPDATE phis.server_secrets t SET ciphertext = f.ciphertext, iv = f.iv, auth_tag = f.auth_tag
         FROM phis.server_secrets f WHERE f.reference = $1 AND t.reference = $2`,
      [legacyRef, boundRef],
    );
    await expect(readPhisSecretWithDb(pool, boundRef, current)).rejects.toThrow();
  });
});
