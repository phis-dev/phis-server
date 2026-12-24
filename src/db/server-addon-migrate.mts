import { deletePhiLadderGrantsOfLadder } from "./ladder-grants.mts";
import { createHash } from "node:crypto";

import type { Pool } from "pg";

import type {
  PhisAddonManifestV1,
  PhisAddonSchemaDescriptor,
} from "../lib/addons/contract.ts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { stablePhiJson } from "../lib/addons/manifest.ts";
import { derivePhisAddonSchemaName } from "../lib/addons/schema-name.ts";
import {
  applyPhisAddonSchema,
  dropPhisAddonSchema,
  extendPhisAddonSchema,
  planPhisAddonSchemaExtension,
  verifyPhisAddonSchema,
} from "./server-addon-schema.mts";

/**
 * Bringing an Add-on's schema to the shape its descriptor declares.
 *
 * Against nothing, it creates the schema. Against a schema that exists, it adds what loses nothing --
 * a table, a column that may be null or has a default, an index, a foreign key -- and refuses every
 * other difference with an instruction to purge and recreate (`planPhisAddonSchemaExtension` says
 * which differences are which). Installations hold rows nobody may discard -- figures a source no
 * longer answers, orders -- and an addition that needed a purge would cost all of them.
 *
 * An extension may keep the descriptor's version or raise it; a lower version is refused. The checksum
 * covers the canonical serialization of the descriptor rather than any text, so reformatting is not
 * drift and a changed shape is.
 */

export type PhisAddonMigrationInput = {
  manifest: PhisAddonManifestV1;
  releaseBuildId: string;
  /** The role a running instance serves with, which needs to read what this creates but never write DDL. */
  servingRole: string;
};

export type PhisAddonMigrationOutcome = {
  addonId: string;
  schemaName: string | null;
  appliedVersion: number;
  /** `extended`: a schema that existed was added to, and the new descriptor recorded. */
  action: "applied" | "extended" | "unchanged" | "no-schema";
  statements: string[];
};

export function digestPhisAddonSchemaDescriptor(descriptor: PhisAddonSchemaDescriptor) {
  return createHash("sha256").update(stablePhiJson(descriptor)).digest("hex");
}

type AppliedSchema = { migration_version: number; checksum: string };

/** Whether the applied schema is the declared one, version and shape alike: then `migrate` has nothing to do. */
function isPhisAddonSchemaApplied(applied: AppliedSchema | undefined, schema: PhisAddonSchemaDescriptor) {
  return applied !== undefined &&
    applied.migration_version === schema.version &&
    applied.checksum === digestPhisAddonSchemaDescriptor(schema);
}

/**
 * Whether `phis addon migrate` has something to do for this manifest: it declares tables and what was
 * applied last is not them -- another version, or the same version with another shape (an added column).
 * The comparison `migratePhisAddon` makes; reads only.
 */
export async function isPhisAddonMigrationPending(db: Pick<Pool, "query">, manifest: PhisAddonManifestV1) {
  if (!manifest.schema) return false;
  const { rows } = await db.query<AppliedSchema>(
    `SELECT migration_version, checksum
       FROM phis.server_addon_migrations
      WHERE addon_id = $1
      ORDER BY migration_version DESC
      LIMIT 1`,
    [manifest.addonId],
  );
  return !isPhisAddonSchemaApplied(rows[0], manifest.schema);
}

function purgeAdvice(addonId: string) {
  return `Run \`phis addon purge --addon ${addonId}\` and migrate again.`;
}

/**
 * Records the Add-on before its schema is applied.
 *
 * The applied-version row references the catalog row, so the catalog row has to exist first. Doing it
 * here rather than demanding a prior reconciliation keeps the operator's sequence to one command;
 * activation state is untouched, because that is reconciliation's to decide and not this operation's.
 */
