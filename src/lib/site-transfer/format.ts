import { createHash } from "node:crypto";

import { isPhisCmsAreaKey } from "../constants/cms-areas.ts";
import { normalizeSiteCmsPath } from "../helpers/cms-path.ts";
import { isPhiRecord } from "../helpers/record.ts";

/**
 * The file `phis site export` writes and `phis site import` reads: one Site's Builder state, portable
 * between Sites and installations (CLI.md, "Site export and import").
 *
 * Free of `server-only` and of the `@/` alias, so the CLI reads and checks a file with the same code the
 * Server plans an import with. Nothing here touches a database.
 *
 * **Site-neutral.** The file names no Site, no Site id and no path on disk. Ids that only mean something
 * on the Site they were read from -- an Asset id, a Site Page's scope id -- stay in the trees as they were
 * and are listed once in `references` by what identifies them anywhere: an Asset by its Space, folder
 * path and file name, a Site Page by Area and path. An import maps each through that list onto the
 * target and refuses what it cannot map (`planPhisSiteImport`).
 *
 * **Deterministic.** The same Site state is the same bytes: object keys are sorted at every depth, lists
 * that are sets are sorted by their identity, and the file carries no time stamp. A diff of two exports
 * is therefore a diff of two states.
 *
 * **Versioned per part.** Each part carries its own `version`, so one part's shape can change without
 * declaring every other part's file unreadable. A reader refuses a version it does not know.
 *
 * Not a backup of the database: drafts, revision history, Media files, people and Add-on data are not in
 * it. It is what the Builder publishes, in a form that survives a move.
 */

export const PHIS_SITE_TRANSFER_FORMAT = "phis-site-transfer";
export const PHIS_SITE_TRANSFER_VERSION = 1;

/** The parts, in the order an import applies them. */
export const PHIS_SITE_TRANSFER_PARTS = [
  "settings",
  "theme",
  "modules",
  "structure",
  "pages",
  "navigation",
  "translations",
] as const;

export type PhisSiteTransferPart = (typeof PHIS_SITE_TRANSFER_PARTS)[number];

/**
 * What `--parts` means when it is not given: everything but `settings`, which only moves when somebody
 * asks for it by name -- a Site's name and contact address are rarely what a transfer is about.
 */
export const PHIS_SITE_TRANSFER_DEFAULT_PARTS: readonly PhisSiteTransferPart[] = PHIS_SITE_TRANSFER_PARTS
  .filter((part) => part !== "settings");

/** The version of each part's shape this code reads and writes. */
export const PHIS_SITE_TRANSFER_PART_VERSIONS: Readonly<Record<PhisSiteTransferPart, number>> = {
  settings: 1,
  theme: 1,
  modules: 1,
  structure: 1,
  pages: 1,
  navigation: 1,
  translations: 1,
};

export type PhisSiteTransferContentValue = {
  storage: "text" | "html" | "markdown" | "asset";
  /** The text, or the Asset id for `asset`: the published version, else the current one. */
  value: string | number;
  /**
   * Whether `value` is what the source shows live. A bound Widget whose content was never published
   * carries its current version with `false`: without a value the target could not bind it at all.
   */
  published: boolean;
};

/** Bound Widget content, keyed by the Widget's instance id. */
export type PhisSiteTransferContent = Record<string, PhisSiteTransferContentValue>;

export type PhisSiteTransferModulesPart = {
  version: 1;
  /** Per Area key: the published `{ modules }` config of its Modules revision. */
  areas: Record<string, { config: Record<string, unknown> }>;
};

export type PhisSiteTransferStructurePart = {
  version: 1;
  /** Per Area key: the published structure revision's tree (without `area`), and its bound content. */
  areas: Record<string, { tree: Record<string, unknown>; content: PhisSiteTransferContent }>;
};

