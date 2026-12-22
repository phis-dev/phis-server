import { NextRequest, NextResponse } from "next/server";

import {
  createSupportQueue,
  listSupportQueues,
  readSupportQueueLevels,
  SupportAdministrationError,
} from "@/db/support";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { readSupportTicketReach } from "@/lib/support-reach";
import {
  requireSiteMaintainerApiContext,
  requireSiteSupportApiContext,
} from "@/lib/guards/site-admin-api";
import { normalizeNullableInteger, readRequestBody } from "@/lib/helpers/request";
import {
  readSupportAdministrationKey,
  readSupportAdministrationName,
  refuseSupportAdministration,
  refuseSupportIntegers,
} from "@/lib/guards/site-support-administration";

export const dynamic = "force-dynamic";

/**
 * The Site's Support queues.
 *
 * Where work is routed, and the group each one routes to. Who is in that group is a group question and
 * is answered by the group surfaces -- a queue owns routing, never membership. A Supporter is answered the
 * queues whose group they stand in, each with `level`, their level there (Member reads, Editor works, Manager
 * also renames it); an Admin or a Maintainer every queue at Manager.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteSupportApiContext(request);
  if (error) {
    return error;
  }

  const site = context.site;
  const queues = await listSupportQueues(site.id);
  // A Supporter sees the queues they stand in, each with their level there; Admin and Maintainer see all.
  const reach = readSupportTicketReach(context);
  if (reach.all) {
    return NextResponse.json({ rows: queues.map((queue) => ({ ...queue, level: PhiGroupMembershipFlags.Manager })) });
  }
  const levels = await readSupportQueueLevels(site.id, reach.userId);
  return NextResponse.json({
    rows: queues.flatMap((queue) => {
      const level = levels.get(queue.id);
      return level ? [{ ...queue, level }] : [];
    }),
  });
}

/**
 * Adds a queue.
 *
 * Behind `Maintainer | Admin` rather than the Supporter role the listing above uses: a queue names a
 * group, and creating groups is the Site's own administration
 * ([GROUPS_AND_STORAGE.md](../../../../../../GROUPS_AND_STORAGE.md) section 6). Somebody who answers
 * tickets is not therefore somebody who decides where tickets go.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) {
    return error;
  }
  const site = context.site;

  const body = await readRequestBody(request);
  const key = readSupportAdministrationKey(body.key);
  const name = readSupportAdministrationName(body.name);
  const groupId = normalizeNullableInteger(body.groupId);
  if (!key || !name || groupId == null) {
    return NextResponse.json(
      { error: "A queue needs a key, a name, and the group it routes to." },
      { status: 400 },
    );
  }

  const refusal = refuseSupportIntegers(body, ["flags", "sortOrder"]);
  if (refusal) {
    return refusal;
  }

  try {
    const id = await createSupportQueue({
      siteId: site.id,
      groupId,
      key,
      name,
      flags: normalizeNullableInteger(body.flags) ?? 0,
      sortOrder: normalizeNullableInteger(body.sortOrder) ?? 0,
    });
    return NextResponse.json({ id }, { status: 201 });
  } catch (cause) {
    return refuseSupportAdministration(cause, SupportAdministrationError);
  }
}