async function ensureCatalogRow(
  client: import("pg").PoolClient,
  manifest: PhisAddonManifestV1,
  releaseBuildId: string,
  manifestDigest: string,
) {
  await client.query(
    `INSERT INTO phis.server_addons (
       addon_id, package_name, package_version, server_abi,
       migration_version, manifest_digest, release_build_id
     )
     VALUES ($1, $2, $3, $4, 0, $5, $6)
     ON CONFLICT (addon_id) DO UPDATE
     SET package_name = EXCLUDED.package_name,
         package_version = EXCLUDED.package_version,
         server_abi = EXCLUDED.server_abi,
         manifest_digest = EXCLUDED.manifest_digest,
         release_build_id = EXCLUDED.release_build_id,
         updated_at = NOW()`,
    [
      manifest.addonId,
      manifest.packageName,
      manifest.packageVersion,
      manifest.serverAbi,
      manifestDigest,
      releaseBuildId,
    ],
  );
}

export async function migratePhisAddon(
  pool: Pool,
  input: PhisAddonMigrationInput,
  manifestDigest: string,
): Promise<PhisAddonMigrationOutcome> {
  const { manifest, releaseBuildId, servingRole } = input;
  return withPoolTransaction(pool, async (client) => {
    await ensureCatalogRow(client, manifest, releaseBuildId, manifestDigest);

    const { rows: catalogRows } = await client.query<{ schema_name: string | null }>(
      `SELECT schema_name FROM phis.server_addons WHERE addon_id = $1 FOR UPDATE`,
      [manifest.addonId],
    );
    const recordedSchemaName = catalogRows[0]?.schema_name ?? null;

    if (!manifest.schema) {
      if (recordedSchemaName) {
        throw new Error(
          `${manifest.addonId} declares no tables but owns schema "${recordedSchemaName}". ` +
          purgeAdvice(manifest.addonId),
        );
      }
      await client.query(
        `UPDATE phis.server_addons SET migration_version = 0, updated_at = NOW() WHERE addon_id = $1`,
        [manifest.addonId],
      );
      return {
        addonId: manifest.addonId,
        schemaName: null,
        appliedVersion: 0,
        action: "no-schema",
        statements: [],
      };
    }

    // A recorded name wins over a computed one, so a later change to the derivation leaves an installed
    // Add-on on the schema it already has instead of orphaning its tables.
    const schemaName = recordedSchemaName ?? derivePhisAddonSchemaName(manifest.addonId);
    const checksum = digestPhisAddonSchemaDescriptor(manifest.schema);

    const { rows: appliedRows } = await client.query<{
      migration_version: number;
      checksum: string;
    }>(
      `SELECT migration_version, checksum
         FROM phis.server_addon_migrations
        WHERE addon_id = $1
        ORDER BY migration_version`,
      [manifest.addonId],
    );

    if (appliedRows.length > 0) {
      const current = appliedRows.at(-1)!;
      if (isPhisAddonSchemaApplied(current, manifest.schema)) {
        return {
          addonId: manifest.addonId,
          schemaName,
          appliedVersion: current.migration_version,
          action: "unchanged",
          statements: [],
        };
      }
      if (manifest.schema.version < current.migration_version) {
        throw new Error(
          `${manifest.addonId} declares schema version ${manifest.schema.version}, below the applied ` +
          `${current.migration_version}. An older package cannot take a schema back. ` +
          purgeAdvice(manifest.addonId),
        );
      }
      return await extend(client, {
        addonId: manifest.addonId,
        schemaName,
        descriptor: manifest.schema,
        checksum,
        appliedVersion: current.migration_version,
        releaseBuildId,
        servingRole,
      });
    }

    await client.query(
      `UPDATE phis.server_addons
          SET schema_name = $2, updated_at = NOW()
        WHERE addon_id = $1 AND schema_name IS NULL`,
      [manifest.addonId, schemaName],
    );

    const target = { schemaName, descriptor: manifest.schema };
    const statements = await applyPhisAddonSchema(client, target, servingRole);
    const issues = await verifyPhisAddonSchema(client, target);
    if (issues.length > 0) {
      throw new Error(
        `The schema generated for ${manifest.addonId} does not satisfy the Add-on contract:\n- ` +
        issues.join("\n- "),
      );
    }

    await client.query(
      `INSERT INTO phis.server_addon_migrations (
         addon_id, migration_version, migration_id, checksum, release_build_id
       )
       VALUES ($1, $2::int, $3, $4, $5)`,
      [
        manifest.addonId,
        manifest.schema.version,
        `schema-v${manifest.schema.version}`,
        checksum,
        releaseBuildId,
      ],
    );
    await client.query(
      `UPDATE phis.server_addons
          SET migration_version = $2::int, updated_at = NOW()
        WHERE addon_id = $1`,
      [manifest.addonId, manifest.schema.version],
    );

    return {
      addonId: manifest.addonId,
      schemaName,
      appliedVersion: manifest.schema.version,
      action: "applied",
      statements: statements.map((statement) => statement.summary),
    };
  });
}

