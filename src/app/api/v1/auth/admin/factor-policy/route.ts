import { NextRequest, NextResponse } from "next/server";

import { saveSiteAuthFactorSection } from "@/db/site-auth";
import { buildAuthAdminSectionSettings, requireAuthAdminSectionWrite } from "@/lib/site-auth/admin-sections";
import {
  isPhiAuthFactorRequirement,
  PHI_AUTH_FACTOR_AUDIENCE,
  readPhiFactorDemand,
  type PhiAuthFactorPolicy,
  type PhiAuthFactorRequirement,
} from "@/lib/site-auth/contracts";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

const FIELDS = [
  "staffRequirement",
  "staffGraceUntil",
  "customersRequirement",
  "customersGraceUntil",
  "emailCode",
  "recoveryCodes",
] as const;

/** Staff first, as the rules are stored; any role flag other than 0 reads as staff. */
const AUDIENCES = [
  { key: "staff", flags: PHI_AUTH_FACTOR_AUDIENCE.staff, coreRoleFlags: 1 },
  { key: "customers", flags: PHI_AUTH_FACTOR_AUDIENCE.customers, coreRoleFlags: 0 },
] as const;

type AudienceRule = { requirement: PhiAuthFactorRequirement | null; graceUntil: string | null };

function readAudienceRule(body: Record<string, unknown>, key: "staff" | "customers"): AudienceRule | string {
  const requirement = body[`${key}Requirement`];
  const graceUntil = body[`${key}GraceUntil`];
  if (requirement !== null && !isPhiAuthFactorRequirement(requirement)) {
    return `${key}Requirement must be null, "second-factor" or "strong-second-factor".`;
  }
  if (graceUntil !== null && (typeof graceUntil !== "string" || !Number.isFinite(new Date(graceUntil).getTime()))) {
    return `${key}GraceUntil must be an instant or null.`;
  }
  if (requirement === null && graceUntil !== null) {
    return `${key}GraceUntil needs a requirement.`;
  }
  return { requirement, graceUntil };
}

/**
 * The rules as stored. Saving never weakens what is in force without saying so: a level 3 rule with a date
 * ahead keeps level 2 until that date where a rule was in force, and a level 2 saved over a rule in force
 * takes no date, which would suspend it until then. `interim` is nobody's input.
 */
function buildFactorPolicy(current: PhiAuthFactorPolicy, wanted: readonly AudienceRule[]): PhiAuthFactorPolicy {
  return {
    rules: AUDIENCES.flatMap((audience, index) => {
      const { requirement, graceUntil } = wanted[index]!;
      if (requirement === null) return [];
      const before = readPhiFactorDemand(current, audience.coreRoleFlags);
      const inForce = before.running ? before.interim : before.requirement;
      const ahead = graceUntil !== null && new Date(graceUntil).getTime() > Date.now();
      const interim = requirement === "strong-second-factor" && ahead && inForce !== null
        ? "second-factor" as const
        : null;
      return [{
        audienceFlags: audience.flags,
        requirement,
        interim,
        graceUntil: requirement === "second-factor" && ahead && inForce !== null ? null : graceUntil,
      }];
    }),
  };
}

/**
 * Flat section endpoint for the second-factor policy: `{ staffRequirement, staffGraceUntil,
 * customersRequirement, customersGraceUntil, emailCode, recoveryCodes }`, all six, nothing else. A
 * requirement is `null` (the member decides), `"second-factor"` (app, passkey or e-mail code) or
 * `"strong-second-factor"` (app or passkey); staff is an account with a Core role, a customer one without.
 * Without a date a requirement binds from each person's next sign-in; with one, from then on every sign-in
 * and every running session needs it -- a date already passed asks it at once. `emailCode` switches the
 * e-mail code on the Site, `recoveryCodes` says whether recovery codes are issued and accepted; the
 * authenticator app is switched on by every save, passkeys follow their own section
 * (`admin/passkey-method`). Answers `{ factorPolicy }`, the same six fields.
 */
export async function PATCH(request: NextRequest) {
  const guarded = await requireAuthAdminSectionWrite(request, "Invalid factor policy payload.");
  if (!guarded.ok) {
    return guarded.response;
  }
  const { context, body } = guarded;
  const refused = (error: string) => NextResponse.json({ error }, { status: 400 });
  const unknown = Object.keys(body).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) {
    return refused(`Unknown field: ${unknown[0]}.`);
  }
  const staff = readAudienceRule(body, "staff");
  if (typeof staff === "string") return refused(staff);
  const customers = readAudienceRule(body, "customers");
  if (typeof customers === "string") return refused(customers);
  const { emailCode, recoveryCodes } = body;
  if (typeof emailCode !== "boolean") return refused("emailCode must be a boolean.");
  if (typeof recoveryCodes !== "boolean") return refused("recoveryCodes must be a boolean.");

  await saveSiteAuthFactorSection(context.siteId, {
    factorPolicy: (current) => buildFactorPolicy(current, [staff, customers]),
    recoveryCodes,
    emailCode,
  });
  logRuntimeEvent("info", "auth.admin.factor-policy.updated", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
  });

  const settings = await buildAuthAdminSectionSettings(context.siteId);
  return NextResponse.json({ factorPolicy: settings.factorPolicy });
}