export type PhisSiteTransferPage = {
  area: string;
  /** A Site Page's path; null for a Module Page's override, which `ownerModuleId`/`presetKey` name. */
  path: string | null;
  ownerModuleId: string | null;
  presetKey: string | null;
  /** The Page's title and description in the Site's source language. */
  meta: { title: string | null; description: string | null };
  /** The published Page revision's tree, without `area`, a Site Page's `path`, `page.id` and the message ids. */
  tree: Record<string, unknown>;
  content: PhisSiteTransferContent;
};

export type PhisSiteTransferPagesPart = {
  version: 1;
  pages: PhisSiteTransferPage[];
};

export type PhisSiteTransferNavigationPart = {
  version: 1;
  /** Per Navigation key (`<area>:<name>`): the published overlay. */
  menus: Record<string, { overlay: Record<string, unknown> }>;
};

export type PhisSiteTransferThemePart = {
  version: 1;
  /** Per Theme key: the published revision's label and Theme. */
  themes: Record<string, { label: string | null; theme: Record<string, unknown> }>;
  /**
   * The key of the Theme the Site shows (`sites.theme`), one of `themes`; null when the Site shows none
   * of its stored Themes. An import with `--publish` makes this one live and no other.
   */
  live: string | null;
};

export type PhisSiteTransferTranslation = {
  ctx: string;
  msg: string;
  /** Per locale, what the Site's store answers for the message. */
  translations: Record<string, string>;
};

export type PhisSiteTransferTranslationsPart = {
  version: 1;
  entries: PhisSiteTransferTranslation[];
};

/**
 * The Site's own settings that travel: no hostname, no public URL, no sender address derived from them,
 * no secret. A transfer that carried the address would point the target at the source's domain.
 */
export type PhisSiteTransferSettingsPart = {
  version: 1;
  name: string;
  supportEmail: string;
  timeZone: string;
  defaultLocale: string;
  availableLocales: string[];
};

export type PhisSiteTransferParts = {
  settings?: PhisSiteTransferSettingsPart;
  theme?: PhisSiteTransferThemePart;
  modules?: PhisSiteTransferModulesPart;
  structure?: PhisSiteTransferStructurePart;
  pages?: PhisSiteTransferPagesPart;
  navigation?: PhisSiteTransferNavigationPart;
  translations?: PhisSiteTransferTranslationsPart;
};

/** Where an Asset is, said so that another Site can find its copy. */
export type PhisSiteTransferAssetIdentity = {
  /** `site`, `group:<key>` or `addon:<id>`; a person's own Space never travels. */
  space: string;
  /** Folder names from the Space's root, joined by `/`; empty for the root. */
  folder: string;
  name: string;
  /** `<algorithm>:<value>`, where the Asset has one; tells two files of one name apart. */
  checksum: string | null;
};

export type PhisSiteTransferPageIdentity = {
  area: string;
  path: string;
};

export type PhisSiteTransferReferences = {
  /** Keyed by the Asset id the trees carry. */
  assets: Record<string, PhisSiteTransferAssetIdentity>;
  /** Keyed by the Site Page scope id the trees' references carry. */
  pages: Record<string, PhisSiteTransferPageIdentity>;
};

/**
 * The Module packages the Site was built with, as the operator's desired state names them, and one
 * hash over the list. The Server cannot parse a Widget's config -- the Site does, with these packages --
 * so an import into a Site built from other packages is refused unless the operator forces it.
 */
export type PhisSiteTransferModulePackages = {
  fingerprint: string;
  packages: Array<{ name: string; spec: string }>;
};

export type PhisSiteTransferFile = {
  format: typeof PHIS_SITE_TRANSFER_FORMAT;
  version: typeof PHIS_SITE_TRANSFER_VERSION;
  /**
   * An opaque mark of the Site the file was read from (`sha256:` over its row's identity), never its id.
   * An import into the same Site -- a restore -- keeps the node ids its trees minted on that Site; any
   * other target gets new ones (DB.md, CMS node identity).
   */
  origin: string;
  /** The language the trees' texts and `meta` are written in. */
  sourceLocale: string;
  modulePackages: PhisSiteTransferModulePackages;
  references: PhisSiteTransferReferences;
  parts: PhisSiteTransferParts;
};

