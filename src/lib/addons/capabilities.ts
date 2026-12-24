import "server-only";

import type { PhisPaymentAuthority } from "../payments/types.ts";
import { buildPhisPaymentsCapability, buildPhisPaymentNotificationsCapability } from "../payments/runtime.ts";
import { buildPhisTaxesCapability } from "../taxes/runtime.ts";

import type { PoolClient } from "pg";

import {
  PHIS_ADDON_EVENTS,
  PHIS_CORE_CAPABILITIES,
  type PhisAddonCapabilities,
  type PhisAuthorizationCapabilityV1,
  type PhisRowIntent,
} from "./contract.ts";
import {
  PHIS_ADDON_GROUP_COLUMN,
  PHIS_ADDON_OWNER_COLUMN,
  PHIS_ADDON_SITE_COLUMN,
} from "./schema-descriptor.ts";
import { derivePhisAddonSchemaName } from "./schema-name.ts";
import { quotePhiIdentifier } from "./schema-ddl.ts";
import { readEffectiveGroupMembershipFlags } from "@/db/site-groups";
import { findEnabledMemberOfEntitlementSubject } from "@/db/entitlements.mts";
import { PhiGroupMembershipFlags, phiGroupLevelOf } from "@/lib/constants/site-groups";
import { holdsPhisBillingRole, phisSiteAccessHolderOf } from "./site-access.ts";
import type { PhisSiteAccessHolder } from "./site-access.ts";
import { getPhisConfigSync } from "@/lib/config";
import { resolvePhiSiteSourceLocale } from "@/lib/config-core";
import { getPool } from "@/lib/db";
import { buildPhisAddonDataCapability } from "./data-capability.ts";
import { buildPhisAddonLevelsCapability, phisActingSubjectWithLadder, phisOwnLadderOf, type PhisActingSubject } from "./levels-capability.ts";
import { getEffectiveUserSiteAuthorization } from "@/db/user-site-memberships";
import { hasPhiLevel, type PhiLadderKey } from "@phis/contracts/access";
import { meetsPhisLevelRequirement, phisLevelValue } from "@phis/contracts/levels";
import { buildPhisAddonGroupsCapability } from "./groups-capability.ts";
import { buildPhisAddonResourceLinksCapability } from "./resource-links-capability.ts";
import { buildPhisAddonSupportCapability } from "./support-capability.ts";
import { buildPhisAddonThreadsCapability } from "./threads-capability.ts";
import { buildPhisAddonUsersCapability } from "./users-capability.ts";
import { buildPhisAddonAccessLogCapability } from "./access-log-capability.ts";
import { buildPhisAddonEmailProofCapability } from "./email-proof-capability.ts";
import { buildPhisAddonSecretsCapability } from "./secrets-capability.ts";
import { getPhisAddonInstalledManifest } from "./installed.ts";
import { findPhisSecretKind } from "@/lib/secrets/instances";
import { buildPhisAddonSettingsCapability } from "./settings-capability.ts";
import { buildPhisAddonCdnCapability } from "./cdn-capability.ts";
import { buildPhisAddonCdnDeliverCapability } from "./cdn-deliver-capability.ts";
import { buildPhisAddonCdnPublishCapability } from "./cdn-publish-capability.ts";
import { buildPhisAddonMediaCapability } from "./media-capability.ts";
import { buildPhisAddonMediaReleaseCapability } from "./media-release-capability.ts";
import { buildPhisAddonEntitlementsCapability } from "./entitlements-capability.ts";
import { buildPhisAddonBillingCapability } from "../billing/capability.ts";
import { buildPhisAddonProductsCapability } from "./products-capability.ts";
import { buildPhisAddonTranslationsCapability } from "./translations-capability.ts";
import { buildPhisAddonEventsCapability } from "./events-capability.ts";
import { buildPhisAddonSiteIdentityCapability } from "./site-identity-capability.ts";
import { buildPhisAddonNotificationsCapability } from "./notifications-capability.ts";
import { buildPhisAddonNoticesCapability } from "./notices-capability.ts";
import { buildPhisAddonStorageCapability } from "./storage-capability.ts";
import { buildPhisAddonAssetsCapability } from "./assets-capability.ts";
import { buildPhisAddonRowAssets } from "./row-assets.ts";
import { ensureSiteMediaConfig } from "@/db/media-spaces";
import type { PhisAddonManifestV1 } from "./contract.ts";

