import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import {
  submitSiteRevision,
  withdrawSiteRevisionSubmission,
  type SiteSubmissionTarget,
} from "@/db/site-submissions";
import { normalizeSiteThemeScopeKey } from "@/db/site-theme";
import { PhiCmsAuditEvent } from "@/lib/constants/phi-cms";
import {
  requireSiteBuilderApiContext,
  requireSiteSubmissionWithdrawalApiContext,
  type SiteAdminApiGuardedContext,
} from "@/lib/guards/site-admin-api";
import {
  readSiteCmsRequestJson,
  readSiteCmsRequestSearchParam,
  readSiteCmsRevisionId,
} from "@/lib/helpers/site-cms-route";
import { logSiteCmsAuditEvent } from "@/lib/site-cms-audit";
import { runSiteCmsRouteAction } from "@/lib/site-cms-revision-route";
import {
  readSiteCmsTargetParams,
  resolveAreaMask,
  resolveCmsPageScopeAddress,
  resolveCmsPresetIdentity,
} from "@/lib/site-cms-write-route";

/*
 * Submit for release and taking it back (CONTENT.md, Submission). `POST` puts the named Working Draft
 * forward and is a Builder's; `DELETE` withdraws it, which a Publisher may do as well. The body -- or the
 * query -- is the publish address of the kind plus `revisionId`.
 */

export type SiteCmsSubmissionKind = SiteSubmissionTarget["kind"];

const EVENTS: Record<SiteCmsSubmissionKind, { submitted: PhiCmsAuditEvent; withdrawn: PhiCmsAuditEvent }> = {
  page: { submitted: PhiCmsAuditEvent.PageSubmitted, withdrawn: PhiCmsAuditEvent.PageSubmissionWithdrawn },
  area: { submitted: PhiCmsAuditEvent.AreaSubmitted, withdrawn: PhiCmsAuditEvent.AreaSubmissionWithdrawn },
  modules: {
    submitted: PhiCmsAuditEvent.AreaModulesSubmitted,
    withdrawn: PhiCmsAuditEvent.AreaModulesSubmissionWithdrawn,
  },
  navigation: {
    submitted: PhiCmsAuditEvent.NavigationSubmitted,
    withdrawn: PhiCmsAuditEvent.NavigationSubmissionWithdrawn,
  },
  theme: { submitted: PhiCmsAuditEvent.ThemeSubmitted, withdrawn: PhiCmsAuditEvent.ThemeSubmissionWithdrawn },
};

type Named = { target: SiteSubmissionTarget; area: string | null; targetId: string };

function readTarget(
  request: NextRequest,
  kind: SiteCmsSubmissionKind,
  payload: Record<string, unknown> | null,
): Named | string {
  if (kind === "navigation" || kind === "theme") {
    const stated = readSiteCmsRequestSearchParam(request, "key") ??
      (typeof payload?.key === "string" ? payload.key : null);
    if (kind === "navigation") {
      return stated ? { target: { kind, key: stated }, area: null, targetId: stated } : "key must be provided.";
    }
    const key = normalizeSiteThemeScopeKey(stated);
    return { target: { kind, key }, area: null, targetId: key };
  }
  const { area, path, ownerModuleId, presetKey } = readSiteCmsTargetParams(request, payload);
  const areaMask = resolveAreaMask(area);
  if (!area || !areaMask) {
    return "A known area must be provided.";
  }
  if (kind === "modules") {
    return { target: { kind, areaMask }, area, targetId: area };
  }
  if (kind === "area") {
    const sourcePreset = resolveCmsPresetIdentity({ ownerModuleId, presetKey });
    return sourcePreset
      ? { target: { kind, areaMask, sourcePreset }, area, targetId: area }
      : "ownerModuleId and presetKey must be provided.";
  }
  const address = resolveCmsPageScopeAddress({ path, ownerModuleId, presetKey });
  return address
    ? {
        target: { kind, areaMask, address },
        area,
        targetId: address.kind === "path" ? address.path : `${address.ownerModuleId}/${address.presetKey}`,
      }
    : "Either path or ownerModuleId plus presetKey must be provided.";
}

/** One submission act: reads the address, runs it, audits what it changed. */
async function actOnSubmission(
  request: NextRequest,
  context: SiteAdminApiGuardedContext,
  kind: SiteCmsSubmissionKind,
  act: "submitted" | "withdrawn",
) {
  const payload = (await readSiteCmsRequestJson(request)) as Record<string, unknown> | null;
  const named = readTarget(request, kind, payload);
  if (typeof named === "string") {
    return NextResponse.json({ error: named }, { status: 400 });
  }
  const revisionId = readSiteCmsRevisionId(
    readSiteCmsRequestSearchParam(request, "revisionId") ?? payload?.revisionId,
  );
  if (revisionId == null) {
    return NextResponse.json({ error: "revisionId must be provided." }, { status: 400 });
  }

  const userId = context.session.userId ?? null;
  const submitting = act === "submitted";
  return runSiteCmsRouteAction(request, context, {
    event: `cms.${kind}_${submitting ? "submit" : "submission_withdraw"}.failed`,
    pathChangeConflicts: true,
    message: `CMS ${kind} ${submitting ? "submit" : "submission withdrawal"} failed.`,
    targetType: `cms-${kind}-submission`,
    answer: submitting ? "Submit for release failed." : "Withdrawing the submission failed.",
    meta: { targetId: named.targetId, revisionId },
  }, async () => {
    const siteId = context.site.id;
    const answer = submitting
      ? await submitSiteRevision(siteId, { ...named.target, revisionId, userId })
      : await withdrawSiteRevisionSubmission(siteId, { ...named.target, revisionId });

    if (!("withdrawn" in answer) || answer.withdrawn) {
      logSiteCmsAuditEvent(EVENTS[kind][act], {
        request,
        siteKey: context.site.key,
        area: named.area,
        userId,
        targetType: `cms-${kind}`,
        targetId: named.targetId,
        meta: { revisionId },
      });
    }

    return NextResponse.json(answer);
  });
}

/**
 * Submits a Working Draft for release. Answers `{ revisionId, contents: [{ contentId, instanceId, versionId }] }`,
 * the texts submitted with it.
 */
export async function handleSiteCmsSubmit(request: NextRequest, kind: SiteCmsSubmissionKind) {
  const { context, error } = await requireSiteBuilderApiContext(request);
  return error ?? actOnSubmission(request, context, kind, "submitted");
}

/** Sends a submission back, or withdraws it. Answers `{ withdrawn }`. */
export async function handleSiteCmsSubmissionWithdrawal(request: NextRequest, kind: SiteCmsSubmissionKind) {
  const { context, error } = await requireSiteSubmissionWithdrawalApiContext(request);
  return error ?? actOnSubmission(request, context, kind, "withdrawn");
}
