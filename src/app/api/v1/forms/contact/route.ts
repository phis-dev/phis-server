import { NextResponse } from "next/server";

import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { getSiteMailConfig } from "@/lib/form-config";
import { checkPhisFormGuard } from "@/lib/form-guard-request";
import { normalizeString } from "@/lib/helpers/request";
import { checkFormSubmissionLimit } from "@/lib/form-submission-limit";
import { tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { isPhiEmailAddress } from "@/lib/helpers/normalize";

type ContactPayload = {
  name?: unknown;
  email?: unknown;
  subject?: unknown;
  message?: unknown;
  website?: unknown;
  issuedAt?: unknown;
  formToken?: unknown;
};

function sanitizeHeaderValue(value: string) {
  return value.replace(/[\r\n]/g, " ").trim().slice(0, 300);
}

export async function POST(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  let payload: ContactPayload = {};
  try {
    payload = (await request.json()) as ContactPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const name = normalizeString(payload.name);
  const email = normalizeString(payload.email);
  const subject = normalizeString(payload.subject);
  const message = normalizeString(payload.message);

  const refused = await checkPhisFormGuard(request, site, "@phis/ui/modules/public/forms/contact", payload);
  if (refused) {
    return refused;
  }

  if (!name || !email || !subject || !message) {
    return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
  }

  if (!isPhiEmailAddress(email)) {
    return NextResponse.json({ error: "Invalid email address." }, { status: 400 });
  }

  const retryAfter = await checkFormSubmissionLimit(request, "contact", site.id, email);
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }

  const siteMailConfig = await getSiteMailConfig(site.id);
  const safeName = sanitizeHeaderValue(name);
  const safeEmail = sanitizeHeaderValue(email);
  const safeSubject = sanitizeHeaderValue(subject);

  /*
   * Through the outbox like everything else, as a verbatim message: a visitor's own sentence is not
   * Core's to translate or reframe, and the recipient is the Site's own mailbox rather than a person whose
   * address has to be resolved. What it gains is the retry -- a submission lost to one refused SMTP
   * connection used to be gone, and the visitor had already been told it arrived.
   */
  const notificationId = await notifyPhiPerson({
    siteId: site.id,
    occasion: "verbatim",
    recipient: { address: siteMailConfig.contactRecipient, locale: site.defaultLocale },
    params: {
      from: `${sanitizeHeaderValue(siteMailConfig.mailFromName)} <${siteMailConfig.mailFrom}>`,
      replyTo: `${safeName} <${safeEmail}>`,
      subject: safeSubject,
      text: `Name: ${safeName}\nEmail: ${safeEmail}\n\n${message}`,
    },
  });

  return NextResponse.json({ ok: true, notificationId });
}
