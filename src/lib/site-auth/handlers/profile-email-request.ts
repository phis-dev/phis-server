import { NextRequest, NextResponse } from "next/server";

import { createRegistrationIntent } from "@/db/registration-intents";
import { getSiteRuntimeConfig } from "@/db/sites";
import { getUserAccountByEmail } from "@/db/user-accounts";
import { getUserProfileByUserId } from "@/db/user-profiles";
import { resolveSignedInLocale } from "@/lib/auth";
import { buildVerificationUrlForLocale } from "@/lib/email";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { getSiteMailConfig } from "@/lib/form-config";
import { logRuntimeEvent } from "@/lib/log";
import { verifyPasswordHash } from "@/lib/password";
import { checkAuthAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { requireAuthenticatedSiteUser } from "@/lib/site-auth/authenticated-site-user";
import { normalizeString } from "@/lib/helpers/request";
import { isPhiEmailAddress } from "@/lib/helpers/normalize";

type ProfileEmailRequestPayload = {
  email?: unknown;
  currentPassword?: unknown;
};

function buildRecipientName(firstName: string, lastName: string) {
  return [firstName.trim(), lastName.trim()].filter(Boolean).join(" ").trim();
}

export async function POST(request: NextRequest) {
  const guarded = await requireAuthenticatedSiteUser(request);
  if (!guarded.ok) return guarded.response;
  const { site, user } = guarded;

  let payload: ProfileEmailRequestPayload = {};
  try {
    payload = (await request.json()) as ProfileEmailRequestPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const email = normalizeString(payload.email).toLowerCase();
  const currentPassword = normalizeString(payload.currentPassword);
  if (!email || !isPhiEmailAddress(email)) {
    return NextResponse.json({ error: "Invalid email address." }, { status: 400 });
  }

  if (!currentPassword) {
    return NextResponse.json({ error: "Missing current password." }, { status: 400 });
  }

  if (!user.passwordHash) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const retryAfter = await checkAuthAttemptLimit([`profile-password:${user.id}`]);
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }

  const validPassword = await verifyPasswordHash(user.passwordHash, currentPassword);
  if (!validPassword) {
    return NextResponse.json({ error: "Invalid credentials." }, { status: 401 });
  }

  if (email === user.emailNormalized) {
    return NextResponse.json({
      status: "unchanged",
      email,
    });
  }

  const conflictingAccount = await getUserAccountByEmail(email);
  if (conflictingAccount && conflictingAccount.id !== user.id) {
    return NextResponse.json(
      { error: "This email address is already in use." },
      { status: 409 },
    );
  }

  const runtimeConfig = await getSiteRuntimeConfig(site.id);
  let intent: Awaited<ReturnType<typeof createRegistrationIntent>>;
  try {
    intent = await createRegistrationIntent({
      siteId: site.id,
      userId: user.id,
      email,
      /*
       * The language this request was made in, which for somebody who has saved one is that, and
       * otherwise the language their browser is reading. It used to be `preferred_locale` or the Site
       * default, and now that the column is empty until somebody answers, that would have sent a German
       * reader a confirmation mail in English while they sat on the German page that asked for it.
       */
      locale: resolveSignedInLocale(request, {
        user,
        defaultLocale: runtimeConfig?.defaultLocale ?? site.defaultLocale,
        availableLocales: runtimeConfig?.availableLocales.map((option) => option.code)
          ?? [site.defaultLocale],
      }),
    });
  } catch (error) {
    // Taken between the check above and this write, by an account that is not this one.
    if (error instanceof Error && error.message === "ACCOUNT_EXISTS") {
      return NextResponse.json({ error: "This email address is already in use." }, { status: 409 });
    }
    throw error;
  }

  const siteMailConfig = await getSiteMailConfig(site.id);
  const verificationUrl = buildVerificationUrlForLocale(
    siteMailConfig.publicBaseUrl,
    intent.verificationToken,
    intent.locale,
  );

  const profile = await getUserProfileByUserId(user.id);
  const recipientName =
    (profile ? buildRecipientName(profile.firstName, profile.lastName) : "") || user.emailNormalized;

  /*
   * Addressed, not resolved -- and this is the one place where that matters most. The mail goes to the
   * address being claimed, which the account does not have yet; naming the account here would send the
   * confirmation to the address the person is trying to leave.
   */
  const notificationId = await notifyPhiPerson({
    siteId: site.id,
    occasion: "registration_verify",
    recipient: { address: intent.email, locale: intent.locale },
    params: { verificationUrl, recipientName },
  });

  logRuntimeEvent("info", "auth.profile.email.change_requested", {
    message: "Profile email verification queued.",
    siteKey: site.key,
    userId: user.id,
    meta: { intentId: intent.id, notificationId },
  });

  return NextResponse.json({
    status: "verification_sent",
    email: intent.email,
  });
}
