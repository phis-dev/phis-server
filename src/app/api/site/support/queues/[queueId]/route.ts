import { NextRequest, NextResponse } from "next/server";

import {
  SupportAdministrationError,
  getSupportQueueBySiteAndId,
  readSupportQueueLevels,
  updateSupportQueue,
} from "@/db/support";
import { requireSiteSupportApiContext } from "@/lib/guards/site-admin-api";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { readSupportTicketReach } from "@/lib/support-reach";
import { normalizeNullableInteger, readRequestBody } from "@/lib/helpers/request";
import {
  readSupportAdministrationName,
  readSupportFlag,
  refuseSupportAdministration,
  refuseSupportIntegers,
} from "@/lib/guards/site-support-administration";

export const dynamic = "force-dynamic";

/**
 * Edits one queue: its name, the group it routes to, its order, and whether it is retired -- Maintainer and
 * Admin; the queue's Manager (with the Support access) its name only.
 *
 * Not its key. The key is what a Module's declared seed finds its own rows by, so changing one would
 * not rename a queue -- the next publish would simply make a second one beside it. A queue is deleted
 * by nothing: retirement is the whole of it, because tickets standing in a queue keep naming it.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ queueId: string }> },
) {
  const { context, error } = await requireSiteSupportApiContext(request);
  if (error) {
    return error;
  }
  const site = context.site;

  const queueId = normalizeNullableInteger((await params).queueId);
  const reach = readSupportTicketReach(context);
  // A queue a Supporter does not stand in is not there for them, as in the listing.
  const level = queueId == null || reach.all ? null : (await readSupportQueueLevels(site.id, reach.userId)).get(queueId);
  if (queueId == null || !await getSupportQueueBySiteAndId(site.id, queueId) || (!reach.all && !level)) {
    return NextResponse.json({ error: "This Site has no such queue." }, { status: 404 });
  }

  const body = await readRequestBody(request);
  /*
   * The queue's Manager names it; where it routes, its order and whether it is in service stay with
   * Maintainer and Admin, who decide where tickets go.
   */
  if (!reach.all) {
    const onlyName = Object.keys(body).every((field) => field === "name") && body.name !== undefined;
    if ((level! & PhiGroupMembershipFlags.Manager) !== PhiGroupMembershipFlags.Manager || !onlyName) {
      return NextResponse.json({
        error: "not_permitted",
        message: "A queue's Manager renames it; everything else is a maintainer's or admin's.",
      }, { status: 403 });
    }
  }
  const name = body.name === undefined ? undefined : readSupportAdministrationName(body.name);
  if (name === null) {
    return NextResponse.json({ error: "A queue's name cannot be empty." }, { status: 400 });
  }
  const refusal = refuseSupportIntegers(body, ["groupId", "flags", "sortOrder"]);
  if (refusal) {
    return refusal;
  }

  try {
    await updateSupportQueue({
      siteId: site.id,
      queueId,
      name,
      groupId: body.groupId === undefined ? undefined : normalizeNullableInteger(body.groupId) ?? undefined,
      flags: body.flags === undefined ? undefined : normalizeNullableInteger(body.flags) ?? undefined,
      sortOrder: body.sortOrder === undefined ? undefined : normalizeNullableInteger(body.sortOrder) ?? undefined,
      retired: readSupportFlag(body.retired),
    });
    return NextResponse.json({ ok: true });
  } catch (cause) {
    return refuseSupportAdministration(cause, SupportAdministrationError);
  }
}
