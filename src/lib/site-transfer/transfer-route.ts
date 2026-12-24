import "server-only";

import { NextResponse } from "next/server";

import {
  buildPhisModulePackages,
  listPhisSiteTransferParts,
  PHIS_SITE_IMPORT_PART_ROUTES,
  readPhisSiteTransferFile,
  readPhisSiteTransferParts,
  type PhisSiteTransferFile,
  type PhisSiteTransferModulePackages,
  type PhisSiteTransferPart,
} from "@phis/contracts/site-transfer";

import { readPhisRunningSitePackages } from "@/db/site-builds.mts";
import { getPool } from "@/lib/db";
import { isPhiRecord } from "@/lib/helpers/record";
import { readPhiBoundedJson, refusePhiBodyTooLarge } from "@/lib/helpers/request";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import type { PhisSiteActor } from "@/lib/site-members";
import { applyPhisSiteImport, PhisSiteImportError, validatePhisSiteImportTrees } from "@/lib/site-transfer/apply";
import {
  answerPhisOperatorError,
  PhisOperatorRequestError,
  PHIS_TRANSFER_FAULT_TEXT,
  readPhisBooleanBody,
} from "@/lib/site-transfer/operator-route";
import { planPhisSiteImport } from "@/lib/site-transfer/plan";
import { readPhisSiteImportTargetConsistently, readPhisSiteSnapshotConsistently } from "@/lib/site-transfer/snapshot";

/*
 * Export and import as the routes answer them, for the operator (`/api/v1/operator/sites/{siteKey}`) and for
 * a member (`/api/site/cms/export|import`). Who may call is each route's own guard's to say.
 */

type Site = Parameters<typeof applyPhisSiteImport>[0] & Parameters<typeof readPhisSiteImportTargetConsistently>[0];

/** The packages of the releases the Site runs, as its hosts reported them; null where none has. */
async function readRunningPackages(siteId: number): Promise<PhisSiteTransferModulePackages | null> {
  const packages = await readPhisRunningSitePackages(getPool(), siteId);
  return packages ? buildPhisModulePackages(packages) : null;
}

function refuseNoBuildReport(site: { key: string }) {
  return NextResponse.json(
    {
      error: `No host of ${site.key} has reported a running release, so its Module packages are unknown (phis site builds list).`,
      code: "no_build_report",
    },
    { status: 409 },
  );
}

function readPartsBody(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((part) => typeof part !== "string")) {
    throw new PhisOperatorRequestError("parts must be a list of part names.");
  }
  try {
    return readPhisSiteTransferParts(value as string[]);
  } catch (error) {
    throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
  }
}

/** An export names parts; an import carries a whole transfer file, translations included. */
const EXPORT_BODY_MAX_BYTES = 64 * 1024;
const IMPORT_BODY_MAX_BYTES = 32 * 1024 * 1024;

/** The body, at most `limit` bytes; the 413 where it is longer. */
async function readBody(request: Request, limit: number) {
  const read = await readPhiBoundedJson(request, limit);
  if (read.tooLarge) return { body: null, refused: refusePhiBodyTooLarge() };
  if (!isPhiRecord(read.value)) throw new PhisOperatorRequestError("The body must be a JSON object.");
  return { body: read.value, refused: null };
}

/** `{ parts? }` -> `{ file }`; `parts` absent is every part but `settings`. */
export async function answerPhisSiteExport(request: Request, site: Site, actorRole: PhisSiteActor["kind"]) {
  try {
    const { body, refused } = await readBody(request, EXPORT_BODY_MAX_BYTES);
    if (refused) return refused;
    const parts = readPartsBody(body.parts) ?? readPhisSiteTransferParts(undefined);
    const packages = await readRunningPackages(site.id);
    if (!packages) return refuseNoBuildReport(site);
    return NextResponse.json({ file: await readPhisSiteSnapshotConsistently(site, parts, packages) });
  } catch (error) {
    return answerPhisOperatorError("site.export.failed", site.key, error, actorRole);
  }
}

