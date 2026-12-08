import type { NextRequest } from "next/server";
import { readPhiSiteGroupKind } from "@phis/contracts/site-groups";
import { NextResponse } from "next/server";

import { createLocalSiteGroup, listSiteGroups } from "@/db/site-groups";
import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";

/*
 * Creating a group is Site administration: a group is an authorization unit Pages, Navigation and
 * Assets refer to, so group membership must never confer the authority to create more of them. It sits
 * with Maintainer and Admin -- the Maintainer policy already means both, because the evaluator applies
 * the Core Admin override centrally.
 */
export async function GET(request: NextRequest) {
  const guarded = await requireSiteMaintainerApiContext(request);
  if (guarded.error) return guarded.error;
  return NextResponse.json({
    provider: {
      capability: "@phis/server/groups:v1",
      providerId: "@phis/server/core",
      connectionKey: null,
    },
    groups: await listSiteGroups(guarded.context!.site!.id),
  });
}

export async function POST(request: NextRequest) {
  const guarded = await requireSiteMaintainerApiContext(request);
  if (guarded.error) return guarded.error;
  const body = await request.json().catch(() => null) as { key?: unknown; name?: unknown; kind?: unknown } | null;
  // Every group states its kind (Team 1, Company 2, Project 3), fixed from now on; a Maintainer or the Admin
  // creates any of them here.
  const kind = readPhiSiteGroupKind(body?.kind);
  if (typeof body?.key !== "string" || typeof body?.name !== "string" || kind === null) {
    return NextResponse.json({ error: "invalid_group" }, { status: 400 });
  }
  try {
    const group = await createLocalSiteGroup({
      siteId: guarded.context!.site!.id,
      key: body.key,
      name: body.name,
      kind,
    });
    return NextResponse.json({ group }, { status: 201 });
  } catch (error) {
    return NextResponse.json({
      error: "group_create_failed",
      message: error instanceof Error ? error.message : "Group creation failed.",
    }, { status: 400 });
  }
}
