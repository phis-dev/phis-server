import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PHIS_THREAD_LOCKED_ERROR_CODE } from "@phis/contracts/threads";

const mocks = vi.hoisted(() => ({ add: vi.fn() }));

vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAuthenticatedApiContext: async () => ({
    context: { site: { id: 1, key: "acme" }, session: { userId: 7 } },
    error: null,
  }),
}));
// The write is stood in for; the error classes are the real ones, because how the route tells them apart is under test.
vi.mock("@/db/threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/threads")>()),
  addThreadMessage: mocks.add,
}));

import { PhisThreadError, PhisThreadLockedError } from "@/db/threads";
import { POST as replyByBody } from "./messages/route";
import { POST as replyByPath } from "./[threadId]/messages/route";

function post(path: string, body: Record<string, unknown>) {
  return new NextRequest(`https://server.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const writes = [
  {
    name: "addressed in the body",
    send: () => replyByBody(post("/api/site/threads/messages", { threadId: 5, message: "Hallo." })),
  },
  {
    name: "addressed in the path",
    send: () => replyByPath(post("/api/site/threads/5/messages", { message: "Hallo." }), {
      params: Promise.resolve({ threadId: "5" }),
    }),
  },
] as const;

/** A message to a locked thread is refused with the contract's stable code, so a composer can say why. */
describe.each(writes)("a message to a locked thread, $name", ({ send }) => {
  beforeEach(() => {
    mocks.add.mockReset();
  });

  it("answers 409 with { error, code: thread_locked }", async () => {
    mocks.add.mockRejectedValue(new PhisThreadLockedError());
    const response = await send();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This thread is locked.", code: PHIS_THREAD_LOCKED_ERROR_CODE });
  });

  it("still answers another refusal of the thread with 400 and no code", async () => {
    mocks.add.mockRejectedValue(new PhisThreadError("This thread is archived."));
    const response = await send();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "This thread is archived." });
  });
});
