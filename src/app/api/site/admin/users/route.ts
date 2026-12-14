import { randomBytes } from "node:crypto";

import { NextRequest, NextResponse } from "next/server";

import {
  ensureUserAccount,
  getUserAccountByEmail,
  getUserAccountById,
} from "@/db/user-accounts";
import { PhisAccountDeletionRefused, removePhisPerson } from "@/lib/account-deletion";
import {
  readPhiLadderStandingRows,
  readPhiTeamCoreRoleRows,
} from "@/db/ladder-grants.mts";
import { saveSiteUser } from "@/db/user-admin-save";
import { listAdminUsersForSite, setAdminUserEnabled } from "@/db/user-admin";
import { getUserProfileByUserId, upsertUserProfile } from "@/db/user-profiles";
import { getUserSiteMembership, upsertUserSiteMembership } from "@/db/user-site-memberships";
import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { listPhiCountingLadders, projectPhiUserStanding } from "@/lib/addons/ladders";
import { getPool } from "@/lib/db";
import { readPhiGrantLocale, translatePhiLadderLabels } from "@/lib/grants-api";
import { requireSiteAdminOnlyApiContext, requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";
import { PHI_BASE_ROLE_OPTIONS } from "@/lib/constants/phi-base-role-metadata";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { sendPhiPasswordSetupMail } from "@/lib/notifications/password-setup";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { hashPassword } from "@/lib/password";
import { hasPhiFlag } from "@/lib/helpers/flags";
import { listUserSessionsForSite, revokeUserSessionsForSite } from "@/db/user-sessions";
import { resolveUserAccountFlagTags } from "@/lib/user-flags";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";
import {
  normalizeNullableString,
  normalizeString,
  parsePhiPagination,
  parsePositiveIntWithFallback,
  parseStrictPositiveInt,
  readRequestBody,
} from "@/lib/helpers/request";

import { PhiBaseRole, PhiUserEmailSource, isPhiAdminExclusiveViolation, isPhiLadderKey } from "@phis/contracts/access";
import { PHI_LADDER_DUTY_MASK } from "@phis/contracts/levels";
import { readPhiGroupMembershipLevel } from "@phis/contracts/site-groups";

export const dynamic = "force-dynamic";

type QueryValue = string | null;

/**
 * An account is global: one address, one password, one profile, whichever Sites it belongs to. A Site
 * Admin governs all of it only while it belongs to their Site alone -- the Admin role grants no
 * cross-Site authority (AUTHORIZATION.md §3). Once other Sites share it, this Site keeps what is its
 * own, the membership with its roles and enabled state, and the person keeps the rest.
 */
function isAccountOwnedBySite(account: { siteIds: readonly number[] }, siteId: number) {
  return account.siteIds.length === 1 && account.siteIds[0] === siteId;
}

const ACCOUNT_SHARED_RESPONSE = {
  code: "account_shared",
  error:
    "This account also belongs to other sites; only its roles and enabled state can be changed here.",
} as const;

/** A Site Admin holds no other Core role: Admin passes every role check already, so the combination is refused, never trimmed. */
const ADMIN_EXCLUSIVE_RESPONSE = {
  code: "admin_exclusive",
  error: "An Admin holds every role already; Admin cannot be combined with another Core role.",
} as const;

function normalize(value: QueryValue) {
  return value?.trim() ?? "";
}

function normalizeBoolean(value: unknown) {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  }

  return false;
}

function parseEnabledFilter(value: QueryValue) {
  const normalized = normalize(value).toLowerCase();
  if (normalized === "enabled" || normalized === "disabled" || normalized === "all") {
    return normalized;
  }

  return "all";
}

function parseAccountType(value: QueryValue) {
  const normalized = normalize(value).toLowerCase();
  if (normalized === "staff" || normalized === "customer") {
    return normalized;
  }

  return "all";
}

function buildRoleTags(coreRoleFlags: number) {
  return PHI_BASE_ROLE_OPTIONS.filter((option) => hasPhiFlag(coreRoleFlags, option.flag)).map(
    (option) => option.value,
  );
}

