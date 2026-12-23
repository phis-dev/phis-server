import { readFileSync } from "node:fs";
import path from "node:path";

import type { Pool } from "pg";

import {
  projectSiteAuthMethods,
  readSiteAuthConfigurationWithDb,
  updateSiteAuthConfigurationWithDb,
  withSiteAuthMethod,
  withSiteAuthProvider,
  type SiteAuthConfiguration,
} from "../db/site-auth-config.mts";
import { hasPhisSecretsWithDb, writePhisSecretWithDb } from "../db/server-secrets-store.mts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import type { PhiSecretKeyring } from "../lib/secrets/crypto.ts";
import { PHI_AUTH_PROVIDER_CATALOG, serializeAuthInstallation } from "../lib/site-auth/installation-config.ts";
import {
  createPhiAuthInstallation,
  patchPhiAuthInstallation,
  type PhiAuthInstallationStore,
  type PhiAuthInstallationWriteResult,
} from "../lib/site-auth/installation-write.ts";
import { type FlagMap, readNonEmptyFlag as flag, requireFlag as required } from "./argv.mts";

/**
 * `phis auth provider add|set`: the identity providers a Site signs people in with, through the checks and
 * writes of the Admin's Identity Provider page (`lib/site-auth/installation-write.ts`). The client secret
 * comes from a file or standard input, never from the command line, and is never printed.
 */

export const PHIS_AUTH_PROVIDER_USAGE = `  phis auth provider add --site <site key> --provider ${PHI_AUTH_PROVIDER_CATALOG.map((entry) => entry.providerKey).join("|")} --client-id <id>
                          [--key <installation key>] [--secret-file <path>|-] [--enabled on|off] [--login on|off]
                          [--sort-order <n>] [--tenant <tenant>] [--team-id <id>] [--key-id <id>]
                          [--scopes <list>] [--restrictions <list>] [--prompt <value>]
                          [--trusted-email-link on|off] [--callback-origin <origin>]
  phis auth provider set --site <site key> --key <installation key> [--client-id <id>] [--secret-file <path>|-]
                          [the other options of add, except --provider]
                         An identity provider of a Site, as Admin > Identity Provider keeps it. --key defaults to
                         the provider's name. --secret-file holds the client secret (Apple: the .p8 key), "-"
                         reads standard input. --enabled defaults to on, --login (offer it for signing in) to off.
                         set changes what is given; an empty value clears --scopes, --restrictions, --prompt,
                         --team-id, --key-id and --callback-origin.`;

/** Flags that map onto a body field as they are written; an empty value clears the setting. */
const TEXT_FIELDS = [
  ["client-id", "clientId"],
  ["tenant", "tenant"],
  ["team-id", "teamId"],
  ["key-id", "keyId"],
  ["scopes", "scopes"],
  ["restrictions", "restrictions"],
  ["prompt", "prompt"],
  ["callback-origin", "callbackOrigin"],
] as const;

const SWITCH_FIELDS = [
  ["enabled", "enabled"],
  ["login", "loginEnabled"],
  ["trusted-email-link", "trustedEmailLink"],
] as const;

function readBody(flags: FlagMap) {
  const body: Record<string, unknown> = {};
  for (const [name, field] of TEXT_FIELDS) {
    const value = flags.get(name);
    if (typeof value === "string") body[field] = value.trim();
  }
  for (const [name, field] of SWITCH_FIELDS) {
    const value = flags.get(name);
    if (value === undefined) continue;
    if (value !== "on" && value !== "off") throw new Error(`--${name} is on or off.`);
    body[field] = value === "on";
  }
  const sortOrder = flags.get("sort-order");
  if (sortOrder !== undefined) {
    if (typeof sortOrder !== "string" || !/^\d{1,9}$/u.test(sortOrder)) throw new Error("--sort-order is a whole number.");
    body.sortOrder = Number(sortOrder);
  }
  return body;
}

async function readSecretFile(source: string, stdin: () => Promise<string>) {
  const text = source === "-" ? await stdin() : readFileSync(path.resolve(source), "utf8");
  if (!text.trim()) throw new Error("The secret is empty.");
  return text;
}

