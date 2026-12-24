import { NextResponse } from "next/server";

import { readPhisSitePackageProductProposal } from "@phis/contracts/products";

import { listSiteModuleProductProposals, listSiteModuleProducts } from "@/db/site-module-products.mts";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { getPool } from "@/lib/db";
import { resolvePhiLocaleCapability } from "@/lib/locale";
import { isPhisModuleMediaPackageName } from "@phis/contracts/module-media";
import { recordModuleProductProposals } from "@/lib/module-products-apply";
import type { PhisModuleProductMapping } from "@phis/contracts/products";
import { resolveSiteFromHeaders } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/** One proposal as the contract reads it, and in a language Core translates from. */
function readKnownProposal(packageName: string, value: unknown) {
  const read = readPhisSitePackageProductProposal(packageName, value);
  if (read.proposal && !resolvePhiLocaleCapability(read.proposal.sourceLocale)) {
    return {
      proposal: null,
      issues: [`${packageName}: proposal (key "${read.proposal.key}"): sourceLocale "${read.proposal.sourceLocale}" is no language Core knows`],
    };
  }
  return read;
}

/**
 * The proposals of the Site's packages that the Site took, with the product each became (`rows`), and the
 * proposals Core keeps for the Builder's activation with why each still waits (`proposals`).
 *
 * What `phis-site module products sync` reads to post only what is not taken yet, and what `list` reads to say
 * what became of each. The Site's own key only, the Site named by `x-phis-site-key`, as the Module media routes.
 */
export async function GET(request: Request) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const site = await resolveSiteFromHeaders(request.headers);
  if (!site) return NextResponse.json({ error: "site_not_found" }, { status: 404 });
  const [rows, stored] = await Promise.all([listSiteModuleProducts(getPool(), site.id), listSiteModuleProductProposals(getPool(), site.id)]);
  const mapping: PhisModuleProductMapping = {
    rows,
    proposals: stored.map(({ packageName, key, waitingReason, waitingDetail }) => ({ packageName, key, waitingReason, waitingDetail })),
  };
  return NextResponse.json(mapping, { headers: { "cache-control": "private, no-store" } });
}

/**
 * Handing over what one package proposes, `{ package, proposals }`: the package's whole list replaces the one
 * Core keeps (an empty list drops it), and is taken when a Site Admin activates the package in the Builder, as
 * that admin; the answer is `{ results }`, each `taken` or `waiting` (`activation`). A proposal that is not
 * valid refuses the whole hand-over. The Site's own key only.
 */
export async function POST(request: Request) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const site = await resolveSiteFromHeaders(request.headers);
  if (!site) return NextResponse.json({ error: "site_not_found" }, { status: 404 });

  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const { package: packageName, proposals, ...unknown } = body ?? {};
  if (!isPhisModuleMediaPackageName(packageName) || !Array.isArray(proposals) || Object.keys(unknown).length > 0) {
    return NextResponse.json({ error: "package and proposals are required, and nothing else." }, { status: 400 });
  }
  const read = proposals.map((entry) => readKnownProposal(packageName, entry));
  const issues = read.flatMap((entry) => entry.issues);
  const keys = read.flatMap((entry) => (entry.proposal ? [entry.proposal.key] : []));
  if (issues.length > 0 || new Set(keys).size !== keys.length) {
    return NextResponse.json({ error: issues.join("; ") || "A proposal key is named twice." }, { status: 400 });
  }
  const results = await recordModuleProductProposals(site, {
    packageName,
    proposals: read.map((entry) => entry.proposal!),
  });
  return NextResponse.json({ results });
}
