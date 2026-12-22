import { NextRequest, NextResponse } from "next/server";

import { readSiteLocaleCodes } from "@/db/sites";
import { getUserProfileByUserId } from "@/db/user-profiles";
import { readPhisCustomerNumber } from "@/db/customer-numbers.mts";
import { getPool } from "@/lib/db";
import { getSiteRequestActorFromRequest } from "@/db/site-request-actor";
import { touchSession } from "@/db/user-sessions";
import { resolveSignedInLocale } from "@/lib/auth";
import { resolveSiteFromHeaders } from "@/lib/site-context";
import { resolvePhiUserArea } from "@/lib/user-area";
import { resolveUserThemeModeName, USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD } from "@/lib/user-flags";

function buildDisplayName(input: {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
}) {
  const fullName = [input.firstName?.trim() ?? "", input.lastName?.trim() ?? ""]
    .filter(Boolean)
    .join(" ")
    .trim();
  return fullName || input.email;
}

export async function GET(request: NextRequest) {
  const site = await resolveSiteFromHeaders(request.headers);
  if (!site) {
    return NextResponse.json({ error: "Missing site context." }, { status: 400 });
  }

  // Session, account and authorization from one statement (`getSiteRequestActorFromRequest`).
  const actor = await getSiteRequestActorFromRequest(request, site.id, {
    allowPasswordChangeRequired: true,
    account: true,
  });
  if (!actor) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }

  const { session, user, siteRole } = actor;
  if (!user || !user.siteIds.includes(site.id)) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }
  if (!siteRole.enabled) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }
  // The locale codes and nothing else: the full runtime config also resolves the theme and the logos.
  // Four independent statements; the answer needs all of them and none needs another.
  const [availableLocales, , profile, customerNumber] = await Promise.all([
    readSiteLocaleCodes(site.id),
    touchSession(session),
    getUserProfileByUserId(user.id),
    readPhisCustomerNumber(getPool(), site.id, user.id),
  ]);

  let name = user.emailNormalized;
  if (profile) {
    name = buildDisplayName({
      email: user.emailNormalized,
      firstName: profile.firstName,
      lastName: profile.lastName,
    });
  }

  const mustChangePassword = (user.flags & USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD) !== 0;
  return NextResponse.json({
    authenticated: true,
    area: resolvePhiUserArea({
      authenticated: true,
      roleClaims: siteRole.roleClaims,
      accountFlags: user.flags,
    }),
    user: {
      id: user.id,
      email: user.emailNormalized,
      name,
      roleClaims: siteRole.roleClaims,
      groupClaims: siteRole.groupClaims,
      /*
       * What the viewer holds on each ladder that counts here, their own grant and their Teams' folded
       * (`PhiViewerLevelClaim`), read with the session. The Admin and Manager rules are the evaluators'.
       */
      levelClaims: siteRole.levelClaims,
      authorizationRevision: siteRole.authorizationRevision,
      /*
       * The language this person is being served, which is their saved choice where they made one and
       * otherwise what this request resolves to. Not the raw column: that also holds the seed
       * registration or an admin screen wrote, and handing that out made the Language panel show English
       * under a page rendered in German -- an answer the person had never given, offered back to them as
       * if they had.
       */
      preferredLocale: resolveSignedInLocale(request, {
        user,
        defaultLocale: site.defaultLocale,
        availableLocales: availableLocales ?? [site.defaultLocale],
      }),
      /*
       * Unlike the locale, this is not resolved here. A Site has a default language and can answer for
       * somebody who never said; nobody but the browser can answer "system", so the absence of a choice
       * travels as `system` and is resolved where `prefers-color-scheme` is known.
       */
      themeMode: resolveUserThemeModeName(user.flags),
      /*
       * The one thing this session may still do. Every other API refuses it (`getSessionFromRequest`),
       * and the Site shows the password change in front of whatever page was asked for.
       */
      mustChangePassword,
      /*
       * The person's own customer number on this Site, as given once (`site_customer_numbers`): the one the
       * registration mail told them and their billing documents print, shown read-only on their profile;
       * null where they were given none. Read only -- nothing is given here.
       */
      customerNumber,
      authentication: {
        authenticatedAt: session.authenticatedAt,
        assuranceLevel: session.assuranceLevel,
        methodKeys: session.authMethodKeys,
      },
      profile: profile
        ? {
            firstName: profile.firstName,
            lastName: profile.lastName,
            displayName: profile.displayName,
            companyName: profile.companyName,
            // The person's own numbers (`PATCH /api/v1/auth/profile/phone`), never anybody else's.
            phone: profile.phone,
            mobile: profile.mobile,
          }
        : null,
      site: {
        id: site.id,
        key: site.key,
      },
    },
  });
}
