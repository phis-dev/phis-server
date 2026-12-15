import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import {
  PHIS_ADDON_EVENTS,
  PHIS_SECRET_INSTANCE_UNUSED_PURGE_DAYS,
  PhisSecretKindViewFlag,
  phisSecretInstanceFieldName,
  type PhisSecretInstanceChangeAction,
  type PhisSecretInstanceGrantV1,
  type PhisSecretInstanceInfo,
  type PhisSecretKindViewV1,
} from "@phis/contracts/addon";

import { PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import type { PhiSecretKeyring } from "../lib/secrets/crypto.ts";
import {
  PhisSecretAuditAction,
  PhisSecretInstanceFlag,
  findPhisSecretKind,
  isPhisSecretSiteAdmin,
  mayGrantPhisSecretKind,
  mayManagePhisSecretKind,
  phisSecretInstanceError,
  readPhisSecretInstanceId,
  readPhisSecretInstanceLabel,
  readPhisSecretInstanceValues,
  type PhisSecretInstanceActor,
  type PhisSecretInstanceManifest,
} from "../lib/secrets/instances.ts";
import { buildPhiSecretReference } from "../lib/secrets/reference.ts";
import { writePhisSecretWithDb } from "./server-secrets-store.mts";

/**
 * Secret instances in `phis.server_secret_instances`, their grants and their audit trail (DB.md).
 *
 * The values are ordinary server secrets: one `phis.server_secrets` row per set secret field, named
 * `i.<uuid32>.<field>` under the owner Add-on and the Site (`phisSecretInstanceFieldName`), sealed with the
 * row's reference as additional authenticated data. An instance and its rows are written in one
 * transaction, and every write leaves an audit row and owes `secret-instance.changed` to its listeners.
 *
 * Authority is decided here, not in a route (`isPhisSecretSiteAdmin`, `mayManagePhisSecretKind`,
 * `mayGrantPhisSecretKind`), so the admin routes and `phis secret instance` cannot disagree. An instance
 * outside what the actor may see answers `not_found`, one inside it that the actor may not change
 * `forbidden`.
 *
 * Plain `pg`, no `server-only`: the CLI writes through the same functions with its own pool.
 */

type Db = Pick<PoolClient, "query">;
type Connectable = Pick<Pool, "connect" | "query">;

/** Who acts on which Site, and what the installation knows. */
export type PhisSecretInstanceScope = {
  site: { id: number; key: string };
  actor: PhisSecretInstanceActor;
  /** The manifests of the installed Add-ons, by id; which of them run on the Site is read per call. */
  manifests: ReadonlyMap<string, PhisSecretInstanceManifest>;
  /** The Add-ons `secret-instance.changed` is written for (`listPhisSecretInstanceListenersOf`). */
  listeners: readonly string[];
};

/** What a write answers: the instance, and whether an event row was written (its delivery is the caller's, after commit). */
export type PhisSecretInstanceWriteResult<T> = { value: T; announced: boolean };

type InstanceRow = {
  id: string;
  site_id: number;
  addon_id: string;
  kind: string;
  label: string;
  public_fields: Record<string, string>;
  version: number;
  flags: number;
  bound_label: string | null;
  bound_at: Date | string | null;
  created_at: Date | string;
  rotated_at: Date | string | null;
  withdrawn_at: Date | string | null;
  last_read_at: Date | string | null;
  granted_to: string[];
};

const INSTANCE_COLUMNS = `i.id, i.site_id, i.addon_id, i.kind, i.label, i.public_fields, i.version, i.flags,
  i.bound_label, i.bound_at, i.created_at, i.rotated_at, i.withdrawn_at, i.last_read_at,
  ARRAY(SELECT g.grantee_addon_id::text FROM phis.server_secret_instance_grants g
         WHERE g.instance_id = i.id ORDER BY g.grantee_addon_id) AS granted_to`;

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isWithdrawn(row: Pick<InstanceRow, "flags">) {
  return (row.flags & PhisSecretInstanceFlag.Withdrawn) !== 0;
}

/** An instance as `PhisSecretInstanceInfo` states it; `grantedTo` only where the reader may see grants. */
export function presentPhisSecretInstance(row: InstanceRow, options: { showGrants: boolean }): PhisSecretInstanceInfo {
  const withdrawn = isWithdrawn(row);
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    ownerAddonId: row.addon_id,
    version: row.version,
    state: withdrawn ? "withdrawn" : "active",
    publicFields: withdrawn ? {} : { ...row.public_fields },
    createdAt: iso(row.created_at)!,
    rotatedAt: iso(row.rotated_at),
    withdrawnAt: iso(row.withdrawn_at),
    lastReadAt: iso(row.last_read_at),
    boundLabel: row.bound_label,
    grantedTo: options.showGrants ? [...row.granted_to] : [],
  };
}