function buildUserSiteFlagTags(siteFlags: number) {
  const tags: string[] = [];

  if ((siteFlags & USER_SITE_FLAG_DISABLED) === USER_SITE_FLAG_DISABLED) {
    tags.push("disabled");
  }

  return tags;
}

function buildBaseRoleFlagsFromSelection(value: unknown) {
  const values = Array.isArray(value)
    ? value.map((entry) => normalizeString(entry).toLowerCase()).filter(Boolean)
    : typeof value === "string"
      ? value
          .split(",")
          .map((entry) => normalizeString(entry).toLowerCase())
          .filter(Boolean)
      : [];

  let flags = 0;
  for (const option of PHI_BASE_ROLE_OPTIONS) {
    if (values.includes(option.value)) {
      flags |= option.flag;
    }
  }

  return flags;
}

/**
 * The Staff bit across a save of `roles` (K12): it is set by naming `staff` in `roles` or by `staff: true`,
 * and cleared only by `staff: false`. A `roles` list that leaves it out keeps what is stored -- an edit form
 * that does not show the bit must not take it away.
 */
function applyStaffRule(requested: number, current: number, body: Record<string, unknown>) {
  if (body.staff === false) return requested & ~PhiBaseRole.Staff;
  if (body.staff === true) return requested | PhiBaseRole.Staff;
  return requested | (current & PhiBaseRole.Staff);
}

/**
 * Everything one person holds on the Site with its origins (`PhiUserStanding`): their own Core roles and
 * their Teams', and their standing on each ladder that counts here. Three reads, for one person.
 */
async function readUserStanding(siteId: number, userId: number, personalCoreRoleFlags: number, enabled: boolean) {
  const pool = getPool();
  const [teamCoreRoleRows, ladderRows, availableProviderIds] = await Promise.all([
    readPhiTeamCoreRoleRows(pool, siteId, userId),
    readPhiLadderStandingRows(pool, siteId, userId),
    readAvailablePhisProviderIds(siteId),
  ]);
  return projectPhiUserStanding({
    userId,
    enabled,
    personalCoreRoleFlags,
    teamCoreRoleRows,
    ladderRows,
    ladders: listPhiCountingLadders(availableProviderIds),
  });
}

