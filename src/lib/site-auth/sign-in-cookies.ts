import "server-only";

import type { NextResponse } from "next/server";

import {
  clearAreaCookie,
  createCsrfToken,
  setAreaCookie,
  setCsrfCookie,
  setDeviceCookie,
  setLocaleCookie,
  setSessionCookie,
  setThemeModeCookie,
} from "@/lib/auth";
import type { PhiResolvedUserArea } from "@/lib/constants/cms-areas";
import { resolveUserThemeModeName } from "@/lib/user-flags";

/** The cookies every successful primary sign-in answers with, whatever method carried it. */
export function setSignInCookies(
  response: NextResponse,
  input: {
    session: { id: string; secret: string; expiresAt: Date; deviceId: string };
    /** False while the session waits for its second factor: it lands in no Area yet. */
    complete: boolean;
    area: PhiResolvedUserArea;
    locale: string;
    accountFlags: number | undefined;
  },
) {
  const { session } = input;
  setSessionCookie(response, session.id, session.secret, session.expiresAt);
  setDeviceCookie(response, session.deviceId);
  setCsrfCookie(response, createCsrfToken());
  if (input.complete) {
    setAreaCookie(response, input.area, session.expiresAt);
  } else {
    clearAreaCookie(response);
  }
  setLocaleCookie(response, input.locale, session.expiresAt);
  // Signing in on a browser this account has not used before is exactly when the mirror earns its
  // keep, and withdrawing the choice has to clear a cookie that browser may already carry.
  setThemeModeCookie(response, resolveUserThemeModeName(input.accountFlags), session.expiresAt);
}