/** The prefix every field row of one instance's reference starts with. */
export function phisSecretInstanceReferencePrefix(siteKey: string, addonId: string, instanceId: string) {
  const probe = buildPhiSecretReference({
    owner: { kind: "addon", addonId },
    siteKey,
    name: phisSecretInstanceFieldName(instanceId, "x"),
  });
  return probe.slice(0, -1);
}

/** The reference of one field row of an instance. */
export function phisSecretInstanceFieldReference(siteKey: string, addonId: string, instanceId: string, field: string) {
  return buildPhiSecretReference({
    owner: { kind: "addon", addonId },
    siteKey,
    name: phisSecretInstanceFieldName(instanceId, field),
  });
}

async function enabledAddonIds(db: Db, siteId: number): Promise<Set<string>> {
  const { rows } = await db.query<{ addon_id: string }>(
    `SELECT addon_id FROM phis.site_server_addons
      WHERE site_id = $1 AND (flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0`,
    [siteId],
  );
  return new Set(rows.map((row) => row.addon_id));
}

async function writeAudit(db: Db, input: {
  siteId: number;
  instanceId: string;
  addonId: string;
  kind: string;
  action: number;
  actor: PhisSecretInstanceActor | null;
  version: number;
  granteeAddonId?: string | null;
}) {
  await db.query(
    `INSERT INTO phis.server_secret_audit (site_id, instance_id, addon_id, kind, action, actor_user_id, version, grantee_addon_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      input.siteId, input.instanceId, input.addonId, input.kind, input.action,
      input.actor?.kind === "user" ? input.actor.userId : null, input.version, input.granteeAddonId ?? null,
    ],
  );
}

/**
 * Owes `secret-instance.changed` to the recipients that listen and are enabled and configured on the Site.
 * Facts only (`PhisSecretInstanceChangedEventFacts`), never a value. In the caller's transaction.
 */
export async function enqueuePhisSecretInstanceEvent(db: Db, input: {
  siteId: number;
  recipients: readonly string[];
  instanceId: string;
  kind: string;
  action: PhisSecretInstanceChangeAction;
  version: number;
}): Promise<boolean> {
  if (input.recipients.length === 0) return false;
  const { rowCount } = await db.query(
    `INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload)
     SELECT installed.site_id, installed.addon_id, $3::varchar, 'secret-instance',
            jsonb_build_object('id', $4::text, 'secretKind', $5::text, 'action', $6::text, 'version', $7::int)
       FROM phis.site_server_addons installed
      WHERE installed.site_id = $1
        AND installed.addon_id = ANY($2::text[])
        AND (installed.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0
        AND installed.configuration_status = 'ready'
      ORDER BY installed.addon_id`,
    [input.siteId, [...new Set(input.recipients)], PHIS_ADDON_EVENTS.secretInstanceChanged, input.instanceId, input.kind, input.action, input.version],
  );
  return (rowCount ?? 0) > 0;
}

function recipientsOf(scope: Pick<PhisSecretInstanceScope, "listeners">, ...addonIds: string[]) {
  return addonIds.filter((addonId) => scope.listeners.includes(addonId));
}

async function lockInstance(db: Db, siteId: number, id: string): Promise<InstanceRow | null> {
  const { rows } = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM phis.server_secret_instances i
      WHERE i.id = $1 AND i.site_id = $2
      FOR UPDATE OF i`,
    [id, siteId],
  );
  return rows[0] ?? null;
}