/**
 * The Site's users, one page, each with their own Core roles (`coreRoleFlags`, `roleTags`, what a save edits)
 * and their effective ones, Teams' included (`effectiveCoreRoleFlags`, `effectiveRoleTags`), and `levels`: per
 * ladder that counts here, in the Site's ladder order, `{ ladder, label, level }` with the effective level
 * (their own grant and every Team, each counted as the highest level the ladder offers not above it; none for
 * somebody who is not Staff or lacks a Core ladder's Area role -- the Admin's standing on every ladder is not
 * listed) and the ladder's label as `GET /api/site/grants` names it (`?locale=` translates Core's). Filterable by
 * account type (on the effective roles), enabled state and `ladder` (with `minLevel` and/or `duties`: who
 * stands on that ladder at that effective level, their own grant or a Team's, and every enabled Admin). `?userId=` answers the one
 * user, with `standing` (`PhiUserStanding`: Core roles and ladders with their origins). `?historyUserId=` answers that user's login history on the Site (every session, revoked and expired ones too). The list and the history are open to a Site Maintainer as well, to read; `?userId=` is the Site Admin's.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  /*
   * The Site Maintainer reads the user list and a user's login history (owner, 2026-11-26): they look after
   * the Site and its people without changing who they are, and the list -- which carries no addresses -- is
   * how they reach the history. A user's record (`?userId=`) is what the edit Form loads, and it stays the
   * Site Admin's with every writing method of this route. Supporters are given neither.
   */
  const historyUserParam = searchParams.get("historyUserId");
  const userParam = searchParams.get("userId");
  const { context, error } = userParam !== null && historyUserParam === null
    ? await requireSiteAdminOnlyApiContext(request)
    : await requireSiteMaintainerApiContext(request);
  if (error) {
    return error;
  }

  const session = context.session;

  const site = context.site;

  // Ids are read strictly: "12abc" names nobody, and must not become user 12.
  const historyUserId = historyUserParam === null ? null : parseStrictPositiveInt(historyUserParam);
  if (historyUserParam !== null && !historyUserId) {
    return NextResponse.json({ error: "Invalid historyUserId." }, { status: 400 });
  }
  if (historyUserId) {
    const target = await getUserAccountById(historyUserId);
    if (!target || !target.siteIds.includes(site.id)) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }

    const sessions = await listUserSessionsForSite(historyUserId, site.id, parsePositiveIntWithFallback(searchParams.get("limit"), 25));
    return NextResponse.json({
      userId: historyUserId,
      sessions,
    });
  }

  const userId = userParam === null ? null : parseStrictPositiveInt(userParam);
  if (userParam !== null && !userId) {
    return NextResponse.json({ error: "Invalid userId." }, { status: 400 });
  }
  if (userId) {
    const [target, profile, membership] = await Promise.all([
      getUserAccountById(userId),
      getUserProfileByUserId(userId),
      getUserSiteMembership(userId, site.id),
    ]);
    if (!target || !target.siteIds.includes(site.id) || !membership) {
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }
    const standing = await readUserStanding(site.id, target.id, membership.coreRoleFlags, membership.enabled);
    return NextResponse.json({
      user: {
        id: target.id,
        email: target.emailNormalized,
        firstName: profile?.firstName ?? "",
        lastName: profile?.lastName ?? "",
        displayName: profile?.displayName ?? "",
        companyName: profile?.companyName ?? "",
        enabled: membership.enabled,
        coreRoleFlags: membership.coreRoleFlags,
        roleTags: buildRoleTags(membership.coreRoleFlags),
        effectiveCoreRoleFlags: standing.coreRoles.flags,
        effectiveRoleTags: buildRoleTags(standing.coreRoles.flags),
        standing,
        self: target.id === session.userId,
      },
    });
  }

  /*
   * A ladder filter: who stands on it at `minLevel` or above, or holds one of `duties` (a mask), from their own
   * grant or a Team's -- what an Add-on's grant page and its pickers ask. A malformed value is the caller's
   * mistake; a ladder that does not count on this Site matches only the Admins.
   */
  const ladderParam = searchParams.get("ladder");
  let ladder: { ladder: string; minLevel?: number; duties?: number } | undefined;
  if (ladderParam !== null) {
    const minLevelParam = searchParams.get("minLevel");
    const dutiesParam = searchParams.get("duties");
    const minLevel = minLevelParam === null ? undefined : readPhiGroupMembershipLevel(Number(minLevelParam));
    const duties = dutiesParam === null ? undefined : Number(dutiesParam);
    if (!isPhiLadderKey(ladderParam.trim())) {
      return NextResponse.json({ error: "Invalid ladder." }, { status: 400 });
    }
    if (minLevel === null || (minLevel !== undefined && String(minLevel) !== minLevelParam)) {
      return NextResponse.json({ error: "Invalid minLevel." }, { status: 400 });
    }
    if (duties !== undefined && (!Number.isInteger(duties) || duties <= 0 || (duties & ~PHI_LADDER_DUTY_MASK) !== 0)) {
      return NextResponse.json({ error: "Invalid duties." }, { status: 400 });
    }
    ladder = { ladder: ladderParam.trim(), minLevel, duties };
  } else if (searchParams.get("addonId") !== null || searchParams.get("addonRole") !== null) {
    return NextResponse.json({ error: "addonId and addonRole are gone; filter by ladder, minLevel and duties." }, { status: 400 });
  }

  const asked = readPhiGrantLocale(request);
  if (asked.error) return asked.error;
  const ladders = listPhiCountingLadders(await readAvailablePhisProviderIds(site.id));
  const result = await listAdminUsersForSite(site.id, {
    ladders,
    ladder,
    search: normalize(searchParams.get("search")) || normalize(searchParams.get("q")),
    accountType: parseAccountType(searchParams.get("accountType")),
    enabled: parseEnabledFilter(searchParams.get("enabled")),
    sortKey: normalize(searchParams.get("sortKey")),
    sortOrder: normalize(searchParams.get("sortOrder")).toLowerCase() as "ascend" | "descend" | "",
    ...parsePhiPagination(searchParams, 20),
  });

  // Only the ladders the page shows a level on are named, so a page without any asks no translation.
  const shown = new Set(result.rows.flatMap((row) => row.levels.map((entry) => entry.ladder)));
  const labels = await translatePhiLadderLabels([...ladders.values()].filter((entry) => shown.has(entry.ladder)), asked.locale);
  const rows = result.rows.map((row) => {
    return {
      id: row.id,
      name: row.displayName,
      email: row.emailNormalized,
      accountType: row.accountType,
      enabled: row.enabled,
      userFlagTags: resolveUserAccountFlagTags(row.flags),
      siteFlagTags: buildUserSiteFlagTags(row.siteFlags),
      roleTags: buildRoleTags(row.coreRoleFlags),
      coreRoleFlags: row.coreRoleFlags,
      effectiveRoleTags: buildRoleTags(row.effectiveCoreRoleFlags),
      effectiveCoreRoleFlags: row.effectiveCoreRoleFlags,
      levels: row.levels.map((entry) => ({ ladder: entry.ladder, label: labels.get(entry.ladder) ?? entry.ladder, level: entry.level })),
      lastLoginAt: row.lastLoginAt,
      createdAt: row.createdAt,
      companyName: row.companyName,
      firstName: row.firstName,
      lastName: row.lastName,
      self: row.id === session.userId,
    };
  });

  return NextResponse.json({
    rows,
    total: result.total,
    siteTotal: result.siteTotal,
    page: result.page,
    pageSize: result.pageSize,
  });
}

