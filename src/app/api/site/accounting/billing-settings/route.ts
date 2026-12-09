import { NextRequest, NextResponse } from "next/server";

import { readPhisBillingSettings, savePhisBillingSettings } from "@/lib/billing/dunning";
import { phisBillingErrorResponse } from "@/lib/billing/routes";
import { PhisBillingError } from "@/lib/billing/validation";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * "Billing settings" in Accounting > Settings, read and saved by a Manager on `@phis/server/core:accounting` who works in Accounting, and the Admin (owner, 2026-12-09; Core's own, no Add-on reads them): the
 * Site's payment term for invoices (`dueDays`, 0 to 90, 30 by default; issuers read it through billing:v1 `terms()`), how invoices, credit notes and reminders reach their buyer unless the buyer or the issuer says otherwise, and
 * Core's dunning. Answers `{ delivery, dueDays, dunning: { series, interestRate, flags, levels: [{ level, graceDays, fees,
 * delivery, flags }] }, missing, suggestions, version, updatedAt }`: `missing` what keeps the dunning from
 * running (`series`, `renderer`), `suggestions` per country (`{ country, currency, fees, interestRate,
 * dunningFlags, note }`), never applied by themselves; `dunning.flags` 1 FeeTaxable (the fee carries VAT: CH, LI;
 * unset: outside-scope, DE, AT); `version` 0 while nothing was saved (the defaults: e-mail, no series, no
 * interest, no flags, 30 days payment term, 14 days a level, nothing charged).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  return NextResponse.json(await readPhisBillingSettings(context.site.id));
}

/**
 * Saves them: `{ version, delivery, dueDays, dunning: { series, interestRate, flags, levels } }` (`dueDays` a whole number 0 to 90; `flags` 1 FeeTaxable: a
 * reminder fee carries VAT, calculated and recorded by Core through the invoice's recorded tax), `version` the one read,
 * `levels` exactly three (`{ graceDays, fees: { <currency>: "<minor>" }, delivery, flags }`, flags 1 Disabled
 * -- the first level only -- and 2 Interest). Answers the settings as GET does; `400` with the rule a field
 * breaks (a series that is no open one numbering reminders among them), `409` where somebody saved in between.
 */
export async function PUT(request: NextRequest) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const input = await request.json().catch(() => { throw new PhisBillingError("invalid_input", "The body is a JSON object."); });
    return NextResponse.json(await savePhisBillingSettings({ siteId: context.site.id, actorUserId: context.session.userId }, input));
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