/**
 * `--parts a,b,c`, checked: known names, no repeats, in apply order. Absent means the default set.
 */
export function readPhisSiteTransferParts(value: string | readonly string[] | null | undefined): PhisSiteTransferPart[] {
  if (value == null) {
    return [...PHIS_SITE_TRANSFER_DEFAULT_PARTS];
  }
  const names = (typeof value === "string" ? value.split(",") : [...value]).map((name) => name.trim());
  if (names.length === 0 || names.some((name) => !name)) {
    throw new Error(`--parts names one or more of ${PHIS_SITE_TRANSFER_PARTS.join(", ")}, separated by commas.`);
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (!(PHIS_SITE_TRANSFER_PARTS as readonly string[]).includes(name)) {
      throw new Error(`"${name}" is not a part; the parts are ${PHIS_SITE_TRANSFER_PARTS.join(", ")}.`);
    }
    if (seen.has(name)) {
      throw new Error(`--parts names "${name}" twice.`);
    }
    seen.add(name);
  }
  return PHIS_SITE_TRANSFER_PARTS.filter((part) => seen.has(part));
}

/** JSON with object keys sorted at every depth: the same value is the same text. */
export function stringifyPhisSiteTransfer(value: unknown): string {
  return `${JSON.stringify(sortPhisJsonKeys(value), null, 2)}\n`;
}

export function sortPhisJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortPhisJsonKeys);
  }
  if (isPhiRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, sortPhisJsonKeys(value[key])]),
    );
  }
  return value;
}

/**
 * One hash over a Module package list: `sha256:` and the hex digest of the sorted `name@spec` lines.
 * Order and duplicates in the desired state do not change it.
 */
export function computePhisModulePackagesFingerprint(packages: ReadonlyArray<{ name: string; spec: string }>) {
  const lines = [...new Set(packages.map((entry) => `${entry.name}@${entry.spec}`))].sort();
  return `sha256:${createHash("sha256").update(lines.join("\n")).digest("hex")}`;
}

/** The origin mark of a Site: one hash over what makes its row that row, and survives a dump. */
export function computePhisSiteTransferOrigin(site: { id: number; key: string; createdAt: string }) {
  return `sha256:${createHash("sha256").update(`phis-site|${site.id}|${site.key}|${site.createdAt}`).digest("hex")}`;
}

export function buildPhisModulePackages(
  packages: ReadonlyArray<{ name: string; spec: string }>,
): PhisSiteTransferModulePackages {
  const sorted = [...new Map(packages.map((entry) => [`${entry.name}@${entry.spec}`, entry])).values()]
    .map((entry) => ({ name: entry.name, spec: entry.spec }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.spec.localeCompare(right.spec));
  return { fingerprint: computePhisModulePackagesFingerprint(sorted), packages: sorted };
}

function fail(path: string, message: string): never {
  throw new Error(`Site transfer file: ${path} ${message}`);
}

function readRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isPhiRecord(value)) fail(path, "must be an object.");
  return value;
}

function readString(value: unknown, path: string): string {
  if (typeof value !== "string") fail(path, "must be a string.");
  return value;
}

function readNullableString(value: unknown, path: string): string | null {
  if (value === null) return null;
  return readString(value, path);
}

/**
 * A Site Page's path as the Builder stores it (`normalizeSiteCmsPath`): one leading slash, none trailing.
 * An empty one is refused rather than read as the root.
 */
function readPagePath(value: unknown, path: string): string {
  const text = readString(value, path);
  if (!text.trim()) fail(path, "must be a path.");
  return normalizeSiteCmsPath(text);
}

function readAreaKey(value: string, path: string) {
  if (!isPhisCmsAreaKey(value)) fail(path, `names "${value}", which is not an Area.`);
  return value;
}

