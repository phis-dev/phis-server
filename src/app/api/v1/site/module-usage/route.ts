import { NextResponse, type NextRequest } from "next/server";

import { isPhisModuleMediaPackageName } from "@phis/contracts/module-media";

import { describePhisSiteModuleUsage, readSiteModulePackageUsageWithDb } from "@/db/site-module-usage";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { getPool } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Where the blocks of a Module package stand on the Site's published pages (`PhisSiteModuleUsage`). Route class `site`. */
export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const packageName = request.nextUrl.searchParams.get("package");
  if (!isPhisModuleMediaPackageName(packageName)) {
    return NextResponse.json({ error: "package must be a package name.", code: "invalid_package" }, { status: 400 });
  }
  return NextResponse.json(describePhisSiteModuleUsage(packageName, await readSiteModulePackageUsageWithDb(getPool(), site.id, packageName)));
}
