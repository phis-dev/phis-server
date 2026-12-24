import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PHIS_TOKEN_HEADER } from "../lib/constants/http-headers.ts";
import { isPhisCmsAreaKey, PHIS_CMS_AREA_KEYS } from "../lib/constants/cms-areas.ts";
import { isPhiRecord } from "../lib/helpers/record.ts";
import {
  listPhisSiteTransferParts,
  PHIS_SITE_TRANSFER_DEFAULT_PARTS,
  PHIS_SITE_TRANSFER_PARTS,
  readPhisSiteTransferFile,
  readPhisSiteTransferParts,
  stringifyPhisSiteTransfer,
  type PhisSiteImportApplied,
  type PhisSiteImportAppliedContent,
  type PhisSiteImportPlanReport,
  type PhisSiteTransferFile,
  type PhisSiteTransferPart,
} from "@phis/contracts/site-transfer";

/**
 * `phis site export|import`, `phis area show|modules|set|revert` and `phis theme use` (CLI.md, "Site
 * export and import" and "Areas and Themes").
 *
 * The CLI's part is the file; everything else is Core's, the Site's Module packages included, which it
 * takes from the build reports of the Site's hosts (`phis site builds list`). Reading and writing Builder state goes through the operator routes under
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

export async function exportPhisSite(core: PhisCoreAccess, input: {
  siteKey: string;
  parts: readonly PhisSiteTransferPart[];
}): Promise<PhisSiteTransferFile> {
  const answer = await postToCore(core, siteRoute(input.siteKey, "/export"), {
    parts: input.parts,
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
export async function showPhisArea(core: PhisCoreAccess, input: { siteKey: string; area: string }) {
  const area = requireArea(input.area);
  const file = await exportPhisSite(core, { ...input, parts: ["modules", "structure"] });
  return {
    site: input.siteKey,
    area,
    modules: file.parts.modules?.areas[area] ?? null,
    structure: file.parts.structure?.areas[area] ?? null,
  };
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
  const applied = Array.isArray(answer.applied) ? answer.applied as PhisSiteImportApplied[] : [];
  const contents = Array.isArray(answer.contentsApplied) ? answer.contentsApplied as PhisSiteImportAppliedContent[] : [];
  const lines = [`The import stopped${typeof answer.failedScope === "string" ? ` at ${answer.failedScope}` : ""}: ${String(answer.error)}`];
  if (applied.length === 0 && contents.length === 0) lines.push("  Nothing stayed written.");
  for (const entry of applied) {
    lines.push(`  written   ${entry.scope ?? entry.part}${entry.revisionId != null ? ` (revision ${entry.revisionId})` : ""}${entry.published ? ", published" : ", draft"}`);
  }
  for (const entry of contents) {
    lines.push(`  written   ${entry.scope} content ${entry.instanceId}${entry.published ? ", published" : ", draft"}`);
  }
  return lines;
}

/** The contents without a tree, one line a Page (or header and footer) and action. */
function formatContents(plan: Record<string, unknown>) {
  const contents = Array.isArray(plan.contents) ? plan.contents as PhisSiteImportPlanReport["contents"] : [];
  const applied = Array.isArray(plan.contentsApplied) ? plan.contentsApplied as PhisSiteImportAppliedContent[] : [];
  const groups = new Map<string, { action: string; scope: string; count: number; published: number; written: number }>();
  for (const entry of contents) {
    const key = `${entry.scope} ${entry.action}`;
    const group = groups.get(key) ?? { action: entry.action, scope: entry.scope, count: 0, published: 0, written: 0 };
    group.count += 1;
    const written = applied.find((item) => item.instanceId === entry.instanceId);
    if (written) group.written += 1;
    if (written?.published) group.published += 1;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) =>
    `  ${group.action.padEnd(9)} ${group.scope}: ${group.count} content(s) on no stored tree` +
    (group.written > 0 ? `  -> ${group.published} published, ${group.written - group.published} draft` : ""));
}

/** The plan as lines for a terminal: what each scope would become, and what stands in the way. */
export function formatPhisSiteImportPlan(plan: Record<string, unknown>) {
  const lines: string[] = [];
  const scopes = Array.isArray(plan.scopes) ? plan.scopes as PhisSiteImportPlanReport["scopes"] : [];
  const applied = Array.isArray(plan.applied) ? plan.applied as PhisSiteImportApplied[] : null;
  lines.push(`${plan.dryRun ? "Plan" : "Import"} for ${String(plan.site)} (${(plan.parts as string[] ?? []).join(", ")}):`);
  for (const entry of scopes) {
    // What has no name is told apart by its part.
    const written = applied?.find((item) => item.part === entry.part && item.scope === entry.scope);
    const note = written
      ? `  -> ${written.revisionId != null ? `revision ${written.revisionId}` : "written"}${written.published ? ", published" : ", draft"}`
      : "";
    lines.push(`  ${entry.action.padEnd(9)} ${entry.scope ?? entry.part}${note}`);
  }
  lines.push(...formatContents(plan));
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