export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) {
    return error;
  }

  const site = context.site;

  const body = await readRequestBody(request);
  const email = normalizeString(body.email).toLowerCase();
  const firstName = normalizeString(body.firstName);
  const lastName = normalizeString(body.lastName);
  const companyName = normalizeNullableString(body.companyName);
  const displayName = normalizeNullableString(body.displayName);
  const roleFlags = buildBaseRoleFlagsFromSelection(body.roles);

  if (!email || !firstName || !lastName) {
    return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
  }

  if (isPhiAdminExclusiveViolation(roleFlags)) {
    return NextResponse.json(ADMIN_EXCLUSIVE_RESPONSE, { status: 400 });
  }

  const existingUser = await getUserAccountByEmail(email);
  if (existingUser && existingUser.siteIds.includes(site.id)) {
    return NextResponse.json({ error: "Account already exists." }, { status: 409 });
  }

  if (existingUser) {
    /*
     * The address already has an account, on other Sites. This Site gains a member and nothing else:
     * the password, the account flags and the profile stay as the person left them, since overwriting
     * them here would reach every Site they use. No reset mail either -- they can sign in already.
     * A profile is written only where none exists, which takes nothing from anybody.
     */
    await upsertUserSiteMembership({
      userId: existingUser.id,
      siteId: site.id,
      coreRoleFlags: roleFlags,
    });
    if (!await getUserProfileByUserId(existingUser.id)) {
      await upsertUserProfile({ userId: existingUser.id, firstName, lastName, displayName, companyName });
    }

    return NextResponse.json({
      userId: existingUser.id,
      email: existingUser.emailNormalized,
      coreRoleFlags: roleFlags,
      roleTags: buildRoleTags(roleFlags),
      changePassword: false,
      linkedExistingAccount: true,
    });
  }

  const passwordHash = await hashPassword(randomBytes(32).toString("hex"));
  let account: Awaited<ReturnType<typeof ensureUserAccount>>;
  try {
    account = await ensureUserAccount({
      email,
      siteId: site.id,
      emailSource: PhiUserEmailSource.Admin,
      passwordHash,
      // Nobody has asked this person which language they want, so the column stays empty and their
      // browser answers for them. Writing the Site default here said they had chosen it.
      preferredLocale: null,
      flags: PhiUserAccountFlag.MustChangePassword,
      reuseExisting: false,
    });
  } catch (ensureError) {
    // Somebody registered the address between the lookup above and this write.
    if (ensureError instanceof Error && ensureError.message === "ACCOUNT_EXISTS") {
      return NextResponse.json({ error: "Account already exists." }, { status: 409 });
    }
    throw ensureError;
  }

  await upsertUserProfile({
    userId: account.id,
    firstName,
    lastName,
    displayName,
    companyName,
  });

  await upsertUserSiteMembership({
    userId: account.id,
    siteId: site.id,
    coreRoleFlags: roleFlags,
  });

  try {
    const messageId = await sendPhiPasswordSetupMail({
      site,
      userId: account.id,
      locale: site.defaultLocale,
    });

    logRuntimeEvent("info", "mail.sent", {
      siteKey: site.key,
      area: "admin-users",
      userId: account.id,
      targetType: "user",
      targetId: account.id,
      message: "Password reset mail sent.",
      meta: {
        email,
        messageId,
        template: "password-reset",
      },
    });
    } catch (mailError) {
      logRuntimeEvent("error", "mail.failed", {
        siteKey: site.key,
        area: "admin-users",
        userId: account.id,
        targetType: "user",
        targetId: account.id,
        message: "Password reset mail failed.",
        error: normalizeLogThrowable(mailError),
        meta: {
          email,
          template: "password-reset",
      },
    });
  }

  return NextResponse.json({
    userId: account.id,
    email,
    coreRoleFlags: roleFlags,
    roleTags: buildRoleTags(roleFlags),
    changePassword: true,
  });
}

