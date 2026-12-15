import { NextResponse } from "next/server";

import { readPhisInstanceReadiness } from "@/lib/instance-heartbeat";

export const dynamic = "force-dynamic";

/**
 * Whether this instance should receive traffic, for a load balancer's health check: `200` or `503` with
 * `{ ready, instanceId, release }`.
 *
 * No token and no Site: a load balancer holds neither, and the answer says nothing a probe should not
 * know. Ready is the instance's own state (`readPhisInstanceReadiness`) -- its secret store and Add-on
 * desired state readable, its heartbeat getting through, and no `phis instance drain` since it started,
 * which turns it to `503` within two seconds. No query fans out: the one read is of its own row, at most every two seconds.
 */
export async function GET() {
  const readiness = await readPhisInstanceReadiness();
  return NextResponse.json(readiness, {
    status: readiness.ready ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
