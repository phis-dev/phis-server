import { NextResponse } from "next/server";

import { createRegistrationIntent } from "@/db/registration-intents";
import { ensureUserAccount, getUserAccountByEmail } from "@/db/user-accounts";
import { getSiteAuthLimits, getSiteAuthPolicy } from "@/db/site-auth";
import { getUserProfileByUserId, upsertUserProfile } from "@/db/user-profiles";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { buildVerificationUrlForLocale } from "@/lib/email";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { normalizeLocale } from "@/lib/locale";
import { logRuntimeEvent } from "@/lib/log";
import { resolveSiteFromHeaders } from "@/lib/site-context";
import { getSiteMailConfig } from "@/lib/form-config";
import { checkPhisFormGuard } from "@/lib/form-guard-request";
import { verifyPasswordHash } from "@/lib/password";
import { checkFormSubmissionLimit } from "@/lib/form-submission-limit";
import { checkAuthAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { isSitePasswordMethodEnabled, PASSWORD_METHOD_DISABLED_RESPONSE } from "@/lib/site-auth/password-method";
import { isUserAccountEnabled } from "@/lib/user-flags";

import { PhiUserEmailSource } from "@phis/contracts/access";
import { hasPhiControlCharacters } from "@/lib/helpers/control-characters";
import { normalizeString } from "@/lib/helpers/request";
import { isPhiEmailAddress } from "@/lib/helpers/normalize";
import { normalizeAuthNextPath, phiPasswordTooShortResponse } from "@/lib/site-auth/contracts";

type RegistrationPayload = {
  firstName?: unknown;
  lastName?: unknown;
  company?: unknown;
  email?: unknown;
  password?: unknown;
  confirmPassword?: unknown;
  termsAccepted?: unknown;
  locale?: unknown;
  website?: unknown;
  issuedAt?: unknown;
  formToken?: unknown;
  next?: unknown;
};

function countLetters(value: string) {
  return value.match(/\p{L}/gu)?.length ?? 0;
}

/** What every registration that is not an immediate link answers: look in your inbox. */
function REGISTRATION_ACCEPTED() {
  return NextResponse.json({ ok: true, status: "pending_verification" });
}

/**
 * Tells the owner of an address that somebody tried to register it. Held to a few a minute, so the
 * form cannot be turned into a way of filling somebody's inbox; the form answers the same either way.
 */
async function notifyExistingAccountOwner(
  site: NonNullable<Awaited<ReturnType<typeof resolveSiteFromHeaders>>>,
  email: string,
  locale: string,
) {
  if (await checkAuthAttemptLimit([`register-notice:${site.id}:${email}`], 3) !== null) {
    return;
  }
  try {
    // Addressed rather than resolved on purpose: looking the account up here to get its id would make this
    // notice depend on the account existing in a way the form's own answer deliberately does not.
    await notifyPhiPerson({
      siteId: site.id,
      occasion: "registration_account_exists",
      recipient: { address: email, locale },
    });
  } catch (error) {
    logRuntimeEvent("error", "registration.account_exists_notice_failed", {
      message: "Account-exists notice could not be sent.",
      siteKey: site.key,
      error,
    });
  }
}

export async function POST(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  let payload: RegistrationPayload = {};
  try {
    payload = (await request.json()) as RegistrationPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const firstName = normalizeString(payload.firstName);
  const lastName = normalizeString(payload.lastName);
  const company = normalizeString(payload.company);
  const email = normalizeString(payload.email);
  const password = normalizeString(payload.password);
  const confirmPassword = normalizeString(payload.confirmPassword);
  const locale = normalizeLocale(normalizeString(payload.locale) || site.defaultLocale);
  const termsAccepted = payload.termsAccepted === true;

  const refused = await checkPhisFormGuard(request, site, "@phis/ui/modules/auth/forms/registration", payload);
  if (refused) {
    return refused;
  }

  if (!firstName || !lastName || !email || !password || !confirmPassword) {
    return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
  }

  if (!isPhiEmailAddress(email)) {
    return NextResponse.json({ error: "Invalid email address." }, { status: 400 });
  }

  if ([firstName, lastName, company].some((value) => hasPhiControlCharacters(value))) {
    return NextResponse.json({ error: "A name holds no control characters." }, { status: 400 });
  }

  if (countLetters(firstName) < 3) {
    return NextResponse.json(
      { error: "First name must contain at least 3 letters." },
      { status: 400 },
    );
  }

  if (countLetters(lastName) < 3) {
    return NextResponse.json(
      { error: "Last name must contain at least 3 letters." },
      { status: 400 },
    );
  }

  const { passwordMinLength } = await getSiteAuthLimits(site.id);
  if (password.length < passwordMinLength) {
    return NextResponse.json(phiPasswordTooShortResponse(passwordMinLength), { status: 400 });
  }

  if (password !== confirmPassword) {
    return NextResponse.json({ error: "Passwords do not match." }, { status: 400 });
  }

  if (!termsAccepted) {
    return NextResponse.json({ error: "Terms must be accepted." }, { status: 400 });
  }

  const authPolicy = await getSiteAuthPolicy(site.id);
  if (authPolicy?.registrationMode !== "automatic") {
    return NextResponse.json(
      { error: "Registration is not available.", code: "registration_disabled" },
      { status: 403 },
    );
  }
  // The account would get a password nobody can sign in with.
  if (!await isSitePasswordMethodEnabled(site.id)) {
    return NextResponse.json(PASSWORD_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  // Counted before the address is looked up, so the limit answers the same whether it has an account.
  const submissionRetryAfter = await checkFormSubmissionLimit(request, "register", site.id, email);
  if (submissionRetryAfter !== null) {
    return tooManyAttemptsResponse(submissionRetryAfter);
  }
  const existingUser = await getUserAccountByEmail(email);

  /*
   * One answer for every address. It used to say which addresses have an account -- ok, 409 or 401 --
   * so the form was a lookup anyone could run. An address with an account now gets the answer a new
   * registration gets, and its owner a mail saying somebody tried; only the one case that proves the
   * account is theirs, its password, answers differently.
   */
  if (existingUser) {
    const mayLink =
      !existingUser.siteIds.includes(site.id) &&
      authPolicy.existingAccountLinking !== "disabled" &&
      Boolean(existingUser.passwordHash);
    // Linking verifies a password, so it is a place to guess at one: measured like the login, and a
    // guess past the limit is simply not believed.
    const withinLimit = mayLink &&
      await checkAuthAttemptLimit([`login:${site.id}:${email}`]) === null;
    const linked = withinLimit &&
      isUserAccountEnabled(existingUser.flags) &&
      await verifyPasswordHash(existingUser.passwordHash!, password);
    if (!linked) {
      await notifyExistingAccountOwner(site, existingUser.emailNormalized, locale);
      return REGISTRATION_ACCEPTED();
    }

    const user = await ensureUserAccount({
      email: existingUser.emailNormalized,
      siteId: site.id,
      emailSource: PhiUserEmailSource.Registration,
      passwordHash: null,
      // Left unanswered here too, for the reason the confirm route states: `locale` is the language this
      // form was read in, and that reaches this person through the cookie without being stored as a
      // choice they never made.
      preferredLocale: null,
      flags: 0,
      reuseExisting: true,
    });

    const existingProfile = await getUserProfileByUserId(user.id);
    if (!existingProfile) {
      await upsertUserProfile({
        userId: user.id,
        firstName,
        lastName,
        companyName: company || null,
      });
      logRuntimeEvent("info", "registration.profile_upserted", {
        message: "Registration profile persisted locally.",
        siteKey: site.key,
        userId: user.id,
        meta: {
          email: existingUser.emailNormalized,
          persistSource: "user_profiles",
        },
      });
    }

    return NextResponse.json({
      ok: true,
      status: "confirmed",
      linkedExistingAccount: true,
      email: existingUser.emailNormalized,
    });
  }

  let intent;
  try {
    intent = await createRegistrationIntent({
    siteId: site.id,
    email,
    firstName,
    lastName,
    companyName: company || null,
    password,
    locale,
    // Like the login: a `next` that is not a Site-relative path is dropped, not refused.
    nextPath: normalizeAuthNextPath(payload.next, "") || null,
    });
  } catch (error) {
    // Registered between the lookup above and this write: the same answer as everywhere else.
    if (error instanceof Error && error.message === "ACCOUNT_EXISTS") {
      await notifyExistingAccountOwner(site, email, locale);
      return REGISTRATION_ACCEPTED();
    }
    throw error;
  }

  logRuntimeEvent("info", "registration.intent.created", {
    message: "Registration intent created.",
    siteKey: site.key,
    meta: {
      intentId: intent.id,
      email: intent.email,
      firstName: intent.firstName,
      lastName: intent.lastName,
      locale: intent.locale,
      company: company || null,
    },
  });

  const siteMailConfig = await getSiteMailConfig(site.id);
  const verificationUrl = buildVerificationUrlForLocale(
    siteMailConfig.publicBaseUrl,
    intent.verificationToken,
    intent.locale,
  );

  // No account exists yet, so the address and the name travel with the row; the name is what was typed
  // into this form, which is the only place it is known.
  const notificationId = await notifyPhiPerson({
    siteId: site.id,
    occasion: "registration_verify",
    recipient: { address: intent.email, locale: intent.locale },
    params: { verificationUrl, recipientName: intent.fullName || intent.email },
  });

  logRuntimeEvent("info", "registration.verification_queued", {
    message: "Registration verification email queued.",
    siteKey: site.key,
    meta: { intentId: intent.id, notificationId },
  });

  return REGISTRATION_ACCEPTED();
}