function readPartVersion(record: Record<string, unknown>, part: PhisSiteTransferPart, path: string) {
  if (record.version !== PHIS_SITE_TRANSFER_PART_VERSIONS[part]) {
    fail(`${path}.version`, `is ${JSON.stringify(record.version)}; this PhiS reads version ${PHIS_SITE_TRANSFER_PART_VERSIONS[part]} of the ${part} part.`);
  }
}

function readContent(value: unknown, path: string): PhisSiteTransferContent {
  const record = readRecord(value, path);
  const content: PhisSiteTransferContent = {};
  for (const [instanceId, entry] of Object.entries(record)) {
    const item = readRecord(entry, `${path}.${instanceId}`);
    const storage = item.storage;
    if (storage !== "text" && storage !== "html" && storage !== "markdown" && storage !== "asset") {
      fail(`${path}.${instanceId}.storage`, "must be text, html, markdown or asset.");
    }
    if (storage === "asset") {
      if (!Number.isSafeInteger(item.value) || (item.value as number) <= 0) {
        fail(`${path}.${instanceId}.value`, "must be an Asset id.");
      }
    } else {
      readString(item.value, `${path}.${instanceId}.value`);
    }
    if (typeof item.published !== "boolean") fail(`${path}.${instanceId}.published`, "must be true or false.");
    content[instanceId] = { storage, value: item.value as string | number, published: item.published };
  }
  return content;
}

/**
 * Reads a transfer file strictly: an unknown format, version, part or field shape is an error naming
 * where it is, never a part quietly skipped. Trees are checked for their outline only; their content is
 * checked by the Builder's validation when the import writes them.
 */
