import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { PHIS_MEMBER_TOKEN_HEADER } from "@phis/contracts/http";

import { getSiteRequestActorFromRequest } from "@/db/site-request-actor";
import { touchSession } from "@/db/user-sessions";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { resolvePhiMemberTokenRequest } from "@/lib/member-token/request";
import { notePhiLogVia } from "@/lib/log-via";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import {
  canPhiManageAccounting,
  canPhiViewerAccess,
  PHI_ACCESS_ACCOUNTING_SETTINGS,
  PHI_ACCESS_PRODUCT_DIRECTORY,
  PHI_ACCESS_BILLING,
  PHI_ACCESS_ACCOUNTING_OR_SUPPORT,
  PHI_ACCESS_CONTENT_EDITING,
  PHI_ACCESS_SITE_MAINTENANCE,
  PHI_ACCESS_PUBLISHING,
  PHI_ACCESS_SITE_ADMIN,
  PHI_ACCESS_SITE_MEDIA,
  PHI_ACCESS_STRUCTURE_AUTHORING,
  PHI_ACCESS_SUBMISSION_WITHDRAWAL,
  PHI_ACCESS_STAFF,
  PHI_ACCESS_SUPPORT,
  PHI_CORE_ROLE_PROVIDER_ID,
  type PhiViewerAccessPolicy,
} from "@/lib/authorization";
import { resolveSiteFromHeaders } from "@/lib/site-context";

export type SiteAdminApiContext = {
  site: Awaited<ReturnType<typeof resolveSiteFromHeaders>>;
  session:
    | NonNullable<Awaited<ReturnType<typeof getSiteRequestActorFromRequest>>>["session"]
    | null;
  siteRole:
    | NonNullable<Awaited<ReturnType<typeof getSiteRequestActorFromRequest>>>["siteRole"]
    | null;
  /** The member token the request acts through, or null for a session. */
  token: { id: string; scopeFlags: number } | null;
};

/** A context the guard let through: the Site, the session and the authorization are all present. */
export type SiteAdminApiGuardedContext = SiteAdminApiContext & {
  site: NonNullable<SiteAdminApiContext["site"]>;
  session: NonNullable<SiteAdminApiContext["session"]>;
  siteRole: NonNullable<SiteAdminApiContext["siteRole"]>;
};

/**
 * What a `require*` guard answers: a context or an error, never neither and never both.
 *
 * The two used to be independently nullable, and every route re-checked after `if (error) return error`
 * that the context, its Site and its session were there -- forty routes, a hundred lines, all of them
 * dead. Stated as a union, `if (error) return error` leaves a context the types vouch for.
 */
export type SiteAdminApiGuard =
  | { context: SiteAdminApiGuardedContext; error: null }
  | { context: null; error: NextResponse };

export type SiteRoleApiResolution = {
  /** The signed-in, enabled actor -- present also when the policy refused them. */
  context: SiteAdminApiContext | null;
  error: NextResponse | null;
  /** The error is the policy's refusal of an actor that is otherwise signed in and enabled. */
  refusedByPolicy: boolean;
};

/**
 * The guard chain once, with the policy's answer beside the actor rather than instead of it.
 *
 * A Media route that is refused Media authority goes on to ask whether the actor may act on this one
 * Space or Asset. Asking that through a second guard ran the whole chain -- session, membership, roles,
 * groups, snapshot -- a second time in the same request. Here the actor stays available after the
 * refusal, so the follow-up question is asked of what was already read.
 */
export async function resolveSiteRoleApiContext(
  request: NextRequest,
  options: {
    policy: PhiViewerAccessPolicy;
    missingRoleMessage: string;
  },
): Promise<SiteRoleApiResolution> {
  const refuse = (error: NextResponse) => ({ context: null, error, refusedByPolicy: false });
  const { site, error: siteError } = await requirePhisSiteRequest(request);
  if (siteError) {
    return refuse(siteError);
  }

  // A request with a member token acts through it alone: its cookie, if any, is not read.
  const withToken = request.headers.get(PHIS_MEMBER_TOKEN_HEADER) !== null;
  const tokenRequest = withToken ? await resolvePhiMemberTokenRequest(request, site) : null;
  if (tokenRequest?.response) {
    return refuse(tokenRequest.response);
  }
  // Session and authorization from one statement (`getSiteRequestActorFromRequest`).
  const actor = tokenRequest ? tokenRequest.actor : await getSiteRequestActorFromRequest(request, site.id);
  if (!actor) {
    return refuse(NextResponse.json({ error: "Authentication required." }, { status: 401 }));
  }

  const { session, siteRole } = actor;
  if (!siteRole.enabled) {
    return refuse(NextResponse.json({ error: "Site access disabled." }, { status: 403 }));
  }

  // A token's use is written by its own resolution; there is no session row to touch.
  if (!tokenRequest) {
    notePhiLogVia("session");
    await touchSession(session);
  }
  const context = {
    site,
    session,
    siteRole,
    token: tokenRequest ? { id: tokenRequest.actor.token.id, scopeFlags: tokenRequest.actor.token.scopeFlags } : null,
  };

  if (!canPhiViewerAccess({
    authenticated: true,
    roleClaims: siteRole.roleClaims,
    groupClaims: siteRole.groupClaims,
    levelClaims: siteRole.levelClaims,
  }, options.policy)) {
    return {
      context,
      error: NextResponse.json({ error: options.missingRoleMessage }, { status: 403 }),
      refusedByPolicy: true,
    };
  }

  return { context, error: null, refusedByPolicy: false };
}

