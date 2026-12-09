import { NextResponse, type NextRequest } from "next/server";

import { PHI_LADDER_GRANTABLE_LEVEL_MAX } from "@phis/contracts/levels";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";

import { isPhiLadderManager, isPhiSiteAdmin, type PhiCountingLadder } from "@/lib/addons/ladders";
import { readPhiGrantLocale, requirePhiGrantContext, translatePhiLadderLabels } from "@/lib/grants-api";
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
 * `label` (Core's ladders an English label such as "Accounting", an Add-on's its package name), the levels it
 * offers (`levels`, `PhisLadderLevels` flags with Member among them: Member 1, Author 2, Editor 4, Manager 8 --
 * only these are granted), its duties (bit, label, description) and what the caller may grant on it -- `grantableLevelMax` 15 for the Admin, 7
 * (Editor) for the ladder's Manager, 0 for anybody else. `?locale=` translates Core's ladder labels and the
 * duties' label and description from the Add-on's `sourceLocale` into that language (`400` for a language the
 * catalogue does not know); without it they stand as written. Any signed-in member of the Site may read it:
 * it names the Add-ons' vocabulary, nobody's standing. An Add-on that declares no levels has no ladder and is
 * not listed.
 */
export async function GET(request: NextRequest) {
  const { error, context } = await requirePhiGrantContext(request);
  if (error) return error;
  const asked = readPhiGrantLocale(request);
  if (asked.error) return asked.error;
  const locale = asked.locale;
  const admin = isPhiSiteAdmin(context.subject);
  const ladders = [...context.ladders.values()];
  const labels = await translatePhiLadderLabels(ladders, locale);
  return NextResponse.json({
    ladders: await Promise.all(ladders.map(async (ladder) => ({
      ladder: ladder.ladder,
      label: labels.get(ladder.ladder) ?? ladder.label,
      sourceLocale: ladder.sourceLocale,
      levels: ladder.levels,
      duties: await translateDuties(ladder, locale),
      grantableLevelMax: admin
        ? PhiGroupMembershipFlags.Manager
        : isPhiLadderManager(context.subject, ladder.ladder) ? PHI_LADDER_GRANTABLE_LEVEL_MAX : 0,
    }))),
  });
}
