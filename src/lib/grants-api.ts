import "server-only";

import { NextResponse } from "next/server";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { listPhiCountingLadders, type PhiCountingLadder, type PhiGrantRefusal } from "@/lib/addons/ladders";
import { phisActingSubjectOf, type PhisActingSubject } from "@/lib/addons/levels-capability";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { loadPhiGroupKind } from "@/db/ladder-grants.mts";
import { getPool } from "@/lib/db";
import { isPhiCoreLadder } from "@/lib/authorization";
import { resolvePhiLocaleCapability } from "@/lib/locale";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { translateBatchWithCache } from "@/lib/translations";
import type { NextRequest } from "next/server";

/**
 * What every `/api/site/grants` route starts from: the signed-in actor, their acting subject (effective Core
 * roles and levels) and the ladders that count on the Site. Who may then do what is each route's question,
 * decided by `decidePhiLadderGrant` / `decidePhiTeamGrants` (AUTHORIZATION.md, "Granting").
 */
export async function requirePhiGrantContext(request: NextRequest) {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return { error: guarded.error, context: null } as const;
  const { site, session, siteRole } = guarded.context;
  const subject: PhisActingSubject = phisActingSubjectOf(siteRole);
  const ladders: Map<string, PhiCountingLadder> = listPhiCountingLadders(
    siteRole.availableProviderIds ?? await readAvailablePhisProviderIds(site.id),
  );
  const { token } = guarded.context;
  return { error: null, context: { site, session, siteRole, token, subject, ladders } } as const;
}

/** The refusals that are about what is granted to whom, not about the actor's standing: 409. */
const PHI_GRANT_CONFLICTS: ReadonlySet<PhiGrantRefusal> = new Set(["role_required", "level_not_offered", "not_staff"]);

/**
 * A refusal as the grant routes answer it: 404 for what is not there; 409 `role_required` for a grantee without
 * the ladder's Area role (`PHI_CORE_LADDER_ROLES`), `level_not_offered` for a level the ladder does not offer,
 * `not_staff` for a grantee who is not Staff on the Site; 403 for standing, never more detail.
 */
export function phiGrantRefusalResponse(reason: PhiGrantRefusal, extra?: Record<string, unknown>) {
  const status = reason === "ladder_unknown" ? 404 : PHI_GRANT_CONFLICTS.has(reason) ? 409 : 403;
  return NextResponse.json({ error: reason, ...extra }, { status });
}

/** A group that may carry grants: of this Site and of kind Team. */
export async function requirePhiTeam(siteId: number, groupId: number) {
  const group = await loadPhiGroupKind(getPool(), siteId, groupId);
  if (!group) return { error: NextResponse.json({ error: "group_not_found" }, { status: 404 }), group: null } as const;
  if (group.kind !== PhiSiteGroupKind.Team) {
    return { error: NextResponse.json({ error: "not_a_team" }, { status: 409 }), group: null } as const;
  }
  return { error: null, group } as const;
}

/**
 * The reader's language a grants read is asked in (`?locale=`): null where none is asked, `error` (400) for one
 * the catalogue does not know.
 */
export function readPhiGrantLocale(request: NextRequest) {
  const asked = request.nextUrl.searchParams.get("locale")?.trim() ?? "";
  const locale = asked ? resolvePhiLocaleCapability(asked)?.locale ?? null : null;
  if (asked && !locale) {
    return { error: NextResponse.json({ error: "locale is not a supported language." }, { status: 400 }), locale: null } as const;
  }
  return { error: null, locale } as const;
}

/** The translation context of Core's ladder labels: the site UI's own, so "Accounting" reads as the Area does. */
const PHI_LADDER_LABEL_CONTEXT = "Web UI label";

/**
 * Each ladder's `label` in the reader's language: Core's ladders translated from their English label through the
 * platform catalogue (context `Web UI label`, as the site UI's own labels), an Add-on's package name as it is --
 * a name, not a text. Without a locale, or where the translation fails, the labels stand as Core keeps them.
 */
export async function translatePhiLadderLabels(
  ladders: readonly PhiCountingLadder[],
  locale: string | null,
): Promise<Map<string, string>> {
  const labels = new Map(ladders.map((ladder) => [ladder.ladder as string, ladder.label]));
  const core = ladders.filter((ladder) => isPhiCoreLadder(ladder.ladder));
  if (!locale || core.length === 0) return labels;
  try {
    const translated = await translateBatchWithCache({
      locale, sourceLocale: "en", msgs: core.map((ladder) => ladder.label), ctx: PHI_LADDER_LABEL_CONTEXT,
    });
    core.forEach((ladder, index) => labels.set(ladder.ladder, translated[index] ?? ladder.label));
  } catch (error) {
    logRuntimeEvent("warn", "grants.ladders.translate_failed", {
      message: "Core's ladder labels could not be translated; answered in English.",
      meta: { locale },
      error: normalizeLogThrowable(error),
    });
  }
  return labels;
}