async function readInstance(db: Db, siteId: number, id: string): Promise<InstanceRow> {
  const { rows } = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM phis.server_secret_instances i WHERE i.id = $1 AND i.site_id = $2`,
    [id, siteId],
  );
  return rows[0]!;
}

/**
 * An instance the actor may see, locked for the rest of the transaction, with its kind as the owner's
 * manifest declares it today (null where the Add-on or the kind is gone). An id that is no UUID, unknown,
 * of another Site, or of a kind the actor may not manage answers `not_found`.
 */
async function lockVisible(db: Db, scope: PhisSecretInstanceScope, rawId: unknown) {
  const id = readPhisSecretInstanceId(rawId);
  const row = id ? await lockInstance(db, scope.site.id, id) : null;
  if (!row) {
    throw phisSecretInstanceError("not_found", "No secret instance of this id on this Site.");
  }
  const kind = findPhisSecretKind(scope.manifests.get(row.addon_id), row.kind);
  if (!isPhisSecretSiteAdmin(scope.actor) && !(kind && mayManagePhisSecretKind(scope.actor, row.addon_id, kind))) {
    throw phisSecretInstanceError("not_found", "No secret instance of this id on this Site.");
  }
  return { row, kind };
}

async function deleteFieldRows(db: Db, siteKey: string, row: Pick<InstanceRow, "site_id" | "addon_id" | "id">) {
  await db.query(
    `DELETE FROM phis.server_secrets
      WHERE site_id = $1 AND addon_id = $2 AND starts_with(reference, $3)`,
    [row.site_id, row.addon_id, phisSecretInstanceReferencePrefix(siteKey, row.addon_id, row.id)],
  );
}

async function writeFieldRows(
  db: Db,
  input: { siteId: number; siteKey: string; addonId: string; instanceId: string; keyring: PhiSecretKeyring; fields: { name: string; value: string }[] },
) {
  for (const field of input.fields) {
    await writePhisSecretWithDb(db, {
      reference: phisSecretInstanceFieldReference(input.siteKey, input.addonId, input.instanceId, field.name),
      value: field.value,
      key: input.keyring.current,
      siteId: input.siteId,
    });
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* Reading, for the Credentials page and the CLI                                                   */
/* ---------------------------------------------------------------------------------------------- */

/**
 * The kinds the actor may see on this Site (`GET /api/site/admin/secrets/kinds`): every kind of every
 * Add-on enabled here for the Site Admin, the `ManagerMayManage` kinds of an Add-on whose ladder the actor
 * manages for a Manager, none for anybody else.
 */
export async function listPhisSecretKindViewsWithDb(
  db: Db,
  scope: PhisSecretInstanceScope,
  query: { addonId?: string | null } = {},
): Promise<PhisSecretKindViewV1[]> {
  const enabled = await enabledAddonIds(db, scope.site.id);
  const views: PhisSecretKindViewV1[] = [];
  const addonIds = [...scope.manifests.keys()].filter((addonId) => enabled.has(addonId)).sort();
  for (const addonId of addonIds) {
    if (query.addonId && query.addonId !== addonId) continue;
    const manifest = scope.manifests.get(addonId)!;
    for (const kind of manifest.secretKinds ?? []) {
      if (!mayManagePhisSecretKind(scope.actor, addonId, kind)) continue;
      const consumers = addonIds.filter((other) => other !== addonId
        && (scope.manifests.get(other)!.secretUses ?? []).some((use) => use.from === addonId && use.kind === kind.key));
      views.push({
        addonId,
        addonName: manifest.name,
        kind,
        flags: PhisSecretKindViewFlag.MayManage | (mayGrantPhisSecretKind(scope.actor, kind) ? PhisSecretKindViewFlag.MayGrant : 0),
        consumers,
      });
    }
  }
  return views;
}

/**
 * The instances the actor may see on this Site (`GET /api/site/admin/secrets/instances`): all of them for
 * the Site Admin -- those of Add-ons no longer enabled too, so they can be withdrawn and deleted -- and
 * for a Manager those of the kinds they may manage of the Add-ons enabled here, as the kinds list answers
 * them. Newest first. Never a value.
 */
export async function listPhisSecretInstancesWithDb(
  db: Db,
  scope: PhisSecretInstanceScope,
  query: { addonId?: string | null; kind?: string | null } = {},
): Promise<PhisSecretInstanceInfo[]> {
  let pairs: { addonId: string; kind: string }[] | null = null;
  if (!isPhisSecretSiteAdmin(scope.actor)) {
    pairs = [];
    const enabled = await enabledAddonIds(db, scope.site.id);
    for (const [addonId, manifest] of scope.manifests) {
      if (!enabled.has(addonId)) continue;
      for (const kind of manifest.secretKinds ?? []) {
        if (mayManagePhisSecretKind(scope.actor, addonId, kind)) pairs.push({ addonId, kind: kind.key });
      }
    }
    if (pairs.length === 0) return [];
  }
  const { rows } = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS}
       FROM phis.server_secret_instances i
      WHERE i.site_id = $1
        AND ($2::text IS NULL OR i.addon_id = $2)
        AND ($3::text IS NULL OR i.kind = $3)
        AND ($4::text[] IS NULL OR (i.addon_id, i.kind) IN (SELECT * FROM unnest($4::text[], $5::text[])))
      ORDER BY i.created_at DESC, i.id`,
    [
      scope.site.id, query.addonId ?? null, query.kind ?? null,
      pairs ? pairs.map((pair) => pair.addonId) : null, pairs ? pairs.map((pair) => pair.kind) : null,
    ],
  );
  return rows.map((row) => presentPhisSecretInstance(row, { showGrants: true }));
}