/**
 * Saves one user: name, address, own Core roles (Staff kept unless `staff: false`, `applyStaffRule`) and
 * enabled state, in one transaction (AUTHORIZATION.md section 5). Levels and duties are not saved here; they
 * are granted through `/api/site/grants`. The answer carries `standing` as `GET ?userId=` does. Admin together with any
 * other Core role is refused: `400 admin_exclusive`, nothing saved.
 */
export async function PUT(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) {
    return error;
  }

  const session = context.session;

  const site = context.site;

  const body = await readRequestBody(request);
  const userId = parseStrictPositiveInt(body.userId);
  if (!userId) {
    return NextResponse.json({ error: "Missing userId." }, { status: 400 });
  }

  const target = await getUserAccountById(userId);
  if (!target || !target.siteIds.includes(site.id)) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  const currentMembership = await getUserSiteMembership(target.id, site.id);
  const isSelf = target.id === session.userId;

  const requestedEmail = normalizeString(body.email).toLowerCase();
  const requestedFirstName = normalizeString(body.firstName);
  const requestedLastName = normalizeString(body.lastName);
  const requestedCompanyName = normalizeNullableString(body.companyName);
  // Absent leaves the stored name alone, like a profile write that does not know about it.
  const requestedDisplayName = Object.hasOwn(body, "displayName") ? normalizeNullableString(body.displayName) : undefined;
  // A save that does not mention roles leaves them as they are; read as an empty selection, it took
  // every role away from whoever was edited.
  const requestedRoleFlags = body.roles === undefined && typeof body.staff !== "boolean"
    ? (currentMembership?.coreRoleFlags ?? 0)
    : applyStaffRule(
      body.roles === undefined ? (currentMembership?.coreRoleFlags ?? 0) : buildBaseRoleFlagsFromSelection(body.roles),
      currentMembership?.coreRoleFlags ?? 0,
      body,
    );
  const changePassword = normalizeBoolean(body.changePassword);
  const requestedEnabled = typeof body.enabled === "boolean" ? body.enabled : null;
  const effectiveRoleFlags = isSelf ? (currentMembership?.coreRoleFlags ?? 0) : requestedRoleFlags;

  if (!requestedEmail || !requestedFirstName || !requestedLastName) {
    return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
  }

  if (body.addonRoles !== undefined) {
    return NextResponse.json({ error: "addonRoles is gone; levels and duties are granted through /api/site/grants." }, { status: 400 });
  }

  if (!isSelf && (body.roles !== undefined || typeof body.staff === "boolean") && isPhiAdminExclusiveViolation(requestedRoleFlags)) {
    return NextResponse.json(ADMIN_EXCLUSIVE_RESPONSE, { status: 400 });
  }

  if (isSelf && (body.roles !== undefined || typeof body.staff === "boolean") && requestedRoleFlags !== (currentMembership?.coreRoleFlags ?? 0)) {
    return NextResponse.json({ error: "Role changes are not allowed for your own account." }, { status: 403 });
  }

  if (isSelf && requestedEnabled !== null && requestedEnabled !== currentMembership?.enabled) {
    return NextResponse.json({ error: "Enabled state changes are not allowed for your own account." }, { status: 403 });
  }

  const existingUser = await getUserAccountByEmail(requestedEmail);
  if (existingUser && existingUser.id !== target.id) {
    return NextResponse.json({ error: "Email already exists." }, { status: 409 });
  }

  const ownsAccount = isAccountOwnedBySite(target, site.id);
  if (!ownsAccount) {
    // The edit form sends the whole record, so a role change arrives with the address and name as they
    // are; only a value that actually differs reaches into the account the other Sites share.
    const profile = await getUserProfileByUserId(target.id);
    const touchesAccount =
      changePassword ||
      requestedEmail !== target.emailNormalized ||
      requestedFirstName !== (profile?.firstName ?? "") ||
      requestedLastName !== (profile?.lastName ?? "") ||
      requestedCompanyName !== (profile?.companyName ?? null) ||
      (requestedDisplayName !== undefined && requestedDisplayName !== (profile?.displayName ?? null));
    if (touchesAccount) {
      return NextResponse.json(ACCOUNT_SHARED_RESPONSE, { status: 409 });
    }
  }

  try {
    await saveSiteUser({
      siteId: site.id,
      userId: target.id,
      actorUserId: session.userId,
      account: ownsAccount
        ? {
            newEmail: requestedEmail !== target.emailNormalized ? requestedEmail : null,
            firstName: requestedFirstName,
            lastName: requestedLastName,
            displayName: requestedDisplayName,
            companyName: requestedCompanyName,
          }
        : null,
      coreRoleFlags: isSelf ? null : requestedRoleFlags,
      enabled: requestedEnabled !== null && requestedEnabled !== currentMembership?.enabled ? requestedEnabled : null,
      passwordReset: changePassword
        ? { newPasswordHash: target.passwordHash ? null : await hashPassword(randomBytes(32).toString("hex")) }
        : null,
    });
  } catch (saveError) {
    // Somebody took the address between the check above and this write; nothing of the save is stored.
    if (saveError instanceof Error && saveError.message === "EMAIL_TAKEN") {
      return NextResponse.json({ error: "Email already exists." }, { status: 409 });
    }
    throw saveError;
  }
  if (changePassword) {
    try {
      const messageId = await sendPhiPasswordSetupMail({
        site,
        userId: target.id,
        locale: target.preferredLocale ?? site.defaultLocale,
      });

      logRuntimeEvent("info", "mail.sent", {
        siteKey: site.key,
        area: "admin-users",
        userId: target.id,
        targetType: "user",
        targetId: target.id,
        message: "Password reset mail sent.",
        meta: {
          email: requestedEmail,
          messageId,
          template: "password-reset",
        },
      });
    } catch (mailError) {
      logRuntimeEvent("error", "mail.failed", {
        siteKey: site.key,
        area: "admin-users",
        userId: target.id,
        targetType: "user",
        targetId: target.id,
        message: "Password reset mail failed.",
        error: normalizeLogThrowable(mailError),
        meta: {
          email: requestedEmail,
          template: "password-reset",
        },
      });
    }
  }

  const savedEnabled = requestedEnabled ?? currentMembership?.enabled ?? true;
  const standing = await readUserStanding(site.id, target.id, effectiveRoleFlags, savedEnabled);
  return NextResponse.json({
    userId: target.id,
    email: requestedEmail,
    self: isSelf,
    roleTags: buildRoleTags(effectiveRoleFlags),
    coreRoleFlags: effectiveRoleFlags,
    firstName: requestedFirstName,
    lastName: requestedLastName,
    companyName: requestedCompanyName,
    enabled: savedEnabled,
    // As `GET ?userId=` answers it, read after the commit.
    effectiveCoreRoleFlags: standing.coreRoles.flags,
    effectiveRoleTags: buildRoleTags(standing.coreRoles.flags),
    standing,
  });
}