async function requireSiteRoleApiContext(
  request: NextRequest,
  options: {
    policy: PhiViewerAccessPolicy;
    missingRoleMessage: string;
  },
): Promise<SiteAdminApiGuard> {
  const { context, error } = await resolveSiteRoleApiContext(request, options);
  // A refused actor is not handed out: the caller of a plain guard reads a context as a pass.
  if (error) {
    return { context: null, error };
  }
  // The resolution above returns a context only with its Site, session and authorization read.
  return { context: context as SiteAdminApiGuardedContext, error: null };
}

export async function requireSiteAdminOnlyApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_SITE_ADMIN,
    missingRoleMessage: "Site admin role required.",
  });
}

export async function requireSiteMaintainerApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_SITE_MAINTENANCE,
    missingRoleMessage: "Site maintainer or admin role required.",
  });
}

export async function requireSiteAuthorApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_CONTENT_EDITING,
    missingRoleMessage: "Site author, publisher, maintainer, or admin role required.",
  });
}

export async function requireSiteBuilderApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_STRUCTURE_AUTHORING,
    missingRoleMessage: "Site builder, maintainer, or admin role required.",
  });
}

/**
 * Guards every Site Media management surface: Asset listing and detail, Folder trees, uploads, and
 * Asset mutations. Delivery is deliberately not guarded here — it runs on the Asset's own lifecycle
 * and delivery policy, so a public page keeps rendering without a session.
 */
export const PHI_SITE_MEDIA_API_POLICY = {
  policy: PHI_ACCESS_SITE_MEDIA,
  missingRoleMessage: "Site builder, author, publisher, maintainer, or admin role required.",
} as const;

export async function requireSiteMediaApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, PHI_SITE_MEDIA_API_POLICY);
}

/** Any signed-in Staff account of the Site (any Core role); customers are refused. */
export async function requireSiteStaffApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_STAFF,
    missingRoleMessage: "Site staff required.",
  });
}

export async function requireSiteSupportApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_SUPPORT,
    missingRoleMessage: "Site supporter, maintainer, or admin role required.",
  });
}

/** The product directory the operator administers, whichever shop sells from it (`PHI_ACCESS_PRODUCT_DIRECTORY`). */
export async function requireSiteProductDirectoryApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_PRODUCT_DIRECTORY,
    missingRoleMessage: "Site accountant, maintainer, or admin role required.",
  });
}

/**
 * The Site's billing documents and number series (`billing:v1`): the Site roles Admin and Accountant only,
 * never a Maintainer through the Site access `accounting` (owner, 2026-11-27).
 */
export async function requireSiteBillingApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_BILLING,
    missingRoleMessage: "Site accountant or admin role required.",
  });
}

/**
 * What defines the Site's accounting -- tax rates, changes, sources and registrations, the billing settings
 * with the dunning, the number series (Accounting > Settings): a Manager on Core's ladder
 * `@phis/server/core:accounting` who also works in Accounting (Accountant), and the Admin (owner, 2026-12-09).
 * The level is the policy; the Accountant role is asked beside it, since a level never opens an Area
 * (`canPhiManageAccounting`). Refused as a ladder requirement is: `403 { error: "Not permitted." }`.
 */
export async function requireSiteAccountingSettingsApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  const guarded = await requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_ACCOUNTING_SETTINGS,
    missingRoleMessage: "Not permitted.",
  });
  if (guarded.error) return guarded;
  const { siteRole } = guarded.context;
  if (!canPhiManageAccounting({
    authenticated: true,
    roleClaims: siteRole.roleClaims,
    groupClaims: siteRole.groupClaims,
    levelClaims: siteRole.levelClaims,
  })) {
    return { context: null, error: NextResponse.json({ error: "Not permitted." }, { status: 403 }) };
  }
  return guarded;
}

/**
 * Staff who act on a member's behalf: whoever holds the Site access `accounting` or `support` (Admin,
 * Maintainer, Accountant, Supporter) -- the two accesses `entitlements:v1` `subjectForUser` asks, so the
 * people a picker offers are offered to exactly those who may then name them in a grant.
 */
export async function requireSiteAccountingOrSupportApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_ACCOUNTING_OR_SUPPORT,
    missingRoleMessage: "Site accountant, supporter, maintainer, or admin role required.",
  });
}

export async function requireSitePublisherApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_PUBLISHING,
    missingRoleMessage: "Site publisher, maintainer, or admin role required.",
  });
}

/** A Builder, who submitted it or could, or a Publisher, who sends it back. */
export async function requireSiteSubmissionWithdrawalApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: PHI_ACCESS_SUBMISSION_WITHDRAWAL,
    missingRoleMessage: "Site builder, publisher, maintainer, or admin role required.",
  });
}

export async function requireSiteReviewApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: {
      access: "roles",
      providerId: PHI_CORE_ROLE_PROVIDER_ID,
      allowedRoleFlags:
        PhiBaseRole.Maintainer |
        PhiBaseRole.Builder |
        PhiBaseRole.Author |
        PhiBaseRole.Publisher,
    },
    missingRoleMessage: "Site builder, author, publisher, maintainer, or admin role required.",
  });
}

export async function requireSiteCmsPreviewApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteReviewApiContext(request);
}

/**
 * Every enabled Site user, with no Core role required.
 *
 * Group administration is authorized by membership rather than by a Site role, so the role gate has to
 * pass before the group level can be looked at. The session, Site, and enablement checks still run.
 */
export async function requireSiteAuthenticatedApiContext(request: NextRequest): Promise<SiteAdminApiGuard> {
  return requireSiteRoleApiContext(request, {
    policy: { access: "authenticated" },
    missingRoleMessage: "Authentication required.",
  });
}
