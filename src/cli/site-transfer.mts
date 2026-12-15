import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PHIS_TOKEN_HEADER } from "../lib/constants/http-headers.ts";
import { isPhisCmsAreaKey, PHIS_CMS_AREA_KEYS } from "../lib/constants/cms-areas.ts";
import { isPhiRecord } from "../lib/helpers/record.ts";
import { readSiteModuleDesiredState } from "../lib/site-module-desired-state.mts";
import {
  buildPhisModulePackages,
  listPhisSiteTransferParts,
  PHIS_SITE_TRANSFER_DEFAULT_PARTS,
  PHIS_SITE_TRANSFER_PARTS,
  readPhisSiteTransferFile,
  readPhisSiteTransferParts,
  stringifyPhisSiteTransfer,
  type PhisSiteTransferFile,
  type PhisSiteTransferModulePackages,
  type PhisSiteTransferPart,
} from "../lib/site-transfer/format.ts";

/**
 * `phis site export|import`, `phis area show|modules|set|revert` and `phis theme use` (CLI.md, "Site
 * export and import" and "Areas and Themes").
 *
 * The CLI's part is the file and the operator's statement of the Module packages; everything else is
 * Core's. Reading and writing Builder state goes through the operator routes under
 * `/api/v1/operator/sites/<site>` -- the Builder's save and publish functions run in the server process,
 * behind `server-only`, and the import uses them rather than a second copy (src/lib/site-transfer).
 * `--json` prints what the route answers; that shape is the one a future Site route answers too.
 *
 * `area modules` and `area set` are imports of one part for one Area: they read the Area through the
 * export, change it, and write it back through the import, so a change made here is validated, planned
 * and written exactly as an imported file would be.
 */

export type PhisCoreAccess = { apiBaseUrl: string; internalToken: string };

export class PhisCoreAnswerError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** POSTs to Core with the internal token; a refusal is `PhisCoreAnswerError` with Core's answer as `body`. */
export async function postToCore(core: PhisCoreAccess, route: string, body: unknown) {
  let response: Response;
  try {
    response = await fetch(`${core.apiBaseUrl}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", [PHIS_TOKEN_HEADER]: core.internalToken },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`Core did not answer at ${core.apiBaseUrl}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const answer = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = isPhiRecord(answer) && typeof answer.error === "string" ? answer.error : `HTTP ${response.status}`;
    throw new PhisCoreAnswerError(message, response.status, answer);
  }
  return answer;
}

export function siteRoute(siteKey: string, suffix: string) {
  return `/api/v1/operator/sites/${encodeURIComponent(siteKey)}${suffix}`;
}

/**
 * The Module packages a Site is built with, as the operator's desired state (`config/phis-modules.json`)
 * names them. A package without a spec is named by its origin, so a local checkout and a released version
 * of one package are not the same set.
 */
export function readPhisSiteModulePackages(configRoot: string, siteKey: string): PhisSiteTransferModulePackages {
  const state = readSiteModuleDesiredState(configRoot);
  const modules = state.sites[siteKey]?.modules ?? [];
  return buildPhisModulePackages(modules.map((entry) => ({
    name: entry.packageName,
    spec: entry.spec ?? `(${entry.origin})`,
  })));
}

export async function exportPhisSite(core: PhisCoreAccess, input: {
  configRoot: string;
  siteKey: string;
  parts: readonly PhisSiteTransferPart[];
}): Promise<PhisSiteTransferFile> {
  const answer = await postToCore(core, siteRoute(input.siteKey, "/export"), {
    parts: input.parts,
    modulePackages: readPhisSiteModulePackages(input.configRoot, input.siteKey),
  });
  if (!isPhiRecord(answer)) throw new Error("Core answered the export unreadably.");
  return readPhisSiteTransferFile(answer.file);
}

/** Writes the file whole or not at all: next to the target first, then renamed over it. */
export function writePhisSiteTransferFile(out: string, file: PhisSiteTransferFile) {
  const text = stringifyPhisSiteTransfer(file);
  const target = path.resolve(out);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o640, flag: "wx" });
  renameSync(temporary, target);
  return { path: target, bytes: Buffer.byteLength(text) };
}

export function readPhisSiteTransferFileFrom(filePath: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path.resolve(filePath), "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return readPhisSiteTransferFile(parsed);
}

export type PhisSiteImportCall = {
  configRoot: string;
  siteKey: string;
  file: PhisSiteTransferFile;
  parts: readonly PhisSiteTransferPart[] | null;
  dryRun: boolean;
  publish: boolean;
  /** Write over open Working Drafts. */
  force: boolean;
  /** Write trees from another Module package set. */
  ignoreModuleFingerprint: boolean;
};

/**
 * Plans or applies a file on a Site. A plan with blockers comes back as `PhisCoreAnswerError` with the
 * plan in its body (409), so the caller can print what stands in the way.
 */
