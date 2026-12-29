/**
 * Reading a `phis` command line.
 *
 * A flag is read by what the command it belongs to says it is. Without that the parser has to guess
 * from the next word: a value that begins with `-` -- a password, a negative number -- reads as the
 * start of the next flag, the flag silently turns into `true`, and a command that treats `true` as
 * "not given" does something other than what was typed. Knowing each command's flags settles that, and
 * it lets a mistyped flag stop the command instead of being ignored while the command runs without it.
 */

export type FlagMap = Map<string, string | boolean>;
export type ParsedArgv = {
  flags: FlagMap;
  /** The list flags, each with every value in the order given; a list flag never appears in `flags`. */
  lists: Map<string, string[]>;
  positionals: string[];
};

/** A value flag's text, trimmed; undefined where it was not given. `--flag=` reads as "". */
export function readTrimmedFlag(flags: FlagMap, key: string) {
  const value = flags.get(key);
  return typeof value === "string" ? value.trim() : undefined;
}

/** As `readTrimmedFlag`, but an empty value is one that was not given. */
export function readNonEmptyFlag(flags: FlagMap, key: string) {
  return readTrimmedFlag(flags, key) || undefined;
}

/** A flag the command cannot do without. */
export function requireFlag(flags: FlagMap, key: string) {
  const value = readNonEmptyFlag(flags, key);
  if (!value) throw new Error(`Missing --${key}.`);
  return value;
}

/** `list`: a value flag that may be given more than once, read as every value in the order given. */
type FlagKind = "string" | "boolean" | "list";
type FlagSpec = Record<string, FlagKind>;

export const SHORT_FLAG_ALIASES = new Map<string, string>([
  ["e", "email"],
  ["u", "public-base-url"],
  ["h", "hostname"],
  ["k", "key"],
  ["l", "locale"],
  ["p", "password"],
  ["n", "name"],
  ["d", "disabled"],
  ["j", "json"],
  ["r", "root"],
]);

const GLOBAL_FLAGS: FlagSpec = { json: "boolean", root: "string", help: "boolean" };

const S = "string" as const;
const B = "boolean" as const;
const L = "list" as const;

/**
 * Every command and the flags it reads, keyed by the words that name it.
 *
 * `src/cli/argv.test.ts` checks this against the flags the dispatcher and its helpers actually read, so
 * a new flag cannot be read without being listed here.
 */
