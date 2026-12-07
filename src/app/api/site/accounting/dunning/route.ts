import { NextRequest, NextResponse } from "next/server";

import { listPhisBillingDunning } from "@/lib/billing/dunning";
import { phisBillingErrorResponse, readPhisBillingLimitParam } from "@/lib/billing/routes";
import { PhisBillingError } from "@/lib/billing/validation";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

function decodeCursor(value: string | null): { dueAt: string; id: string } | null {
  if (!value) return null;
  const [dueAt, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
  if (!dueAt || !id || !Number.isFinite(Date.parse(dueAt)) || !/^[0-9a-f-]{36}$/u.test(id)) throw new PhisBillingError("invalid_input", "cursor is the one a listing answered.");
  return { dueAt, id };
}

/**
 * "Dunning" in Accounting, Admin and Accountant only: the Site's merchant invoices still open past their due
 * date. Query `state` -- `running` (the default: Core still reminds of them) or `ended` (`DunningEnded`, to be
 * handled: written off, credited, handed to collection) -- `cursor`, `limit` (1 to 100, 50). Longest overdue
 * first. Answers `{ rows: [{ invoice, level, reminders, next }], cursor }`: `invoice` a list row with
 * `recordedByName`, `level` the highest reminder level so far (null for none), `reminders` its reminders as list
 * rows (oldest first, voided ones included), `next` while running what Core does next -- `{ action: "wait",
 * reason: "not-due" | "not-sent" | "pending", at }` (`at` the due date it waits for, else null), `{ action:
 * "remind", level, at: null }` or `{ action: "end", at: null }` -- and null for `ended`.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const query = request.nextUrl.searchParams;
    const state = query.get("state") ?? "running";
    if (state !== "running" && state !== "ended") throw new PhisBillingError("invalid_input", "state is running or ended.");
    return NextResponse.json(await listPhisBillingDunning(context.site.id, {
      state, cursor: decodeCursor(query.get("cursor")), limit: readPhisBillingLimitParam(query.get("limit")),
    }));
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
