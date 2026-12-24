import { NextResponse, type NextRequest } from "next/server";

import type { PhisSiteAddonCommandAnswer } from "@phis/contracts/addon";

import { resolvePhisCommandActor } from "@/lib/addons/command-actor";
import { PhisAddonCommandError, runPhisAddonCommand } from "@/lib/addons/commands";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { answerPhisAddonNotFound, readPhisAddonPathId } from "@/lib/addons/site-commands";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { isPhiRecord } from "@/lib/helpers/record";
import { readPhiBoundedJson, refusePhiBodyTooLarge } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

const PHIS_SITE_COMMAND_BODY_LIMIT_BYTES = 1_048_576;

type Params = { params: Promise<{ scope: string; name: string; commandId: string }> };

function refuseTooLarge() {
  return refusePhiBodyTooLarge("The command input is too large.");
}

/** What a member reads of a command that failed: the reason may name tables or hosts, and goes to the log. */
const PHIS_SITE_COMMAND_FAILED_TEXT = "The command did not run to the end. The reason is in the server log.";

/**
 * Runs one command as the signed-in member and nobody else (`PhisSiteAddonCommandInput` ->
 * `PhisSiteAddonCommandAnswer`). Who may is the command's own rule, its Area and `requires`: 409 with
 * `area_not_entered` or `requires_not_held`, the latter also for a command that states no `requires`; 422 where the command ran and failed or refused, with a fixed
 * `error` (the reason is logged, and the operator's route answers it). The body is at most 1 MiB (413).
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { site, session } = context;
  const { scope, name, commandId: rawCommandId } = await params;
  const addonId = readPhisAddonPathId(scope, name);
  const commandId = decodeURIComponent(rawCommandId);
  if (!getPhisAddonInstalledManifest()[addonId]) return answerPhisAddonNotFound();

  const read = await readPhiBoundedJson(request, PHIS_SITE_COMMAND_BODY_LIMIT_BYTES);
  if (read.tooLarge) return refuseTooLarge();
  const body = read.value;
  if (!isPhiRecord(body)) {
    return NextResponse.json({ error: "The body must be { input }." }, { status: 400 });
  }

  const account = await resolvePhisCommandActor(site, String(session.userId));
  if (!account.ok) {
    return NextResponse.json({ error: account.error }, { status: account.status });
  }
  try {
    const outcome = await runPhisAddonCommand({
      addonId,
      commandId,
      site: { id: site.id, key: site.key, publicBaseUrl: site.publicBaseUrl, timeZone: site.timeZone },
      actorUserId: account.id,
      input: body.input ?? null,
      signal: request.signal,
      member: true,
    });
    logRuntimeEvent(outcome.ok ? "info" : "warn", outcome.ok ? "addon.command.ran" : "addon.command.failed", {
      message: outcome.ok ? undefined : outcome.error,
      siteKey: site.key,
      userId: account.id,
      pluginKey: addonId,
      meta: { commandId, runId: outcome.runId, actorUserId: account.id },
    });
    const answer: PhisSiteAddonCommandAnswer = {
      addonId,
      commandId,
      siteKey: site.key,
      actor: { id: account.id, email: account.email },
      ...outcome,
      ...(outcome.ok ? {} : { error: PHIS_SITE_COMMAND_FAILED_TEXT }),
    };
    return NextResponse.json(answer, { status: outcome.ok ? 200 : 422 });
  } catch (commandError) {
    if (commandError instanceof PhisAddonCommandError) {
      return NextResponse.json(
        { error: commandError.message, ...(commandError.code ? { code: commandError.code } : {}) },
        { status: 409 },
      );
    }
    throw commandError;
  }
}