export const PHIS_COMMAND_FLAGS: Record<string, FlagSpec> = {
  "config": {},
  "config paths": {},
  "config validate": {},
  "config init-keys": {},

  "setup enable": { for: S },
  "setup disable": {},
  "setup status": {},

  "install": {
    mode: S, for: S, "local-db": B, "admin-uri": S, "db-name": S,
    "operator-email": S, "operator-password": S, "operator-name": S,
    "site-key": S, "site-name": S, "site-hostname": S, "site-public-base-url": S,
    "site-source-locale": S, "site-default-locale": S, "site-support-email": S,
    "site-admin-email": S, "site-admin-password": S,
    "email-from": S, domain: S, proxy: S,
  },

  "proxy config": { domain: S, proxy: S, tls: B, write: B },
  "proxy tls": { domain: S, proxy: S, email: S },

  "schema check": {},
  "schema apply": {},
  "schema drop": { force: B },

  "db drop": { "admin-uri": S, local: B, database: S, role: S, "migration-role": S, force: B },
  "stage remove": {
    "local-db": B, "admin-uri": S, "keep-database": B, database: S, role: S, "migration-role": S,
    backup: S, "keep-proxy": B, "keep-certificate": B, force: B,
  },

  "db bootstrap": {
    "admin-uri": S, local: B, name: S, database: S, role: S, "migration-role": S,
    password: S, "migration-password": S, force: B,
  },

  "site list": { key: S },
  "site add": {
    key: S, name: S, hostname: S, "public-base-url": S, "source-locale": S, "default-locale": S,
    "available-locales": S, "support-email": S, email: S, "time-zone": S, "media-quota-bytes": S,
  },
  "site set": { key: S, name: S, hostname: S, "public-base-url": S, "support-email": S, email: S, "time-zone": S, "default-locale": S, "users-access-log-days": S, "billing-quota-bytes": S, "billing-quota-objects": S, "billing-retention-years": S, "media-quota-bytes": S, "email-proofs-per-day": S },
  "site enable": { key: S },
  "site disable": { key: S },
  "site del": { key: S, force: B },
  "locale list": {},
  "locale add": { locale: S },
  "locale del": { locale: S },
  "site locale add": { key: S, locale: S },
  "site locale del": { key: S, locale: S },
  "site member add": { site: S, email: S, "first-name": S, "last-name": S, "api-base-url": S },
  "site role set": { site: S, user: S, roles: S, "api-base-url": S },
  "site export": { site: S, out: S, parts: S, "api-base-url": S },
  "site import": {
    site: S, file: S, parts: S, "dry-run": B, publish: B, force: B, "ignore-module-fingerprint": B, "api-base-url": S,
  },
  "area show": { site: S, area: S, "api-base-url": S },
  "area modules": { site: S, area: S, add: L, remove: L, publish: B, force: B, "api-base-url": S },
  "area set": { site: S, area: S, node: S, config: S, "dry-run": B, publish: B, force: B, "api-base-url": S },
  "area revert": { site: S, area: S, revision: S, publish: B, "api-base-url": S },
  "theme use": { site: S, key: S, "api-base-url": S },
  "site admin": { site: S, email: S, password: S, "first-name": S, "last-name": S, list: B, revoke: B },
  "site user": { site: S, email: S, password: S, overwrite: B },
  "user delete": { user: S, site: S },
  "user reset-second-factor": { user: S, site: S },
  "site customer-numbers assign": { key: S, "dry-run": B },
  "site credential issue": { site: S, out: S, label: S },
  "site credential rotate": { site: S, out: S, label: S, "revoke-previous": B },
  "site credential revoke": { site: S, id: S },
  "site credential list": { site: S },
  "site credential add": { site: S, sha256: S, label: S },
  "site token issue": { site: S, user: S, scope: S, expires: S, label: S, out: S },
  "site token list": { site: S, user: S },
  "site token revoke": { site: S, id: S },
  "site builds list": { site: S, "not-reported-since": S },
  "site builds forget": { site: S, host: S },
  "site well-known set": { key: S, name: S, file: S, "content-type": S },
  "site well-known list": { key: S },
  "site well-known remove": { key: S, name: S },
  "site config set source": { key: S, "source-host": S, "source-port": S, "source-path": S },
  "site config set user": { key: S, user: S, group: S },
  "site config set limits": {
    key: S, "memory-max-mb": S, "instance-memory-max-mb": S, "build-memory-max-mb": S, "cpu-quota-percent": S, "tasks-max": S,
  },
  "site config set instances": { key: S, count: S },
  "site config add": { key: S, "instance-host": S, "instance-port": S, "instance-path": S },
  "site config del": { key: S, "instance-host": S },
  "site config nginx": { key: S, source: B, tls: B },
  "site config apache": { key: S, tls: B },
  "site config caddy": { key: S, tls: B },
  "site config systemd": { key: S, instance: S },
  "site config slice": { key: S },
  "site config build": { key: S },
  "site config polkit": { key: S },
  "site config host": { key: S },
  "site config bundle": { key: S, out: S },
  "site config docker-compose": { key: S },
  "site config runtime": { key: S },



  "addon list": {},
  "addon check": {},
  "addon install": { artifact: S },
  "addon upgrade": { addon: S, artifact: S, repackage: B, timeout: S, "no-wait": B },
  "addon migrate": { addon: S },
  "addon enable": { addon: S, timeout: S, "no-wait": B },
  "addon disable": { addon: S },
  "addon reconcile": {},
  "addon remove": { addon: S },
  "addon purge": { addon: S },
  "addon forget": { addon: S },
  "addon requests list": { site: S, all: B },
  "addon requests answer": { id: S, text: S },
  "addon requests decline": { id: S, text: S },
  "addon site": { addon: S, site: S, enable: B, disable: B, "without-module": B },
  "addon config": { addon: S, site: S, name: S, value: S, clear: B },
  "grant show": { site: S, user: S },
  "grant set": { site: S, user: S, ladder: S, level: S, duties: S },
  "grant remove": { site: S, user: S, ladder: S },
  "grant team": { site: S, group: S, "core-roles": S, ladder: S, "max-level": S, duty: L, "remove-ladder": S },
  "addon owner": { addon: S, site: S, from: S, to: S },
  "addon storage": {
    addon: S, site: S, "quota-bytes": S, "max-objects": S, unlimited: B, sweep: B, recount: B,
  },
  "addon job": { addon: S, job: S, site: S, "api-base-url": S, pause: B, resume: B },
  "addon jobs": { addon: S, site: S, limit: S },
  "addon commands": { addon: S },
  "addon command": { addon: S, command: S, site: S, as: S, input: S, "api-base-url": S },
  // Background access to users:v1 per Site: list without a switch, `--grant` the fields the manifest asks
  // for (or those named in `--fields`), `--revoke` withdraws.
  "addon users": { site: S, addon: S, grant: B, revoke: B, fields: S },
  // The grants of access-log:v1 (the Site's access records): list without a switch, `--grant` what the manifest
  // asks for (or `--fields`, which may be empty), `--revoke` withdraws.
  "addon access-log": { site: S, addon: S, grant: B, revoke: B, fields: S },

  "mail drain": { limit: S, "api-base-url": S },
  "email test": { to: S, site: S },

  "storage list": { site: S },
  "storage add": {
    site: S, key: S, provider: S, config: S, "secret-name": S, "secret-reference": S,
    cdn: B, "create-bucket": B, website: B,
  },
  "storage set": { site: S, key: S, config: S, replace: B, "secret-name": S, "secret-reference": S },
  "storage use": { site: S, key: S },
  "storage disable": { site: S, key: S },
  "storage enable": { site: S, key: S },
  "storage del": { site: S, key: S },
  "storage cors": {},
  "storage probe": { site: S, key: S },

  "cdn attach": { site: S, profile: S, "public-base-url": S, "private-profile": S },
  "cdn detach": { site: S },
  "cdn publish": { site: S, name: S, version: S, file: S, as: S, "content-type": S, os: S, arch: S, private: B, requires: S },
  "cdn list": { site: S, name: S, withdrawn: B, access: S },
  "cdn withdraw": { site: S, key: S, delete: B },
  "cdn check": { site: S, adopt: B },
  "cdn access": { site: S, key: S, requires: S },
  "cdn grants": { site: S, key: S, since: S, limit: S },
  "cdn import-hosts list": { site: S },
  "cdn import-hosts add": { site: S },
  "cdn import-hosts remove": { site: S },
  "cdn nginx": { site: S, upstream: S, tls: B, write: B, format: S, "secret-file": S, "private-host": S },
  "cdn tls": { site: S, upstream: S, email: S, "secret-file": S, "private-host": S },
  "cdn rotate-secret": { site: S, format: S, "secret-file": S, write: B },
  "api nginx": { site: S, host: S, upstream: S, core: S, tls: B, write: B, format: S },
  "api tls": { site: S, host: S, upstream: S, core: S, email: S },
  "transport nginx": { host: S, allow: L, tls: B, write: B },
  "transport apache": { host: S, allow: L, tls: B, write: B },
  "transport caddy": { host: S, allow: L, tls: B, write: B },
  "transport tls": { host: S, allow: L, email: S },

  "payment profile list": { site: S },
  "payment profile add": { site: S, file: S },
  "payment profile set": { site: S, file: S },
  // Several currencies are one value, comma-separated (`--currency CHF,EUR`).
  "payment profile probe": { site: S, key: S, currency: S },
  "payment profile enable": { site: S, key: S, currency: S },
  "payment profile retire": { site: S, key: S },
  "payment settlements retry": { site: S, payment: S },
  "payment refund settle": { site: S, payment: S, refund: S, by: S, apply: B, "accept-difference": B },

  "product list": { site: S, supplier: S, publisher: S, state: S, unreleased: B },
  "product show": { site: S, product: S },
  "product release": { site: S, product: S },
  "product lock": { site: S, product: S },
  "product unlock": { site: S, product: S },
  "product withdraw": { site: S, product: S, supplier: S, publisher: S },
  "product deliverer release": { site: S, product: S },

  "billing source list": { site: S },
  "billing source allow": { site: S, addon: S, kinds: S },
  "billing source deny": { site: S, addon: S },
  "billing series list": { site: S },
  "billing series preview": { site: S, template: S, reset: S },
  "billing series add": { site: S, key: S, label: S, template: S, reset: S, kinds: S, sources: S, replaces: S },
  "billing series edit": { site: S, id: S, label: S, kinds: S, sources: S },
  "billing series close": { site: S, id: S },
  "billing documents list": { site: S, failed: B, limit: S },
  "billing documents retry": { site: S, id: S },
  "tax profile list": { site: S },
  "tax profile add": { site: S, file: S },
  "tax profile set": { site: S, file: S },
  "tax profile probe": { site: S, key: S },
  "tax profile enable": { site: S, key: S },
  "tax profile disable": { site: S, key: S },
  "tax profile retire": { site: S, key: S },
  "tax profile grant": { site: S, key: S, addon: S, operations: S, "refresh-requires": S, "refresh-jobs": S, "refresh-events": S },
  "tax profile revoke": { site: S, key: S, addon: S },
  "tax registrations list": { site: S, profile: S },
  "tax registrations add": { site: S, profile: S, jurisdictions: S, kind: S, from: S, to: S, "tax-id": S },
  "tax registrations end": { site: S, profile: S, id: S, to: S },
  "tax rates list": { site: S, profile: S, on: S, all: B },
  "tax rates propose": {
    site: S, profile: S, kind: S, country: S, region: S, category: S, taxability: S, rate: S, jurisdiction: S, label: S,
    from: S, to: S, flags: S, row: S,
  },
  "tax rates changes": { site: S, profile: S, state: S, limit: S },
  "tax rates confirm": { site: S, change: S, from: S },
  "tax rates reject": { site: S, change: S, reason: S },
  "tax rates import": { site: S, profile: S, source: S, preset: S, from: S, sourced: B, yes: B },
  "tax sources list": { site: S },
  "tax sources add": { site: S, key: S, provider: S, credentials: S, position: S, "accept-billed": B },
  "tax sources remove": { site: S, key: S },
  "tax sources order": { site: S, keys: S },
  "tax sources probe": { site: S, key: S },
  "tax sources sync": { site: S },
  "tax sources schedule": { site: S, "every-days": S },
  "tax journal": { site: S, profile: S, addon: S, from: S, to: S, limit: S, test: B },
  "tax report": { site: S, from: S, to: S, profile: S, csv: B },
  "entitlement source list": { site: S },
  "entitlement source allow": { site: S, source: S, "all-products": B, suppliers: S },
  "entitlement source deny": { site: S, source: S },
  "entitlement list": { site: S, user: S, product: S },
  "entitlement grant": { site: S, user: S, product: S, reference: S, ends: S, quantity: S },
  "entitlement revoke": { site: S, product: S, reference: S },
  "entitlement delivery": { site: S, entry: S, product: S, state: S, page: S, label: S },
  "entitlement group-rule list": { site: S, group: S, product: S },
  "entitlement group-rule set": { site: S, group: S, product: S },
  "entitlement group-rule remove": { site: S, group: S, product: S },

  "secret init-key": {},
  "secret set": { name: S, site: S, addon: S, value: S },
  "secret check": { name: S, site: S, addon: S },
  "secret list": { site: S, addon: S },
  "secret del": { name: S, site: S, addon: S },
  "secret export": { name: S, site: S, addon: S, out: S, reason: S },
  "secret rotate-key": {},
  "secret reencrypt": { batch: S },
  "secret drop-previous-keys": {},
  "secret instance list": { site: S, addon: S, kind: S },
  "secret instance create": { site: S, addon: S, kind: S, label: S, "fields-file": S },
  "secret instance replace": { site: S, id: S, label: S, "fields-file": S },
  "secret instance withdraw": { site: S, id: S },
  "secret instance delete": { site: S, id: S },
  "secret instance grant": { site: S, id: S, to: S },
  "secret instance revoke": { site: S, id: S, to: S },

  "auth restore-preset": { site: S },
  "auth import-secrets": {},
  "auth provider add": { site: S, provider: S, key: S, "client-id": S, "secret-file": S, enabled: S, login: S, "sort-order": S, tenant: S, "team-id": S, "key-id": S, scopes: S, restrictions: S, prompt: S, "trusted-email-link": S, "callback-origin": S },
  "auth provider set": { site: S, key: S, "client-id": S, "secret-file": S, enabled: S, login: S, "sort-order": S, tenant: S, "team-id": S, "key-id": S, scopes: S, restrictions: S, prompt: S, "trusted-email-link": S, "callback-origin": S },

  "operator list": { email: S },
  "operator add": { email: S, password: S, name: S, disabled: B },
  "operator passwd": { email: S, password: S },
  "operator enable": { email: S },
  "operator disable": { email: S },
  "operator del": { email: S },

  "media check": { fix: B, "prune-staging": B },
  // Several files are `--file` given once per file.
  "media import": { site: S, file: L, folder: S, alt: S, title: S, "api-base-url": S },
  "page list": { site: S, area: S },
  "page reset": { site: S, area: S, preset: S, module: S, path: S, force: B, "dry-run": B },
  "translations usage": { "unused-for": S, site: S, examples: S },
  "translations status": { site: S, locale: S },
  "translations export": { locale: S, site: S, missing: B, out: S },
  "translations import": { file: S, site: S, add: B, overwrite: B, "replace-source": B, "not-offered": B, "dry-run": B },
  "maintain": { list: B, task: S, "dry-run": B },
  "licenses check": { package: S },

  "instance list": { "stale-after": S },
  "instance drain": { id: S },
  "instance prune": { "forget-after": S },
};

