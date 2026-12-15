import { describe, expect, it } from "vitest";

import { buildPhisModulePackages, readPhisSiteTransferFile } from "./format";

function file(parts: Record<string, unknown>, pages: Record<string, unknown> = {}) {
  return {
    format: "phis-site-transfer",
    version: 1,
    origin: `sha256:${"0".repeat(64)}`,
    sourceLocale: "en",
    modulePackages: buildPhisModulePackages([]),
    references: { assets: {}, pages },
    parts,
  };
}

function page(path: string | null, extra: Record<string, unknown> = {}) {
  return {
    area: "public",
    path,
    ownerModuleId: null,
    presetKey: null,
    meta: { title: null, description: null },
    tree: {},
    content: {},
    ...extra,
  };
}

describe("readPhisSiteTransferFile", () => {
  it("reads the live Theme's key, and refuses one the part does not hold or a part without it", () => {
    const themes = { default: { label: "Default", theme: {} }, dark: { label: null, theme: {} } };
    expect(readPhisSiteTransferFile(file({ theme: { version: 1, themes, live: "dark" } })).parts.theme?.live).toBe("dark");
    expect(readPhisSiteTransferFile(file({ theme: { version: 1, themes, live: null } })).parts.theme?.live).toBeNull();
    expect(() => readPhisSiteTransferFile(file({ theme: { version: 1, themes, live: "light" } })))
      .toThrow(/parts\.theme\.live names "light"/u);
    expect(() => readPhisSiteTransferFile(file({ theme: { version: 1, themes } })))
      .toThrow(/parts\.theme\.live must name/u);
  });

  it("reads Page paths as the Builder stores them and refuses two entries for one Page", () => {
    const read = readPhisSiteTransferFile(file({ pages: { version: 1, pages: [page("about/"), page("//team")] } }, {
      7: { area: "public", path: "contact/" },
    }));
    expect(read.parts.pages?.pages.map((entry) => entry.path)).toEqual(["/about", "/team"]);
    expect(read.references.pages["7"]).toEqual({ area: "public", path: "/contact" });

    expect(() => readPhisSiteTransferFile(file({ pages: { version: 1, pages: [page("/about"), page("about/")] } })))
      .toThrow(/parts\.pages\.pages\[1\] addresses the same Page as parts\.pages\.pages\[0\] \(public\/about\)/u);
    const preset = { ownerModuleId: "@phis/ui/modules/search", presetKey: "results" };
    expect(() => readPhisSiteTransferFile(file({ pages: { version: 1, pages: [page(null, preset), page(null, preset)] } })))
      .toThrow(/addresses the same Page/u);
    expect(() => readPhisSiteTransferFile(file({ pages: { version: 1, pages: [page("  ")] } })))
      .toThrow(/parts\.pages\.pages\[0\]\.path must be a path/u);
  });
});