/**
 * Building the capabilities one request gets.
 *
 * The binding is the whole design. Site and actor are closed over here, so an Add-on has no argument
 * through which it could name another Site or ask about somebody else -- the same reason
 * `buildPhisMediaStorageServiceContext` binds a Provider to its own secret rather than taking a
 * reference. A check that can be reached with the wrong arguments is one that eventually is.
 *
 * Only what the manifest declared is built. The dispatcher has already refused an Add-on requiring a
 * capability this release does not offer, so what is missing here is missing because it was never
 * asked for.
 */

type PhisGroupFlagsRead = Map<number, Promise<number>>;

type RowScope = {
  ownerUserId: number | null;
  groupId: number | null;
  ownerScoped: boolean;
  groupScoped: boolean;
};

/**
 * The scope columns of one row, read by Core because Core is what wrote them.
 *
 * The schema name is derived from the Add-on making the call, never from the argument, so `table` can
 * only ever address a table of that Add-on's own schema. The table is then looked up in the manifest
 * rather than trusted: an unknown name never reaches a query, and neither does an identifier that only
 * looks like one of its tables.
 */
async function readRowScope(
  db: Pick<PoolClient, "query">,
  manifest: PhisAddonManifestV1,
  siteId: number,
  table: string,
  id: number | string,
): Promise<RowScope | null> {
  const descriptor = manifest.schema?.tables.find((entry) => entry.name === table);
  if (!descriptor) {
    return null;
  }
  const ownerScoped = descriptor.ownerScoped === true;
  const groupScoped = descriptor.groupScoped === true;
  if (!ownerScoped && !groupScoped) {
    // Nothing to decide, and no query worth running to find that out.
    return { ownerUserId: null, groupId: null, ownerScoped, groupScoped };
  }
  // A composite primary key is not a row address; `mayActOnRow` takes one id and says so.
  if (descriptor.primaryKey.length !== 1) {
    return null;
  }

  const schemaName = derivePhisAddonSchemaName(manifest.addonId);
  const columns = [
    ownerScoped ? quotePhiIdentifier(PHIS_ADDON_OWNER_COLUMN) : `NULL AS ${quotePhiIdentifier(PHIS_ADDON_OWNER_COLUMN)}`,
    groupScoped ? quotePhiIdentifier(PHIS_ADDON_GROUP_COLUMN) : `NULL AS ${quotePhiIdentifier(PHIS_ADDON_GROUP_COLUMN)}`,
  ].join(", ");
  const siteFilter = descriptor.siteScoped
    ? ` AND ${quotePhiIdentifier(PHIS_ADDON_SITE_COLUMN)} = $2`
    : "";
  // On the caller's connection: inside `data.transaction` the row may have been written a statement
  // ago, and a read from the pool would not see it -- the ladder then answered "no row for you" to the
  // very row the same body had just inserted.
  // db-boundary-exempt: the schema and table are an Add-on's own, named at runtime from its manifest.
  const { rows } = await db.query<{ owner_user_id: number | null; group_id: number | null }>(
    `SELECT ${columns}
       FROM ${quotePhiIdentifier(schemaName)}.${quotePhiIdentifier(table)}
      WHERE ${quotePhiIdentifier(descriptor.primaryKey[0]!)} = $1${siteFilter}
      LIMIT 1`,
    descriptor.siteScoped ? [id, siteId] : [id],
  );
  const row = rows[0];
  return row
    ? { ownerUserId: row.owner_user_id, groupId: row.group_id, ownerScoped, groupScoped }
    : null;
}

/**
 * The row question with the connection left to the caller.
 *
 * The public capability asks it on the pool. The data capability asks it on whatever it is writing
 * with, which inside a transaction is the transaction's own client -- the only connection that can see
 * a row the same body inserted a statement earlier.
 */