export async function importPhisSite(core: PhisCoreAccess, input: PhisSiteImportCall) {
  return await postToCore(core, siteRoute(input.siteKey, "/import"), {
    file: input.file,
    ...(input.parts ? { parts: input.parts } : {}),
    modulePackages: readPhisSiteModulePackages(input.configRoot, input.siteKey),
    dryRun: input.dryRun,
    publish: input.publish,
    force: input.force,
    ignoreModuleFingerprint: input.ignoreModuleFingerprint,
  }) as Record<string, unknown>;
}

export function readPhisPartsFlag(value: string | undefined, fallback: readonly PhisSiteTransferPart[] | null) {
  return value === undefined ? fallback : readPhisSiteTransferParts(value);
}

function requireArea(area: string) {
  if (!isPhisCmsAreaKey(area)) {
    throw new Error(`"${area}" is not an Area; the Areas are ${PHIS_CMS_AREA_KEYS.join(", ")}.`);
  }
  return area;
}

/** `phis area show`: what the Area runs and how it is built, as published. */
export async function showPhisArea(core: PhisCoreAccess, input: { configRoot: string; siteKey: string; area: string }) {
  const area = requireArea(input.area);
  const file = await exportPhisSite(core, { ...input, parts: ["modules", "structure"] });
  return {
    site: input.siteKey,
    area,
    modules: file.parts.modules?.areas[area] ?? null,
    structure: file.parts.structure?.areas[area] ?? null,
  };
}

type ModulesConfig = Record<string, unknown> & { modules?: Record<string, unknown> };

/**
 * The Area's Module selection with Modules added and removed. Only `runtimeModules` is Core's to change:
 * what a Module brings with it -- seeds, Media kinds, thread kinds -- is in its package, which the
 * Builder reads and the Server does not. A removed Module takes its seed entry and the auth provider
 * role with it, so the selection never names a Module it does not run.
 */
export function editPhisAreaModules(config: ModulesConfig, add: readonly string[], remove: readonly string[]) {
  const modules = isPhiRecord(config.modules) ? { ...config.modules } : {};
  const running = Array.isArray(modules.runtimeModules)
    ? modules.runtimeModules.filter((id): id is string => typeof id === "string")
    : [];
  const removed = new Set(remove);
  for (const id of remove) {
    if (!running.includes(id)) throw new Error(`The Area does not run ${id}.`);
  }
  for (const id of add) {
    if (running.includes(id)) throw new Error(`The Area already runs ${id}.`);
    if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*\/modules\/[a-z0-9][\w./-]*$/iu.test(id)) {
      throw new Error(`"${id}" is not a Module id (<package>/modules/<name>).`);
    }
  }
  modules.runtimeModules = [...running.filter((id) => !removed.has(id)), ...add];
  if (Array.isArray(modules.seed)) {
    modules.seed = modules.seed.filter((seed) => !(isPhiRecord(seed) && removed.has(seed.moduleId as string)));
  }
  if (typeof modules.authUiProviderModuleId === "string" && removed.has(modules.authUiProviderModuleId)) {
    modules.authUiProviderModuleId = null;
  }
  return { ...config, modules };
}

/** RFC 7396 JSON Merge Patch: `null` removes a key, an object merges, anything else replaces. */
export function mergePhisJsonPatch(target: unknown, patch: unknown): unknown {
  if (!isPhiRecord(patch)) return patch;
  const result: Record<string, unknown> = isPhiRecord(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePhisJsonPatch(result[key], value);
  }
  return result;
}

/**
 * The Area's structure with one node's config patched: a Layout, a Widget or an Overlay by its instance
 * id, or a Region as `region:<id of its root Layout>`. The patch is a JSON Merge Patch on its `config`.
 */
export function patchPhisAreaNode(
  tree: Record<string, unknown>,
  node: string,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const region = node.startsWith("region:");
  const nodeId = region ? node.slice("region:".length) : node;
  let found = 0;
  const patchList = (list: unknown, matches: (node: Record<string, unknown>) => boolean) =>
    Array.isArray(list)
      ? list.map((node) => {
          if (!isPhiRecord(node) || !matches(node)) return node;
          found += 1;
          return { ...node, config: mergePhisJsonPatch(isPhiRecord(node.config) ? node.config : {}, patch) };
        })
      : list;
  const next = region
    ? { ...tree, regions: patchList(tree.regions, (entry) => entry.rootLayoutNodeId === nodeId) }
    : {
        ...tree,
        layoutNodes: patchList(tree.layoutNodes, (entry) => entry.id === nodeId),
        contentWidgets: patchList(tree.contentWidgets, (entry) => entry.id === nodeId),
        overlays: patchList(tree.overlays, (entry) => entry.id === nodeId),
      };
  if (found === 0) throw new Error(`The Area's structure has no ${region ? "Region rooted at" : "node"} ${nodeId}.`);
  return next;
}