type Token =
  | { kind: "positional"; value: string }
  | { kind: "flag"; raw: string; name: string | undefined; inline: string | undefined };

function readToken(current: string): Token {
  if (!current.startsWith("-") || current === "-") {
    return { kind: "positional", value: current };
  }
  const isLongFlag = current.startsWith("--");
  const body = current.slice(isLongFlag ? 2 : 1);
  const equals = isLongFlag ? body.indexOf("=") : -1;
  const rawName = equals >= 0 ? body.slice(0, equals) : body;
  return {
    kind: "flag",
    raw: isLongFlag ? `--${rawName}` : current,
    name: isLongFlag ? rawName : SHORT_FLAG_ALIASES.get(rawName),
    inline: equals >= 0 ? body.slice(equals + 1) : undefined,
  };
}

/**
 * The words that name the command, found before the command's own flags are known.
 *
 * Only the global flags have a known kind at this point; any other flag is assumed to take the next word
 * unless that word looks like a flag. Every usage line puts the command's words first, so this can only
 * go wrong for a line that also puts a flag before them, and then the second pass reports it.
 */
function findCommandPositionals(argv: readonly string[]) {
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = readToken(argv[index]);
    if (token.kind === "positional") {
      positionals.push(token.value);
      continue;
    }
    if (token.inline !== undefined) continue;
    const kind = token.name ? GLOBAL_FLAGS[token.name] : undefined;
    if (kind === "boolean") continue;
    const next = argv[index + 1];
    if (next !== undefined && (kind === "string" || !next.startsWith("-"))) {
      index += 1;
    }
  }
  return positionals;
}

