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
  type PhiViewerAccessPolicy,
} from "@phis/contracts/access";
import type { PhiAccessSubject } from "@phis/contracts/access";

/** phi-server's viewer is the shared subject; the name is kept because the call sites use it. */
export type PhiAuthorizationViewer = PhiAccessSubject;

export const PHI_ACCESS_SITE_ADMIN = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PhiBaseRole.Admin,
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
 * (`requireSiteMemberPickerApiContext`), who names members inside that Add-on's own staff routes.
 */
export const PHI_ACCESS_ACCOUNTING_OR_SUPPORT = {
  access: "roles",
  providerId: PHI_CORE_ROLE_PROVIDER_ID,
  allowedRoleFlags: PHI_ACCESS_ACCOUNTING.allowedRoleFlags | PHI_ACCESS_SUPPORT.allowedRoleFlags,
} as const satisfies PhiViewerAccessPolicy;
