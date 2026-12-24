/**
 * phi-server's names for the access policies it enforces.
 *
 * The vocabulary itself -- the claim shapes, the policy shapes, and the evaluator -- lives in
 * `@phis/contracts/access`, because the site UI decides the same question in its own process and the two
 * have to agree. They did not, before: a claim with negative flags admitted everything here and nothing
 * there. What stays in this file is only the naming: which policy phi-server means by "Site Admin".
 */

export {
  PHI_CORE_ROLE_PROVIDER_ID,
  PhiBaseRole,
  canPhiAccessSubjectReach as canPhiViewerAccess,
  getPhiViewerDuties,
  getPhiViewerLevel,
  getPhiViewerRoleFlags,
  hasPhiBaseRole,
  hasPhiDuty,
  hasPhiLevel,
  hasProviderGroup,
  hasProviderRole,
  isPhiAccessPolicyProviderOwned,
  readPhiViewerAccessPolicy,
  type PhiGroupProviderId,
  type PhiRoleProviderId,
  type PhiLadderKey,
  type PhiViewerAccessPolicy,
  type PhiViewerGroupClaim,
  type PhiViewerLevelClaim,
  type PhiViewerRoleClaim,
} from "@phis/contracts/access";

import {
  PHI_CORE_ROLE_PROVIDER_ID,
  PhiBaseRole,
  PHI_BASE_ROLE_MASK,
  canPhiAccessSubjectReach,
  type PhiLadderKey,
  type PhiViewerAccessPolicy,
} from "@phis/contracts/access";
import type { PhiAccessSubject } from "@phis/contracts/access";
import { PhisLadderLevels, type PhisAddonLevelDescriptions } from "@phis/contracts/levels";

/** phi-server's viewer is the shared subject; the name is kept because the call sites use it. */
export type PhiAuthorizationViewer = PhiAccessSubject;

export const PHI_ACCESS_SITE_ADMIN = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Admin,
} as const satisfies PhiViewerAccessPolicy;

/** Staff: whoever holds any Core role (`isPhiStaffRoleFlags`); customers hold none and are refused. */
export const PHI_ACCESS_STAFF = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PHI_BASE_ROLE_MASK,
} as const satisfies PhiViewerAccessPolicy;

export const PHI_ACCESS_SITE_MAINTENANCE = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer,
} as const satisfies PhiViewerAccessPolicy;

export const PHI_ACCESS_STRUCTURE_AUTHORING = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer | PhiBaseRole.Builder,
} as const satisfies PhiViewerAccessPolicy;

export const PHI_ACCESS_CONTENT_EDITING = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer | PhiBaseRole.Author | PhiBaseRole.Publisher,
} as const satisfies PhiViewerAccessPolicy;

/** Who may send back or withdraw a submitted Page, shell, Navigation or Theme: its writers and releasers. */
export const PHI_ACCESS_SUBMISSION_WITHDRAWAL = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer | PhiBaseRole.Builder | PhiBaseRole.Publisher,
} as const satisfies PhiViewerAccessPolicy;

export const PHI_ACCESS_PUBLISHING = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer | PhiBaseRole.Publisher,
} as const satisfies PhiViewerAccessPolicy;

/**
 * Site Space Media management: create, use, update, and unreferenced delete.
 *
 * Supporter and Accountant deliberately receive no Media management authority, and public or
 * authenticated delivery never grants it either. The Core Admin override is applied by the evaluator
 * and is therefore not repeated in the mask.
 */
export const PHI_ACCESS_SITE_MEDIA = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags:
    PhiBaseRole.Maintainer | PhiBaseRole.Builder | PhiBaseRole.Author | PhiBaseRole.Publisher,
} as const satisfies PhiViewerAccessPolicy;

export const PHI_ACCESS_SUPPORT = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer | PhiBaseRole.Supporter,
} as const satisfies PhiViewerAccessPolicy;