/**
 * One switch on one membership: `enabled` (the Site Admin's), or `staff` -- making an existing account Staff
 * is the Maintainer's as well as the Admin's (owner, 2026-12-08), taking Staff away is the Admin's. Never on
 * one's own account.
 */
export async function PATCH(request: NextRequest) {
  const body = await readRequestBody(request);
  if (typeof body.staff === "boolean" && body.enabled === undefined) {
    return patchStaff(request, body);
  }
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) {
    return error;
  }

  const session = context.session;

  const site = context.site;

  const { searchParams } = new URL(request.url);
  const userIdInput = normalize(searchParams.get("userId")) || normalize(String(body.userId ?? ""));
  const enabledInput = searchParams.get("enabled");
  const enabledValue =
    typeof body.enabled === "boolean"
      ? body.enabled
      : enabledInput === null
        ? null
        : ["1", "true", "yes", "on"].includes(enabledInput.trim().toLowerCase());

  const userId = parseStrictPositiveInt(userIdInput);
  if (!userId) {
    return NextResponse.json({ error: "Missing userId." }, { status: 400 });
  }

  if (typeof enabledValue !== "boolean") {
    return NextResponse.json({ error: "Missing enabled state." }, { status: 400 });
  }

  if (userId === session.userId) {
    return NextResponse.json({ error: "Enabled state changes are not allowed for your own account." }, { status: 403 });
  }

  const updated = await setAdminUserEnabled(userId, site.id, enabledValue);
  if (!updated) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  if (!enabledValue) {
    await revokeUserSessionsForSite(userId, site.id);
  }

  return NextResponse.json({
    userId: updated.id,
    enabled: enabledValue,
    siteFlagTags: buildUserSiteFlagTags(updated.siteFlags),
  });
}