export function buildPhisAddonRowAuthority(input: {
  manifest: PhisAddonManifestV1;
  siteId: number;
  actorUserId: number | null;
}) {
  const { manifest, siteId, actorUserId } = input;
  return async (
    db: Pick<PoolClient, "query">,
    row: { table: string; id: number | string; intent: PhisRowIntent },
    /** The group flags read so far in the caller's transaction. */
    groupFlags?: PhisGroupFlagsRead,
  ) => {
    if (actorUserId == null) {
      return false;
    }
    const scope = await readRowScope(db, manifest, siteId, row.table, row.id);
    return scope ? mayActOnScopedRow({ siteId, actorUserId, scope, intent: row.intent, db, groupFlags }) : false;
  };
}

/**
 * The ladder, applied to one row -- and the only place it is applied to an Add-on's data.
 *
 * The shape mirrors what Core does to its own Media Assets, because it is the same rule: an Author
 * reaches what is theirs, an Editor reaches what anyone wrote, and removing someone else's stays a
 * Manager act. A row nobody owns is nobody's, not everybody's.
 */
async function mayActOnScopedRow(input: {
  siteId: number;
  actorUserId: number;
  scope: RowScope;
  intent: PhisRowIntent;
  db: Pick<PoolClient, "query">;
  groupFlags?: PhisGroupFlagsRead;
}) {
  const { scope } = input;
  if (!scope.ownerScoped && !scope.groupScoped) {
    // Absence of a scope is not absence of a restriction: Core was never told who this row belongs to.
    return false;
  }
  const owns = scope.ownerScoped
    && scope.ownerUserId != null
    && scope.ownerUserId === input.actorUserId;

  if (!scope.groupScoped) {
    // Ownership alone, with no ladder to climb: reading and writing are the owner's and nobody else's.
    return owns;
  }
  if (scope.groupId == null) {
    return false;
  }
  const flags = await readGroupFlags(input.siteId, scope.groupId, input.actorUserId, input.db, input.groupFlags);
  const holds = (level: number) => (flags & level) === level;
  if (!holds(PhiGroupMembershipFlags.Member)) {
    return false;
  }
  if (input.intent === "read") {
    return true;
  }
  if (owns) {
    return holds(PhiGroupMembershipFlags.Author);
  }
  return input.intent === "update"
    ? holds(PhiGroupMembershipFlags.Editor)
    : holds(PhiGroupMembershipFlags.Manager);
}

/** The actor's flags in one group, read once per group where the caller holds a `held` for its transaction. */
function readGroupFlags(
  siteId: number,
  groupId: number,
  actorUserId: number,
  db: Pick<PoolClient, "query"> | undefined,
  held: PhisGroupFlagsRead | undefined,
) {
  let flags = held?.get(groupId);
  if (!flags) {
    flags = readEffectiveGroupMembershipFlags(siteId, groupId, actorUserId, undefined, db);
    held?.set(groupId, flags);
  }
  return flags;
}

/**
 * Whether the actor stands in one group at all.
 *
 * The floor of the ladder rather than a rung on it: an insert names a group, and what the contract
 * promises is that Core refuses one the actor is not in. How deep they may then go in what is already
 * there stays the ladder's question.
 */
async function actorStandsInGroup(
  siteId: number,
  groupId: unknown,
  actorUserId: number | null,
  db?: Pick<PoolClient, "query">,
  groupFlags?: PhisGroupFlagsRead,
) {
  if (actorUserId == null || !Number.isSafeInteger(groupId) || (groupId as number) <= 0) {
    return false;
  }
  const flags = await readGroupFlags(siteId, groupId as number, actorUserId, db, groupFlags);
  return (flags & PhiGroupMembershipFlags.Member) === PhiGroupMembershipFlags.Member;
}