/** The longest run of leading words that names a command, or null for a line no command matches. */
export function resolvePhisCommand(positionals: readonly string[]) {
  for (let length = Math.min(positionals.length, 4); length > 0; length -= 1) {
    const key = positionals.slice(0, length).join(" ");
    if (key in PHIS_COMMAND_FLAGS) {
      return key;
    }
  }
  return null;
}

/**
 * Parses a command line against the flags its command reads.
 *
 * - `--flag value` and `--flag=value` set a string; the value is taken as it is, so `--password -x`,
 *   `--password=-x` and `--value ""` all arrive.
 * - A switch takes no value, and `--force=yes` is refused rather than read as anything.
 * - A list flag (`--file a --file b`) is the one kind that may be given more than once; it is read from
 *   `lists`, with every value in the order given.
 * - A flag the command does not read is refused.
 *
 * A line that names no command is parsed by the global flags alone and handed on, so the dispatcher can
 * say which command it did not recognise.
 */
export function parsePhisArgv(argv: readonly string[]): ParsedArgv & { command: string | null } {
  const command = resolvePhisCommand(findCommandPositionals(argv));
  const spec: FlagSpec | null = command === null ? null : { ...GLOBAL_FLAGS, ...PHIS_COMMAND_FLAGS[command] };
  const flags: FlagMap = new Map();
  const lists = new Map<string, string[]>();
  const positionals: string[] = [];
  const label = command === null ? "phis" : `phis ${command}`;

  for (let index = 0; index < argv.length; index += 1) {
    const token = readToken(argv[index]);
    if (token.kind === "positional") {
      positionals.push(token.value);
      continue;
    }
    if (!token.name) {
      throw new Error(`Unknown flag: ${token.raw}`);
    }
    const kind = spec ? spec[token.name] : GLOBAL_FLAGS[token.name];
    if (!kind) {
      // Gone with 0.18: a command line or script that still numbers instances is told where the number is now.
      if (spec && token.name === "instances" && command?.startsWith("site config ")) {
        const count = token.inline ?? argv[index + 1] ?? "<n>";
        throw new Error(
          `${label} does not take --instances: the number of a Site's instances is a setting. Run `
            + `phis site config set instances --key <site key> --count ${count}, then this command without --instances.`,
        );
      }
      if (spec) {
        throw new Error(`${label} does not take ${token.raw}. See phis --help.`);
      }
      // No command matched: keep what can be kept, and let the dispatcher name the command it refuses.
      const next = argv[index + 1];
      if (token.inline !== undefined) {
        flags.set(token.name, token.inline);
      } else if (next !== undefined && !next.startsWith("-")) {
        flags.set(token.name, next);
        index += 1;
      } else {
        flags.set(token.name, true);
      }
      continue;
    }
    if (kind === "list") {
      const value = token.inline ?? argv[index + 1];
      if (value === undefined) {
        throw new Error(`${token.raw} needs a value.`);
      }
      if (token.inline === undefined) index += 1;
      lists.set(token.name, [...(lists.get(token.name) ?? []), value]);
      continue;
    }
    // Given twice, one of the two would win without a word: `--currency CHF --currency EUR` probes EUR alone.
    if (flags.has(token.name)) {
      throw new Error(`${label} takes ${token.raw.split("=")[0]} once.`);
    }
    if (kind === "boolean") {
      if (token.inline !== undefined) {
        throw new Error(`${token.raw} is a switch and takes no value.`);
      }
      flags.set(token.name, true);
      continue;
    }
    if (token.inline !== undefined) {
      flags.set(token.name, token.inline);
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined) {
      throw new Error(`${token.raw} needs a value.`);
    }
    flags.set(token.name, next);
    index += 1;
  }

  return { command, flags, lists, positionals };
}