/** A file with one part for one Area: what `area modules` and `area set` hand to the import. */
export function narrowPhisSiteTransferFile(
  file: PhisSiteTransferFile,
  part: "modules" | "structure",
  area: string,
  value: Record<string, unknown>,
): PhisSiteTransferFile {
  const parts = part === "modules"
    ? { modules: { version: 1 as const, areas: { [area]: { config: value } } } }
    : { structure: { version: 1 as const, areas: { [area]: { tree: value, content: file.parts.structure?.areas[area]?.content ?? {} } } } };
  return { ...file, parts };
}

export async function selectPhisTheme(core: PhisCoreAccess, input: { siteKey: string; key: string }) {
  return await postToCore(core, siteRoute(input.siteKey, "/theme"), { key: input.key }) as Record<string, unknown>;
}

export async function revertPhisArea(core: PhisCoreAccess, input: {
  siteKey: string;
  area: string;
  revisionId: number;
  publish: boolean;
}) {
  const area = requireArea(input.area);
  return await postToCore(core, siteRoute(input.siteKey, `/areas/${area}/revert`), {
    revisionId: input.revisionId,
    publish: input.publish,
  }) as Record<string, unknown>;
}

/**
 * An import that stopped part way, as lines: the scope it stopped at, the error, and what stayed written
 * (Drafts, or published where the publish had begun) -- Core's answer `{ error, failedScope, applied }`.
 */
export function formatPhisSiteImportFailure(answer: Record<string, unknown>) {
  const applied = Array.isArray(answer.applied) ? answer.applied as Array<{ scope: string; revisionId: number | null; published: boolean }> : [];
  const lines = [`The import stopped${typeof answer.failedScope === "string" ? ` at ${answer.failedScope}` : ""}: ${String(answer.error)}`];
  if (applied.length === 0) lines.push("  Nothing stayed written.");
  for (const entry of applied) {
    lines.push(`  written   ${entry.scope}${entry.revisionId != null ? ` (revision ${entry.revisionId})` : ""}${entry.published ? ", published" : ", draft"}`);
  }
  return lines;
}

/** The plan as lines for a terminal: what each scope would become, and what stands in the way. */
export function formatPhisSiteImportPlan(plan: Record<string, unknown>) {
  const lines: string[] = [];
  const scopes = Array.isArray(plan.scopes) ? plan.scopes as Array<{ scope: string; action: string }> : [];
  const applied = Array.isArray(plan.applied) ? plan.applied as Array<{ scope: string; revisionId: number | null; published: boolean }> : null;
  lines.push(`${plan.dryRun ? "Plan" : "Import"} for ${String(plan.site)} (${(plan.parts as string[] ?? []).join(", ")}):`);
  for (const entry of scopes) {
    const written = applied?.find((item) => item.scope === entry.scope);
    const note = written
      ? `  -> ${written.revisionId != null ? `revision ${written.revisionId}` : "written"}${written.published ? ", published" : ", draft"}`
      : "";
    lines.push(`  ${entry.action.padEnd(9)} ${entry.scope}${note}`);
  }
  const translations = plan.translations as Record<string, number> | null;
  if (translations) {
    lines.push(`  translations: ${translations.messages} message(s), ${translations.newMessages} new; ` +
      `${translations.newTranslations} new and ${translations.changedTranslations} changed answer(s)`);
  }
  const packages = plan.modulePackages as { matches: boolean } | undefined;
  if (packages && !packages.matches) {
    lines.push(`  Module packages differ from the source's${plan.ignoreModuleFingerprint ? " (ignored)" : ""}.`);
  }
  for (const entry of (plan.unresolved as Array<Record<string, unknown>> | undefined) ?? []) {
    const identity = entry.identity as Record<string, unknown> | null;
    const where = identity
      ? entry.kind === "asset"
        ? `${String(identity.space)}:${identity.folder ? `${String(identity.folder)}/` : ""}${String(identity.name)}`
        : `${String(identity.area)}${String(identity.path)}`
      : "not described in the file";
    lines.push(`  unresolved ${String(entry.kind)} ${String(entry.sourceId)} (${where}): ${String(entry.reason)}`);
  }
  for (const entry of (plan.invalid as Array<{ scope: string; error: string }> | undefined) ?? []) {
    lines.push(`  invalid ${entry.scope}: ${entry.error}`);
  }
  for (const blocker of (plan.blockers as string[] | undefined) ?? []) {
    lines.push(`  BLOCKED: ${blocker}`);
  }
  return lines;
}

export { listPhisSiteTransferParts, PHIS_SITE_TRANSFER_DEFAULT_PARTS, PHIS_SITE_TRANSFER_PARTS };