function buildAuthorizationCapability(input: {
  manifest: PhisAddonManifestV1;
  siteId: number;
  actorUserId: number | null;
  /** The actor's Site accesses, read once for the request. */
  readSiteAccess: () => Promise<PhisSiteAccessHolder>;
}): PhisAuthorizationCapabilityV1 {
  const { manifest, siteId, actorUserId } = input;
  const mayActOnRow = buildPhisAddonRowAuthority({ manifest, siteId, actorUserId });
  return Object.freeze({
    mayActOnRow: ({ table, id, intent }) => mayActOnRow(getPool(), { table, id, intent }),
    async groupLevel(groupId) {
      if (actorUserId == null || !Number.isSafeInteger(groupId) || groupId <= 0) {
        return null;
      }
      return phiGroupLevelOf(await readEffectiveGroupMembershipFlags(siteId, groupId, actorUserId));
    },
    async hasSiteAccess(access) {
      // An access the contract does not name is no, as `phisSiteAccessHeldBy` answers it.
      return actorUserId != null && (await input.readSiteAccess())(access);
    },
  } satisfies PhisAuthorizationCapabilityV1);
}

/**
 * The capabilities for one request, bound to it.
 *
 * An operator or an internal caller has no Site user behind them, so the actor is null and every
 * question about a user answers negatively rather than being absent -- an Add-on then handles one
 * shape instead of two, and "no" is the safe answer in the case where nobody is acting.
 */
