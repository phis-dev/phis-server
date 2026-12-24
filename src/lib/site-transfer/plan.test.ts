import { describe, expect, it } from "vitest";

import { buildPhisModulePackages, isPhisSiteTransferScopeName, readPhisSiteTransferFile } from "@phis/contracts/site-transfer";

import { planPhisSiteImport, type PhisSiteImportTarget } from "./plan";

const packages = buildPhisModulePackages([]);

const content = { meta: { title: null, description: null }, tree: {}, content: {} };
const file = readPhisSiteTransferFile({
  format: "phis-site-transfer",
  version: 2,
  origin: `sha256:${"0".repeat(64)}`,
  sourceLocale: "en",
  modulePackages: packages,
  references: { assets: {}, pages: {} },
  parts: {
    settings: { version: 1, name: "Acme", supportEmail: "a@acme.test", timeZone: "UTC", defaultLocale: "en", availableLocales: ["en"] },
    theme: { version: 1, themes: { default: { label: null, theme: {} } }, live: "default" },
    modules: { version: 1, areas: { public: { config: {} } } },
    structure: { version: 2, areas: { app: { tree: {}, content: {} } }, contents: [] },
    pages: {
      version: 2,
      contents: [],
      pages: [
        { area: "public", path: "/", ownerModuleId: null, presetKey: null, ...content },
        { area: "public", path: "/about/team", ownerModuleId: null, presetKey: null, ...content },
        { area: "app", path: null, ownerModuleId: "@acme/shop/modules/orders", presetKey: "list", ...content },
      ],
    },
    navigation: { version: 1, menus: { "public:header": { overlay: {} } } },
    translations: { version: 1, entries: [{ ctx: "", msg: "Hello", translations: {} }] },
  },
});

const target: PhisSiteImportTarget = {
  siteKey: "acme",
  sourceLocale: "en",
  sameOrigin: false,
  modulePackages: packages,
  locales: { available: ["en"], supported: ["en"] },
  current: {},
  assets: [],
  pages: [],
  openDrafts: [
    "modules:public", "navigation:public:header", "pages:app@@acme/shop/modules/orders#list", "pages:public/",
    "structure:app", "theme:default",
  ],
  ownedDraftRevisions: {},
  heldContents: new Map(),
};

const options = {
  parts: ["settings", "theme", "modules", "structure", "pages", "navigation", "translations"] as const,
  dryRun: true,
  publish: true,
  force: false,
  ignoreModuleFingerprint: false,
};

describe("the names an import plan prints", () => {
  it("are the names `--only` takes, and null for what has none", () => {
    const { report } = planPhisSiteImport(file, target, options);
    const names = [...report.scopes.flatMap((scope) => scope.scope ?? []), ...report.openDrafts];
    expect(names.filter((name) => !isPhisSiteTransferScopeName(name))).toEqual([]);
    expect(report.scopes.map((scope) => scope.scope)).toEqual(expect.arrayContaining([
      "theme:default", "modules:public", "structure:app", "pages:public/", "pages:public/about/team",
      "pages:app@@acme/shop/modules/orders#list", "navigation:public:header",
    ]));
    // The settings and the switch of the live Theme have no name: their part says what they are.
    expect(report.scopes.filter((scope) => scope.scope === null).map((scope) => scope.part)).toEqual(["settings", "theme"]);
    expect(report.openDrafts).toHaveLength(target.openDrafts.length);
  });

  it("asks no Module of a target no host has reported, which only the flag lets past", () => {
    const tree = { layoutNodes: [{ widgetType: "@acme/shop/modules/orders/widgets/list" }] };
    const running = { ...file, parts: { structure: { version: 2 as const, areas: { app: { tree, content: {} } }, contents: [] } } };
    const without = { ...target, modulePackages: null, openDrafts: [] };
    const { report } = planPhisSiteImport(running, without, { ...options, parts: ["structure"], ignoreModuleFingerprint: true });
    expect(report.missingModules).toEqual([]);
    expect(report.modulePackages.matches).toBe(false);
    expect(report.blockers).toEqual([]);
    expect(planPhisSiteImport(running, { ...without, modulePackages: packages }, { ...options, parts: ["structure"] })
      .report.missingModules).toEqual(["@acme/shop/modules/orders/widgets/list"]);
  });
});