export function readPhisSiteTransferFile(value: unknown): PhisSiteTransferFile {
  const file = readRecord(value, "the file");
  if (file.format !== PHIS_SITE_TRANSFER_FORMAT) {
    fail("format", `must be "${PHIS_SITE_TRANSFER_FORMAT}".`);
  }
  if (file.version !== PHIS_SITE_TRANSFER_VERSION) {
    fail("version", `is ${JSON.stringify(file.version)}; this PhiS reads version ${PHIS_SITE_TRANSFER_VERSION}.`);
  }
  const sourceLocale = readString(file.sourceLocale, "sourceLocale");
  const origin = readString(file.origin, "origin");
  if (!/^sha256:[0-9a-f]{64}$/u.test(origin)) fail("origin", "must be sha256:<64 hex digits>.");

  const packagesRecord = readRecord(file.modulePackages, "modulePackages");
  if (!Array.isArray(packagesRecord.packages)) fail("modulePackages.packages", "must be a list.");
  const packages = (packagesRecord.packages as unknown[]).map((entry, index) => {
    const item = readRecord(entry, `modulePackages.packages[${index}]`);
    return {
      name: readString(item.name, `modulePackages.packages[${index}].name`),
      spec: readString(item.spec, `modulePackages.packages[${index}].spec`),
    };
  });
  const modulePackages = buildPhisModulePackages(packages);
  if (packagesRecord.fingerprint !== modulePackages.fingerprint) {
    fail("modulePackages.fingerprint", "does not match its package list.");
  }

  const referencesRecord = readRecord(file.references, "references");
  const assets: PhisSiteTransferReferences["assets"] = {};
  for (const [id, entry] of Object.entries(readRecord(referencesRecord.assets, "references.assets"))) {
    if (!/^[1-9]\d*$/u.test(id)) fail(`references.assets.${id}`, "is not an Asset id.");
    const item = readRecord(entry, `references.assets.${id}`);
    assets[id] = {
      space: readString(item.space, `references.assets.${id}.space`),
      folder: readString(item.folder, `references.assets.${id}.folder`),
      name: readString(item.name, `references.assets.${id}.name`),
      checksum: readNullableString(item.checksum, `references.assets.${id}.checksum`),
    };
  }
  const pageRefs: PhisSiteTransferReferences["pages"] = {};
  for (const [id, entry] of Object.entries(readRecord(referencesRecord.pages, "references.pages"))) {
    if (!/^[1-9]\d*$/u.test(id)) fail(`references.pages.${id}`, "is not a Page scope id.");
    const item = readRecord(entry, `references.pages.${id}`);
    pageRefs[id] = {
      area: readAreaKey(readString(item.area, `references.pages.${id}.area`), `references.pages.${id}.area`),
      path: readPagePath(item.path, `references.pages.${id}.path`),
    };
  }

  const partsRecord = readRecord(file.parts, "parts");
  const parts: PhisSiteTransferParts = {};
  for (const name of Object.keys(partsRecord)) {
    if (!(PHIS_SITE_TRANSFER_PARTS as readonly string[]).includes(name)) {
      fail(`parts.${name}`, `is not a part; the parts are ${PHIS_SITE_TRANSFER_PARTS.join(", ")}.`);
    }
  }

  if (partsRecord.settings !== undefined) {
    const record = readRecord(partsRecord.settings, "parts.settings");
    readPartVersion(record, "settings", "parts.settings");
    if (!Array.isArray(record.availableLocales)) fail("parts.settings.availableLocales", "must be a list.");
    parts.settings = {
      version: 1,
      name: readString(record.name, "parts.settings.name"),
      supportEmail: readString(record.supportEmail, "parts.settings.supportEmail"),
      timeZone: readString(record.timeZone, "parts.settings.timeZone"),
      defaultLocale: readString(record.defaultLocale, "parts.settings.defaultLocale"),
      availableLocales: (record.availableLocales as unknown[])
        .map((locale, index) => readString(locale, `parts.settings.availableLocales[${index}]`)),
    };
  }

  if (partsRecord.theme !== undefined) {
    const record = readRecord(partsRecord.theme, "parts.theme");
    readPartVersion(record, "theme", "parts.theme");
    const themes: PhisSiteTransferThemePart["themes"] = {};
    for (const [key, entry] of Object.entries(readRecord(record.themes, "parts.theme.themes"))) {
      const item = readRecord(entry, `parts.theme.themes.${key}`);
      themes[key] = {
        label: readNullableString(item.label, `parts.theme.themes.${key}.label`),
        theme: readRecord(item.theme, `parts.theme.themes.${key}.theme`),
      };
    }
    if (record.live === undefined) fail("parts.theme.live", "must name the live Theme's key, or be null.");
    const live = readNullableString(record.live, "parts.theme.live");
    if (live != null && themes[live] === undefined) fail("parts.theme.live", `names "${live}", which is not one of the part's Themes.`);
    parts.theme = { version: 1, themes, live };
  }

  if (partsRecord.modules !== undefined) {
    const record = readRecord(partsRecord.modules, "parts.modules");
    readPartVersion(record, "modules", "parts.modules");
    const areas: PhisSiteTransferModulesPart["areas"] = {};
    for (const [area, entry] of Object.entries(readRecord(record.areas, "parts.modules.areas"))) {
      readAreaKey(area, `parts.modules.areas.${area}`);
      const item = readRecord(entry, `parts.modules.areas.${area}`);
      areas[area] = { config: readRecord(item.config, `parts.modules.areas.${area}.config`) };
    }
    parts.modules = { version: 1, areas };
  }

  if (partsRecord.structure !== undefined) {
    const record = readRecord(partsRecord.structure, "parts.structure");
    readPartVersion(record, "structure", "parts.structure");
    const areas: PhisSiteTransferStructurePart["areas"] = {};
    for (const [area, entry] of Object.entries(readRecord(record.areas, "parts.structure.areas"))) {
      readAreaKey(area, `parts.structure.areas.${area}`);
      const item = readRecord(entry, `parts.structure.areas.${area}`);
      areas[area] = {
        tree: readRecord(item.tree, `parts.structure.areas.${area}.tree`),
        content: readContent(item.content, `parts.structure.areas.${area}.content`),
      };
    }
    parts.structure = { version: 1, areas };
  }

  if (partsRecord.pages !== undefined) {
    const record = readRecord(partsRecord.pages, "parts.pages");
    readPartVersion(record, "pages", "parts.pages");
    if (!Array.isArray(record.pages)) fail("parts.pages.pages", "must be a list.");
    const addresses = new Map<string, number>();
    parts.pages = {
      version: 1,
      pages: (record.pages as unknown[]).map((entry, index) => {
        const path = `parts.pages.pages[${index}]`;
        const item = readRecord(entry, path);
        const area = readAreaKey(readString(item.area, `${path}.area`), `${path}.area`);
        const pagePath = item.path === null ? null : readPagePath(item.path, `${path}.path`);
        const ownerModuleId = readNullableString(item.ownerModuleId, `${path}.ownerModuleId`);
        const presetKey = readNullableString(item.presetKey, `${path}.presetKey`);
        if ((pagePath == null) === (ownerModuleId == null || presetKey == null)) {
          fail(path, "names a Page by path or by ownerModuleId and presetKey, one of them.");
        }
        // One entry per Page: two with one address would be written over each other.
        const address = pagePath != null ? `${area}${pagePath}` : `${area}@${ownerModuleId}#${presetKey}`;
        const earlier = addresses.get(address);
        if (earlier !== undefined) fail(path, `addresses the same Page as parts.pages.pages[${earlier}] (${address}).`);
        addresses.set(address, index);
        const meta = readRecord(item.meta, `${path}.meta`);
        return {
          area,
          path: pagePath,
          ownerModuleId,
          presetKey,
          meta: {
            title: readNullableString(meta.title, `${path}.meta.title`),
            description: readNullableString(meta.description, `${path}.meta.description`),
          },
          tree: readRecord(item.tree, `${path}.tree`),
          content: readContent(item.content, `${path}.content`),
        };
      }),
    };
  }

  if (partsRecord.navigation !== undefined) {
    const record = readRecord(partsRecord.navigation, "parts.navigation");
    readPartVersion(record, "navigation", "parts.navigation");
    const menus: PhisSiteTransferNavigationPart["menus"] = {};
    for (const [key, entry] of Object.entries(readRecord(record.menus, "parts.navigation.menus"))) {
      const separator = key.indexOf(":");
      if (separator <= 0) fail(`parts.navigation.menus.${key}`, "is not a Navigation key (<area>:<name>).");
      readAreaKey(key.slice(0, separator), `parts.navigation.menus.${key}`);
      const item = readRecord(entry, `parts.navigation.menus.${key}`);
      menus[key] = { overlay: readRecord(item.overlay, `parts.navigation.menus.${key}.overlay`) };
    }
    parts.navigation = { version: 1, menus };
  }

  if (partsRecord.translations !== undefined) {
    const record = readRecord(partsRecord.translations, "parts.translations");
    readPartVersion(record, "translations", "parts.translations");
    if (!Array.isArray(record.entries)) fail("parts.translations.entries", "must be a list.");
    parts.translations = {
      version: 1,
      entries: (record.entries as unknown[]).map((entry, index) => {
        const path = `parts.translations.entries[${index}]`;
        const item = readRecord(entry, path);
        const translations: Record<string, string> = {};
        for (const [locale, text] of Object.entries(readRecord(item.translations, `${path}.translations`))) {
          translations[locale] = readString(text, `${path}.translations.${locale}`);
        }
        return { ctx: readString(item.ctx, `${path}.ctx`), msg: readString(item.msg, `${path}.msg`), translations };
      }),
    };
  }

  return {
    format: PHIS_SITE_TRANSFER_FORMAT,
    version: PHIS_SITE_TRANSFER_VERSION,
    origin,
    sourceLocale,
    modulePackages,
    references: { assets, pages: pageRefs },
    parts,
  };
}

/** The parts a file holds, in apply order. */
export function listPhisSiteTransferParts(file: Pick<PhisSiteTransferFile, "parts">): PhisSiteTransferPart[] {
  return PHIS_SITE_TRANSFER_PARTS.filter((part) => file.parts[part] !== undefined);
}