/* ---------------------------------------------------------------------------------------------- */
/* Writing                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

function readRequestRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw phisSecretInstanceError("invalid", "The request must be an object.");
  }
  return value as Record<string, unknown>;
}

/**
 * Creates an instance (`PhisSecretInstanceCreateRequest`): its row, a sealed row per set secret field, the
 * audit row and the event, in one transaction. The Add-on must be enabled on the Site and declare the
 * kind; the actor must be allowed to manage it.
 */
export async function createPhisSecretInstanceWithDb(
  pool: Connectable,
  scope: PhisSecretInstanceScope,
  keyring: PhiSecretKeyring,
  request: unknown,
): Promise<PhisSecretInstanceWriteResult<PhisSecretInstanceInfo>> {
  const body = readRequestRecord(request);
  for (const key of Object.keys(body)) {
    if (!["addonId", "kind", "label", "fields"].includes(key)) {
      throw phisSecretInstanceError("invalid", "The request carries a property a create does not take (addonId, kind, label, fields).");
    }
  }
  const addonId = typeof body.addonId === "string" ? body.addonId : "";
  const kindKey = typeof body.kind === "string" ? body.kind : "";
  const kind = findPhisSecretKind(scope.manifests.get(addonId), kindKey);
  if (!kind) {
    throw phisSecretInstanceError("invalid", "addonId and kind must name a kind an enabled Add-on declares.");
  }
  if (!mayManagePhisSecretKind(scope.actor, addonId, kind)) {
    throw phisSecretInstanceError("forbidden", `Creating an instance of ${kindKey} needs the Site's Admin, or a Manager of the Add-on where the kind allows it.`);
  }
  const label = readPhisSecretInstanceLabel(body.label);
  const values = readPhisSecretInstanceValues(kind, body.fields);
  return withPoolTransaction(pool, async (client) => {
    if (!(await enabledAddonIds(client, scope.site.id)).has(addonId)) {
      throw phisSecretInstanceError("invalid", "addonId and kind must name a kind an enabled Add-on declares.");
    }
    const id = randomUUID();
    await client.query(
      `INSERT INTO phis.server_secret_instances (id, site_id, addon_id, kind, label, public_fields, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [id, scope.site.id, addonId, kindKey, label, JSON.stringify(values.publicFields),
        scope.actor.kind === "user" ? scope.actor.userId : null],
    );
    await writeFieldRows(client, { siteId: scope.site.id, siteKey: scope.site.key, addonId, instanceId: id, keyring, fields: values.secretFields });
    await writeAudit(client, { siteId: scope.site.id, instanceId: id, addonId, kind: kindKey, action: PhisSecretAuditAction.Create, actor: scope.actor, version: 1 });
    const announced = await enqueuePhisSecretInstanceEvent(client, {
      siteId: scope.site.id, recipients: recipientsOf(scope, addonId), instanceId: id, kind: kindKey, action: "created", version: 1,
    });
    return { value: presentPhisSecretInstance(await readInstance(client, scope.site.id, id), { showGrants: true }), announced };
  });
}

/**
 * Replaces the whole set (`PhisSecretInstanceReplaceRequest`): every field again, an optional one left
 * empty is cleared, `version` rises by one -- one transaction, so a reader sees either set, never a mix.
 * A withdrawn instance is not replaced (`conflict`): create a new one.
 */
export async function replacePhisSecretInstanceWithDb(
  pool: Connectable,
  scope: PhisSecretInstanceScope,
  keyring: PhiSecretKeyring,
  rawId: unknown,
  request: unknown,
): Promise<PhisSecretInstanceWriteResult<PhisSecretInstanceInfo>> {
  const body = readRequestRecord(request);
  for (const key of Object.keys(body)) {
    if (!["label", "fields"].includes(key)) {
      throw phisSecretInstanceError("invalid", "The request carries a property a replace does not take (label, fields).");
    }
  }
  const label = body.label === undefined ? null : readPhisSecretInstanceLabel(body.label);
  return withPoolTransaction(pool, async (client) => {
    const { row, kind } = await lockVisible(client, scope, rawId);
    if (!kind) {
      throw phisSecretInstanceError("invalid", `Kind ${row.kind} is no longer declared by ${row.addon_id}; the instance can be withdrawn or deleted, not replaced.`);
    }
    if (!mayManagePhisSecretKind(scope.actor, row.addon_id, kind)) {
      throw phisSecretInstanceError("forbidden", `Replacing an instance of ${row.kind} needs the Site's Admin.`);
    }
    if (isWithdrawn(row)) {
      throw phisSecretInstanceError("conflict", `Instance ${row.id} is withdrawn and is not replaced; create a new one.`);
    }
    const values = readPhisSecretInstanceValues(kind, body.fields);
    const version = row.version + 1;
    await deleteFieldRows(client, scope.site.key, row);
    await writeFieldRows(client, { siteId: scope.site.id, siteKey: scope.site.key, addonId: row.addon_id, instanceId: row.id, keyring, fields: values.secretFields });
    await client.query(
      `UPDATE phis.server_secret_instances
          SET version = $2, public_fields = $3::jsonb, label = COALESCE($4, label), rotated_at = NOW()
        WHERE id = $1`,
      [row.id, version, JSON.stringify(values.publicFields), label],
    );
    await writeAudit(client, { siteId: scope.site.id, instanceId: row.id, addonId: row.addon_id, kind: row.kind, action: PhisSecretAuditAction.Replace, actor: scope.actor, version });
    const announced = await enqueuePhisSecretInstanceEvent(client, {
      siteId: scope.site.id, recipients: recipientsOf(scope, row.addon_id), instanceId: row.id, kind: row.kind, action: "rotated", version,
    });
    return { value: presentPhisSecretInstance(await readInstance(client, scope.site.id, row.id), { showGrants: true }), announced };
  });
}

