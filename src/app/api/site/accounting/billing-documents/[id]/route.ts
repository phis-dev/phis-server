import { NextRequest, NextResponse } from "next/server";

import { listPhisBillingCorrections, readPhisBillingDocument, readPhisBillingSeries } from "@/db/billing.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { phisBillingListFields, phisBillingWithRecorderNames } from "@/lib/billing/routes";

export const dynamic = "force-dynamic";

/**
 * One document for the read-only detail dialog, Admin and Accountant only: `{ document, corrections,
 * corrected, series, voidReason }` -- the document with its structured content, the credit notes and
 * reminders that refer to it, the invoice it refers to, the series it was numbered from, and why it was
 * voided. Each settlement and write-off carries `recordedByName`, the recording member's display name (else
 * null). `404` for none.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  const document = await readPhisBillingDocument(getPool(), context.site.id, (await params).id);
  if (!document) return NextResponse.json({ error: "Document not found." }, { status: 404 });
  const corrections = await listPhisBillingCorrections(getPool(), context.site.id, document.record.id);
  const corrected = document.record.correctsId ? await readPhisBillingDocument(getPool(), context.site.id, document.record.correctsId) : null;
  const series = document.seriesId ? await readPhisBillingSeries(getPool(), context.site.id, document.seriesId) : null;
  const [named, ...others] = await phisBillingWithRecorderNames(context.site.id, [
    document.record, ...(corrected ? [phisBillingListFields(corrected.record, null)] : []),
    ...corrections.map(entry => phisBillingListFields(entry.record, document.record.number)),
  ]);
  return NextResponse.json({
    document: named,
    corrections: corrected ? others.slice(1) : others,
    corrected: corrected ? others[0] : null,
    series: series ? { id: series.id, key: series.key, label: series.label, template: series.template } : null,
    voidReason: document.voidReason,
  });
}
