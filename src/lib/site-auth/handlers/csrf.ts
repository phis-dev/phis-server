import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { CSRF_COOKIE_NAME, createCsrfToken, setCsrfCookie } from "@/lib/auth";

/**
 * Idempotent: a browser that already holds a token gets that one back and no new cookie. Parallel
 * fetches (two widgets, a StrictMode double mount) would otherwise each replace the cookie, and the
 * header of the first write would no longer match it. Rotation belongs to sign-in, not to this read.
 */
export async function GET(request: NextRequest) {
  const existing = request.cookies.get(CSRF_COOKIE_NAME)?.value?.trim() ?? "";
  if (existing) return NextResponse.json({ token: existing });
  const token = createCsrfToken();
  const response = NextResponse.json({ token });
  setCsrfCookie(response, token);
  return response;
}