/**
 * The Site access `accounting`: the Accountant, and the Admin through the evaluator. A Maintainer holds it
 * only as an Accountant of their own or of a Team (owner, 2026-12-08, F6): the Area `accounting` admits the
 * same roles (`PHI_CMS_AREAS`).
 */
export const PHI_ACCESS_ACCOUNTING = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Accountant,
} as const satisfies PhiViewerAccessPolicy;

/**
 * The Site's billing documents and settlements (`billing:v1`, `payments:v1` `listSettlements`): the Site
 * roles Admin (through the evaluator) and Accountant -- since 0.12 the same roles as the Site access
 * `accounting`, kept under its own name because billing never followed that access (owner, 2026-11-27).
 */
export const PHI_ACCESS_BILLING = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Accountant,
} as const satisfies PhiViewerAccessPolicy;

/**
 * The ladders Core keeps for its own functions (AUTHORIZATION.md, "Levels and duties"): keyed under Core's
 * provider with a qualifier, and counting on every Site, since Core's provider is always effective (section 7).
 * They carry no duties, and offer the levels `PHI_CORE_LADDER_LEVELS` names. Read by the Site's list of counting ladders (`listPhiCountingLadders`) and by the
 * operator's `phis grant`, so both know the same ones.
 */
export const PHI_CORE_ACCOUNTING_LADDER = `${PHI_CORE_ROLE_PROVIDER_ID}:accounting` as const satisfies PhiLadderKey;

export const PHI_CORE_LADDERS: readonly PhiLadderKey[] = [PHI_CORE_ACCOUNTING_LADDER];

/**
 * What a grant surface calls each of Core's ladders: an English source text, answered in the reader's
 * language where a grants read is asked with `?locale=` (an Add-on's ladder is called by its package name,
 * which is not translated). Owner, 2026-12-09.
 */
export const PHI_CORE_LADDER_LABELS: Readonly<Record<(typeof PHI_CORE_LADDERS)[number], string>> = {
  [PHI_CORE_ACCOUNTING_LADDER]: "Accounting",
};

/**
 * The Area role each of Core's ladders needs (owner, 2026-12-09): a level on it is granted only to somebody
 * who holds that role -- their own or a Team's -- and a Team entry only to a Team that carries it, since a level
 * opens no Area and would give anybody else nothing. Any one of the flags is enough. Every Core ladder states
 * its role here; an Add-on's ladder needs none.
 */
export const PHI_CORE_LADDER_ROLES: Readonly<Record<(typeof PHI_CORE_LADDERS)[number], number>> = {
  [PHI_CORE_ACCOUNTING_LADDER]: PhiBaseRole.Accountant,
};

/**
 * The levels each of Core's ladders offers (`PhisLadderLevels` flags, Member always among them), declared here as
 * an Add-on declares its ladder's in its manifest's `levels` (owner, 2026-12-09): a level it does not offer is not
 * granted, and a grant of one counts as the highest offered level below it. `core:accounting` offers Member and
 * Manager -- reading, and defining the Site's accounting (`PHI_ACCESS_ACCOUNTING_SETTINGS`).
 */
export const PHI_CORE_LADDER_LEVELS: Readonly<Record<(typeof PHI_CORE_LADDERS)[number], number>> = {
  [PHI_CORE_ACCOUNTING_LADDER]: PhisLadderLevels.Member | PhisLadderLevels.Manager,
};

/**
 * What each level of Core's ladders lets a person do, one English sentence per offered level -- source texts like
 * `PHI_CORE_LADDER_LABELS`, answered in the reader's language where a grants read is asked with `?locale=`. Exactly
 * the levels `PHI_CORE_LADDER_LEVELS` offers, as an Add-on's `levelDescriptions` hold exactly its `levels`.
 */
