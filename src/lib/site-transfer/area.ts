import "server-only";

import { PhiCmsAreaRevisionFlags } from "@phis/contracts/cms";

import { publishSiteAreaModulesRevision, publishSiteAreaRevision } from "@/db/site-pages";
import { restoreSiteRevision } from "@/db/site-revisions";
import { getSiteThemeScope, publishSiteThemeRevision } from "@/db/site-theme";
import { readSiteTransferAreaRevisionWithDb, readSiteTransferAreaScopesWithDb } from "@/db/site-transfer";
import { isPhisCmsAreaKey, resolvePhisCmsAreaMask } from "@/lib/constants/cms-areas";
import { getPool } from "@/lib/db";
import { hasPhiFlag } from "@/lib/helpers/flags";
import { isPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent } from "@/lib/log";
import type { PhisSiteImportActor } from "@/lib/site-transfer/apply";
import { PhisOperatorConflictError, PhisOperatorRequestError } from "@/lib/site-transfer/operator-route";

type PhisOperatorSite = { id: number; key: string };

/*
 * `phis theme use` and `phis area revert`: the two Area and Theme commands that are not an import of a
 * part (`phis area modules|set` are; CLI.md). Each calls the function the Builder's route calls.
 */

export type PhisThemeUseResult = { site: string; key: string; revisionId: number };

/**
 * Makes a stored Theme the Site's live one: its published revision is published again, which is what
 * writes `sites.theme` (`publishSiteThemeRevision`). Refused while the Theme has an open Working Draft --
 * publishing would put that Draft live, which is a Builder decision, not a switch.
 *
 * A Module's Theme preset is not a stored Theme: the Builder instantiates it from the Module's package,
 * which the Server does not load. A Theme comes to a Site through the Builder or `phis site import`.
 */
export async function selectPhisSiteTheme(site: PhisOperatorSite, key: string, actor: PhisSiteImportActor): Promise<PhisThemeUseResult> {
  const scope = await getSiteThemeScope(site.id, { key });
  if (!scope || scope.publishedRevisionId == null) {
    throw new PhisOperatorRequestError(`The Site has no published Theme "${key}".`);
  }
  if (scope.workingDraftRevisionId != null) {
    throw new PhisOperatorConflictError(
      `Theme "${key}" has an open Working Draft (revision ${scope.workingDraftRevisionId}); publish or discard it in the Builder first.`,
    );
  }
  const result = await publishSiteThemeRevision(site.id, { key, revisionId: scope.publishedRevisionId });
  logRuntimeEvent("info", "site.theme.used", {
    message: "A stored Theme was made the Site's live Theme.",
    siteKey: site.key,
    actorRole: actor.kind,
    targetType: "cms-theme",
    targetId: result.theme.key,
    meta: { revisionId: result.revisionId },
  });
  return { site: site.key, key: result.theme.key, revisionId: result.revisionId };
}

export type PhisAreaRevertResult = {
  site: string;
  area: string;
  /** `structure` or `modules`: which half of the Area the revision belongs to. */
  part: "structure" | "modules";
  restoredFromRevisionId: number;
  /** The Working Draft the old revision was restored into; published when `published` is true. */
  revisionId: number;
  published: boolean;
};

/**
 * Takes an Area back to one of its earlier revisions: restored as its Working Draft through the
 * Builder's restore (`restoreSiteRevision`), and published when asked. Whether the revision is a structure
 * or a Module selection is the revision's own to say. Refused, as `phis theme use` is, while that half of
 * the Area has an open Working Draft: the restore would write over somebody's unfinished edit.
 */
export async function revertPhisSiteArea(
  site: PhisOperatorSite,
  area: string,
  revisionId: number,
  publish: boolean,
  actor: PhisSiteImportActor,
): Promise<PhisAreaRevertResult> {
  if (!isPhisCmsAreaKey(area)) throw new PhisOperatorRequestError(`"${area}" is not an Area.`);
  const areaMask = resolvePhisCmsAreaMask(area);
  const revision = await readSiteTransferAreaRevisionWithDb(getPool(), site.id, areaMask, revisionId);
  if (!revision) {
    throw new PhisOperatorRequestError(`Revision ${revisionId} is not a revision of the ${area} Area of ${site.key}.`);
  }
  const modules = hasPhiFlag(revision.flags, PhiCmsAreaRevisionFlags.Modules);
  const sourcePreset = isPhiRecord(revision.sourcePreset)
    && typeof revision.sourcePreset.ownerModuleId === "string"
    && typeof revision.sourcePreset.presetKey === "string"
    ? { ownerModuleId: revision.sourcePreset.ownerModuleId, presetKey: revision.sourcePreset.presetKey }
    : null;
  if (!modules && !sourcePreset) {
    throw new PhisOperatorRequestError(`Revision ${revisionId} names no shell it stands on.`);
  }
  const scope = (await readSiteTransferAreaScopesWithDb(getPool(), site.id)).find((entry) => entry.areaId === areaMask);
  const openDraft = modules ? scope?.workingModuleDraftRevisionId : scope?.workingDraftRevisionId;
  if (openDraft != null) {
    throw new PhisOperatorConflictError(
      `The ${area} Area's ${modules ? "Module selection" : "structure"} has an open Working Draft (revision ${openDraft}); ` +
      "publish or discard it in the Builder first.",
    );
  }
  let restored;
  try {
    restored = await restoreSiteRevision(site.id, modules
      ? { kind: "modules", areaMask, revisionId, createdByUserId: null }
      : { kind: "area", areaMask, sourcePreset: sourcePreset!, revisionId, createdByUserId: null });
  } catch (error) {
    throw new PhisOperatorConflictError(error instanceof Error ? error.message : String(error));
  }
  const logReverted = () => logRuntimeEvent("info", "site.area.reverted", {
    message: "An Area was taken back to an earlier revision.",
    siteKey: site.key,
    area,
    actorRole: actor.kind,
    targetType: modules ? "cms-area-modules" : "cms-area",
    targetId: area,
    meta: { restoredFromRevisionId: revisionId, revisionId: restored.revisionId, published: publish },
  });
  if (publish && !modules) {
    // Logged once committed: the read of the published structure after it can still fail.
    await publishSiteAreaRevision(
      site.id,
      { areaMask, sourcePreset: sourcePreset!, revisionId: restored.revisionId },
      { onCommitted: logReverted },
    );
  } else {
    if (publish) await publishSiteAreaModulesRevision(site.id, { areaMask, revisionId: restored.revisionId });
    logReverted();
  }
  return {
    site: site.key,
    area,
    part: modules ? "modules" : "structure",
    restoredFromRevisionId: revisionId,
    revisionId: restored.revisionId,
    published: publish,
  };
}
