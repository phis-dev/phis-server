import { spawnSync } from "node:child_process";
import { closeSync, fchmodSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

import type { Pool } from "pg";

import type { PhisAddonDesiredStateEntry } from "@phis/contracts/addon";
import type { PhisConfig } from "../lib/config-core.ts";
import {
  PHI_SECRET_INITIAL_KEY_VERSION,
  PHI_SECRET_LEGACY_KEY_VERSION,
  createPhiSecretEncryptionKey,
  readPhiSecretKeyring,
  type PhiSecretKeyring,
} from "../lib/secrets/crypto.ts";
import {
  listPhisSecretInstanceListenersOf,
  phisSecretInstanceManifestsOf,
  type PhisSecretInstanceManifest,
} from "../lib/secrets/instances.ts";
import {
  createPhisSecretInstanceWithDb,
  deletePhisSecretInstanceWithDb,
  grantPhisSecretInstanceWithDb,
  listPhisSecretInstancesWithDb,
  replacePhisSecretInstanceWithDb,
  revokePhisSecretInstanceGrantWithDb,
  withdrawPhisSecretInstanceWithDb,
  type PhisSecretInstanceScope,
} from "../db/server-secret-instances.mts";
import {
  countPhisSecretsBelowKeyVersionWithDb,
  readPhisSecretWithDb,
  reencryptPhisSecretsWithDb,
} from "../db/server-secrets-store.mts";

type FlagMap = Map<string, string | boolean>;

/**
 * `phis secret` beyond single named secrets: the root key's rotation and the secret instances
 * (SERVER_ADDONS.md, `secrets:v1`; docs/CLI.md, "Secrets").
 *
 * The rotation is three commands, because between them every instance of Core has to be restarted with the
 * new configuration: `rotate-key` makes a new current key and keeps the old one in `secrets.previousKeys`,
 * `reencrypt` moves every sealed value to the current key, and `drop-previous-keys` forgets the old keys
 * once nothing is sealed under them. `check` without `--name` says where that stands.
 *
 * `phis secret instance` writes through the same Core functions as the admin routes, with the host
 * operator's authority (the Site Admin's), recorded in the audit trail as nobody. Values are read from
 * standard input or a file, as a JSON object of the kind's fields -- never from the command line, which
 * every process on the host can read and the shell keeps.
 */

export const PHIS_SECRET_KEY_USAGE = `  phis secret check                  where the key rotation stands: values sealed below the current key version
  phis secret rotate-key             a new current key; the old one stays in secrets.previousKeys until dropped
  phis secret reencrypt [--batch <rows>]   moves every sealed value to the current key (restart every instance first)
  phis secret drop-previous-keys     forgets secrets.previousKeys once nothing is sealed under them
  phis secret instance list     --site <site key> [--addon <@scope/name>] [--kind <kind>]
  phis secret instance create   --site <site key> --addon <@scope/name> --kind <kind> --label <text> [--fields-file <path>]
  phis secret instance replace  --site <site key> --id <uuid> [--label <text>] [--fields-file <path>]
  phis secret instance withdraw --site <site key> --id <uuid>
  phis secret instance delete   --site <site key> --id <uuid>
  phis secret instance grant    --site <site key> --id <uuid> --to <@scope/name>
  phis secret instance revoke   --site <site key> --id <uuid> --to <@scope/name>
                                 create and replace read the fields as a JSON object ({"apiKey": "..."})
                                 from --fields-file or, without it, from standard input`;

function flag(flags: FlagMap, name: string) {
  const value = flags.get(name);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function required(flags: FlagMap, name: string) {
  const value = flag(flags, name);
  if (!value) throw new Error(`Missing --${name}.`);
  return value;
}

/** The keyring the runtime configuration states; a configuration without a key is refused. */
export function requirePhisCliSecretKeyring(runtime: PhisConfig): PhiSecretKeyring {
  const keyring = readPhiSecretKeyring(runtime.secrets);
  if (!keyring) {
    throw new Error("Missing secrets.encryptionKey in the runtime configuration. Run `phis secret init-key` first.");
  }
  return keyring;
}

/* ---------------------------------------------------------------------------------------------- */
/* Key rotation                                                                                    */
/* ---------------------------------------------------------------------------------------------- */

type RuntimeIo = {
  read: () => PhisConfig;
  write: (config: PhisConfig) => void;
  /** Where the runtime configuration lives, for messages and its modification time. */
  path: string;
};

/**
 * Where the rotation stands: the current version, the previous ones held, and the sealed values per place
 * and version below the current one. `ok` is false while a value is sealed below it, and while the
 * current key is still version 1, the format before additional authenticated data, which a 0.14 rollout
 * rotates away from.
 */
export async function checkPhisSecretKeys(pool: Pool, io: RuntimeIo) {
  const keyring = requirePhisCliSecretKeyring(io.read());
  const rotationRequired = keyring.current.version <= PHI_SECRET_LEGACY_KEY_VERSION;
  // While the current key is still version 1, every row of it is in the old format and counts as owed.
  const below = await countPhisSecretsBelowKeyVersionWithDb(pool, rotationRequired ? PHI_SECRET_INITIAL_KEY_VERSION : keyring.current.version);
  const total = below.reduce((sum, entry) => sum + entry.count, 0);
  const lines = [
    `Current key version ${keyring.current.version}; previous versions held: ${keyring.previous.map((key) => key.version).join(", ") || "none"}.`,
    ...below.map((entry) => `  ${entry.count} value${entry.count === 1 ? "" : "s"} in ${entry.place} under key version ${entry.keyVersion}`),
    rotationRequired
      ? "The current key is version 1, the format before additional authenticated data: run `phis secret rotate-key`, restart every instance, then `phis secret reencrypt`."
      : total > 0
        ? "Values are sealed below the current version: restart every instance with this configuration, then run `phis secret reencrypt`."
        : keyring.previous.length > 0
          ? "Nothing is sealed below the current version: `phis secret drop-previous-keys` forgets the previous keys."
          : "Every value is sealed with the current key.",
  ];
  return {
    data: { currentVersion: keyring.current.version, previousVersions: keyring.previous.map((key) => key.version), below, rotationRequired },
    ok: !rotationRequired && total === 0,
    lines,
  };
}

/**
 * A new current key: version one above every version the configuration names, the current key moved to
 * `secrets.previousKeys`, written as `init-key` writes, owner-only. Nothing in the database changes: the
 * old values stay readable through the previous key until `reencrypt` moves them.
 */
export function rotatePhisSecretKey(io: RuntimeIo) {
  const runtime = io.read();
  const keyring = requirePhisCliSecretKeyring(runtime);
  const version = Math.max(keyring.current.version, ...keyring.previous.map((key) => key.version)) + 1;
  const previousKeys = [
    ...keyring.previous.map((key) => ({ version: key.version, encryptionKey: key.keyHex })),
    { version: keyring.current.version, encryptionKey: keyring.current.keyHex },
  ].sort((a, b) => a.version - b.version);
  io.write({
    ...runtime,
    secrets: {
      ...runtime.secrets,
      encryptionKey: createPhiSecretEncryptionKey(),
      encryptionKeyVersion: version,
      previousKeys,
    },
  });
  return {
    data: { keyVersion: version, previousVersions: previousKeys.map((key) => key.version), path: io.path },
    lines: [
      `Wrote key version ${version} to ${io.path}; versions ${previousKeys.map((key) => key.version).join(", ")} stay readable as previous keys.`,
      "Restart every instance of this installation with this file (every host: copy it first), then run `phis secret reencrypt`.",
    ],
  };
}

/** Instances whose last start lies before the runtime configuration was written: they still hold the old keyring. */
async function instancesStartedBefore(pool: Pool, path: string) {
  let changedAt: Date;
  try {
    changedAt = statSync(path).mtime;
  } catch {
    return [];
  }
  const { rows } = await pool.query<{ instance_id: string }>(
    `SELECT instance_id FROM phis.server_instances
      WHERE last_seen_at > NOW() - INTERVAL '90 seconds' AND started_at < $1
      ORDER BY instance_id`,
    [changedAt],
  );
  return rows.map((row) => row.instance_id);
}

/** Moves every value sealed below the current version to it, batch by batch (`reencryptPhisSecretsWithDb`). */
export async function reencryptPhisSecrets(pool: Pool, io: RuntimeIo, batchSize: number | undefined) {
  const keyring = requirePhisCliSecretKeyring(io.read());
  const stale = await instancesStartedBefore(pool, io.path);
  const result = await reencryptPhisSecretsWithDb(pool, keyring, { batchSize });
  const after = await countPhisSecretsBelowKeyVersionWithDb(pool, keyring.current.version);
  const left = after.reduce((sum, entry) => sum + entry.count, 0);
  return {
    data: { keyVersion: keyring.current.version, moved: { secrets: result.secrets, identityKeys: result.identityKeys }, unreadable: result.unreadable, left, staleInstances: stale },
    ok: result.unreadable.length === 0 && left === 0,
    lines: [
      ...stale.map((id) => `Warning: instance ${id} started before ${io.path} changed and may still hold the old keys; restart it.`),
      `Moved ${result.secrets} secret${result.secrets === 1 ? "" : "s"} and ${result.identityKeys} Site identity key${result.identityKeys === 1 ? "" : "s"} to key version ${keyring.current.version}.`,
      ...result.unreadable.map((what) => `  could not decrypt ${what}; left as it is -- set it again`),
      left > 0 ? `${left} value${left === 1 ? " is" : "s are"} still below version ${keyring.current.version}; run again.` : "Nothing is sealed below the current version.",
    ],
  };
}

/** Forgets `secrets.previousKeys`, refused while anything is sealed below the current version. */
export async function dropPhisPreviousSecretKeys(pool: Pool, io: RuntimeIo) {
  const runtime = io.read();
  const keyring = requirePhisCliSecretKeyring(runtime);
  const below = await countPhisSecretsBelowKeyVersionWithDb(pool, keyring.current.version);
  const total = below.reduce((sum, entry) => sum + entry.count, 0);
  if (total > 0) {
    throw new Error(`${total} value${total === 1 ? " is" : "s are"} still sealed below key version ${keyring.current.version}; run \`phis secret reencrypt\` first.`);
  }
  if (keyring.previous.length === 0) {
    return { data: { dropped: [] as number[] }, lines: ["No previous keys are held."] };
  }
  const secrets = { ...runtime.secrets };
  delete secrets.previousKeys;
  io.write({ ...runtime, secrets });
  const dropped = keyring.previous.map((key) => key.version);
  return {
    data: { dropped },
    lines: [`Dropped key version${dropped.length === 1 ? "" : "s"} ${dropped.join(", ")} from ${io.path}. Copy the file to every host of this installation.`],
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Instances                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

/**
 * The fields of a create or replace: `--fields-file` or standard input, a JSON object. Never an argument.
 * A parse error says the input is not JSON and quotes nothing of it.
 */
async function readFieldsInput(flags: FlagMap, stdin: () => Promise<string>): Promise<unknown> {
  const file = flag(flags, "fields-file");
  let text: string;
  if (file) {
    text = readFileSync(file, "utf8");
  } else {
    text = await stdin();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("The fields are not a JSON object ({\"field\": \"value\"}); nothing of the input is shown.");
  }
}

export async function runPhisSecretInstanceCommand(input: {
  pool: Pool;
  site: { id: number; key: string };
  addons: readonly PhisAddonDesiredStateEntry[];
  subcommand: string | undefined;
  flags: FlagMap;
  keyring: () => PhiSecretKeyring;
  stdin: () => Promise<string>;
}): Promise<{ data: Record<string, unknown>; lines: string[] }> {
  const entries = Object.fromEntries(input.addons.map((entry) => [entry.addonId, { flags: entry.flags, manifest: entry.manifest as PhisSecretInstanceManifest }]));
  const scope: PhisSecretInstanceScope = {
    site: { id: input.site.id, key: input.site.key },
    actor: { kind: "operator" },
    manifests: phisSecretInstanceManifestsOf(entries),
    listeners: listPhisSecretInstanceListenersOf(entries),
  };
  const { pool, flags } = input;
  const describe = (info: { id: string; kind: string; ownerAddonId: string; label: string; version: number; state: string; boundLabel: string | null }) =>
    `${info.id}  ${info.ownerAddonId} ${info.kind}  "${info.label}"  v${info.version}  ${info.state}${info.boundLabel ? `  used by ${info.boundLabel}` : "  unused"}`;
  const pending = (announced: boolean) => announced
    ? ["The event it owes is delivered by the server's addon-events.deliver job within five minutes."]
    : [];

  switch (input.subcommand) {
    case "list": {
      const instances = await listPhisSecretInstancesWithDb(pool, scope, { addonId: flag(flags, "addon") ?? null, kind: flag(flags, "kind") ?? null });
      return {
        data: { site: input.site.key, instances },
        lines: instances.length === 0 ? [`No secret instances on ${input.site.key}.`] : instances.map(describe),
      };
    }
    case "create": {
      const request = {
        addonId: required(flags, "addon"),
        kind: required(flags, "kind"),
        label: required(flags, "label"),
        fields: await readFieldsInput(flags, input.stdin),
      };
      const result = await createPhisSecretInstanceWithDb(pool, scope, input.keyring(), request);
      return { data: { site: input.site.key, instance: result.value }, lines: [`Created ${describe(result.value)}.`, ...pending(result.announced)] };
    }
    case "replace": {
      const label = flag(flags, "label");
      const request = { ...(label ? { label } : {}), fields: await readFieldsInput(flags, input.stdin) };
      const result = await replacePhisSecretInstanceWithDb(pool, scope, input.keyring(), required(flags, "id"), request);
      return { data: { site: input.site.key, instance: result.value }, lines: [`Replaced: ${describe(result.value)}.`, ...pending(result.announced)] };
    }
    case "withdraw": {
      const result = await withdrawPhisSecretInstanceWithDb(pool, scope, required(flags, "id"));
      return { data: { site: input.site.key, instance: result.value }, lines: [`Withdrawn: ${describe(result.value)}.`, ...pending(result.announced)] };
    }
    case "delete": {
      const result = await deletePhisSecretInstanceWithDb(pool, scope, required(flags, "id"));
      return { data: { site: input.site.key, ...result.value }, lines: [`Deleted ${result.value.id}.`, ...pending(result.announced)] };
    }
    case "grant": {
      const result = await grantPhisSecretInstanceWithDb(pool, scope, required(flags, "id"), required(flags, "to"));
      return { data: { site: input.site.key, grant: result.value }, lines: [`Granted ${result.value.instanceId} to ${result.value.granteeAddonId}.`, ...pending(result.announced)] };
    }
    case "revoke": {
      const to = required(flags, "to");
      const result = await revokePhisSecretInstanceGrantWithDb(pool, scope, required(flags, "id"), to);
      return {
        data: { site: input.site.key, ...result.value },
        lines: [result.value.revoked ? `Revoked the grant to ${to}.` : `${to} held no grant of it.`, ...pending(result.announced)],
      };
    }
    default:
      throw new Error(`Unknown command: phis secret instance ${input.subcommand ?? ""}\n${PHIS_SECRET_KEY_USAGE}`);
  }
}

export type PhisSecretExportResult = {
  ok: true;
  action: "secret.export";
  reference: string;
  file: string;
  bytes: number;
  reason: string;
  by: string;
};

export type PhisSecretExportIo = {
  /** Whether the process runs as root; the export is refused otherwise. */
  isRoot: () => boolean;
  /** Writes one line to the system journal, or throws: an export nobody can find later does not happen. */
  journal: (line: string) => void;
  /** Who asked: the user behind sudo, else the login name. */
  invokedBy: () => string;
};

/** The journal through `logger`, tagged `phis`, at `auth.notice`: where a host's sudo trail is read too. */
export function writePhisSecretJournal(line: string) {
  const result = spawnSync("logger", ["--tag", "phis", "--priority", "auth.notice", "--", line], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not write the journal entry (logger: ${result.error?.message ?? result.stderr.trim() ?? result.status}).`);
  }
}

export const PHIS_SECRET_EXPORT_IO: PhisSecretExportIo = {
  isRoot: () => typeof process.getuid === "function" && process.getuid() === 0,
  journal: writePhisSecretJournal,
  invokedBy: () => process.env.SUDO_USER?.trim() || process.env.LOGNAME?.trim() || process.env.USER?.trim() || "unknown",
};

/**
 * `phis secret export`: one stored secret's value into a new file, for moving it to another
 * installation by hand. The one way a value leaves Core, so it asks for everything at once:
 *
 * - root only, and only through the operator's CLI -- there is no route, library entry or `--json` field
 *   that carries the value, and none is planned for a Site CLI;
 * - a reason, written to the system journal (`logger`, `auth.notice`) with the reference, the file and
 *   who asked -- never the value -- before the value is written; when the journal refuses, nothing is;
 * - a file that did not exist (`wx`), mode 0600, holding the value exactly as stored, with no newline, so
 *   `phis secret set … < file` stores it again unchanged. Never standard output.
 */
export async function exportPhisSecret(input: {
  pool: Pool;
  reference: string;
  keyring: PhiSecretKeyring;
  out: string;
  reason: string;
  io: PhisSecretExportIo;
}): Promise<PhisSecretExportResult> {
  if (!input.io.isRoot()) {
    throw new Error("phis secret export runs as root only.");
  }
  const reason = input.reason.trim();
  if (reason.length < 3) {
    throw new Error("--reason says why the value leaves Core, in a few words.");
  }
  const value = await readPhisSecretWithDb(input.pool, input.reference, input.keyring);
  if (value === null) {
    throw new Error(`${input.reference} is not stored.`);
  }
  const file = path.resolve(input.out);
  const by = input.io.invokedBy();
  const descriptor = openSync(file, "wx", 0o600);
  let written = false;
  try {
    fchmodSync(descriptor, 0o600);
    input.io.journal(`secret export: ${input.reference} to ${file} by ${by}; reason: ${reason.replace(/\s+/gu, " ")}`);
    const bytes = Buffer.from(value, "utf8");
    writeSync(descriptor, bytes);
    written = true;
    return { ok: true, action: "secret.export", reference: input.reference, file, bytes: bytes.length, reason, by };
  } finally {
    closeSync(descriptor);
    if (!written) unlinkSync(file);
  }
}
