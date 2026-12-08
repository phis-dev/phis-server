import "server-only";

import { NextResponse } from "next/server";

import { readSupportTicketQueueLevel } from "@/db/support";
import { readSupportTicketReach, SUPPORT_WORKING_QUEUE_LEVEL } from "@/lib/support-reach";

type SupportReader = Parameters<typeof readSupportTicketReach>[0];

/**
 * The refusal for working a ticket, or null where the reader may: a ticket out of reach answers as one that
 * is not there (404), one the reader only reads -- below Editor in its queue -- with `403
 * queue_level_too_low` (`lib/support-reach.ts`).
 */
export async function refuseSupportTicketWork(siteId: number, ticketId: number, reader: SupportReader) {
  const level = await readSupportTicketQueueLevel(siteId, ticketId, readSupportTicketReach(reader));
  if (level === null) return NextResponse.json({ error: "Ticket not found." }, { status: 404 });
  if (level < SUPPORT_WORKING_QUEUE_LEVEL) {
    return NextResponse.json({
      error: "queue_level_too_low",
      message: "Working a ticket needs Editor in its queue.",
    }, { status: 403 });
  }
  return null;
}
