import { NextRequest } from "next/server";

import { parseStrictPositiveInt } from "@/lib/helpers/request";
import {
  readPhisSiteThreadMessageBody,
  writePhisSiteThreadMessage,
} from "@/lib/site-thread-message-route";

export const dynamic = "force-dynamic";

/**
 * Writing into one conversation, addressed by path. A locked conversation answers `409` with `{ error, code:
 * "thread_locked" }` (`PHIS_THREAD_LOCKED_ERROR_CODE`), an archived one `400`.
 *
 * The write itself is shared with `/api/site/threads/messages`, which is the same operation with the
 * conversation in the body -- that is the shape a declared Form submits in. Two addresses, one write: the
 * id is the only difference and everything after it is the same code.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ threadId: string }> }) {
  const body = await readPhisSiteThreadMessageBody(request);
  return writePhisSiteThreadMessage(request, {
    threadId: parseStrictPositiveInt((await params).threadId),
    body,
  });
}
