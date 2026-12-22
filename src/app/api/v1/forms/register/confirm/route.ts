import { NextResponse } from "next/server";

import {
  claimRegistrationIntent,
  consumeRegistrationIntent,
  releaseRegistrationIntentClaim,
  getRegistrationIntentByVerificationToken,
  markRegistrationIntentExpired,
  REGISTRATION_INTENT_STATUS_CONSUMED,
  REGISTRATION_INTENT_STATUS_PENDING,
  REGISTRATION_INTENT_STATUS_VERIFIED,
} from "@/db/registration-intents";
import { readPhisCustomerNumber } from "@/db/customer-numbers.mts";
import { ensureUserAccountWithDb, getUserAccountById, getUserAccountByEmail, updateUserAccountProfileFields } from "@/db/user-accounts";
import { getUserProfileByUserId, upsertUserProfile } from "@/db/user-profiles";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { schedulePhisUserEventDelivery } from "@/lib/addons/user-events";
import { getPool, withTransaction } from "@/lib/db";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { getSiteMailConfig } from "@/lib/form-config";
import { logRuntimeEvent } from "@/lib/log";
import { hashPassword } from "@/lib/password";
import { decryptRegistrationPassword } from "@/lib/registration-secret";
import { requireSiteFromRequest } from "@/lib/site-context";

import { PhiUserEmailSource } from "@phis/contracts/access";
import { hasExpiryPassed } from "@/lib/helpers/expiry";
import { normalizeString } from "@/lib/helpers/request";

type ConfirmPayload = {
  token?: unknown;
};

function buildRecipientName(firstName: string, lastName: string) {
  return [firstName.trim(), lastName.trim()].filter(Boolean).join(" ").trim();
}