/**
 * Withdraws an instance: its sealed rows and its public fields are deleted, the row stays with its
 * metadata and its audit trail, and a read answers `withdrawn`. Withdrawing a withdrawn instance changes
 * nothing and writes nothing.
 */
export async function withdrawPhisSecretInstanceWithDb(
  pool: Connectable,
  scope: PhisSecretInstanceScope,
  rawId: unknown,
): Promise<PhisSecretInstanceWriteResult<PhisSecretInstanceInfo>> {
  return withPoolTransaction(pool, async (client) => {
    const { row } = await lockVisible(client, scope, rawId);
    if (isWithdrawn(row)) {
      return { value: presentPhisSecretInstance(row, { showGrants: true }), announced: false };
    }
    await deleteFieldRows(client, scope.site.key, row);
    await client.query(
      `UPDATE phis.server_secret_instances
          SET flags = flags | ${PhisSecretInstanceFlag.Withdrawn}, public_fields = '{}'::jsonb, withdrawn_at = NOW()
        WHERE id = $1`,
      [row.id],
    );
    await writeAudit(client, { siteId: scope.site.id, instanceId: row.id, addonId: row.addon_id, kind: row.kind, action: PhisSecretAuditAction.Withdraw, actor: scope.actor, version: row.version });
    const announced = await enqueuePhisSecretInstanceEvent(client, {
      siteId: scope.site.id, recipients: recipientsOf(scope, row.addon_id), instanceId: row.id, kind: row.kind, action: "withdrawn", version: row.version,
    });
    return { value: presentPhisSecretInstance(await readInstance(client, scope.site.id, row.id), { showGrants: true }), announced };
  });
}

/**
 * Deletes an instance, its sealed rows and its grants. The Site Admin's alone; refused (`conflict`) while
 * an Add-on says it uses the instance (`bindInstance`) -- withdraw it instead, which keeps the row the
 * Add-on refers to. The audit rows stay.
 */
export async function deletePhisSecretInstanceWithDb(
  pool: Connectable,
  scope: PhisSecretInstanceScope,
  rawId: unknown,
): Promise<PhisSecretInstanceWriteResult<{ deleted: true; id: string }>> {
  return withPoolTransaction(pool, async (client) => {
    const { row } = await lockVisible(client, scope, rawId);
    if (!isPhisSecretSiteAdmin(scope.actor)) {
      throw phisSecretInstanceError("forbidden", "Deleting a secret instance needs the Site's Admin.");
    }
    if (row.bound_label !== null) {
      throw phisSecretInstanceError("conflict", `Instance ${row.id} is in use by its Add-on; withdraw it instead, or delete it once the Add-on released it.`);
    }
    await deleteFieldRows(client, scope.site.key, row);
    await client.query(`DELETE FROM phis.server_secret_instances WHERE id = $1`, [row.id]);
    await writeAudit(client, { siteId: scope.site.id, instanceId: row.id, addonId: row.addon_id, kind: row.kind, action: PhisSecretAuditAction.Delete, actor: scope.actor, version: row.version });
    const announced = await enqueuePhisSecretInstanceEvent(client, {
      siteId: scope.site.id, recipients: recipientsOf(scope, row.addon_id), instanceId: row.id, kind: row.kind, action: "deleted", version: row.version,
    });
    return { value: { deleted: true as const, id: row.id }, announced };
  });
}

/**
 * Grants one instance to one other Add-on: the Site Admin's alone, for a `Shareable` kind, to an Add-on
 * enabled on the Site whose manifest declares the use (`secretUses`: this owner, this kind). Granting
 * again changes nothing and writes nothing.
 */
