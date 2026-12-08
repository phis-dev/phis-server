import { NextResponse, type NextRequest } from "next/server";

import { PHI_LADDER_GRANTABLE_LEVEL_MAX } from "@phis/contracts/levels";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";

import { isPhiLadderManager, isPhiSiteAdmin, type PhiCountingLadder } from "@/lib/addons/ladders";
import { requirePhiGrantContext } from "@/lib/grants-api";
import { resolvePhiLocaleCapability } from "@/lib/locale";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { translateBatchWithCache } from "@/lib/translations";

export const dynamic = "force-dynamic";

/**
 * A ladder's duties in the reader's language: label and description translated from the Add-on's
 * `sourceLocale` through the platform catalogue, as an Add-on's other words are (context `<ladder> duty`).
 * A translation that fails leaves the words as the Add-on wrote them -- the list is still right, only less
 * readable.
 */
async function translateDuties(ladder: PhiCountingLadder, locale: string | null) {
  if (!locale || ladder.duties.length === 0) return ladder.duties;
  const texts = ladder.duties.flatMap((duty) => [duty.label, duty.description]);
  try {
    const translated = await translateBatchWithCache({
      locale, sourceLocale: ladder.sourceLocale ?? undefined, msgs: texts, ctx: `${ladder.ladder} duty`,
    });
    return ladder.duties.map((duty, index) => ({
      ...duty,
      label: translated[index * 2] ?? duty.label,
      description: translated[index * 2 + 1] ?? duty.description,
    }));
  } catch (error) {
    logRuntimeEvent("warn", "grants.duties.translate_failed", {
      message: "Duty texts could not be translated; answered in the Add-on's source language.",
      meta: { ladder: ladder.ladder, locale },
      error: normalizeLogThrowable(error),
    });
    return ladder.duties;
  }
}

/**
 * The ladders that count on this Site, for a surface that shows or hands out levels and duties: each with its
 * duties (bit, label, description) and what the caller may grant on it -- `grantableLevelMax` 15 for the
 * Admin, 7 (Editor) for the ladder's Manager, 0 for anybody else. `?locale=` translates the duties' label and
 * description from the Add-on's `sourceLocale` into that language (`400` for a language the catalogue does not
 * know); without it they stand as the Add-on wrote them. Any signed-in member of the Site may read it: it
 * names the Add-ons' vocabulary, nobody's standing.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const asked = request.nextUrl.searchParams.get("locale")?.trim() ?? "";
  const locale = asked ? resolvePhiLocaleCapability(asked)?.locale ?? null : null;
  if (asked && !locale) return NextResponse.json({ error: "locale is not a supported language." }, { status: 400 });
  const admin = isPhiSiteAdmin(context.subject);
  return NextResponse.json({
    ladders: await Promise.all([...context.ladders.values()].map(async (ladder) => ({
      ladder: ladder.ladder,
      sourceLocale: ladder.sourceLocale,
      duties: await translateDuties(ladder, locale),
      grantableLevelMax: admin
        ? PhiGroupMembershipFlags.Manager
        : isPhiLadderManager(context.subject, ladder.ladder) ? PHI_LADDER_GRANTABLE_LEVEL_MAX : 0,
    }))),
  });
}
