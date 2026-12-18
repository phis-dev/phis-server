import type { NextRequest } from "next/server";

import { GET as handleCsrf } from "@/lib/site-auth/handlers/csrf";
import { guardApiV1 } from "@/lib/api-v1-guard";

export const dynamic = "force-dynamic";

/**
 * The CSRF token for the browser asking: its own `phis_csrf` cookie's value when it sends one, and no
 * new cookie then; otherwise a fresh token, also set as that cookie. Answers `{ token }`.
 */
export async function GET(request: NextRequest) {
  return (await guardApiV1(request, { token: "site" })) ?? handleCsrf(request);
}