export async function grantPhisSecretInstanceWithDb(
  pool: Connectable,
  scope: PhisSecretInstanceScope,
  rawId: unknown,
  granteeAddonId: string,
): Promise<PhisSecretInstanceWriteResult<PhisSecretInstanceGrantV1>> {
  return withPoolTransaction(pool, async (client) => {
    const { row, kind } = await lockVisible(client, scope, rawId);
    if (!isPhisSecretSiteAdmin(scope.actor)) {
      throw phisSecretInstanceError("forbidden", "Granting a secret instance needs the Site's Admin.");
    }
    if (!kind || !mayGrantPhisSecretKind(scope.actor, kind)) {
      throw phisSecretInstanceError("forbidden", `Kind ${row.kind} of ${row.addon_id} is not Shareable.`);
    }
    if (isWithdrawn(row)) {
      throw phisSecretInstanceError("conflict", `Instance ${row.id} is withdrawn and is not granted.`);
    }
    const grantee = scope.manifests.get(granteeAddonId);
    if (granteeAddonId === row.addon_id || !grantee
      || !(grantee.secretUses ?? []).some((use) => use.from === row.addon_id && use.kind === row.kind)
      || !(await enabledAddonIds(client, scope.site.id)).has(granteeAddonId)) {
      throw phisSecretInstanceError("invalid", `The grantee must be another Add-on enabled on this Site that declares the use of ${row.kind} of ${row.addon_id} (secretUses).`);
    }
    const { rows } = await client.query<{ created_at: Date | string; granted_by: number | null }>(
      `INSERT INTO phis.server_secret_instance_grants (instance_id, grantee_addon_id, granted_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (instance_id, grantee_addon_id) DO NOTHING
       RETURNING created_at, granted_by`,
      [row.id, granteeAddonId, scope.actor.kind === "user" ? scope.actor.userId : null],
    );
    let announced = false;
    let grant = rows[0];
    if (grant) {
      await writeAudit(client, { siteId: scope.site.id, instanceId: row.id, addonId: row.addon_id, kind: row.kind, action: PhisSecretAuditAction.Grant, actor: scope.actor, version: row.version, granteeAddonId });
      announced = await enqueuePhisSecretInstanceEvent(client, {
        siteId: scope.site.id, recipients: recipientsOf(scope, row.addon_id, granteeAddonId), instanceId: row.id, kind: row.kind, action: "granted", version: row.version,
      });
    } else {
      const { rows: existing } = await client.query<{ created_at: Date | string; granted_by: number | null }>(
        `SELECT created_at, granted_by FROM phis.server_secret_instance_grants WHERE instance_id = $1 AND grantee_addon_id = $2`,
        [row.id, granteeAddonId],
      );
      grant = existing[0]!;
    }
    return {
      value: { instanceId: row.id, granteeAddonId, createdAt: iso(grant.created_at)!, grantedBy: grant.granted_by },
      announced,
    };
  });
}

/** Ends a grant: the grantee's next read is `missing`. The Site Admin's alone; answers whether there was one. */
export async function revokePhisSecretInstanceGrantWithDb(
  pool: Connectable,
  scope: PhisSecretInstanceScope,
  rawId: unknown,
  granteeAddonId: string,
): Promise<PhisSecretInstanceWriteResult<{ revoked: boolean }>> {
  return withPoolTransaction(pool, async (client) => {
    const { row } = await lockVisible(client, scope, rawId);
    if (!isPhisSecretSiteAdmin(scope.actor)) {
      throw phisSecretInstanceError("forbidden", "Revoking a grant needs the Site's Admin.");
    }
    const { rowCount } = await client.query(
      `DELETE FROM phis.server_secret_instance_grants WHERE instance_id = $1 AND grantee_addon_id = $2`,
      [row.id, granteeAddonId],
    );
    if ((rowCount ?? 0) === 0) return { value: { revoked: false }, announced: false };
    await writeAudit(client, { siteId: scope.site.id, instanceId: row.id, addonId: row.addon_id, kind: row.kind, action: PhisSecretAuditAction.Revoke, actor: scope.actor, version: row.version, granteeAddonId });
    const announced = await enqueuePhisSecretInstanceEvent(client, {
      siteId: scope.site.id, recipients: recipientsOf(scope, row.addon_id, granteeAddonId), instanceId: row.id, kind: row.kind, action: "revoked", version: row.version,
    });
    return { value: { revoked: true }, announced };
  });
}

/* ---------------------------------------------------------------------------------------------- */
/* The capability's side                                                                           */
/* ---------------------------------------------------------------------------------------------- */

/** Who reads, and which owners' instances of the kind it may be granted (its `secretUses`). */
export type PhisSecretInstanceReader = {
  siteId: number;
  siteKey: string;
  addonId: string;
  kind: string;
  /** The caller declares `kind` in its own `secretKinds`. */
  ownsKind: boolean;
  /** The owners whose `kind` the caller declared in `secretUses`. */
  usedFrom: readonly string[];
};