export async function POST(request: Request) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) {
    return guardError;
  }

  const site = await requireSiteFromRequest(request);
  if (!site) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  let payload: ConfirmPayload = {};
  try {
    payload = (await request.json()) as ConfirmPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const token = normalizeString(payload.token);
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return NextResponse.json({ error: "Invalid verification token." }, { status: 400 });
  }

  const intent = await getRegistrationIntentByVerificationToken(site.id, token);
  if (!intent) {
    logRuntimeEvent("warn", "registration.confirm_failed", {
      message: "Registration confirm failed.",
      siteKey: site.key,
      meta: {
        reason: "invalid_token",
      },
    });
    return NextResponse.json(
      { ok: false, code: "invalid_token", error: "The verification link is invalid." },
      { status: 404 },
    );
  }

  if (
    intent.status === REGISTRATION_INTENT_STATUS_CONSUMED ||
    intent.status === REGISTRATION_INTENT_STATUS_VERIFIED
  ) {
    logRuntimeEvent("info", "registration.confirmed", {
      message: "Registration already confirmed.",
      siteKey: site.key,
      meta: {
        intentId: intent.id,
        email: intent.email,
        status: "already_confirmed",
      },
    });
    return NextResponse.json({ ok: true, status: "already_confirmed" });
  }

  if (intent.status !== REGISTRATION_INTENT_STATUS_PENDING) {
    logRuntimeEvent("warn", "registration.confirm_failed", {
      message: "Registration confirm failed.",
      siteKey: site.key,
      meta: {
        intentId: intent.id,
        email: intent.email,
        reason: "invalid_state",
        status: intent.status,
      },
    });
    return NextResponse.json(
      { ok: false, code: "invalid_state", error: "This verification link can no longer be used." },
      { status: 409 },
    );
  }

  if (hasExpiryPassed(intent.verificationTokenExpiresAt)) {
    await markRegistrationIntentExpired(intent.id);
    logRuntimeEvent("warn", "registration.confirm_failed", {
      message: "Registration confirm failed.",
      siteKey: site.key,
      meta: {
        intentId: intent.id,
        email: intent.email,
        reason: "expired",
      },
    });
    return NextResponse.json(
      { ok: false, code: "expired", error: "This verification link has expired." },
      { status: 410 },
    );
  }

  if (!await claimRegistrationIntent(intent.id)) {
    // Another confirmation of the same link got here first.
    return NextResponse.json({ ok: true, status: "already_confirmed" });
  }

  try {
    const siteConfig = await getSiteMailConfig(site.id);
    const normalizedEmail = intent.email?.trim() ?? "";
    if (!normalizedEmail) {
      return NextResponse.json(
        { ok: false, code: "invalid_state", error: "This verification link can no longer be used." },
        { status: 409 },
      );
    }

    if (intent.userId) {
      const existingAccount = await getUserAccountById(intent.userId);
      if (!existingAccount || !existingAccount.siteIds.includes(site.id)) {
        return NextResponse.json(
          { ok: false, code: "invalid_state", error: "This verification link can no longer be used." },
          { status: 409 },
        );
      }

      const conflictingAccount = await getUserAccountByEmail(normalizedEmail);
      if (conflictingAccount && conflictingAccount.id !== existingAccount.id) {
        return NextResponse.json(
          { ok: false, code: "invalid_state", error: "This email address is already in use." },
          { status: 409 },
        );
      }

      await updateUserAccountProfileFields(existingAccount.id, {
        email: normalizedEmail,
        emailSource: PhiUserEmailSource.Self,
      });
      await consumeRegistrationIntent(intent.id, existingAccount.id);
      logRuntimeEvent("info", "auth.profile.email.confirmed", {
        message: "Profile email change confirmed.",
        siteKey: site.key,
        userId: existingAccount.id,
        meta: {
          intentId: intent.id,
          email: normalizedEmail,
          status: "confirmed",
          kind: "email_change",
        },
      });

      return NextResponse.json({
        ok: true,
        status: "confirmed",
        email: normalizedEmail,
      });
    }

    if (!intent.passwordCiphertext || !intent.passwordIv || !intent.passwordAuthTag) {
      return NextResponse.json(
        { ok: false, code: "invalid_state", error: "This verification link can no longer be used." },
        { status: 409 },
      );
    }

    const password = decryptRegistrationPassword({
      ciphertext: intent.passwordCiphertext,
      iv: intent.passwordIv,
      authTag: intent.passwordAuthTag,
    });
    const passwordHash = await hashPassword(password);

    let user: Awaited<ReturnType<typeof ensureUserAccountWithDb>>;
    try {
      // Account, profile and the spent intent together: an account left behind by a half confirmation
      // would answer every repeat with "already in use".
      user = await withTransaction(async (client) => {
        const account = await ensureUserAccountWithDb(client, {
          email: normalizedEmail,
          siteId: site.id,
          emailSource: PhiUserEmailSource.Registration,
          passwordHash,
          /*
           * Not `intent.locale`, although that is the language this person registered in.
           *
           * `preferred_locale` is the answer to "which language do you want", and its absence is how the
           * rest of the system knows nobody has answered yet: then the cookie the language switch wrote,
           * and the browser's own preference, decide -- which for this person is the very language they
           * registered in, reached without writing anything down. The intent keeps its locale, because
           * the confirmation mail has to be written in some language and nobody is signed in to ask.
           */
          preferredLocale: null,
          flags: 0,
        });
        await upsertUserProfile({
          userId: account.id,
          firstName: intent.firstName ?? "",
          lastName: intent.lastName ?? "",
          companyName: intent.companyName ?? null,
        }, client);
        await consumeRegistrationIntent(intent.id, account.id, client);
        return account;
      });
    } catch (error) {
      // The address became somebody's -- any of their addresses, not only a primary one -- between the
      // registration and this link. It used to end here as a 500 with the intent left pending.
      if (error instanceof Error && error.message === "ACCOUNT_EXISTS") {
        return NextResponse.json(
          { ok: false, code: "invalid_state", error: "This email address is already in use." },
          { status: 409 },
        );
      }
      throw error;
    }
    schedulePhisUserEventDelivery(user.registered);
    logRuntimeEvent("info", "registration.profile_upserted", {
      message: "Registration profile persisted locally.",
      siteKey: site.key,
      userId: user.id,
      meta: {
        intentId: intent.id,
        email: normalizedEmail,
        persistSource: "user_profiles",
      },
    });
    // Given when the membership was created (`assignPhisCustomerNumber`); null where the Site has no open
    // customer number series.
    const customerNumber = await readPhisCustomerNumber(getPool(), site.id, user.id);
    const profile = await getUserProfileByUserId(user.id);
    const profileRecipientName = profile
      ? buildRecipientName(profile.firstName, profile.lastName)
      : "";
    const recipientName = profileRecipientName || intent.fullName || normalizedEmail;

    logRuntimeEvent("info", "registration.confirmed", {
      message: "Registration confirmed.",
      siteKey: site.key,
      userId: user.id,
      meta: {
        intentId: intent.id,
        email: intent.email,
        customerNumber,
        status: "confirmed",
      },
    });

    try {
      // The account exists by now, so the row names it and the address is resolved when it is sent. The
      // name travels anyway, read from the profile just written.
      const notificationId = await notifyPhiPerson({
        siteId: site.id,
        occasion: "registration_welcome",
        recipient: { userId: user.id, locale: intent.locale },
        params: { recipientName },
      });

      logRuntimeEvent("info", "registration.welcome_queued", {
        message: "Registration welcome email queued.",
        siteKey: site.key,
        userId: user.id,
        meta: { intentId: intent.id, notificationId },
      });
    } catch (error) {
      logRuntimeEvent("error", "mail.failed", {
        message: "Registration welcome email could not be queued.",
        siteKey: site.key,
        userId: user.id,
        meta: { intentId: intent.id },
        error,
      });
    }

    return NextResponse.json({
      ok: true,
      status: "confirmed",
      email: normalizedEmail,
      customerNumber,
      ...(intent.nextPath ? { next: intent.nextPath } : {}),
    });
  } finally {
    // A no-op once the intent is consumed; otherwise the link works again, as it did before the claim.
    await releaseRegistrationIntentClaim(intent.id);
  }
}