export function buildPhisAddonCapabilities(input: {
  manifest: PhisAddonManifestV1;
  manifestDigest: string;
  siteId: number | null;
  siteKey?: string | null;
  actorUserId: number | null;
  /**
   * A job runs as the Add-on, not as a person, so the row-level ladder has nobody to apply. Set only by
   * the job runner, which is reachable from the CLI and never from a request.
   */
  systemAuthority?: boolean;
  paymentAuthority?: PhisPaymentAuthority;
  signal?: AbortSignal;
  paymentHook?: { method: string; headers: Readonly<Record<string, string>>; body: Uint8Array };
  /**
   * The hop of the event being handled, set by event delivery alone. An emit from inside a handler
   * writes the next hop, which is how a chain of handlers answering each other is bounded.
   */
  eventHop?: number;
  /**
   * True when nobody authenticated, which today means a hook and nothing else.
   *
   * Kept apart from `actorUserId == null`, which an operator, an internal caller and a job all satisfy
   * while being anything but anonymous.
   */
  unauthenticated?: boolean;
  /**
   * The visitor of the route being handled, set by the dispatcher's route call alone; `address` null where no
   * proxy vouches for one. Absent: no route. `email-proof:v1` sends and judges codes only with it.
   */
  visitor?: { address: string | null };
  /** The Site's locales where the caller has read them already; the text capabilities read them on first need otherwise. */
  availableLocales?: readonly string[];
  /** The actor's authorization on this Site where the caller has read it in this request (route admission). */
  actorAuthorization?: Awaited<ReturnType<typeof getEffectiveUserSiteAuthorization>>;
}): PhisAddonCapabilities {
  const capabilities: PhisAddonCapabilities = {};
  if (input.siteId == null) {
    // Every capability here is Site-scoped. Without a Site there is nothing to bind them to.
    return Object.freeze(capabilities);
  }
  const siteId = input.siteId;
  const required = input.manifest.requiredCoreCapabilities;
  /*
   * The actor's authorization snapshot, read at most once for everything built here: the Site accesses
   * (`authorization:v1`'s `hasSiteAccess`, `entitlements:v1`, `threads:v1`'s `fileOf`, `users:v1`) and the
   * standing below are both derived from it. Read on the first question, not before: most requests ask none.
   */
  const actorUserId = input.actorUserId;
  // Nobody signed this request: what every capability that writes, or hands out a reach, refuses.
  const unverified = input.unauthenticated === true && input.systemAuthority !== true;
  let snapshot = input.actorAuthorization ? Promise.resolve(input.actorAuthorization) : undefined;
  const readSnapshot = (userId: number, db?: Pick<PoolClient, "query">) => {
    snapshot ??= getEffectiveUserSiteAuthorization(userId, siteId, db);
    return snapshot;
  };
  const readSiteAccess = async (): Promise<PhisSiteAccessHolder> =>
    actorUserId == null ? () => false : phisSiteAccessHolderOf(await readSnapshot(actorUserId));
  const authorization = buildAuthorizationCapability({
    manifest: input.manifest,
    siteId,
    actorUserId,
    readSiteAccess,
  });
  if (required.includes(PHIS_CORE_CAPABILITIES.authorization)) {
    capabilities.authorization = authorization;
  }
  /*
   * The actor's standing -- effective Core roles and level claims: what a query's, a slot's or a group
   * writer's `requires` is met by, and what `levels:v1` answers. Used whether or not the Add-on asked for
   * `levels:v1`, for the reason the evaluator above is: a query that states `requires` is guarded by Core,
   * and an Add-on must not be able to drop the guard by leaving a capability out of its manifest.
   */
  const readSubject = async (db?: Pick<PoolClient, "query">): Promise<PhisActingSubject> =>
    actorUserId == null
      ? { authenticated: false, enabled: false, coreRoleFlags: 0, roleClaims: [], levelClaims: [] }
      : phisActingSubjectWithLadder(await readSnapshot(actorUserId, db), phisOwnLadderOf(input.manifest));
  /** Whether the actor meets a requirement; a job and a verified hook act as the Add-on and meet every one. */
  const meets = input.systemAuthority
    ? () => Promise.resolve(true)
    : async (requirement: Parameters<typeof meetsPhisLevelRequirement>[1], db?: Pick<PoolClient, "query">) =>
      actorUserId != null && meetsPhisLevelRequirement(await readSubject(db), requirement);
  const levels = buildPhisAddonLevelsCapability({ addonId: input.manifest.addonId, actorUserId, readSubject: () => readSubject() });
  /*
   * What a delete does with the row's files, built from the schema rather than from the capability list.
   *
   * Not gated on `assets:v1`. A build that declared slots, filled them and then stopped asking for the
   * capability still has the files, and the delete that removes their row is the last chance anything
   * has to notice them. It needs the Site key because removing an object means addressing a store.
   */
  const rowAssets = input.siteKey
    && (input.manifest.schema?.tables ?? []).some((table) => (table.assets ?? []).length > 0)
    ? buildPhisAddonRowAssets({
      addonId: input.manifest.addonId,
      siteId,
      siteKey: input.siteKey,
      schema: input.manifest.schema ?? null,
    })
    : null;
  if (required.includes(PHIS_CORE_CAPABILITIES.data)) {
    /*
     * The data capability enforces row authority itself, so it gets the evaluator whether or not the
     * Add-on declared `authorization:v1`. Declaring `data:v1` is not a way to write past the ladder --
     * it is the way to write under it.
     */
    const rowAuthority = buildPhisAddonRowAuthority({
      manifest: input.manifest,
      siteId,
      actorUserId: input.actorUserId,
    });
    capabilities.data = buildPhisAddonDataCapability({
      manifest: input.manifest,
      manifestDigest: input.manifestDigest,
      siteId,
      actorUserId: input.actorUserId,
      mayActOnRow: input.systemAuthority
        ? () => Promise.resolve(true)
        : ({ table, id, intent, db, groupFlags }) => rowAuthority(db, { table, id: id as number | string, intent }, groupFlags),
      mayUseGroup: input.systemAuthority
        ? () => Promise.resolve(true)
        : (groupId, db, groupFlags) => actorStandsInGroup(siteId, groupId, input.actorUserId, db, groupFlags),
      meets,
      caller: input.systemAuthority !== true && input.unauthenticated !== true && input.actorUserId != null,
      resolveOwner: (subject, db) => findEnabledMemberOfEntitlementSubject(db ?? getPool(), siteId, subject),
      unauthenticated: unverified,
      rowAssets,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.settings)) {
    capabilities.settings = buildPhisAddonSettingsCapability({
      addonId: input.manifest.addonId,
      siteId,
      declared: input.manifest.settings ?? [],
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.notifications)) {
    capabilities.notifications = buildPhisAddonNotificationsCapability({
      addonId: input.manifest.addonId,
      siteId,
      declared: input.manifest.occasions ?? [],
      // An unsigned hook may change nothing, and a message written down is a change. A verified one
      // carries system authority and writes as a job does.
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.notices)) {
    capabilities.notices = buildPhisAddonNoticesCapability({
      manifest: input.manifest,
      siteId,
      // An unsigned hook may change nothing, and a notice is a change. A verified one writes as a job does.
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.levels)) {
    capabilities.levels = levels;
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.events) && input.siteKey) {
    capabilities.events = buildPhisAddonEventsCapability({
      addonId: input.manifest.addonId,
      siteId,
      siteKey: input.siteKey,
      declared: input.manifest.emits ?? [],
      // An unsigned hook may change nothing, and an outbox row is a change.
      unauthenticated: unverified,
      hop: input.eventHop ?? 0,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.entitlements)) {
    /*
     * Bound to the acting user for "am I entitled", and to the Add-on as the source of what it writes.
     * A job or an event handler has no user: it names the subject it stored.
     */
    capabilities.entitlements = buildPhisAddonEntitlementsCapability({
      addonId: input.manifest.addonId,
      siteId,
      actorUserId: input.actorUserId,
      readSiteAccess,
      holdsOwnLadderEditor: () => meets([{ ladder: input.manifest.addonId as `@${string}/${string}`, minLevel: "editor" }]),
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.billing)) {
    // Bound to the Add-on as the issuer of what it writes, and to the acting person for what they may read and open.
    const actor = input.actorUserId;
    capabilities.billing = buildPhisAddonBillingCapability({
      manifest: input.manifest,
      siteId,
      actorUserId: actor,
      // The Site role Admin or Accountant, never the Site access `accounting` (owner, 2026-11-27).
      billingStaff: async () => actor != null && holdsPhisBillingRole(siteId, actor),
      unauthenticated: unverified,
    });
  }
  // The Site's source language, which a product's and an Add-on's texts are read against; Core's configuration's.
  const readsTexts = required.includes(PHIS_CORE_CAPABILITIES.products) || required.includes(PHIS_CORE_CAPABILITIES.translations);
  const siteSourceLocale = readsTexts && input.siteKey ? resolvePhiSiteSourceLocale(getPhisConfigSync(), input.siteKey) : null;
  if (required.includes(PHIS_CORE_CAPABILITIES.products) && siteSourceLocale) {
    // Bound to the Site and to the Add-on, which is the supplier of what it registers and the author of what it annotates.
    capabilities.products = buildPhisAddonProductsCapability({
      addonId: input.manifest.addonId,
      siteId,
      siteSourceLocale,
      unauthenticated: unverified,
      availableLocales: input.availableLocales,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.translations) && siteSourceLocale) {
    // Bound to the Site, whose store it writes, and to the Add-on, whose name every context it builds begins with.
    capabilities.translations = buildPhisAddonTranslationsCapability({
      addonId: input.manifest.addonId,
      siteId,
      siteSourceLocale,
      // What it records without naming a language is its own, shipped text (validated at manifest read).
      addonSourceLocale: input.manifest.sourceLocale ?? null,
      unauthenticated: unverified,
      availableLocales: input.availableLocales,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.cdn)) {
    // Read-only and the Site's own; nothing in it depends on who is asking.
    capabilities.cdn = buildPhisAddonCdnCapability({ siteId, addonId: input.manifest.addonId, readsPrivate: input.manifest.cdn?.private !== undefined });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.cdnDeliver)) {
    // Bound to the acting user, whose subject a mint names unless the Add-on declared minting on behalf of another.
    capabilities.cdnDeliver = buildPhisAddonCdnDeliverCapability({
      addonId: input.manifest.addonId,
      siteId,
      siteKey: input.siteKey ?? null,
      actorUserId: input.actorUserId,
      onBehalf: input.manifest.cdn?.deliver?.onBehalf !== undefined,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.media)) {
    // Bound to the Site and to the Add-on, whose own Add-on Space is in reach beside the Site's.
    capabilities.media = buildPhisAddonMediaCapability({
      addonId: input.manifest.addonId,
      siteId,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.mediaRelease) && input.siteKey) {
    /*
     * A grant apart from reading, because it deletes what the Site's people uploaded. It needs the Site key
     * for the store, as storage and assets do. The actor is only written down: whether to give an Asset
     * up is the Add-on's, and Core's answer is whether anything else still needs it.
     */
    capabilities.mediaRelease = buildPhisAddonMediaReleaseCapability({
      addonId: input.manifest.addonId,
      siteId,
      siteKey: input.siteKey,
      actorUserId: input.actorUserId,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.siteIdentity)) {
    /*
     * Bound to the Site, whose key it uses, and to the Add-on, whose id is the second line of everything it
     * signs. Nothing in it depends on who is acting; an unverified hook gets calls that throw.
     */
    capabilities.siteIdentity = buildPhisAddonSiteIdentityCapability({
      addonId: input.manifest.addonId,
      siteId,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.threads)) {
    /*
     * Bound to the acting user, and to nobody where there is none: a job holds no membership, so it
     * gets a capability that can open a thread and refuses the calls that would have to answer "which
     * threads are yours". `systemAuthority` lifts no row authority here -- these are not its rows -- and
     * is read only for what users:v1 grants without an actor: a person's file, on the Site's grant of `name`.
     */
    capabilities.threads = buildPhisAddonThreadsCapability({
      addonId: input.manifest.addonId,
      siteId,
      actorUserId: input.actorUserId,
      // For `fileOf`, which hands out a person's file by the actor's Site access.
      readSiteAccess,
      // Or, with nobody acting under system authority, by the Site's users:v1 grant of `name`.
      background: input.systemAuthority === true && input.actorUserId == null,
      usersBackground: input.manifest.users?.background ?? [],
      // A verified hook carries `systemAuthority`, which is what tells it apart from the unsigned
      // request that reached the same address.
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.users)) {
    /*
     * Bound to the acting person, whose Site access decides the staff road, and to the manifest's `users`,
     * which bounds every road. The background road is for nobody acting under system authority -- a job,
     * an event handler, a verified hook -- and never for a request nobody signed in to, which reaches the
     * same "no actor" by another way and may only write a guest's address.
     */
    capabilities.users = buildPhisAddonUsersCapability({
      addonId: input.manifest.addonId,
      siteId,
      actorUserId: input.actorUserId,
      access: input.manifest.users,
      readSiteAccess,
      holdsLevel: async (level) => actorUserId != null
        && hasPhiLevel(await readSubject(), input.manifest.addonId as PhiLadderKey, phisLevelValue(level)),
      background: input.systemAuthority === true && input.actorUserId == null,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.accessLog)) {
    /*
     * Bound to the Site and to the Add-on, whose grant (and manifest `accessLog`) decides what a record shows;
     * nothing in it depends on who is acting, and an unverified hook gets calls that throw.
     */
    capabilities.accessLog = buildPhisAddonAccessLogCapability({
      addonId: input.manifest.addonId,
      siteId,
      manifest: input.manifest,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.emailProof)) {
    // Bound to the Site, to the Add-on and its declared purposes, and to the visitor of the route being handled.
    capabilities.emailProof = buildPhisAddonEmailProofCapability({
      addonId: input.manifest.addonId,
      siteId,
      siteKey: input.siteKey ?? null,
      declared: input.manifest.emailProofs ?? [],
      unauthenticated: unverified,
      visitor: input.visitor,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.resourceLinks)) {
    /*
     * The other half of the same rule. A link is what a person states, and what an Add-on may later
     * act on without one -- so the actor is bound here exactly as it is above, and the provider is
     * closed over so an Add-on can neither read nor overwrite another's references.
     */
    capabilities.resourceLinks = buildPhisAddonResourceLinksCapability({
      addonId: input.manifest.addonId,
      siteId,
      actorUserId: input.actorUserId,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.support)) {
    /*
     * The third of the same rule. A ticket is reached through its thread, so the actor is bound here as
     * it is above and an unverified hook reaches none of it.
     */
    capabilities.support = buildPhisAddonSupportCapability({
      addonId: input.manifest.addonId,
      siteId,
      actorUserId: input.actorUserId,
      unauthenticated: unverified,
    });
  }
  if (required.includes(PHIS_CORE_CAPABILITIES.groups)) {
    capabilities.groups = buildPhisAddonGroupsCapability({
      addonId: input.manifest.addonId,
      siteId,
      actorUserId: input.actorUserId,
      groupWriter: input.manifest.groupWriter ?? null,
      declaredGroups: input.manifest.groups ?? [],
      meets,
    });
  }
  // The two below address the Site by key rather than by id, because a storage prefix and a secret
  // reference are both written with it. Without one they are not built at all: a capability that
  // cannot name its Site is not a narrower capability, it is a broken one.
  if (input.siteKey) {
    const siteKey = input.siteKey;
    const scope = { siteId, siteKey, consumerAddonId: input.manifest.addonId };
    const signal = input.signal ?? new AbortController().signal;
    if (required.includes(PHIS_CORE_CAPABILITIES.payments)) {
      capabilities.payments = buildPhisPaymentsCapability({ scope, manifest: input.manifest, signal,
        authority: input.paymentAuthority ?? (input.unauthenticated ? { kind: "hook" } : { kind: "request", operator: false, actorUserId: input.actorUserId }) });
    }
    if (required.includes(PHIS_CORE_CAPABILITIES.taxes)) {
      // The same authority payments are bound to: assigned by the dispatcher, job or event runner, and a hook reaches nothing of it.
      capabilities.taxes = buildPhisTaxesCapability({ scope, manifest: input.manifest, signal,
        authority: input.paymentAuthority ?? (input.unauthenticated ? { kind: "hook" } : { kind: "request", operator: false, actorUserId: input.actorUserId }) });
    }
    if (required.includes(PHIS_CORE_CAPABILITIES.paymentNotifications) && input.paymentHook) {
      capabilities.paymentNotifications = buildPhisPaymentNotificationsCapability({ scope, ...input.paymentHook, signal });
    }
    if (required.includes(PHIS_CORE_CAPABILITIES.cdnPublish)) {
      /*
       * Bound to the Site and to the Add-on, which becomes the origin of what it publishes and may publish
       * only under names that are new or wholly its own. An unverified hook gets calls that throw.
       */
      capabilities.cdnPublish = buildPhisAddonCdnPublishCapability({
        addonId: input.manifest.addonId,
        siteId,
        siteKey,
        unauthenticated: unverified,
      });
    }
    if (required.includes(PHIS_CORE_CAPABILITIES.storage)) {
      capabilities.storage = buildPhisAddonStorageCapability({
        addonId: input.manifest.addonId,
        siteId,
        siteKey,
        readMaxObjectBytes: async () => (await ensureSiteMediaConfig(siteId)).maxObjectBytes,
        unauthenticated: unverified,
      });
    }
    if (required.includes(PHIS_CORE_CAPABILITIES.assets)) {
      /*
       * The row authority is the same one the data capability writes under, for the same reason it is
       * given to that one whether or not `authorization:v1` was declared: putting a file on a row changes
       * it, and a second way to change a row must not be a quieter way past the ladder.
       */
      capabilities.assets = buildPhisAddonAssetsCapability({
        addonId: input.manifest.addonId,
        siteId,
        siteKey,
        actorUserId: input.actorUserId,
        schema: input.manifest.schema ?? null,
        mayActOnRow: input.systemAuthority
          ? () => Promise.resolve(true)
          : ({ table, id, intent }) =>
            authorization.mayActOnRow({ table, id: id as number | string, intent }),
        meets,
        // Core's own upload route, because an Add-on asset is an upload like any other. There is one
        // lifecycle and therefore one address it can be delivered to.
        proxyUploadUrl: ({ token }) => `/api/site/media/uploads/${token}`,
        announcesChanges: (input.manifest.eventHandlers ?? []).some((handler) => handler.event === PHIS_ADDON_EVENTS.assetChanged),
        unauthenticated: unverified,
      });
    }
    if (required.includes(PHIS_CORE_CAPABILITIES.secrets)) {
      capabilities.secrets = buildPhisAddonSecretsCapability({
        addonId: input.manifest.addonId,
        siteId,
        siteKey,
        manifest: input.manifest,
        unauthenticated: unverified,
        // A granted instance's fields are the owner's kind, as its installed manifest declares it today.
        ownerKind: (addonId, kind) => findPhisSecretKind(
          addonId === input.manifest.addonId ? input.manifest : getPhisAddonInstalledManifest()[addonId]?.manifest,
          kind,
        ),
      });
    }
  }
  return Object.freeze(capabilities);
}