/**
 * A schema that exists, brought to a descriptor that changed: add what is missing, refuse the rest.
 *
 * The plan is made against the catalog inside the migration's transaction, run, read back like a fresh
 * schema, and planned again -- an extension that leaves anything to add has not done what it says.
 */
async function extend(client: import("pg").PoolClient, input: {
  addonId: string;
  schemaName: string;
  descriptor: PhisAddonSchemaDescriptor;
  checksum: string;
  appliedVersion: number;
  releaseBuildId: string;
  servingRole: string;
}): Promise<PhisAddonMigrationOutcome> {
  const target = { schemaName: input.schemaName, descriptor: input.descriptor };
  const plan = await planPhisAddonSchemaExtension(client, target);
  if (plan.refusals.length > 0) {
    throw new Error(
      `The schema of ${input.addonId} cannot be brought to its new shape by adding:\n- ` +
      plan.refusals.join("\n- ") + "\n" + purgeAdvice(input.addonId),
    );
  }
  await extendPhisAddonSchema(client, target, plan.statements, input.servingRole);
  const issues = await verifyPhisAddonSchema(client, target);
  const left = await planPhisAddonSchemaExtension(client, target);
  if (issues.length > 0 || left.refusals.length > 0 || left.statements.length > 0) {
    throw new Error(
      `The extended schema of ${input.addonId} does not satisfy its descriptor:\n- ` +
      [...issues, ...left.refusals, ...left.statements.map((statement) => `still missing: ${statement.summary}`)].join("\n- "),
    );
  }

  const version = input.descriptor.version;
  if (version === input.appliedVersion) {
    await client.query(
      `UPDATE phis.server_addon_migrations
          SET checksum = $3, release_build_id = $4, applied_at = NOW()
        WHERE addon_id = $1 AND migration_version = $2::int`,
      [input.addonId, version, input.checksum, input.releaseBuildId],
    );
  } else {
    await client.query(
      `INSERT INTO phis.server_addon_migrations (
         addon_id, migration_version, migration_id, checksum, release_build_id
       )
       VALUES ($1, $2::int, $3, $4, $5)`,
      [input.addonId, version, `schema-v${version}`, input.checksum, input.releaseBuildId],
    );
  }
  await client.query(
    `UPDATE phis.server_addons SET migration_version = $2::int, updated_at = NOW() WHERE addon_id = $1`,
    [input.addonId, version],
  );
  return {
    addonId: input.addonId,
    schemaName: input.schemaName,
    appliedVersion: version,
    action: "extended",
    statements: plan.statements.map((statement) => statement.summary),
  };
}

/**
 * The destructive half of removal, and the only operation here that touches rows.
 *
 * The order is fixed by the catalog's own foreign keys: Site assignments and applied-version rows point
 * at the Add-on with `ON DELETE RESTRICT`, so they go first, and the catalog row last -- which takes the
 * Add-on's stored secrets with it, because credentials for something no longer installed have no reason
 * to stay readable.
 */