const READABLE = `i.id = $1 AND i.site_id = $2 AND i.kind = $3 AND (
    (i.addon_id = $4 AND $5::boolean)
    OR (i.addon_id = ANY($6::text[]) AND EXISTS (
      SELECT 1 FROM phis.server_secret_instance_grants g WHERE g.instance_id = i.id AND g.grantee_addon_id = $4)))`;

function readableParameters(reader: PhisSecretInstanceReader, id: string) {
  return [id, reader.siteId, reader.kind, reader.addonId, reader.ownsKind, [...reader.usedFrom]];
}

/** An instance with the sealed rows of its fields, read in one statement so the set is one version. */
export type PhisSecretInstanceSealed = {
  addonId: string;
  version: number;
  withdrawn: boolean;
  publicFields: Record<string, string>;
  rows: { reference: string; keyVersion: number; ciphertext: Buffer; iv: Buffer; authTag: Buffer }[];
};

/**
 * The instance the reader may read, with its sealed field rows, or null -- one answer for unknown,
 * another Site, another kind, another Add-on and not granted. One statement, so the public fields, the
 * version and the sealed rows are of one committed replace.
 */
export async function readPhisSecretInstanceSealedWithDb(db: Db, reader: PhisSecretInstanceReader, rawId: unknown): Promise<PhisSecretInstanceSealed | null> {
  const id = readPhisSecretInstanceId(rawId);
  if (!id) return null;
  const { rows } = await db.query<{
    addon_id: string; version: number; flags: number; public_fields: Record<string, string>;
    reference: string | null; key_version: number | null; ciphertext: Buffer | null; iv: Buffer | null; auth_tag: Buffer | null;
  }>(
    `SELECT i.addon_id, i.version, i.flags, i.public_fields,
            s.reference, s.key_version, s.ciphertext, s.iv, s.auth_tag
       FROM phis.server_secret_instances i
       LEFT JOIN phis.server_secrets s
         ON (i.flags & ${PhisSecretInstanceFlag.Withdrawn}) = 0
        AND s.site_id = i.site_id AND s.addon_id = i.addon_id
        AND starts_with(s.reference, $7 || i.addon_id || ':i.' || replace(i.id::text, '-', '') || '.')
      WHERE ${READABLE}`,
    [...readableParameters(reader, id), `site:${reader.siteKey}:addon:`],
  );
  const first = rows[0];
  if (!first) return null;
  return {
    addonId: first.addon_id,
    version: first.version,
    withdrawn: (first.flags & PhisSecretInstanceFlag.Withdrawn) !== 0,
    publicFields: { ...first.public_fields },
    rows: rows.filter((row) => row.reference !== null).map((row) => ({
      reference: row.reference!, keyVersion: row.key_version!, ciphertext: row.ciphertext!, iv: row.iv!, authTag: row.auth_tag!,
    })),
  };
}

/** Notes a decrypting read, at most once a minute: what "last used" shows, and what keeps the purge away. */
export async function touchPhisSecretInstanceReadWithDb(db: Db, siteId: number, id: string) {
  await db.query(
    `UPDATE phis.server_secret_instances SET last_read_at = NOW()
      WHERE id = $1 AND site_id = $2 AND (last_read_at IS NULL OR last_read_at < NOW() - INTERVAL '1 minute')`,
    [id, siteId],
  );
}

/**
 * Records what uses the instance, or (null) that nothing does any more. `bound_at` keeps the moment it was
 * last bound, so an instance that was ever in use is never purged as an abandoned form. Answers whether
 * the reader may read the instance at all.
 */
export async function setPhisSecretInstanceBindingWithDb(
  db: Db,
  reader: PhisSecretInstanceReader,
  rawId: unknown,
  boundLabel: string | null,
): Promise<boolean> {
  const id = readPhisSecretInstanceId(rawId);
  if (!id) return false;
  const { rowCount } = await db.query(
    `UPDATE phis.server_secret_instances i
        SET bound_label = $7::text, bound_at = CASE WHEN $7::text IS NULL THEN i.bound_at ELSE NOW() END
      WHERE ${READABLE}`,
    [...readableParameters(reader, id), boundLabel],
  );
  return (rowCount ?? 0) > 0;
}

