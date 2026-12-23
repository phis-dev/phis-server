import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, type NextRequest } from "next/server";

/**
 * The authority matrix for one existing Asset, cell by cell.
 *
 * This is the whole reason `owner_user_id` exists as a column of its own, so it is worth stating as a
 * table rather than as prose: an Author reaches what is theirs, an Editor reaches what anyone wrote,
 * and removing someone else's work stays a Manager act.
 */

const mocks = vi.hoisted(() => ({
  resolution: vi.fn(),
  asset: vi.fn(),
  space: vi.fn(),
  flags: vi.fn(),
  authorized: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({
  resolveSiteRoleApiContext: mocks.resolution,
  PHI_SITE_MEDIA_API_POLICY: {},
}));
vi.mock("@/db/media", () => ({ getMediaAssetBySiteAndId: mocks.asset }));
vi.mock("@/db/media-spaces", () => ({
  getMediaSpaceById: mocks.space,
  resolveAuthorizedMediaSpace: mocks.authorized,
  PhisMediaSpaceKind: { Site: 1, User: 2, Group: 3, Addon: 4 },
}));
vi.mock("@/db/site-groups", () => ({ readEffectiveGroupMembershipFlags: mocks.flags }));
vi.mock("@/lib/authorization", () => ({
  canPhiViewerAccess: () => false,
  PHI_ACCESS_SITE_MAINTENANCE: "site-maintenance",
}));

import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import {
  canTransferMediaAssetOwnership,
  requireMediaAssetContext,
  requireMediaSpaceReadContext,
} from "./site-media-api";

const ACTOR = 42;
const OTHER = 99;
const GROUP_SPACE = { id: 5, kind: 3, userId: null, groupId: 7 };
const request = {} as NextRequest;

/** Signed in and enabled, refused Media authority: the guard keeps the actor for the follow-up. */
function noMediaAuthority() {
  return {
    context: { site: { id: 1, key: "s" }, session: { userId: ACTOR } },
    error: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    refusedByPolicy: true,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolution.mockResolvedValue(noMediaAuthority());
  mocks.space.mockResolvedValue(GROUP_SPACE);
});

async function mayAct(input: {
  level: number;
  ownerUserId: number | null;
  intent: "read" | "update" | "delete";
}) {
  mocks.asset.mockResolvedValue({ id: 3, spaceId: 5, ownerUserId: input.ownerUserId });
  mocks.flags.mockResolvedValue(input.level);
  const result = await requireMediaAssetContext(request, 3, input.intent);
  return result.error === null;
}

describe("acting on one Asset in a Group Space", () => {
  const { Member, Author, Editor, Manager } = PhiGroupMembershipFlags;

  it.each([
    ["Member reads", Member, ACTOR, "read", true],
    ["Member does not update even their own", Member, ACTOR, "update", false],
    ["Author updates their own", Author, ACTOR, "update", true],
    ["Author deletes their own", Author, ACTOR, "delete", true],
    ["Author does not touch someone else's", Author, OTHER, "update", false],
    ["Author does not delete someone else's", Author, OTHER, "delete", false],
    ["Editor updates someone else's", Editor, OTHER, "update", true],
    ["Editor does not delete someone else's", Editor, OTHER, "delete", false],
    ["Editor still deletes their own", Editor, ACTOR, "delete", true],
    ["Manager deletes someone else's", Manager, OTHER, "delete", true],
  ] as const)("%s", async (_name, level, ownerUserId, intent, expected) => {
    expect(await mayAct({ level, ownerUserId, intent })).toBe(expected);
  });

  it("treats an unowned Asset as nobody's, not as everybody's", async () => {
    expect(await mayAct({ level: Author, ownerUserId: null, intent: "update" })).toBe(false);
    expect(await mayAct({ level: Author, ownerUserId: null, intent: "delete" })).toBe(false);
    expect(await mayAct({ level: Editor, ownerUserId: null, intent: "update" })).toBe(true);
    expect(await mayAct({ level: Manager, ownerUserId: null, intent: "delete" })).toBe(true);
  });

  it("refuses someone outside the group entirely", async () => {
    expect(await mayAct({ level: 0, ownerUserId: ACTOR, intent: "read" })).toBe(false);
  });

  it("leaves the Site Space to Media administration", async () => {
    mocks.space.mockResolvedValue({ id: 1, kind: 1, userId: null, groupId: null });
    expect(await mayAct({ level: Manager, ownerUserId: ACTOR, intent: "read" })).toBe(false);
  });

  it("answers a User Space from the Space itself", async () => {
    mocks.space.mockResolvedValue({ id: 9, kind: 2, userId: ACTOR, groupId: null });
    expect(await mayAct({ level: 0, ownerUserId: null, intent: "delete" })).toBe(true);
    mocks.space.mockResolvedValue({ id: 9, kind: 2, userId: OTHER, groupId: null });
    expect(await mayAct({ level: 0, ownerUserId: ACTOR, intent: "delete" })).toBe(false);
  });
});

describe("handing an Asset over", () => {
  const { Member, Author, Editor } = PhiGroupMembershipFlags;

  async function mayTransfer(input: {
    level: number;
    ownerUserId: number | null;
    nextOwnerUserId: number | null;
    recipientLevel?: number;
  }) {
    mocks.flags.mockImplementation((_siteId: number, _groupId: number, userId: number) =>
      Promise.resolve(userId === ACTOR ? input.level : input.recipientLevel ?? Member),
    );
    return canTransferMediaAssetOwnership({
      siteId: 1,
      groupId: 7,
      actorId: ACTOR,
      ownerUserId: input.ownerUserId,
      nextOwnerUserId: input.nextOwnerUserId,
    });
  }

  it("lets an Author give away what is theirs", async () => {
    expect(await mayTransfer({ level: Author, ownerUserId: ACTOR, nextOwnerUserId: OTHER })).toBe(true);
  });

  it("does not let an Author take what is someone else's", async () => {
    expect(await mayTransfer({ level: Author, ownerUserId: OTHER, nextOwnerUserId: ACTOR })).toBe(false);
  });

  it("lets an Editor take it", async () => {
    expect(await mayTransfer({ level: Editor, ownerUserId: OTHER, nextOwnerUserId: ACTOR })).toBe(true);
  });

  it("lets an Author release their own to the group", async () => {
    expect(await mayTransfer({ level: Author, ownerUserId: ACTOR, nextOwnerUserId: null })).toBe(true);
  });

  it("needs an Editor to release someone else's to nobody", async () => {
    expect(await mayTransfer({ level: Author, ownerUserId: OTHER, nextOwnerUserId: null })).toBe(false);
    expect(await mayTransfer({ level: Editor, ownerUserId: OTHER, nextOwnerUserId: null })).toBe(true);
  });

  it("does not let a Member give away even their own", async () => {
    expect(await mayTransfer({ level: Member, ownerUserId: ACTOR, nextOwnerUserId: null })).toBe(false);
  });

  it("refuses a recipient who is not in the group", async () => {
    expect(await mayTransfer({
      level: Editor, ownerUserId: ACTOR, nextOwnerUserId: OTHER, recipientLevel: 0,
    })).toBe(false);
  });
});

/**
 * Refused Media authority, the follow-up question is asked of the actor the guard already read. Asking
 * it through a second guard ran the whole chain -- session, membership, roles, groups -- twice.
 */
describe("the guard chain behind a Media refusal", () => {
  it("runs once for an actor who reaches the Asset through their group", async () => {
    expect(await mayAct({ level: PhiGroupMembershipFlags.Member, ownerUserId: ACTOR, intent: "read" })).toBe(true);
    expect(mocks.resolution).toHaveBeenCalledTimes(1);
  });

  it("asks nothing further when the refusal was not the policy's", async () => {
    mocks.resolution.mockResolvedValue({
      context: null,
      error: NextResponse.json({ error: "Authentication required." }, { status: 401 }),
      refusedByPolicy: false,
    });
    const result = await requireMediaAssetContext(request, 3, "read");
    expect(result.error?.status).toBe(401);
    expect(mocks.asset).not.toHaveBeenCalled();
  });
});

/** Holding Media authority: the policy passes, and the Space still says whose the Asset is. */
describe("Site Media authority and another person's Space", () => {
  beforeEach(() => {
    mocks.resolution.mockResolvedValue({
      context: { site: { id: 1, key: "s" }, session: { userId: ACTOR }, siteRole: {} },
      error: null,
      refusedByPolicy: false,
    });
    mocks.asset.mockResolvedValue({ id: 3, spaceId: 5, ownerUserId: OTHER });
  });

  it.each([
    ["the Site Space", { id: 5, kind: 1, userId: null, groupId: null }, true],
    ["their own User Space", { id: 5, kind: 2, userId: ACTOR, groupId: null }, true],
    ["another person's User Space", { id: 5, kind: 2, userId: OTHER, groupId: null }, false],
    ["an Add-on Space", { id: 5, kind: 4, userId: null, groupId: null }, false],
  ] as const)("acting in %s", async (_name, space, expected) => {
    mocks.space.mockResolvedValue(space);
    const result = await requireMediaAssetContext(request, 3, "delete");
    expect(result.error === null).toBe(expected);
    if (result.error) expect(result.error.status).toBe(403);
  });

  it.each([
    ["an Author changing someone else's", PhiGroupMembershipFlags.Author, "update", false],
    ["an Editor changing someone else's", PhiGroupMembershipFlags.Editor, "update", true],
    ["an Editor deleting someone else's", PhiGroupMembershipFlags.Editor, "delete", false],
    ["a Manager deleting someone else's", PhiGroupMembershipFlags.Manager, "delete", true],
    ["someone outside the group deleting", 0, "delete", false],
  ] as const)("follows the group's ladder for %s", async (_name, level, intent, expected) => {
    mocks.space.mockResolvedValue(GROUP_SPACE);
    mocks.flags.mockResolvedValue(level);
    const result = await requireMediaAssetContext(request, 3, intent);
    expect(result.error === null).toBe(expected);
    if (result.error) expect(result.error.status).toBe(403);
  });

  it.each([
    ["a member of the group", PhiGroupMembershipFlags.Member, true],
    ["someone outside the group", 0, false],
  ] as const)("reading a Group Space as %s", async (_name, level, expected) => {
    mocks.space.mockResolvedValue(GROUP_SPACE);
    mocks.flags.mockResolvedValue(level);
    const result = await requireMediaAssetContext(request, 3, "read");
    expect(result.error === null).toBe(expected);
    if (result.error) expect(result.error.status).toBe(403);
  });
});

describe("reading a Space without Media authority", () => {
  const read = (spaceId: string | null) => requireMediaSpaceReadContext({
    nextUrl: { searchParams: new URLSearchParams(spaceId ? { spaceId } : {}) },
  } as unknown as NextRequest);

  it("passes for the actor's own User Space", async () => {
    mocks.authorized.mockResolvedValue({ ok: true, space: { id: 9, kind: 2 }, config: {} });
    const result = await read("user");
    expect(result.error).toBeNull();
    expect(result.mediaAuthority).toBe(false);
  });

  it("passes for a group's Space nothing has been written to", async () => {
    mocks.authorized.mockResolvedValue({ ok: false, reason: "space_not_materialized" });
    expect((await read("group:7")).error).toBeNull();
  });

  it.each([
    ["no Space named", null, undefined],
    ["a Space that is not theirs", "group:7", { ok: false, reason: "space_forbidden" }],
    ["the Site Space by number", "1", { ok: true, space: { id: 1, kind: 1 }, config: {} }],
  ] as const)("refuses %s", async (_name, spaceId, resolution) => {
    mocks.authorized.mockResolvedValue(resolution);
    expect((await read(spaceId)).error?.status).toBe(403);
  });
});
