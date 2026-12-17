import { chmodSync, chownSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";

import { PHIS_ADDON_EVENTS_STALL_MINUTES_MAX, PHIS_ADDON_EVENTS_STALL_MINUTES_MIN } from "@phis/contracts/addon";

import { PHIS_ADDON_ID_PATTERN } from "./addons/schema-name.ts";
import {
  PHIS_DEFAULT_MEDIA_ROOT,
  PHIS_DEFAULT_SITE_INSTANCE_ROOT,
  PHIS_DEFAULT_SITE_SOURCE_ROOT,
  PHIS_DEFAULT_STAGES_ROOT,
} from "./host-layout.ts";
import { resolveSiteServiceAccount, resolveSiteStaticPoolReleases } from "./site-deployment-config.ts";

export const PHIS_ROOT_ENV = "PHIS_ROOT";
/**
 * The stage the packaged server serves when `PHIS_ROOT` names none: `/srv/phis/stages/prod`, on Windows
 * `%ProgramData%\phis\stages\prod` (`host-layout.ts`).
 */
export const PHIS_DEFAULT_STAGE_ROOT = path.join(PHIS_DEFAULT_STAGES_ROOT, "prod");

export { PHIS_DEFAULT_MEDIA_ROOT, PHIS_DEFAULT_SITE_INSTANCE_ROOT, PHIS_DEFAULT_SITE_SOURCE_ROOT };

export type PlatformSuperUser = {
  email: string;
  displayName?: string;
  passwordHash: string;
  enabled?: boolean;
  /**
   * Which of this operator's sessions are still good: a session cookie carries the value it was signed
   * with, and one that no longer matches is refused. Logging out and a new password count it up, which
   * ends every session the operator holds anywhere -- the cookies themselves stay stateless. Absent is
   * 0, the value of an operator who never logged out.
   */
  sessionGeneration?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type PhiSiteLocationConfig = {
  host?: string;
  port?: number;
  path?: string;
};

export type PhiSiteOverrideConfig = {
  sourceLocale?: string;
  source?: PhiSiteLocationConfig;
  instances?: PhiSiteLocationConfig[];
  /**
   * The Linux account the Site's unit runs as (`phis site config systemd`), `phis` when unset; `group` its
   * group, the account's own when unset. `phis site config set user` writes both.
   */
  user?: string;
  group?: string;
};

export type PhiSitesConfig = {
  sourcePathRoot?: string;
  instancePathRoot?: string;
  basePort?: number;
  /**
   * Where each Site's static pool lies (`src/lib/site-static-pool.mts`): `<root>/<site key>`. Unset, the
   * pool is `static-pool` in the Site's source directory.
   */
  staticPoolPathRoot?: string;
  /** How many of the newest releases the static pool keeps beside the ones an instance runs (1 to 50, 3). */
  staticPoolReleases?: number;
  overrides?: Record<string, PhiSiteOverrideConfig>;
};

export type PhisConfig = {
  sites?: PhiSitesConfig;
  runtime?: {
    containerized?: boolean;
  };
  /**
   * The setup pages' time window (`src/lib/bootstrap-window.ts`). Only ever in `phis-runtime.json`, and read
   * from there uncached; `phis setup enable|disable` and the setup's finish step write it.
   */
  bootstrap?: {
    /** ISO 8601 moment the setup closes. Missing or past: closed. */
    enabledUntil?: string;
  };
  platformSuperUsers?: PlatformSuperUser[];
  database?: {
    uri?: string;
    /**
     * What `phis-cli` migrates with, which is not what a running instance serves with.
     *
     * Section 15 keeps DDL authority away from the role that answers requests. There is deliberately no
     * fallback to `uri`: a silent one would make that separation a claim rather than a fact.
     *
     * This one cannot live in the encrypted store, because reading the store needs the database.
     */
    migrationUri?: string;
  };
  api?: {
    publicToken?: string;
    phisCdnPublicToken?: string;
    internalToken?: string;
    disableRateLimit?: boolean;
  };
  /**
   * A cache every Core instance shares, where the installation runs one.
   *
   * Optional, and nothing depends on it being there: what counts in it (the rate limits) counts in the
   * process instead when the address is absent or the cache does not answer. `redis://` or `rediss://`,
   * with credentials and a database number where needed: `redis://:secret@127.0.0.1:6379/2`.
   */
  cache?: {
    redisUrl?: string;
  };
  deepl?: {
    apiKey?: string;
    apiUrl?: string;
    /**
     * How a translation addresses its reader where the target language tells the forms apart -- German
     * Sie or du. One answer for the installation: the global store is shared by every Site, and a store
     * that mixed both read as two voices on one page. `prefer_*` falls back to DeepL's default for a
     * language without the distinction instead of refusing it. Absent is DeepL's default, which decides
     * per sentence.
     */
    formality?: "prefer_more" | "prefer_less";
  };
  registration?: {
    intentEncryptionKey?: string;
  };
  auth?: {
    transactionEncryptionKey?: string;
  };
  /**
   * What operator session cookies are signed with, and nothing else is.
   *
   * It used to be `api.internalToken`, which every Site runtime holds: anyone with a Site's copy could
   * mint an operator session for any address. A key of its own, written by the setup finish and by
   * `phis operator add`, keeps the operator surface out of reach of the Sites it administers.
   */
  operator?: {
    sessionSecret?: string;
  };
  /**
   * The one secret that stays out of the database.
   *
   * Every other secret lives encrypted in `phis.server_secrets`, so a second instance reads what the
   * first one wrote. This key is what a new host needs before it can serve anything, and an instance
   * that cannot read it must not report ready.
   */
  secrets?: {
    encryptionKey?: string;
    /** Required beside `encryptionKey`: it names the key on every row sealed with it. */
    encryptionKeyVersion?: number;
    /**
     * The keys a rotation (`phis secret rotate-key`) replaced. They only read, and only until
     * `phis secret reencrypt` has moved their rows; `phis secret drop-previous-keys` removes them.
     */
    previousKeys?: { version: number; encryptionKey: string }[];
  };
  forms?: {
    timeouts?: {
      minSubmitMs?: number;
      maxSubmitMs?: number;
    };
  };
  email?: {
    from?: string;
    fromName?: string;
    smtp?: {
      targets?: string[];
      secure?: boolean;
      ignoreTls?: boolean;
      tlsRejectUnauthorized?: boolean;
      /**
       * The login every target shares. Both fields or neither; with it set the connection must be
       * encrypted (`secure`, or STARTTLS, which is then required) and `ignoreTls` is refused. The password
       * is a secret of this file like the tokens above and never leaves the server.
       */
      auth?: {
        user?: string;
        password?: string;
      };
    };
  };
  /**
   * What the links inside outgoing messages are signed with.
   *
   * An unsubscribe link has to work for as long as the mail carrying it exists, which rules out a stored
   * one-time token, and it must not be guessable, which rules out an unsigned id. So the link carries a
   * signature over the recipient and a salt kept beside the membership, and this is the key -- the salt
   * alone is public and proves nothing. Installation-wide and therefore here: two instances must sign the
   * same link, and rotating this invalidates every link still sitting in a mailbox.
   */
  notifications?: {
    linkSecret?: string;
  };
  /**
   * Notices (design/THREADS.md, "Notices"). Installation-wide, operator-owned, read by `queues.prune` and
   * `phis maintain --task queue-retention`.
   */
  notices?: {
    /**
     * After how many days a resolved notice is deleted with its thread and messages, counted from its
     * `resolved_at`: an integer from `PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MIN` to `_MAX`. Absent:
     * `PHIS_NOTICE_RESOLVED_RETENTION_DAYS_DEFAULT` (180). An open notice is never deleted.
     */
    resolvedRetentionDays?: number;
    /**
     * After how many minutes the oldest event an Add-on is owed on a Site counts as stalled (notice
     * `addon-events-stalled`), by Site key and then Add-on id: a whole number from
     * `PHIS_ADDON_EVENTS_STALL_MINUTES_MIN` (10) to `_MAX` (1440). It replaces what the Add-on's manifest
     * suggests (`eventDelivery.stallAfterMinutes`, else `PHIS_ADDON_EVENTS_STALL_MINUTES_DEFAULT`, 30), longer
     * or shorter. Per Site and Add-on, because the stream judged is one Add-on's on one Site; a Site key no Site
     * has fails `phis config validate`. Absent: the manifest's value.
     */
    addonEventsStallAfterMinutes?: Record<string, Record<string, number>>;
  };
  /**
   * Runtime measurements (`phis.runtime_metric_samples`): what the Admin Dashboard's runtime card draws.
   * Installation-wide, operator-owned, read by the Core job `runtime-metrics.prune`.
   */
  runtimeMetrics?: {
    /**
     * After how many days a sample is deleted: an integer from `PHIS_RUNTIME_METRICS_RETENTION_DAYS_MIN` to
     * `_MAX`. Absent: `PHIS_RUNTIME_METRICS_RETENTION_DAYS_DEFAULT` (30).
     */
    retentionDays?: number;
  };
  /**
   * Local Storage defaults only. The global `local | s3` switch, the persisted public URL base, and
   * inline S3 credentials are retired: a Storage Provider and its configuration are bound per Site
   * through `media_storage_profiles`. See `GROUPS_AND_STORAGE.md` section 8.
   */
  media?: {
    /** Seeds the Local Storage Profile's config the first time it is materialized. */
    storageKeyPrefix?: string;
    local?: {
      rootDir?: string;
    };
    /**
     * Versioned installation defaults applied once when a Site's `site_media_config` row is first
     * materialized. Operator owned: Site administration edits the row, never this layer, and there is
     * no request-time fallback to it. See `GROUPS_AND_STORAGE.md` section 7.
     */
    defaults?: {
      userQuotaBytes?: number | null;
      groupQuotaBytes?: number | null;
    };
  };
  translation?: {
    sourceLocale?: string;
    /**
     * Where a translation comes from. See TRANSLATIONS.md, "Translation modes".
     *
     * `cdn+deepl` asks the CDN first and DeepL for what it does not answer; `deepl` is the same without
     * the CDN in front, which an installation that words its own global messages wants, because the CDN
     * answers first and would win. `add-on` hands the question to the translation service provider the
     * operator selected. `none` returns source text.
     */
    mode?: "deepl" | "cdn+deepl" | "add-on" | "none";
    /**
     * Which translation service provider `add-on` mode uses, as the provider key of a manifest.
     *
     * Several implementations may be installed, so naming the kind is not enough -- uniqueness is on
     * `(service kind, provider key)`. Empty while nothing is selected, which is also what an
     * installation with no such Add-on can only ever have.
     */
    providerKey?: string;
    /**
     * The secret the selected translation Provider is given, as a secret reference.
     *
     * Installation-wide and therefore here, not in an Add-on's per-Site configuration: which translator
     * an installation uses is an installation's decision, and the Provider is handed no Site at all. The
     * reference names the secret and never holds it -- `addon:@scope/name:api-key` -- and Core resolves
     * it, because the configuration that names it is Core's and an Add-on asking for its own reference
     * would be an Add-on trusted to ask only for its own.
     *
     * Empty is a Provider that needs none, which is a real case: one that talks to a model on the same
     * machine has nothing to authenticate with.
     */
    secretReference?: string;
    mirrorBaseUrl?: string;
    supportedLocales?: string[];
    allowedLocales?: string[];
    allowPublicWrites?: boolean;
    allowPublicReads?: boolean;
    /**
     * When the window for creating global messages closes, as an ISO timestamp.
     *
     * `allowPublicWrites` says a public caller may write; this says until when it may write messages
     * nobody here has seen yet. Absent is closed, because a window has to be opened deliberately, and
     * it is capped at ten minutes where it is written (`PHIS_TRANSLATION_WRITE_WINDOW_MAX_MS`). It runs
     * out by being read rather than by being switched off, so nothing has to remember to close it.
     */
    allowPublicWritesUntil?: string;
  };
};

export type ConfigFileLoadResult = {
  config: PhisConfig;
  error?: string;
};

export type PhiConfigPaths = {
  root: string;
  static: string;
  runtime: string;
};

export const DEFAULT_CONFIG: PhisConfig = {
  sites: {
    sourcePathRoot: PHIS_DEFAULT_SITE_SOURCE_ROOT,
    instancePathRoot: PHIS_DEFAULT_SITE_INSTANCE_ROOT,
    basePort: 52000,
  },
  runtime: {
    containerized: false,
  },
  platformSuperUsers: [],
  email: {
    fromName: "",
    smtp: {
      targets: [],
      secure: false,
      ignoreTls: false,
    },
  },
  media: {
    storageKeyPrefix: "sites",
    local: {
      rootDir: PHIS_DEFAULT_MEDIA_ROOT,
    },
    // Capacity only. Whether a Space kind exists at all is not configured here: it follows from the
    // Modules a Site activates, so a Site that activates none has no User or Group Space.
    defaults: {
      userQuotaBytes: null,
      groupQuotaBytes: null,
    },
  },
  translation: {
    sourceLocale: "en",
    mode: "none",
    mirrorBaseUrl: "https://api.phis.dev",
    supportedLocales: ["en"],
    allowedLocales: ["en"],
    allowPublicWrites: false,
    allowPublicReads: false,
  },
};

export function resolvePhiSiteSourceLocale(config: PhisConfig, siteKeyInput: string) {
  const siteKey = siteKeyInput.trim().toLowerCase();
  const siteLocale = siteKey ? config.sites?.overrides?.[siteKey]?.sourceLocale?.trim().toLowerCase() : "";
  const fallbackLocale = config.translation?.sourceLocale?.trim().toLowerCase() ?? "";
  return siteLocale || fallbackLocale || "en";
}

export function loadConfigFileSync(configPath: string): ConfigFileLoadResult {
  try {
    const raw = readFileSync(configPath, "utf-8");
    return {
      config: JSON.parse(raw) as PhisConfig,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown config file read failure.";
    return {
      config: {},
      error: message,
    };
  }
}

/** Who this process runs as, for a message: the account name, else the uid. */
function describeCurrentAccount() {
  try {
    return userInfo().username;
  } catch {
    return `uid ${process.getuid?.() ?? "unknown"}`;
  }
}

/**
 * A configuration file, read strictly: a missing file is an empty configuration, every other failure an
 * error that names the file and the account. An unreadable file read as empty would hand the caller the
 * defaults in its place -- a Site's own account reading the stage's runtime file got the default Site
 * paths, and a prune of its static pool could then miss the release an instance runs -- and a writer that
 * reads, changes and writes the runtime file would write it back without what it could not read.
 */
export function readConfigFileSync(configPath: string): PhisConfig {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    throw new Error(
      code === "EACCES" || code === "EPERM"
        ? `Cannot read ${configPath} as ${describeCurrentAccount()} (${code}). Run this as an account that may read it.`
        : `Cannot read ${configPath} as ${describeCurrentAccount()}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  try {
    return JSON.parse(raw) as PhisConfig;
  } catch (error) {
    throw new Error(`${configPath} is not valid JSON: ${(error as Error).message}`, { cause: error });
  }
}

export function mergeConfig(base: PhisConfig, override: PhisConfig): PhisConfig {
  const mergedSiteOverrides =
    base.sites?.overrides || override.sites?.overrides
      ? Object.fromEntries(
          Array.from(
            new Set([
              ...Object.keys(base.sites?.overrides ?? {}),
              ...Object.keys(override.sites?.overrides ?? {}),
            ]),
          ).map((siteKey) => [
            siteKey,
            {
              ...base.sites?.overrides?.[siteKey],
              ...override.sites?.overrides?.[siteKey],
              source: {
                ...base.sites?.overrides?.[siteKey]?.source,
                ...override.sites?.overrides?.[siteKey]?.source,
              },
              instances:
                override.sites?.overrides?.[siteKey]?.instances ??
                base.sites?.overrides?.[siteKey]?.instances,
            },
          ]),
        )
      : undefined;

  return {
    ...base,
    ...override,
    sites: {
      ...base.sites,
      ...override.sites,
      overrides: mergedSiteOverrides,
    },
    runtime: {
      ...base.runtime,
      ...override.runtime,
    },
    bootstrap: {
      ...base.bootstrap,
      ...override.bootstrap,
    },
    platformSuperUsers: override.platformSuperUsers ?? base.platformSuperUsers,
    database: {
      ...base.database,
      ...override.database,
    },
    api: {
      ...base.api,
      ...override.api,
    },
    cache: {
      ...base.cache,
      ...override.cache,
    },
    deepl: {
      ...base.deepl,
      ...override.deepl,
    },
    registration: {
      ...base.registration,
      ...override.registration,
    },
    auth: {
      ...base.auth,
      ...override.auth,
    },
    forms: {
      ...base.forms,
      ...override.forms,
      timeouts: {
        ...base.forms?.timeouts,
        ...override.forms?.timeouts,
      },
    },
    email: {
      ...base.email,
      ...override.email,
      smtp: {
        ...base.email?.smtp,
        ...override.email?.smtp,
        targets: override.email?.smtp?.targets ?? base.email?.smtp?.targets,
      },
    },
    media: {
      ...base.media,
      ...override.media,
      storageKeyPrefix: override.media?.storageKeyPrefix ?? base.media?.storageKeyPrefix,
      local: {
        ...base.media?.local,
        ...override.media?.local,
      },
      defaults: {
        ...base.media?.defaults,
        ...override.media?.defaults,
      },
    },
    translation: {
      ...base.translation,
      ...override.translation,
      supportedLocales:
        override.translation?.supportedLocales ??
        override.translation?.allowedLocales ??
        base.translation?.supportedLocales ??
        base.translation?.allowedLocales,
      allowedLocales:
        override.translation?.allowedLocales ?? base.translation?.allowedLocales,
    },
  };
}

export function readPhiStaticConfigSync(configPaths: PhiConfigPaths) {
  return readConfigFileSync(configPaths.static);
}

export function readPhiRuntimeConfigSync(configPaths: PhiConfigPaths) {
  return readConfigFileSync(configPaths.runtime);
}

/** The defaults, then the static file, then the runtime file over both. */
export function mergePhiConfigLayers(staticConfig: PhisConfig, runtimeConfig: PhisConfig) {
  return mergeConfig(mergeConfig(DEFAULT_CONFIG, staticConfig), runtimeConfig);
}

export function readMergedPhiConfigSync(configPaths: PhiConfigPaths) {
  return mergePhiConfigLayers(readPhiStaticConfigSync(configPaths), readPhiRuntimeConfigSync(configPaths));
}

export type PhiSiteHostConfig = {
  config: PhisConfig;
  /** False where this account may not read `phis-runtime.json`: a Site's own account, as it should be. */
  runtimeRead: boolean;
};

/**
 * The configuration the commands on a Site's host read (`phis update`, `phis reconcile`, `phis site static`,
 * `phis site actions-key`, `phis site drain`): both files where this account may read them, as the operator
 * and the stage's account may; `phis-config.json` alone where `phis-runtime.json` refuses it, which is a
 * Site that runs as its own account (`sites.overrides.<key>.user`) -- the runtime file holds the database
 * passwords and the operator's token and is never theirs to read.
 *
 * Not a fallback for a broken file: only EACCES and EPERM on the runtime file are taken as "not this
 * account's", every other failure stops the command, and the caller says that the runtime file was not
 * read. What a Site's own account would miss is kept out of that file: a Site with a `user` has no
 * `source` or `instances` in `phis-runtime.json` (`describePhiSiteUserOverrideIssues`), so the paths it
 * builds and prunes with are the ones its unit and web server are made from.
 */
export function readPhiSiteHostConfigSync(configPaths: PhiConfigPaths): PhiSiteHostConfig {
  const staticConfig = readPhiStaticConfigSync(configPaths);
  let runtimeConfig: PhisConfig;
  try {
    runtimeConfig = readPhiRuntimeConfigSync(configPaths);
  } catch (error) {
    const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    return { config: mergePhiConfigLayers(staticConfig, {}), runtimeRead: false };
  }
  const config = mergePhiConfigLayers(staticConfig, runtimeConfig);
  const issues = describePhiSiteUserOverrideIssues(config, runtimeConfig);
  if (issues.length > 0) throw new Error(issues.join(" "));
  return { config, runtimeRead: true };
}

/**
 * A Site that runs as its own account (`sites.overrides.<key>.user`) cannot read `phis-runtime.json`, so
 * its paths must not depend on it: a `source` or `instances` override for it there is refused. The same
 * override in `phis-config.json`, which every account reads, is what such a Site uses.
 */
export function describePhiSiteUserOverrideIssues(merged: PhisConfig, runtimeLayer: PhisConfig) {
  const issues: string[] = [];
  for (const [siteKey, override] of Object.entries(runtimeLayer.sites?.overrides ?? {})) {
    if (!merged.sites?.overrides?.[siteKey]?.user) continue;
    const paths = (["source", "instances"] as const).filter((field) => override?.[field] !== undefined);
    if (paths.length === 0) continue;
    issues.push(
      `sites.overrides.${siteKey} sets user, and its ${paths.join(" and ")} lie in phis-runtime.json, which the Site's `
        + `own account cannot read: move ${paths.join(" and ")} to sites.overrides.${siteKey} in phis-config.json.`,
    );
  }
  return issues;
}

/**
 * The runtime file holds the database passwords and the API tokens, so it is readable by its owner alone.
 * The mode is set where the file is created rather than corrected afterwards: the write replaces the file
 * by renaming a fresh one over it, which would otherwise carry the umask's mode and undo a `chmod 0600`
 * an operator made. A temp file an interrupted write left behind is removed first, because `mode` only
 * applies to a file the write creates.
 *
 * Owner-only makes the owner decide who can start the server. The rename hands the file to whoever wrote
 * it, and an operator typically runs `phis` as root while the server runs as the stage's account: a file
 * root then owns is one the server can no longer read. So a write as root gives the new file the owner and
 * group of the file it replaces, or of the `config/` directory when there is none yet. Another account
 * cannot change ownership and keeps its own.
 */
export function writePhiRuntimeConfigSync(configPaths: PhiConfigPaths, config: PhisConfig) {
  const nextContent = `${JSON.stringify(config, null, 2)}\n`;
  const tempPath = `${configPaths.runtime}.tmp`;
  rmSync(tempPath, { force: true });
  writeFileSync(tempPath, nextContent, { encoding: "utf-8", mode: 0o600 });
  if (process.getuid?.() === 0) {
    const owner = statOrNull(configPaths.runtime) ?? statOrNull(path.dirname(configPaths.runtime));
    if (owner) chownSync(tempPath, owner.uid, owner.gid);
  }
  renameSync(tempPath, configPaths.runtime);
}

/**
 * The modes of the files the Core keeps in a stage's `config/`, set on every write (S4, 0.15): secret 0600;
 * not secret but read by a Site's own account on the Site's host 0644 (`phis update` reads the Modules,
 * every command the version stamp, and `phis-config.json` is the package's or the operator's own, 0644);
 * every other one 0640, the stage's account and its group.
 */
export const PHI_STAGE_CONFIG_FILE_MODES = {
  "phis-runtime.json": 0o600,
  "phis-modules.json": 0o644,
  "phis-instance.json": 0o644,
  "phis-addons.json": 0o640,
  "phis-proxy.json": 0o640,
  "phis-email-test.json": 0o640,
} as const;

/**
 * A file of a stage's `config/`, written with its mode from `PHI_STAGE_CONFIG_FILE_MODES`: a temporary file
 * beside it, chmod-ed past the umask, handed as root to the owner of the file it replaces or of `config/`,
 * then renamed over the old one -- so the mode is the same whoever wrote it, and the stage's account can
 * still rewrite what root wrote.
 */
export function writePhiStageConfigFileSync(file: string, content: string) {
  const name = path.basename(file) as keyof typeof PHI_STAGE_CONFIG_FILE_MODES;
  const mode = PHI_STAGE_CONFIG_FILE_MODES[name];
  if (mode === undefined) throw new Error(`${file} is no stage configuration file with a known mode.`);
  mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.tmp`;
  rmSync(tempPath, { force: true });
  writeFileSync(tempPath, content, { encoding: "utf-8", mode });
  chmodSync(tempPath, mode);
  if (process.getuid?.() === 0) {
    const owner = statOrNull(file) ?? statOrNull(path.dirname(file));
    if (owner) chownSync(tempPath, owner.uid, owner.gid);
  }
  renameSync(tempPath, file);
}

function statOrNull(target: string) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateSiteLocationConfig(
  value: PhiSiteLocationConfig | undefined,
  keyPrefix: string,
  issues: string[],
) {
  if (!value) {
    return;
  }

  if (value.host !== undefined && typeof value.host !== "string") {
    issues.push(`${keyPrefix}.host must be a string.`);
  }

  if (value.port !== undefined && (!Number.isInteger(value.port) || value.port <= 0)) {
    issues.push(`${keyPrefix}.port must be a positive integer.`);
  }

  if (value.path !== undefined && typeof value.path !== "string") {
    issues.push(`${keyPrefix}.path must be a string.`);
  }
}

/** How long a resolved notice is kept (`notices.resolvedRetentionDays`), in days: default and bounds. */
export const PHIS_NOTICE_RESOLVED_RETENTION_DAYS_DEFAULT = 180;
/** A week: the link in a resolve mail still opens the thread for that long. */
export const PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MIN = 7;
/** Ten years. */
export const PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MAX = 3650;

function describePhiNoticeRetentionProblem(config: PhisConfig) {
  const days: unknown = config.notices?.resolvedRetentionDays;
  if (days === undefined) return null;
  if (typeof days !== "number" || !Number.isInteger(days)
    || days < PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MIN || days > PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MAX) {
    return `notices.resolvedRetentionDays must be an integer from ${PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MIN} to `
      + `${PHIS_NOTICE_RESOLVED_RETENTION_DAYS_MAX} (days).`;
  }
  return null;
}

/** How long a runtime measurement is kept (`runtimeMetrics.retentionDays`), in days: default and bounds. */
export const PHIS_RUNTIME_METRICS_RETENTION_DAYS_DEFAULT = 30;
export const PHIS_RUNTIME_METRICS_RETENTION_DAYS_MIN = 1;
export const PHIS_RUNTIME_METRICS_RETENTION_DAYS_MAX = 365;

function describePhiRuntimeMetricsRetentionProblem(config: PhisConfig) {
  const days: unknown = config.runtimeMetrics?.retentionDays;
  if (days === undefined) return null;
  if (typeof days !== "number" || !Number.isInteger(days)
    || days < PHIS_RUNTIME_METRICS_RETENTION_DAYS_MIN || days > PHIS_RUNTIME_METRICS_RETENTION_DAYS_MAX) {
    return `runtimeMetrics.retentionDays must be an integer from ${PHIS_RUNTIME_METRICS_RETENTION_DAYS_MIN} to `
      + `${PHIS_RUNTIME_METRICS_RETENTION_DAYS_MAX} (days).`;
  }
  return null;
}

const isPhiConfigRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PHI_ADDON_EVENTS_STALL_SHAPE_PROBLEM =
  "notices.addonEventsStallAfterMinutes must be an object keyed by Site key, each an object keyed by Add-on id.";
const phiAddonEventsStallSiteProblem = (siteKey: string) =>
  `notices.addonEventsStallAfterMinutes.${siteKey} must be an object keyed by Add-on id.`;

function describePhiAddonEventsStallMinutesProblem(siteKey: string, addonId: string, minutes: unknown) {
  if (typeof minutes === "number" && Number.isInteger(minutes)
    && minutes >= PHIS_ADDON_EVENTS_STALL_MINUTES_MIN && minutes <= PHIS_ADDON_EVENTS_STALL_MINUTES_MAX) {
    return null;
  }
  return `notices.addonEventsStallAfterMinutes.${siteKey}["${addonId}"] must be a whole number of minutes from `
    + `${PHIS_ADDON_EVENTS_STALL_MINUTES_MIN} to ${PHIS_ADDON_EVENTS_STALL_MINUTES_MAX}.`;
}

function describePhiAddonEventsStallProblems(config: PhisConfig): string[] {
  const stated: unknown = config.notices?.addonEventsStallAfterMinutes;
  if (stated === undefined) return [];
  if (!isPhiConfigRecord(stated)) return [PHI_ADDON_EVENTS_STALL_SHAPE_PROBLEM];
  const problems: string[] = [];
  for (const [siteKey, addons] of Object.entries(stated)) {
    if (!isPhiConfigRecord(addons)) {
      problems.push(phiAddonEventsStallSiteProblem(siteKey));
      continue;
    }
    for (const [addonId, minutes] of Object.entries(addons)) {
      if (!PHIS_ADDON_ID_PATTERN.test(addonId)) {
        problems.push(`notices.addonEventsStallAfterMinutes.${siteKey}: "${addonId}" is not an Add-on id (@scope/name).`);
      }
      const problem = describePhiAddonEventsStallMinutesProblem(siteKey, addonId, minutes);
      if (problem) problems.push(problem);
    }
  }
  return problems;
}

/**
 * The Site keys `notices.addonEventsStallAfterMinutes` names, for `phis config validate` to look up: a key no
 * Site has is a setting that never applies. Empty where the setting is absent or not an object (which
 * `validatePhiConfig` reports).
 */
export function listPhiAddonEventsStallSiteKeys(config: PhisConfig): string[] {
  const stated: unknown = config.notices?.addonEventsStallAfterMinutes;
  return isPhiConfigRecord(stated) ? Object.keys(stated) : [];
}

/**
 * The operator's wait before an Add-on's events count as stalled on one Site
 * (`notices.addonEventsStallAfterMinutes.<siteKey>.<addonId>`), or null where none is set. Only the path to
 * this one value is read: a setting of another shape on that path or out of bounds throws, as
 * `validatePhiConfig` reports it, rather than being read as unset; a bad value for another Site or Add-on is
 * that cell's, and does not keep this one from being judged.
 */
export function readPhiAddonEventsStallOverride(config: PhisConfig, siteKey: string, addonId: string): number | null {
  const stated: unknown = config.notices?.addonEventsStallAfterMinutes;
  if (stated === undefined) return null;
  if (!isPhiConfigRecord(stated)) throw new Error(PHI_ADDON_EVENTS_STALL_SHAPE_PROBLEM);
  if (!Object.hasOwn(stated, siteKey)) return null;
  const addons = stated[siteKey];
  if (!isPhiConfigRecord(addons)) throw new Error(phiAddonEventsStallSiteProblem(siteKey));
  if (!Object.hasOwn(addons, addonId)) return null;
  const minutes = addons[addonId];
  const problem = describePhiAddonEventsStallMinutesProblem(siteKey, addonId, minutes);
  if (problem) throw new Error(problem);
  return minutes as number;
}

/**
 * After how many days a resolved notice is deleted (`notices.resolvedRetentionDays`): the stated value, or
 * `PHIS_NOTICE_RESOLVED_RETENTION_DAYS_DEFAULT` where none is stated. A value of another type or out of
 * bounds throws, as `validatePhiConfig` reports it, rather than being read as the default.
 */
export function readPhiNoticeResolvedRetentionDays(config: PhisConfig): number {
  const problem = describePhiNoticeRetentionProblem(config);
  if (problem) throw new Error(problem);
  return config.notices?.resolvedRetentionDays ?? PHIS_NOTICE_RESOLVED_RETENTION_DAYS_DEFAULT;
}

/** After how many days a runtime sample is deleted (`runtimeMetrics.retentionDays`): the stated value, or the default; a bad value throws. */
export function readPhiRuntimeMetricsRetentionDays(config: PhisConfig): number {
  const problem = describePhiRuntimeMetricsRetentionProblem(config);
  if (problem) throw new Error(problem);
  return config.runtimeMetrics?.retentionDays ?? PHIS_RUNTIME_METRICS_RETENTION_DAYS_DEFAULT;
}

/**
 * What is wrong with `email.smtp.auth`, or null. The one rule the validator and the transport both apply,
 * so a half-set login or one that would travel in clear text is refused before it is used.
 */
export function describePhiSmtpAuthProblem(smtp: NonNullable<PhisConfig["email"]>["smtp"]) {
  const auth: unknown = smtp?.auth;
  if (auth === undefined) return null;
  if (auth === null || typeof auth !== "object" || Array.isArray(auth)) {
    return "email.smtp.auth must be an object with user and password.";
  }
  const { user, password } = auth as { user?: unknown; password?: unknown };
  if (
    (user !== undefined && typeof user !== "string") ||
    (password !== undefined && typeof password !== "string")
  ) {
    return "email.smtp.auth.user and email.smtp.auth.password must be strings.";
  }
  const hasUser = Boolean(user?.trim());
  const hasPassword = Boolean(password);
  if (hasUser !== hasPassword) {
    return `email.smtp.auth needs both user and password; ${hasUser ? "password" : "user"} is missing.`;
  }
  if (hasUser && smtp?.ignoreTls === true && smtp.secure !== true) {
    return "email.smtp.auth is set together with email.smtp.ignoreTls: true; the login would be sent " +
      "unencrypted. Remove ignoreTls, or remove auth.";
  }
  return null;
}

export function validatePhiConfig(config: PhisConfig) {
  const issues: string[] = [];

  if (
    config.platformSuperUsers &&
    !Array.isArray(config.platformSuperUsers)
  ) {
    issues.push("platformSuperUsers must be an array.");
  }

  if (
    config.sites?.sourcePathRoot !== undefined &&
    typeof config.sites.sourcePathRoot !== "string"
  ) {
    issues.push("sites.sourcePathRoot must be a string.");
  }

  if (
    config.sites?.instancePathRoot !== undefined &&
    typeof config.sites.instancePathRoot !== "string"
  ) {
    issues.push("sites.instancePathRoot must be a string.");
  }

  if (
    config.sites?.basePort !== undefined &&
    (!Number.isInteger(config.sites.basePort) || config.sites.basePort <= 0)
  ) {
    issues.push("sites.basePort must be a positive integer.");
  }

  if (
    config.sites?.staticPoolPathRoot !== undefined &&
    (typeof config.sites.staticPoolPathRoot !== "string" || !config.sites.staticPoolPathRoot.trim())
  ) {
    issues.push("sites.staticPoolPathRoot must be a non-empty string.");
  }

  try {
    resolveSiteStaticPoolReleases(config.sites);
  } catch (error) {
    issues.push((error as Error).message);
  }

  if (
    config.sites?.overrides !== undefined &&
    (typeof config.sites.overrides !== "object" ||
      config.sites.overrides === null ||
      Array.isArray(config.sites.overrides))
  ) {
    issues.push("sites.overrides must be an object keyed by site key.");
  }

  for (const [siteKey, override] of Object.entries(config.sites?.overrides ?? {})) {
    try {
      resolveSiteServiceAccount({ key: siteKey }, config.sites);
    } catch (error) {
      issues.push((error as Error).message);
    }
    if (override.sourceLocale !== undefined &&
      (typeof override.sourceLocale !== "string" || !override.sourceLocale.trim())) {
      issues.push(`sites.overrides.${siteKey}.sourceLocale must be a non-empty string.`);
    }
    validateSiteLocationConfig(override.source, `sites.overrides.${siteKey}.source`, issues);

    if (override.instances !== undefined && !Array.isArray(override.instances)) {
      issues.push(`sites.overrides.${siteKey}.instances must be an array.`);
      continue;
    }

    for (const [index, instance] of (override.instances ?? []).entries()) {
      validateSiteLocationConfig(
        instance,
        `sites.overrides.${siteKey}.instances[${index}]`,
        issues,
      );
    }
  }

  const seenEmails = new Set<string>();

  for (const [index, user] of (config.platformSuperUsers ?? []).entries()) {
    if (!user.email?.trim()) {
      issues.push(`platformSuperUsers[${index}].email is required.`);
    }
    if (!user.passwordHash?.trim()) {
      issues.push(`platformSuperUsers[${index}].passwordHash is required.`);
    }
    if (user.sessionGeneration !== undefined
      && (!Number.isSafeInteger(user.sessionGeneration) || user.sessionGeneration < 0)) {
      issues.push(`platformSuperUsers[${index}].sessionGeneration must be a non-negative integer.`);
    }

    const normalizedEmail = user.email.trim().toLowerCase();
    if (seenEmails.has(normalizedEmail)) {
      issues.push(`platformSuperUsers contains duplicate email ${user.email}.`);
    }
    seenEmails.add(normalizedEmail);
  }

  const bootstrap = config.bootstrap as Record<string, unknown> | undefined;
  if (bootstrap && "enabled" in bootstrap) {
    issues.push(
      "bootstrap.enabled is gone: the setup opens for a time with `phis setup enable` (bootstrap.enabledUntil). "
        + "Remove the key.",
    );
  }
  if (
    bootstrap?.enabledUntil !== undefined
    && (typeof bootstrap.enabledUntil !== "string" || Number.isNaN(new Date(bootstrap.enabledUntil).getTime()))
  ) {
    issues.push("bootstrap.enabledUntil must be an ISO 8601 moment.");
  }

  issues.push(...describePhiAddonEventsStallProblems(config));
  const noticeRetention = describePhiNoticeRetentionProblem(config);
  if (noticeRetention) issues.push(noticeRetention);
  const runtimeMetricsRetention = describePhiRuntimeMetricsRetentionProblem(config);
  if (runtimeMetricsRetention) issues.push(runtimeMetricsRetention);

  if (
    config.auth?.transactionEncryptionKey !== undefined &&
    !/^[a-f0-9]{64}$/i.test(config.auth.transactionEncryptionKey)
  ) {
    issues.push("auth.transactionEncryptionKey must be a 64-character hex string.");
  }

  if (
    config.secrets?.encryptionKey !== undefined &&
    !/^[a-f0-9]{64}$/i.test(config.secrets.encryptionKey)
  ) {
    issues.push("secrets.encryptionKey must be a 64-character hex string.");
  }

  if (
    config.secrets?.encryptionKeyVersion !== undefined &&
    (!Number.isInteger(config.secrets.encryptionKeyVersion) ||
      config.secrets.encryptionKeyVersion < 1)
  ) {
    issues.push("secrets.encryptionKeyVersion must be a positive integer.");
  }

  if (config.secrets?.encryptionKey !== undefined && config.secrets.encryptionKeyVersion === undefined) {
    issues.push("secrets.encryptionKeyVersion is required beside secrets.encryptionKey: it names the key on every row sealed with it.");
  }

  if (config.secrets?.previousKeys !== undefined) {
    const previous = config.secrets.previousKeys as unknown;
    const current = config.secrets.encryptionKeyVersion;
    if (!Array.isArray(previous) || config.secrets.encryptionKey === undefined) {
      issues.push("secrets.previousKeys must be a list, and only beside secrets.encryptionKey.");
    } else {
      const versions = new Set<number>();
      for (const [index, entry] of previous.entries()) {
        const record = entry as { version?: unknown; encryptionKey?: unknown } | null;
        if (typeof record?.encryptionKey !== "string" || !/^[a-f0-9]{64}$/i.test(record.encryptionKey)) {
          issues.push(`secrets.previousKeys[${index}].encryptionKey must be a 64-character hex string.`);
        }
        const version = record?.version;
        if (typeof version !== "number" || !Number.isInteger(version) || version < 1
          || (typeof current === "number" && version >= current) || versions.has(version)) {
          issues.push(`secrets.previousKeys[${index}].version must be a positive integer below secrets.encryptionKeyVersion, each once.`);
        } else {
          versions.add(version);
        }
      }
    }
  }

  // `auth.secrets` used to live here in cleartext. It is a row in `phis.server_secrets` now, and an
  // installation still carrying the field runs `phis auth import-secrets` once.
  if (config.auth && "secrets" in config.auth) {
    issues.push(
      "auth.secrets is no longer read. Run `phis auth import-secrets` to move it into the encrypted " +
      "store, which is what a second instance can read.",
    );
  }

  if (
    config.email?.smtp?.targets &&
    !isStringArray(config.email.smtp.targets)
  ) {
    issues.push("email.smtp.targets must be an array of strings.");
  }

  const smtpAuthProblem = describePhiSmtpAuthProblem(config.email?.smtp);
  if (smtpAuthProblem) {
    issues.push(smtpAuthProblem);
  }

  for (const key of ["userQuotaBytes", "groupQuotaBytes"] as const) {
    const value = config.media?.defaults?.[key];
    if (
      value !== undefined && value !== null &&
      (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    ) {
      issues.push(`media.defaults.${key} must be null or a non-negative integer.`);
    }
  }

  if (
    config.media?.storageKeyPrefix !== undefined &&
    typeof config.media.storageKeyPrefix !== "string"
  ) {
    issues.push("media.storageKeyPrefix must be a string.");
  }

  if (
    config.media?.local?.rootDir !== undefined &&
    typeof config.media.local.rootDir !== "string"
  ) {
    issues.push("media.local.rootDir must be a string.");
  }







  if (
    config.translation?.sourceLocale !== undefined &&
    (typeof config.translation.sourceLocale !== "string" || !config.translation.sourceLocale.trim())
  ) {
    issues.push("translation.sourceLocale must be a non-empty string.");
  }

  if (
    config.translation?.supportedLocales &&
    !isStringArray(config.translation.supportedLocales)
  ) {
    issues.push("translation.supportedLocales must be an array of strings.");
  }

  if (
    config.translation?.allowedLocales &&
    !isStringArray(config.translation.allowedLocales)
  ) {
    issues.push("translation.allowedLocales must be an array of strings.");
  }

  const configuredSupportedLocales =
    (isStringArray(config.translation?.supportedLocales)
      ? config.translation?.supportedLocales
      : isStringArray(config.translation?.allowedLocales)
        ? config.translation?.allowedLocales
        : []) ?? [];
  const supportedLocales = new Set(
    configuredSupportedLocales.map((locale) => locale.trim().toLowerCase()),
  );
  const globalSourceLocale = config.translation?.sourceLocale?.trim().toLowerCase();
  if (globalSourceLocale && supportedLocales.size > 0 && !supportedLocales.has(globalSourceLocale)) {
    issues.push("translation.sourceLocale must be included in translation.supportedLocales.");
  }
  for (const [siteKey, override] of Object.entries(config.sites?.overrides ?? {})) {
    const sourceLocale = override.sourceLocale?.trim().toLowerCase();
    if (sourceLocale && supportedLocales.size > 0 && !supportedLocales.has(sourceLocale)) {
      issues.push(
        `sites.overrides.${siteKey}.sourceLocale must be included in translation.supportedLocales.`,
      );
    }
  }

  if (
    config.forms?.timeouts !== undefined &&
    (typeof config.forms.timeouts !== "object" ||
      config.forms.timeouts === null ||
      Array.isArray(config.forms.timeouts))
  ) {
    issues.push("forms.timeouts must be an object.");
  }

  if (
    config.forms?.timeouts?.minSubmitMs !== undefined &&
    (!Number.isInteger(config.forms.timeouts.minSubmitMs) ||
      config.forms.timeouts.minSubmitMs < 0)
  ) {
    issues.push("forms.timeouts.minSubmitMs must be a non-negative integer.");
  }

  if (
    config.forms?.timeouts?.maxSubmitMs !== undefined &&
    (!Number.isInteger(config.forms.timeouts.maxSubmitMs) ||
      config.forms.timeouts.maxSubmitMs < 0)
  ) {
    issues.push("forms.timeouts.maxSubmitMs must be a non-negative integer.");
  }

  return issues;
}