/** Metadata of the instances an Add-on may read: its own of the kinds it declares, and those granted to it. */
export async function listPhisSecretInstancesForAddonWithDb(
  db: Db,
  input: {
    siteId: number;
    addonId: string;
    ownKinds: readonly string[];
    /** Its `secretUses`. */
    uses: readonly { from: string; kind: string }[];
    kind?: string | null;
  },
): Promise<PhisSecretInstanceInfo[]> {
  const { rows } = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS}
       FROM phis.server_secret_instances i
      WHERE i.site_id = $1
        AND ($5::text IS NULL OR i.kind = $5)
        AND ((i.addon_id = $2 AND i.kind = ANY($3::text[]))
          OR ((i.addon_id, i.kind) IN (SELECT * FROM unnest($4::text[], $6::text[]))
              AND EXISTS (SELECT 1 FROM phis.server_secret_instance_grants g
                           WHERE g.instance_id = i.id AND g.grantee_addon_id = $2)))
      ORDER BY i.created_at DESC, i.id`,
    [input.siteId, input.addonId, [...input.ownKinds], input.uses.map((use) => use.from), input.kind ?? null, input.uses.map((use) => use.kind)],
  );
  return rows.map((row) => presentPhisSecretInstance(row, { showGrants: row.addon_id === input.addonId }));
}

/* ---------------------------------------------------------------------------------------------- */
/* The purge of abandoned instances                                                                */
/* ---------------------------------------------------------------------------------------------- */

const PURGE_BATCH = 100;
const PURGE_MAX_BATCHES = 20;

/**
 * Deletes the instances nobody bound and nothing read within `PHIS_SECRET_INSTANCE_UNUSED_PURGE_DAYS` of
 * their creation -- a credential form that was abandoned -- with their sealed rows, an audit row each
 * (`Purge`, no actor) and `secret-instance.changed` (`deleted`) to the owner where it listens. Bounded per
 * run, oldest first, rows locked `SKIP LOCKED`, so two instances of Core never purge one twice. The
 * Core job `secret-instances.purge` and `phis maintain --task secret-instances` both call this.
 */
export async function purgeUnusedPhisSecretInstancesWithDb(
  pool: Connectable,
  options: { dryRun?: boolean; signal?: AbortSignal; listeners: readonly string[] },
): Promise<{ cleared: number; detail: string; siteIds: number[] }> {
  const due = `i.bound_at IS NULL AND i.last_read_at IS NULL
    AND i.created_at < NOW() - make_interval(days => ${PHIS_SECRET_INSTANCE_UNUSED_PURGE_DAYS})`;
  if (options.dryRun) {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM phis.server_secret_instances i WHERE ${due}`,
    );
    const count = Number(rows[0]?.count ?? "0");
    return { cleared: 0, detail: `Would purge ${count} secret instance${count === 1 ? "" : "s"} nobody bound or read in ${PHIS_SECRET_INSTANCE_UNUSED_PURGE_DAYS} days.`, siteIds: [] };
  }
  let cleared = 0;
  let more = false;
  const siteIds = new Set<number>();
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
    if (options.signal?.aborted) break;
    // Most runs find nothing: asked without a transaction first.
    const { rows: pending } = await pool.query<{ due: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM phis.server_secret_instances i WHERE ${due}) AS due`,
    );
    if (!pending[0]?.due) break;
    const removed = await withPoolTransaction(pool, async (client) => {
      const { rows } = await client.query<{ id: string; site_id: number; site_key: string; addon_id: string; kind: string; version: number }>(
        `SELECT i.id, i.site_id, s.key AS site_key, i.addon_id, i.kind, i.version
           FROM phis.server_secret_instances i
           JOIN phis.sites s ON s.id = i.site_id
          WHERE ${due}
          ORDER BY i.created_at, i.id
          LIMIT ${PURGE_BATCH}
          FOR UPDATE OF i SKIP LOCKED`,
      );
      for (const row of rows) {
        await deleteFieldRows(client, row.site_key, row);
        await client.query(`DELETE FROM phis.server_secret_instances WHERE id = $1`, [row.id]);
        await writeAudit(client, { siteId: row.site_id, instanceId: row.id, addonId: row.addon_id, kind: row.kind, action: PhisSecretAuditAction.Purge, actor: null, version: row.version });
        if (await enqueuePhisSecretInstanceEvent(client, {
          siteId: row.site_id, recipients: options.listeners.filter((id) => id === row.addon_id), instanceId: row.id, kind: row.kind, action: "deleted", version: row.version,
        })) {
          siteIds.add(row.site_id);
        }
      }
      return rows.length;
    });
    cleared += removed;
    if (removed < PURGE_BATCH) break;
    if (batch === PURGE_MAX_BATCHES - 1) more = true;
  }
  return {
    cleared,
    detail: cleared === 0
      ? "No secret instance is unused past the purge window."
      : `Purged ${cleared} unused secret instance${cleared === 1 ? "" : "s"}${more ? "; more may be due, run again" : ""}.`,
    siteIds: [...siteIds],
  };
}