export type PhisSiteImportRouteOptions = {
  actor: PhisSiteActor;
  /**
   * A member's route: the one of `PHIS_SITE_IMPORT_PART_ROUTES` whose parts it takes, and whether it
   * publishes. Null is the operator's route, which takes every part and reads `publish` from the body.
   */
  member: { partRoute: (typeof PHIS_SITE_IMPORT_PART_ROUTES)[PhisSiteTransferPart]; publish: boolean } | null;
  /** After an import published a Module selection, as the Builder's publish route goes on (products proposed). */
  modulesPublished?: () => Promise<unknown>;
};

/** `PhisSiteImportInput`, planned and unless it is a dry run applied. */
export async function answerPhisSiteImport(request: Request, site: Site, options: PhisSiteImportRouteOptions) {
  const { actor, member } = options;
  try {
    const { body, refused } = await readBody(request, IMPORT_BODY_MAX_BYTES);
    if (refused) return refused;
    let file: PhisSiteTransferFile;
    try {
      file = readPhisSiteTransferFile(body.file);
    } catch (error) {
      throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
    }
    const requested = readPartsBody(body.parts) ?? listPhisSiteTransferParts(file);
    // Each route asks another right, so a part that is not its own refuses the whole call before anything.
    const foreign = member ? requested.filter((part) => PHIS_SITE_IMPORT_PART_ROUTES[part] !== member.partRoute) : [];
    if (foreign.length > 0) {
      throw new PhisOperatorRequestError(
        foreign.map((part) => `The ${part} part goes to ${PHIS_SITE_IMPORT_PART_ROUTES[part]}.`).join(" "),
      );
    }
    const dryRun = readPhisBooleanBody(body, "dryRun");
    const publish = member ? member.publish : readPhisBooleanBody(body, "publish");
    const force = readPhisBooleanBody(body, "force");
    const ignoreModuleFingerprint = readPhisBooleanBody(body, "ignoreModuleFingerprint");

    const packages = await readRunningPackages(site.id);
    if (!packages && !ignoreModuleFingerprint) return refuseNoBuildReport(site);
    const target = await readPhisSiteImportTargetConsistently(site, file, requested, packages);
    let plan;
    try {
      plan = planPhisSiteImport(file, target, { parts: requested, dryRun, publish, force, ignoreModuleFingerprint });
    } catch (error) {
      throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
    }
    plan = validatePhisSiteImportTrees(file, plan);
    if (dryRun) {
      return NextResponse.json(plan.report);
    }
    if (!plan.report.ready) {
      return NextResponse.json({ error: plan.report.blockers.join(" "), plan: plan.report }, { status: 409 });
    }
    try {
      return NextResponse.json(await applyPhisSiteImport(site, file, plan, actor, { modulesPublished: options.modulesPublished }));
    } catch (error) {
      if (!(error instanceof PhisSiteImportError)) throw error;
      logRuntimeEvent(error.conflict ? "warn" : "error", "site.import.failed", {
        message: error.message,
        siteKey: site.key,
        actorRole: actor.kind,
        ...(actor.kind === "member" ? { userId: actor.userId } : {}),
        targetId: error.failedScope,
        meta: { applied: error.applied.length, contents: error.contentsApplied.length },
        ...(error.conflict ? {} : { error: normalizeLogThrowable(error.cause) }),
      });
      // A conflict's message is Core's own; a fault's may be the database's, which a member does not read.
      const shown = error.conflict || actor.kind === "operator" ? error.message : PHIS_TRANSFER_FAULT_TEXT;
      return NextResponse.json(
        { error: shown, failedScope: error.failedScope, applied: error.applied, contentsApplied: error.contentsApplied },
        { status: error.conflict ? 409 : 500 },
      );
    }
  } catch (error) {
    return answerPhisOperatorError("site.import.failed", site.key, error, actor.kind);
  }
}
