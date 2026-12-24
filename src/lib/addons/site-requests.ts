import "server-only";

import { after } from "next/server";

import type { PhisSiteAddonRequestRecord } from "@/db/site-addon-requests.mts";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { readPhiRuntimeConfigSync } from "@/lib/config-files";
import { sendEmail } from "@/lib/email";
import { createLogger } from "@/lib/log";
import { checkRateLimit } from "@/lib/rate-limit";

/** As the Site sees it: with the manifest's name where the Add-on is installed. */
export function viewPhisSiteAddonRequest(record: PhisSiteAddonRequestRecord) {
  return { ...record, name: getPhisAddonInstalledManifest()[record.addonId]?.manifest.name ?? null };
}

/**
 * Tells the active operator accounts that a Site asked for an Add-on: at most one mail per Site and hour,
 * sent after the answer. The request is stored either way (`phis addon requests list`), so a mail that
 * cannot be sent is logged and costs nothing else.
 */
export async function notifyPhisOperatorsOfAddonRequest(
  siteKey: string,
  request: { addonId: string; note: string },
) {
  if (await checkRateLimit(`addon-request-mail:${siteKey}`, 1, 3_600_000) !== null) return;
  after(async () => {
    const operators = (readPhiRuntimeConfigSync().platformSuperUsers ?? []).filter((user) => user.enabled !== false);
    for (const operator of operators) {
      try {
        await sendEmail({
          to: operator.email,
          subject: `Add-on request from ${siteKey}: ${request.addonId}`,
          text: [
            `The Site ${siteKey} asks for the Add-on ${request.addonId}.`,
            ...(request.note ? ["", request.note] : []),
            "",
            `See: phis addon requests list --site ${siteKey}`,
          ].join("\n"),
        });
      } catch (error) {
        createLogger({ service: "phis", siteKey }).warn("addon.request.mail_failed", { error });
      }
    }
  });
}
