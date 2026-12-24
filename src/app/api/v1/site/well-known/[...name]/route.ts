import { NextResponse, type NextRequest } from "next/server";

import { readPhisSiteWellKnownFileWithDb } from "@/db/site-well-known.mts";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { getPool } from "@/lib/db";

export const dynamic = "force-dynamic";

/** The bytes of the Site's `/.well-known/<name>`, or `404 { error: "not_found" }`. Route class `site`. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ name: string[] }> }) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const file = await readPhisSiteWellKnownFileWithDb(getPool(), site.id, (await params).name.join("/"));
  if (!file) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return new NextResponse(new Uint8Array(file.content), {
    headers: {
      "content-type": file.contentType,
      "content-length": String(file.content.byteLength),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-store",
    },
  });
}
