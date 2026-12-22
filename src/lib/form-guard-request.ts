import "server-only";

import { NextResponse } from "next/server";

import { logFormAbuse } from "@/lib/form-abuse-log";
import { getFormGuardSecret, getFormTimingWindow } from "@/lib/form-config";
import { verifyFormGuard } from "@/lib/form-guard";
import { normalizeString } from "@/lib/helpers/request";

/**
 * Holds a public form submission against its guard: the honeypot field, the issue time and the token.
 * Answers what to send back for a refused one, or null for one that passes.
 */
export async function checkPhisFormGuard(
  request: Request,
  site: { id: number; key: string },
  form: Parameters<typeof logFormAbuse>[1],
  payload: { website?: unknown; issuedAt?: unknown; formToken?: unknown },
) {
  const guardResult = verifyFormGuard({
    form,
    siteKey: site.key,
    secret: await getFormGuardSecret(site.id),
    honeypotValue: normalizeString(payload.website),
    issuedAt: normalizeString(payload.issuedAt),
    formToken: normalizeString(payload.formToken),
    ...getFormTimingWindow(),
  });

  if (guardResult.ok) {
    return null;
  }

  logFormAbuse(request, form, guardResult.reason, {
    ageMs: guardResult.ageMs ?? null,
    field: guardResult.reason === "honeypot" ? "website" : null,
    siteKey: site.key,
  });

  // Expiry is the one refusal a person causes: the form stood open too long. Answering it with the
  // silent success a bot gets lost their message; the code lets the browser renew the token.
  if (guardResult.reason === "expired") {
    return NextResponse.json(
      { error: "The form expired. Please reload the page and try again.", code: "form_expired" },
      { status: 409 },
    );
  }

  return NextResponse.json({ ok: true });
}
