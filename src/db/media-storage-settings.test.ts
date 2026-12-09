import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getPool: vi.fn(), withTransaction: vi.fn() }));
vi.mock("@/db/media-spaces", () => ({ ensureSiteMediaConfig: vi.fn(), ensureSiteMediaSpace: vi.fn() }));

const { describeSpacesOutsideAllowedStorageProfiles, checkMediaSpaceStorageProfileChoice, checkSiteMediaStorageSettingsUpdate } = await import("./media-storage-settings");

const current = {
  profiles: [
    { id: 1, key: "local", providerId: "@phis/server/storage-local", local: true, disabled: false, spaces: 3 },
    { id: 2, key: "s3", providerId: "@phis/storage-s3/s3", local: false, disabled: false, spaces: 0 },
    { id: 3, key: "old", providerId: "@phis/storage-s3/s3", local: false, disabled: true, spaces: 1 },
  ],
  siteSpaceProfileId: 1,
  defaultUserProfileId: null,
  defaultGroupProfileId: null,
  allowedProfileIds: [],
};

describe("what a Site administrator may point Spaces at", () => {
  it("takes any Profile of the Site while no list restricts it", () => {
    expect(checkSiteMediaStorageSettingsUpdate(current, { siteSpaceProfileId: 2, defaultUserProfileId: 2 })).toEqual([]);
  });

  it("refuses a Profile of another Site, or one outside the allowed list", () => {
    expect(checkSiteMediaStorageSettingsUpdate(current, { siteSpaceProfileId: 9 }).join(" ")).toMatch(/does not belong/);
    expect(checkSiteMediaStorageSettingsUpdate(current, { allowedProfileIds: [1], defaultGroupProfileId: 2 }).join(" "))
      .toMatch(/not among the allowed/);
  });

  it("refuses to point a Space at a disabled Profile, but lets the Profile in use be disabled", () => {
    expect(checkSiteMediaStorageSettingsUpdate(current, { siteSpaceProfileId: 3 }).join(" ")).toMatch(/disabled/);
    // Pausing uploads into the Profile the Site Space writes to is what disabling is for.
    expect(checkSiteMediaStorageSettingsUpdate(current, { disabledProfileIds: [1, 3] })).toEqual([]);
  });

  it("refuses to restrict the list so that what a Space points at falls outside it", () => {
    expect(checkSiteMediaStorageSettingsUpdate(current, { allowedProfileIds: [2] }).join(" "))
      .toMatch(/siteSpaceProfileId: .*not among the allowed/);
  });
});

describe("which Profile one User or Group Space may be pointed at", () => {
  it("takes a Profile of the Site by key or by id, and says whether that is a change", () => {
    expect(checkMediaSpaceStorageProfileChoice(current, { key: "s3" }, 1)).toMatchObject({ issue: null, changes: true, profile: { id: 2 } });
    expect(checkMediaSpaceStorageProfileChoice(current, { id: 1 }, 1)).toMatchObject({ issue: null, changes: false });
    // A Space not made yet changes Profile whatever it is given.
    expect(checkMediaSpaceStorageProfileChoice(current, { key: "local" }, null)).toMatchObject({ issue: null, changes: true });
  });

  it("refuses what is not one of the Site's media Profiles: unknown, another Site's, or a CDN (never listed)", () => {
    expect(checkMediaSpaceStorageProfileChoice(current, { key: "cdn" }, 1).issue).toMatch(/not a media Profile of this Site/);
    expect(checkMediaSpaceStorageProfileChoice(current, { id: 9 }, 1).issue).toMatch(/#9 is not a media Profile/);
  });

  it("refuses a Profile the Site does not offer", () => {
    expect(checkMediaSpaceStorageProfileChoice({ ...current, allowedProfileIds: [1] }, { key: "s3" }, 1).issue)
      .toMatch(/not among the offered/);
  });

  it("refuses to move a Space onto a paused Profile, but keeps one that already writes there", () => {
    expect(checkMediaSpaceStorageProfileChoice(current, { key: "old" }, 1).issue).toMatch(/paused/);
    expect(checkMediaSpaceStorageProfileChoice(current, { key: "old" }, 3)).toMatchObject({ issue: null, changes: false });
  });
});

describe("the sentence for Spaces a narrowed allowed list would strand", () => {
  it("says nothing without any, names a few, and counts the rest", () => {
    expect(describeSpacesOutsideAllowedStorageProfiles({ total: 0, addresses: [] })).toBeNull();
    expect(describeSpacesOutsideAllowedStorageProfiles({ total: 1, addresses: ["group:4"] })).toMatch(/1 User or Group Space\(s\).*\(group:4\)/);
    expect(describeSpacesOutsideAllowedStorageProfiles({ total: 7, addresses: ["user:1", "group:2"] })).toMatch(/7 .*\(user:1, group:2, and 5 more\)/);
  });
});