export const PHI_CORE_LADDER_LEVEL_DESCRIPTIONS: Readonly<Record<(typeof PHI_CORE_LADDERS)[number], PhisAddonLevelDescriptions>> = {
  [PHI_CORE_ACCOUNTING_LADDER]: {
    member: "Can read the Site's accounting settings: tax rates, billing settings and number series.",
    manager: "Can change the Site's accounting settings: tax rates, rate sources, tax registrations, billing settings and number series.",
  },
};

/** The role flags a ladder needs of whoever is granted a level on it (`PHI_CORE_LADDER_ROLES`); 0: none. */
export function readPhiLadderRequiredRoleFlags(ladder: string): number {
  return (PHI_CORE_LADDER_ROLES as Readonly<Record<string, number>>)[ladder] ?? 0;
}

/**
 * Whether somebody with these effective Core role flags (own claim OR Teams') holds the role a ladder needs:
 * always for a ladder that needs none, and for the Admin, who holds every role through the evaluator.
 */
export function holdsPhiLadderRequiredRole(ladder: string, effectiveRoleFlags: number): boolean {
  const required = readPhiLadderRequiredRoleFlags(ladder);
  return required === 0 || (effectiveRoleFlags & (required | PhiBaseRole.Admin)) !== 0;
}

/** Whether a ladder is one of Core's own rather than an Add-on's. */
export function isPhiCoreLadder(ladder: string) {
  return ladder.startsWith(`${PHI_CORE_ROLE_PROVIDER_ID}:`);
}

/**
 * What defines the Site's accounting -- the tax rates and their changes, the rate sources, the tax
 * registrations, the billing settings with the dunning, and the number series (Accounting > Settings): a
 * Manager on Core's ladder `@phis/server/core:accounting`, and the Admin through the evaluator (owner,
 * 2026-12-09). Asked on top of `PHI_ACCESS_BILLING`, which enters the Accounting routes at all: a level never
 * opens an Area (`canPhiManageAccounting`). Replaces the Admin-only rule of 2026-12-08.
 */
export const PHI_ACCESS_ACCOUNTING_SETTINGS = {
  access: "levels",
  ladder: PHI_CORE_ACCOUNTING_LADDER,
  minLevel: 15, // Manager
} as const satisfies PhiViewerAccessPolicy;

/**
 * Whether a person may change what defines the Site's accounting: they work in Accounting (`PHI_ACCESS_BILLING`,
 * Accountant or Admin) and stand at Manager on `@phis/server/core:accounting` (the Admin on every ladder).
 */
export function canPhiManageAccounting(subject: PhiAccessSubject) {
  return canPhiAccessSubjectReach(subject, PHI_ACCESS_BILLING) &&
    canPhiAccessSubjectReach(subject, PHI_ACCESS_ACCOUNTING_SETTINGS);
}

/**
 * The Site's product directory (`/api/site/products`): what a shop sells from, administered by the
 * Maintainer and the Accountant as before 0.12. Not the Site access `accounting`, which no longer admits a
 * Maintainer; the directory is operations as much as money.
 */
export const PHI_ACCESS_PRODUCT_DIRECTORY = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Maintainer | PhiBaseRole.Accountant,
} as const satisfies PhiViewerAccessPolicy;

/**
 * Staff who act on a member's behalf: whoever holds `support` or `accounting` above (Maintainer,
 * Supporter, Accountant, and Admin through the evaluator). Not a Site access of its own: no Add-on names
 * it, and the Site member picker (`GET /api/site/members`) and the customer file are what it guards. The
 * member picker also admits a person holding at least Editor on a ladder that counts on the Site
 * (the rule stands in that route), who names members inside that Add-on's own staff routes.
 */
export const PHI_ACCESS_ACCOUNTING_OR_SUPPORT = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PHI_ACCESS_ACCOUNTING.allowedRoleFlags | PHI_ACCESS_SUPPORT.allowedRoleFlags,
} as const satisfies PhiViewerAccessPolicy;
