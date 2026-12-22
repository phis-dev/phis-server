import { NextResponse, type NextRequest } from "next/server";

import { requirePhisAuthRequest } from "@/lib/site-auth/auth-request";
import { buildPublicAuthManifest } from "@/lib/site-auth/manifest";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) return error;
  return NextResponse.json(await buildPublicAuthManifest(site.id));
}
