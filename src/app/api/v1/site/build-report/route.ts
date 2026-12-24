import { NextResponse, type NextRequest } from "next/server";

import {
  readPhisSiteBuildReport,
  type PhisSiteBuildReport,
  type PhisSiteBuildReportAnswer,
  type PhisSiteBuildState,
} from "@phis/contracts/site-host";

import { PhisSiteBuildHostLimit, readPhisSiteBuildHosts, replacePhisSiteHostBuilds } from "@/db/site-builds.mts";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { getPool } from "@/lib/db";
import { hasPhiControlCharacters } from "@/lib/helpers/control-characters";
import { readPhiBoundedBody, refusePhiBodyTooLarge } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import packageJson from "../../../../../../package.json";

export const dynamic = "force-dynamic";

function hasPrintedControlCharacters(report: PhisSiteBuildReport) {
  return [
    report.hostId,
    ...report.releases.flatMap((release) => [
      release.releaseId, release.buildId, release.uiVersion, release.siteCliVersion,
      ...release.packages.flatMap((entry) => [entry.name, entry.version]),
    ]),
  ].some((value) => hasPhiControlCharacters(value));
}

/** 60 releases of 200 packages fit well inside it. */
const REPORT_BYTES_MAX = 256 * 1024;

/**
 * What one host of the Site holds (`PhisSiteBuildReport`): it replaces what that host reported before. The
 * Site is the key's, never the body's. A new host past `PHIS_SITE_BUILD_HOSTS_MAX` is 409. Route class `site`.
 */
export async function POST(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const bytes = await readPhiBoundedBody(request, REPORT_BYTES_MAX);
  if (!bytes) return refusePhiBodyTooLarge();

  let report: PhisSiteBuildReport;
  try {
    report = readPhisSiteBuildReport(JSON.parse(new TextDecoder().decode(bytes)));
    // `phis site builds list` prints it: a value with a control character in it is none a host would hold.
    if (hasPrintedControlCharacters(report)) throw new Error("A value of the report holds a control character.");
  } catch (cause) {
    return NextResponse.json(
      { error: cause instanceof Error ? cause.message : String(cause), code: "invalid_report" },
      { status: 400 },
    );
  }

  let recordedAt: string;
  try {
    recordedAt = await replacePhisSiteHostBuilds(getPool(), site.id, report);
  } catch (cause) {
    if (!(cause instanceof PhisSiteBuildHostLimit)) throw cause;
    logRuntimeEvent("warn", "site.build.host_limit", {
      message: cause.message,
      siteKey: site.key,
      targetType: "site-host",
      targetId: report.hostId,
    });
    return NextResponse.json({ error: cause.message }, { status: 409 });
  }
  logRuntimeEvent("info", "site.build.reported", {
    message: "A Site host reported what it holds.",
    siteKey: site.key,
    targetType: "site-host",
    targetId: report.hostId,
    meta: { releases: report.releases.length, development: report.development },
  });
  const answer: PhisSiteBuildReportAnswer = { ok: true, recordedAt, coreVersion: packageJson.version };
  return NextResponse.json(answer);
}

/** What Core knows of the Site's hosts, and Core's version, which a `phis-site` compares with its own. */
export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const state: PhisSiteBuildState = { coreVersion: packageJson.version, hosts: await readPhisSiteBuildHosts(getPool(), site.id) };
  return NextResponse.json(state);
}