async function patchStaff(request: NextRequest, body: Record<string, unknown>) {
  const { context, error } = body.staff === true
    ? await requireSiteMaintainerApiContext(request)
    : await requireSiteAdminOnlyApiContext(request);
  if (error) {
    return error;
  }
  const userId = parseStrictPositiveInt(body.userId);
  if (!userId) {
    return NextResponse.json({ error: "Missing userId." }, { status: 400 });
  }
  if (userId === context.session.userId) {
    return NextResponse.json({ error: "Role changes are not allowed for your own account." }, { status: 403 });
  }
  const membership = await getUserSiteMembership(userId, context.site.id);
  if (!membership) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }
  const coreRoleFlags = body.staff === true
    ? membership.coreRoleFlags | PhiBaseRole.Staff
    : membership.coreRoleFlags & ~PhiBaseRole.Staff;
  if (isPhiAdminExclusiveViolation(coreRoleFlags)) {
    return NextResponse.json(ADMIN_EXCLUSIVE_RESPONSE, { status: 400 });
  }
  await upsertUserSiteMembership({ userId, siteId: context.site.id, coreRoleFlags });
  return NextResponse.json({ userId, coreRoleFlags, roleTags: buildRoleTags(coreRoleFlags) });
}

export async function DELETE(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) {
    return error;
  }

  const session = context.session;

  const site = context.site;

  const { searchParams } = new URL(request.url);
  const userIdInput = normalize(searchParams.get("userId"));
  const userId = parseStrictPositiveInt(userIdInput);
  if (!userId) {
    return NextResponse.json({ error: "Missing userId." }, { status: 400 });
  }

  if (userId === session.userId) {
    return NextResponse.json({ error: "You cannot delete your own account here." }, { status: 403 });
  }

  const target = await getUserAccountById(userId);
  if (!target || !target.siteIds.includes(site.id)) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  /*
   * One procedure for both (`removePhisPerson`): an account this Site owns alone is deleted, a shared one
   * loses this Site, and either way the Site keeps nothing of the person but what a retention requires.
   * Refused with 409 while a subscription still runs or an invoice is still open; nothing changes then.
   */
  let removed: Awaited<ReturnType<typeof removePhisPerson>>;
  try {
    removed = await removePhisPerson({ userId: target.id, siteId: site.id });
  } catch (removalError) {
    if (removalError instanceof PhisAccountDeletionRefused) {
      return NextResponse.json({ code: removalError.code, error: removalError.message }, { status: 409 });
    }
    throw removalError;
  }
  if (!removed) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  return NextResponse.json({
    userId: target.id,
    siteId: site.id,
    deleted: true,
    hardDeleted: removed.accountDeleted,
    remainingSiteIds: removed.remainingSiteIds,
  });
}