export async function purgePhisAddon(pool: Pool, addonId: string) {
  return withPoolTransaction(pool, async (client) => {
    const { rows } = await client.query<{ schema_name: string | null }>(
      `SELECT schema_name FROM phis.server_addons WHERE addon_id = $1 FOR UPDATE`,
      [addonId],
    );
    if (rows.length === 0) {
      throw new Error(`Add-on ${addonId} is not registered.`);
    }
    const schemaName = rows[0].schema_name;
    if (schemaName) {
      await dropPhisAddonSchema(client, schemaName);
    }
    /*
     * The Add-on's groups are retired, not deleted, and this is the one place in a purge that keeps
     * something. A membership is a statement about a person made by whoever administers the Site; it is
     * not the Add-on's data, and removing a package must not quietly undo fifty of them. A retired
     * group grants nothing either way -- Core filters claims against the available providers -- so
     * keeping them costs no authority and saves re-entering everybody if the Add-on comes back.
     */
    const { rows: retiredGroups } = await client.query<{ id: number }>(
      `UPDATE phis.site_groups SET retired_at = NOW(), updated_at = NOW()
        WHERE provider_id = $1 AND retired_at IS NULL
       RETURNING id`,
      [addonId],
    );
    /*
     * The Add-on's files, written down while there is still something that knows them.
     *
     * The catalog row below cascades into the Add-on's Media Space, the Space into its Assets and the
     * Assets into their variants -- and a foreign key cannot reach into a store. So the objects would
     * outlive every row that named them, under the Site's ordinary Media prefix where the storage purge
     * does not look, in a Space that no longer exists for the sweep to ask about. Unfindable, in a way
     * no later command could repair.
     *
     * Upload sessions are read here too and removed with them: they carry a staged object, and their
     * `space_id` is a plain column, so they would be left pointing at a Space that is gone.
     *
     * `DISTINCT ON` because a finished upload keeps its staging key as the Asset's storage key, so the
     * same object is named twice -- and one statement may not touch a conflicting row twice.
     */
    const { rows: discarded } = await client.query<{ id: string }>(
      `WITH spaces AS (
         SELECT id, site_id FROM phis.media_spaces WHERE addon_id = $1
       ), objects AS (
         SELECT a.site_id, a.storage_profile_id, a.storage_key
           FROM phis.media_assets a
           JOIN spaces s ON s.id = a.space_id AND s.site_id = a.site_id
         UNION ALL
         SELECT a.site_id, v.storage_profile_id, v.storage_key
           FROM phis.image_asset_variants v
           JOIN phis.media_assets a ON a.id = v.asset_id
           JOIN spaces s ON s.id = a.space_id AND s.site_id = a.site_id
         UNION ALL
         SELECT u.site_id, u.storage_profile_id, u.staging_storage_key AS storage_key
           FROM phis.media_upload_sessions u
           JOIN spaces s ON s.id = u.space_id AND s.site_id = u.site_id
       )
       INSERT INTO phis.media_discarded_objects (site_id, storage_profile_id, storage_key)
       SELECT DISTINCT ON (storage_profile_id, storage_key) site_id, storage_profile_id, storage_key
         FROM objects
       ON CONFLICT (storage_profile_id, storage_key) DO UPDATE SET discarded_at = NOW()
       RETURNING id`,
      [addonId],
    );
    await client.query(
      `DELETE FROM phis.media_upload_sessions u
        USING phis.media_spaces s
        WHERE s.addon_id = $1 AND s.id = u.space_id AND s.site_id = u.site_id`,
      [addonId],
    );
    /*
     * Level grants on the Add-on's ladder go, personal and Team, unlike group memberships above.
     *
     * A membership is a statement about a person that outlives the package -- the group keeps its key
     * and its people, and a reinstall finds them again. A grant names a ladder and duties only this Add-on's
     * manifest defines, so once it is gone the row means nothing. No foreign key ties a grant to the Add-on
     * (`ladder_key` is a ladder, not an Add-on row), so the purge removes them itself.
     */
    await deletePhiLadderGrantsOfLadder(client, addonId);
    await client.query(`DELETE FROM phis.site_server_addons WHERE addon_id = $1`, [addonId]);
    await client.query(`DELETE FROM phis.server_addon_migrations WHERE addon_id = $1`, [addonId]);
    await client.query(`DELETE FROM phis.server_capabilities WHERE provider_id = $1`, [addonId]);
    const { rowCount: secretCount } = await client.query(
      `DELETE FROM phis.server_secrets WHERE addon_id = $1`,
      [addonId],
    );
    await client.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [addonId]);
    return {
      addonId,
      schemaName,
      droppedSecrets: secretCount ?? 0,
      retiredGroups: retiredGroups.length,
      /** Objects now on the removal list. They are removed by a drain, not by this transaction. */
      discardedObjects: discarded.length,
    };
  });
}
