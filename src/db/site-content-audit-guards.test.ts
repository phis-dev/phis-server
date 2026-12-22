import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  replaceReferences: vi.fn(async () => {}),
  keyedScope: vi.fn(),
  selectForPublish: vi.fn(),
  publishKeyed: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: mocks.query }),
  withTransaction: (run: (client: unknown) => unknown) => run({ query: mocks.query }),
}));
vi.mock("@/db/translation-usage", () => ({ notePhiTranslationUse: vi.fn() }));
vi.mock("@/db/site-revision-scopes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-revision-scopes")>()),
  selectSiteKeyedRevisionForPublishWithDb: mocks.selectForPublish,
  publishSiteKeyedRevisionWithDb: mocks.publishKeyed,
  replaceSiteRevisionReferencesWithDb: mocks.replaceReferences,
}));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));

import { resolvePhiSupportedLocaleCode } from "@/lib/locale";

import { publishSiteNavigationRevision } from "./site-navigation";
import { discardSiteKeyedDraftRevisionWithDb, SITE_REVISION_TABLES } from "./site-revision-scopes";
import { publishSiteThemeRevision } from "./site-theme";
import { findGlobalMessageHashes, upsertTranslations } from "./translations";

beforeEach(() => {
  mocks.query.mockReset();
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.replaceReferences.mockClear();
});

describe("discarding a Draft holds the scope a publish holds", () => {
  it("reads the keyed scope for update", async () => {
    await discardSiteKeyedDraftRevisionWithDb({ query: mocks.query } as never, SITE_REVISION_TABLES.theme, 1, {
      key: "site",
    });

    expect(mocks.query.mock.calls[0]![0]).toMatch(/FOR UPDATE/u);
  });
});

/* A restored Draft indexes only what still exists, so publishing checks what goes live as a save does. */
describe("publishing indexes what goes live", () => {
  it("for a Theme", async () => {
    mocks.selectForPublish.mockResolvedValue({
      scope: { id: 3 },
      revision: { id: 9, treeJson: { key: "site", theme: { brand: { assetId: 5 } } } },
    });

    await publishSiteThemeRevision(1, { key: "site", makeLive: false, checkReferences: true });

    expect(mocks.replaceReferences).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      scopeId: 3,
      revisionId: 9,
      references: [expect.objectContaining({ reference: { kind: "asset", assetId: 5 } })],
    }));
  });

  it("for a Navigation, and does not publish when the indexing refuses", async () => {
    mocks.selectForPublish.mockResolvedValue({
      scope: { id: 4 },
      revision: {
        id: 8,
        nextNodeSequence: 1,
        treeJson: { navKey: "public:main", itemOverrides: [], customItems: [], tombstones: [] },
      },
    });
    mocks.publishKeyed.mockClear();
    mocks.replaceReferences.mockRejectedValueOnce(new Error("CMS Asset reference #5 is not owned"));

    await expect(publishSiteNavigationRevision(1, { key: "public:main", checkReferences: true })).rejects.toThrow("#5");
    expect(mocks.publishKeyed).not.toHaveBeenCalled();
  });

  it("but publishes the published revision again with a reference that died since", async () => {
    mocks.selectForPublish.mockResolvedValue({
      scope: { id: 3, publishedRevisionId: 9 },
      revision: { id: 9, treeJson: { key: "site", theme: { brand: { assetId: 5 } } } },
    });
    mocks.publishKeyed.mockClear();

    await publishSiteThemeRevision(1, { key: "site", makeLive: false, checkReferences: true });

    expect(mocks.replaceReferences).not.toHaveBeenCalled();
    expect(mocks.publishKeyed).toHaveBeenCalled();
  });

  it("but leaves a publish that is not the route's unchecked, as a Site transfer does", async () => {
    mocks.selectForPublish.mockResolvedValue({
      scope: { id: 3 },
      revision: { id: 9, treeJson: { key: "site", theme: { brand: { assetId: 5 } } } },
    });

    await publishSiteThemeRevision(1, { key: "site", makeLive: false });

    expect(mocks.replaceReferences).not.toHaveBeenCalled();
  });
});

describe("the global message store", () => {
  const hash = (digit: string) => digit.repeat(64);

  it("is asked by the stored bytes, which the hash index covers", async () => {
    await findGlobalMessageHashes([{ msg: "Hello", hash: hash("a") }], "");

    expect(mocks.query.mock.calls[0]![0]).toMatch(/msg_hash = ANY\(ARRAY\(SELECT decode/u);
  });

  it("is filled for a batch with one statement each, refusing only the colliding message", async () => {
    mocks.query.mockImplementation(async (sql: string) => ({
      rows: sql.startsWith("SELECT id, msg")
        ? [{ id: 1, msg: "One", msg_hash: hash("a") }, { id: 2, msg: "Other", msg_hash: hash("b") }]
        : [],
    }));

    const refused = await upsertTranslations("de", "", [
      { msg: "One", hash: hash("a"), translation: "Eins" },
      { msg: "Two", hash: hash("b"), translation: "Zwei" },
    ]);

    expect(refused.map((entry) => entry.msg)).toEqual(["Two"]);
    const fills = mocks.query.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO phis.tr_lang"));
    expect(fills).toHaveLength(1);
    expect(fills[0]![1]).toEqual(["de", [1], ["Eins"]]);
    // Create, read, mark the fill, fill.
    expect(mocks.query).toHaveBeenCalledTimes(4);
  });
});

/* A Site reads back in the catalog's spellings, which a write has to recognise. */
describe("a locale under the installation's spelling", () => {
  it.each([
    ["zh-Hans", "zh"],
    ["nb", "no"],
    ["DE", "de"],
    ["fr", ""],
    ["zh-CN", "zh"],
    ["de-CH", ""],
    ["de_DE", ""],
    ["en-US", ""],
    ["de-XY", ""],
  ])("%s is %j", (input, expected) => {
    expect(resolvePhiSupportedLocaleCode(input, ["en", "de", "zh", "no"])).toBe(expected);
  });
});
