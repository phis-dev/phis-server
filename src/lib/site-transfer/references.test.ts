import { describe, expect, it } from "vitest";

import { createPhiDraftCmsInstanceId, createPhiPresetCmsInstanceId } from "@phis/contracts/cms";

import { computePhisModulePackagesFingerprint, readPhisSiteTransferParts, stringifyPhisSiteTransfer } from "@phis/contracts/site-transfer";
import {
  collectPhisTransferReferences,
  collectPhisTreeDraftInstanceIds,
  mintPhisDraftInstanceIds,
  remapPhisTransferReferences,
  replacePhisInstanceIds,
} from "./references";

describe("site transfer references", () => {
  const value = {
    config: { imageAssetId: 7, linkTarget: { kind: "page", reference: "v1s4" }, other: { kind: "page", reference: "v1s4" } },
    text: "See phis:page/v1s4#top and ![x](phis:asset/7), not phis:asset/x.",
    brand: { assetId: 7, url: "/api/site/media/7/content?r=1" },
    external: { href: "phis:page/v1s4" },
    target: { kind: "external", href: "phis:page/v1s9" },
  };

  it("finds Assets and Site Pages where REFERENCES.md says they stand", () => {
    const found = collectPhisTransferReferences(value);
    expect([...found.assetIds]).toEqual([7]);
    expect([...found.pageScopeIds]).toEqual([4]);
  });

  it("maps them, leaving a reference-shaped value outside a target alone", () => {
    const mapped = remapPhisTransferReferences(value, { assets: new Map([[7, 70]]), pages: new Map([[4, 40]]) });
    expect(mapped.config.imageAssetId).toBe(70);
    expect(mapped.config.linkTarget.reference).toBe("v1s40");
    expect(mapped.config.other.reference).toBe("v1s4");
    expect(mapped.text).toBe("See phis:page/v1s40#top and ![x](phis:asset/70), not phis:asset/x.");
    expect(mapped.brand).toEqual({ assetId: 70, url: "/api/site/media/70/content?r=1" });
    expect(mapped.target.href).toBe("phis:page/v1s9");
    expect(() => remapPhisTransferReferences(value, { assets: new Map(), pages: new Map([[4, 40]]) })).toThrow(/Asset 7/);
  });

  it("re-mints a tree's draft ids and every mention of them, and keeps preset ids", () => {
    const a = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 3, sequence: 1 });
    const b = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 3, sequence: 2 });
    const preset = createPhiPresetCmsInstanceId({ domain: "page", ownerModuleId: "@x/y/modules/z", presetKey: "p", nodeKey: "n" });
    const tree = {
      page: { contentRootLayoutNodeId: a },
      layoutNodes: [{ id: a, parentLayoutNodeId: null }, { id: preset, parentLayoutNodeId: a }],
      contentWidgets: [{ id: b, parentLayoutNodeId: a, config: { signal: `cms:${b}:open`, text: `${a}x` } }],
      overlays: [],
    };
    const ids = collectPhisTreeDraftInstanceIds(tree, "page");
    expect(ids).toEqual([a, b].sort());
    const map = mintPhisDraftInstanceIds(ids, "page", 99, 5);
    const next = replacePhisInstanceIds(tree, map);
    expect(next.layoutNodes[1]!.id).toBe(preset);
    expect(next.page.contentRootLayoutNodeId).toBe(map.get(a));
    expect(next.contentWidgets[0]!.config.signal).toBe(`cms:${map.get(b)}:open`);
    expect(next.contentWidgets[0]!.config.text).toBe(`${a}x`);
  });
});

describe("site transfer format", () => {
  it("reads --parts in apply order and refuses unknown or repeated names", () => {
    expect(readPhisSiteTransferParts(undefined)).not.toContain("settings");
    expect(readPhisSiteTransferParts("pages,settings")).toEqual(["settings", "pages"]);
    expect(() => readPhisSiteTransferParts("pages,nope")).toThrow(/not a part/);
    expect(() => readPhisSiteTransferParts("pages,pages")).toThrow(/twice/);
  });

  it("sorts keys at every depth and fingerprints a package set regardless of order", () => {
    expect(stringifyPhisSiteTransfer({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 3 } }))
      .toBe('{\n  "a": {\n    "c": 3,\n    "d": [\n      {\n        "y": 2,\n        "z": 1\n      }\n    ]\n  },\n  "b": 1\n}\n');
    expect(computePhisModulePackagesFingerprint([{ name: "a", version: "1" }, { name: "b", version: "2" }]))
      .toBe(computePhisModulePackagesFingerprint([{ name: "b", version: "2" }, { name: "a", version: "1" }]));
  });
});