function cliStore(pool: Pool, siteId: number, keyring: () => PhiSecretKeyring): PhiAuthInstallationStore {
  const read = () => readSiteAuthConfigurationWithDb(pool, siteId);
  const update = (change: (current: SiteAuthConfiguration) => SiteAuthConfiguration) =>
    withPoolTransaction(pool, (client) => updateSiteAuthConfigurationWithDb(client, siteId, change));
  return {
    listInstallations: async () => ((await read())?.providers ?? []).map((provider) => ({ siteId, ...provider })),
    listMethods: async () => {
      const config = await read();
      return config ? projectSiteAuthMethods(siteId, config, "primary") : [];
    },
    allowedCallbackOrigins: async () => (await read())?.policy.allowedCallbackOrigins ?? [],
    configuredSecrets: (references) => hasPhisSecretsWithDb(pool, references.filter((entry): entry is string => Boolean(entry))),
    writeSecret: (reference, value) => writePhisSecretWithDb(pool, { reference, value: value.trim(), key: keyring().current, siteId }),
    upsertInstallation: ({ siteId: _siteId, ...provider }) => update((current) => withSiteAuthProvider(current, provider)),
    upsertMethod: ({ siteId: _siteId, ...method }) => update((current) => withSiteAuthMethod(current, method)),
  };
}

function unwrap(result: PhiAuthInstallationWriteResult) {
  if (!result.ok) throw new Error(result.error);
  return result;
}

export async function runPhisAuthProviderCommand(input: {
  pool: Pool;
  site: { id: number; key: string; publicBaseUrl: string };
  subcommand: string | undefined;
  flags: FlagMap;
  keyring: () => PhiSecretKeyring;
  stdin: () => Promise<string>;
}) {
  const { pool, flags, subcommand } = input;
  if (subcommand !== "add" && subcommand !== "set") {
    throw new Error(`Unknown command: phis auth provider ${subcommand ?? ""}\n${PHIS_AUTH_PROVIDER_USAGE}`);
  }
  const site = { siteId: input.site.id, siteKey: input.site.key };
  const store = cliStore(pool, site.siteId, input.keyring);
  const body = readBody(flags);
  const secretFile = flag(flags, "secret-file");
  if (flags.has("secret-file") && !secretFile) throw new Error("--secret-file is a path, or - for standard input.");

  let installationKey: string;
  if (subcommand === "add") {
    const providerKey = required(flags, "provider");
    required(flags, "client-id");
    const { loginEnabled, sortOrder, ...createBody } = body;
    if (loginEnabled === true && (!secretFile || createBody.enabled === false)) {
      throw new Error("--login on needs an enabled installation with a secret (--secret-file).");
    }
    if (secretFile) createBody.clientSecret = await readSecretFile(secretFile, input.stdin);
    const created = unwrap(await createPhiAuthInstallation(store, site, {
      enabled: true,
      ...createBody,
      installationKey: flags.has("key") ? required(flags, "key") : providerKey,
      providerKey,
    }));
    installationKey = created.installationKey;
    // Creating never offers the provider for signing in; that is the Admin's second step, and this command's.
    if (loginEnabled !== undefined || sortOrder !== undefined) {
      unwrap(await patchPhiAuthInstallation(store, site, installationKey, { loginEnabled, sortOrder }));
    }
  } else {
    installationKey = required(flags, "key");
    if (Object.keys(body).length === 0 && !secretFile) {
      throw new Error("Nothing to set. See phis auth provider set --help.");
    }
    if (body.clientId === "") throw new Error("--client-id cannot be cleared.");
    if (secretFile) body.clientSecret = await readSecretFile(secretFile, input.stdin);
    unwrap(await patchPhiAuthInstallation(store, site, installationKey, body));
  }

  const installations = await store.listInstallations();
  const installation = installations.find((entry) => entry.installationKey === installationKey)!;
  const method = (await store.listMethods()).find((entry) => entry.providerInstallationKey === installationKey) ?? null;
  const configured = await store.configuredSecrets([installation.secretReference]);
  const linked = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM phis.user_auth_identities i
       JOIN phis.user_site_memberships m ON m.user_id = i.user_id AND m.site_id = $1
      WHERE i.issuer = $2`,
    [site.siteId, installation.issuer],
  );
  const described = serializeAuthInstallation(installation, method, input.site.publicBaseUrl, configured, Number(linked.rows[0]?.count ?? 0));
  return {
    data: { site: input.site.key, installation: described },
    lines: [
      `${subcommand === "add" ? "Added" : "Changed"} ${described.installationKey} (${described.providerKey}) on ${input.site.key}: ${described.enabled ? "enabled" : "disabled"}, login ${described.loginEnabled ? "on" : "off"}, secret ${described.secretStatus}.`,
      `Redirect URI to enter at the provider: ${described.callbackUri}`,
    ],
  };
}
