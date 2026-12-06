import { NextRequest, NextResponse } from "next/server";

import { sumPhisTaxReport } from "@/db/tax-ledger.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { buildPhisTaxReport, phisTaxReportCsv } from "@/lib/taxes/report";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { PhisTaxError, requirePhisTaxDate } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * The tax report of a period (Admin and Accountant): `from` and `to` (required, `YYYY-MM-DD` in the Site's
 * time zone), `profile`. Answers `{ from, to, rows }` (`PhisTaxReportRow`: per profile, jurisdiction, rate,
 * currency and taxability the sales, reversals and net, base net of tax, no conversion; the `not-registered`
 * rows are "Not collected"), or with `format=csv` the same as `text/csv` to download.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const query = request.nextUrl.searchParams;
    const from = requirePhisTaxDate(query.get("from"), "from");
    const to = requirePhisTaxDate(query.get("to"), "to");
    if (to < from) throw new PhisTaxError("invalid_input", "to is on or after from.");
    const format = query.get("format");
    if (format !== null && format !== "csv") throw new PhisTaxError("invalid_input", "format is csv.");
    const rows = buildPhisTaxReport(await sumPhisTaxReport(getPool(), context.site.id, context.site.timeZone, { from, to, profileKey: query.get("profile") || null }));
    if (format === "csv") {
      return new NextResponse(phisTaxReportCsv(rows), { headers: {
        "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="taxes-${from}-${to}.csv"`,
      } });
    }
    return NextResponse.json({ from, to, rows });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
