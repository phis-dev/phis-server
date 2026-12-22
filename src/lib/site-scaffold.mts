import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access, chmod, chown, cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { PHI_CMS_AREA_KEYS, type PhiCmsAreaKey } from "@phis/contracts/cms";

import { buildSiteModuleProjection, siteModuleClientProjectionFile } from "../cli/modules.mts";
import { toPhiRecord } from "./helpers/record.ts";
import { PHIS_SITE_CREDENTIAL_FILE, PHIS_SITE_CREDENTIAL_NAME } from "./site-credential-names.ts";
import { precompressStaticDirectory } from "./static-precompress.mts";

export const PHI_SITE_SCAFFOLD_VERSION = 3;

/**
 * The Areas with a route tree of their own: every Area of the registry (`PHI_CMS_AREAS`) but Public, whose
 * pages are the static tree and the catch-all. A Site gaining an Area gains its routes at the next reconcile.
 */
const AREAS = PHI_CMS_AREA_KEYS.filter((area): area is Exclude<PhiCmsAreaKey, "public"> => area !== "public");

/**
 * The two route trees, each under its own root Layout.
 *
 * `(site)` holds every route that reads the request: the Areas, the Public Area for a signed-in visitor
 * or a request with a query, and the refusal routes. `(static)` holds the Public Area as one anonymous
 * render per page, locale and colour scheme, which Next keeps and serves to every visitor the proxy sends
 * there. Two trees need two root Layouts, and Next allows that only with each inside a route group --
 * the request-reading document shell would otherwise sit above the static tree too. The doors to Core and
 * the crawler files render no document, so they stay outside both.
 */
const SITE_APP = "src/app/(site)";
const STATIC_APP = "src/app/(static)/static-render/[marker]/[mode]/[root]";

/**
 * What every static route file declares. `force-static` rather than `error`: the static loaders read no
 * request at all, and every read from Core is `no-store`, which `error` refuses outright. The minute is
 * the ceiling for what the change marker in the address does not see, such as a replaced Asset.
 */
const STATIC_SEGMENT_CONFIG = `export const dynamic = "force-static";\nexport const revalidate = 60;\n`;

/**
 * The two branches every Area is routed through, and how much of the Area each one draws.
 *
 * `(root)` answers the Area root and draws no Shell; `(pages)` answers everything below it and draws
 * the Area's own Regions. Both are route groups, so neither appears in a URL.
 */
const AREA_BRANCHES = [
  ["(root)", '"none"'],
  ["(pages)", '"shell"'],
] as const;
const ROOT_SLOTS = [
  ["drawer", "Drawer"],
  ["footerTop", "FooterTop"],
  ["headerBottom", "HeaderBottom"],
  ["hero", "Hero"],
  ["siderRight", "SiderRight"],
] as const;
/**
 * What a Page-owned slot stands at while the address belongs to another branch.
 *
 * Next holds one active segment per parallel slot beside the children segment, and this is what it puts
 * there when a client navigation leaves the branch the slot belongs to -- the Area root to a Page below
 * it, or one Area to the next. Without it the leaving branch's segment stays and is asked to serve an
 * address it was never resolved for. The file draws nothing, which is the answer rather than a
 * placeholder: a slot draws one Region of one Page, and the Layout beside it has already answered with a
 * status line.
 *
 * Only the two branch trees get one. The static tree's slots sit inside its catch-all, where a
 * `default.tsx` resolves to a route with `[...path]` in the middle -- refused at startup with
 * "Catch-all must be the last part of the URL", which takes the whole route manifest with it. Nothing
 * client-navigates there in any case; the proxy reaches that tree with a document request.
 */
const SLOT_DEFAULT = `import { createPhiNextAreaSlotDefault } from "@phis/ui/next/area-route";\n\nexport default createPhiNextAreaSlotDefault();\n`;
/** The name an Area's factories carry in `@phis/ui` (`createPhiIntraCmsSiteBridge`): its key, capitalised. */
const AREA_NAMES = Object.fromEntries(
  AREAS.map((area) => [area, `${area.charAt(0).toUpperCase()}${area.slice(1)}`]),
) as Readonly<Record<typeof AREAS[number], string>>;

export type PhiSiteScaffoldPackageManager = "pnpm" | "npm" | "yarn" | "bun";
export const PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS: readonly PhiSiteScaffoldPackageManager[] = ["pnpm", "npm", "yarn", "bun"];

/**
 * What `init` writes into `config/site-runtime.json`, and nothing else does.
 *
 * Only `init` takes it. The file is per instance and the Site owns it from then on, so `reconcile` has no
 * business knowing Core's address -- and a value it did not need is a value it could write over the right
 * one with. It holds no secret: the Site's key is its own file (`config/phis-site-credential`), which
 * `init` issues after the scaffold and the Site's unit loads as a credential.
 */
export type PhiSiteScaffoldRuntime = {
  publicBaseUrl: string;
  apiBaseUrl: string;
};

export type PhiSiteScaffoldContext = {
  siteKey: string;
  /**
   * The package manager an operator named. Absent, the Site's own is used -- see
   * `resolvePhiSitePackageManager` -- and no lockfile is touched.
   */
  packageManager?: PhiSiteScaffoldPackageManager;
  /**
   * The exact versions `package.json` pins: `@phis/ui` and what it was tested with, as
   * `resolvePhiSiteVersions` (site-versions.mts) chose them. The scaffold holds no versions of its own.
   * On `reconcile` they reach only a dependency the Site does not have: one it has keeps its own.
   */
  packageVersions: Readonly<Record<string, string>>;
  runtime?: PhiSiteScaffoldRuntime;
};
/**
 * What reconcile did to one file. `removed` is a file an earlier scaffold wrote and this one no longer
 * does, deleted because it was still exactly as written; `kept` is such a file the Site had changed, left
 * in place for its owner to move or delete.
 */
export type PhiSiteScaffoldChange = {
  path: string;
  action: "created" | "repaired" | "unchanged" | "removed" | "kept";
};
export type PhiSiteScaffoldResult = {
  version: number;
  root: string;
  packageManager: PhiSiteScaffoldPackageManager;
  changes: PhiSiteScaffoldChange[];
};
export type PhiSiteReleaseArtifact = {
  releaseId: string;
  path: string;
  buildId: string;
  /** Where Next put the app inside the standalone output, relative to the release; `""` at its top. */
  appDirectory: string;
};

const PACKAGE_MANAGER_VERSIONS: Record<PhiSiteScaffoldPackageManager, string> = {
  pnpm: "11.9.0",
  npm: "11.10.1",
  yarn: "4.9.4",
  bun: "1.2.23",
};
const LOCKFILES: Record<PhiSiteScaffoldPackageManager, readonly string[]> = {
  pnpm: ["pnpm-lock.yaml"],
  npm: ["package-lock.json"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
};

/**
 * The Node a Site runs on. Below 24.21 a React Flight render leaks through an Immediate that
 * `async_context` holds on to, and a Site under load runs out of memory; the server and its CLI declare
 * the same floor.
 */
const PHI_SITE_NODE_ENGINE = ">=24.21.0";

function hashContent(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The Area hosts, and the projection they are given.
 *
 * Each host takes what this Site installed as an argument. A Site build cannot redirect an import that
 * happens inside `@phis/ui`, so the value has to arrive from here -- these thirteen files are the whole
 * of the Skeleton's part in it, they are written once, and installing a Module never touches them again.
 * The thirteenth is the document shell: a Theme is site-wide, so the root reads the Theme blocks the Site
 * can follow from the installed union rather than from one Area's catalog.
 */
function runtimeModuleFiles() {
  const areas: readonly ("public" | typeof AREAS[number])[] = ["public", ...AREAS];
  const root = {
    "src/runtime-modules/root.ts":
      `import { createPhiNextRootLayout, createPhiNextRootMetadata } from "@phis/ui/next/root-route";\n\n`
      + `import { PHI_SITE_MODULES } from "@/generated/site-modules";\n`
      + `import { PHI_SITE_MODULE_FONTS } from "@/generated/site-modules-fonts";\n`
      + `import { PhiSiteOverlayZonesProvider } from "@/runtime-modules/overlay-zones-client";\n\n`
      + `/**\n`
      + ` * The document shell, given what this Site installed.\n`
      + ` *\n`
      + ` * The root reads the Theme blocks the Site can follow from the installed union -- a Theme is site-wide\n`
      + ` * -- and, like every Area host, takes the projection as an argument rather than reaching for it.\n`
      + ` */\n`
      + `export const PhiSiteRootLayout = createPhiNextRootLayout(\n`
      + `  PHI_SITE_MODULES,\n`
      + `  PHI_SITE_MODULE_FONTS,\n`
      + `  PhiSiteOverlayZonesProvider,\n`
      + `);\n\n`
      + `/** The head, from the same union: the Signet the followed Theme Set carries is a block like any other. */\n`
      + `export const generatePhiSiteRootMetadata = createPhiNextRootMetadata(PHI_SITE_MODULES);\n`,
    "src/runtime-modules/root-static.ts":
      `import { createPhiNextStaticRootLayout, createPhiNextStaticRootMetadata } from "@phis/ui/next/root-route";\n\n`
      + `import { PHI_SITE_MODULES } from "@/generated/site-modules";\n`
      + `import { PHI_SITE_MODULE_FONTS } from "@/generated/site-modules-fonts";\n`
      + `import { PhiSiteOverlayZonesProvider } from "@/runtime-modules/overlay-zones-client";\n\n`
      + `/**\n`
      + ` * The document shell of the static tree. The Public Area's Client boundary is mounted by the Area's\n`
      + ` * Layouts below it, as in the dynamic tree; mounted here, its Widget clients were split against the root\n`
      + ` * segment alone and each carried its own copy of what the Layouts load.\n`
      + ` */\n`
      + `export const PhiSiteStaticRootLayout = createPhiNextStaticRootLayout(\n`
      + `  PHI_SITE_MODULES,\n`
      + `  PHI_SITE_MODULE_FONTS,\n`
      + `  PhiSiteOverlayZonesProvider,\n`
      + `);\n\n`
      + `/** The head of the static tree, read from the published Site. */\n`
      + `export const generatePhiSiteStaticRootMetadata = createPhiNextStaticRootMetadata(PHI_SITE_MODULES);\n`,
    "src/runtime-modules/overlay-zones.ts":
      `"use server";\n\n`
      + `import { loadPhiCmsOverlayZones } from "@phis/ui/next/overlay-zones";\n\n`
      + `import { loadPhiSiteAreaBridge } from "@/runtime-modules/area-bridges";\n\n`
      + `/**\n`
      + ` * A closed Overlay's zones, rendered when it first opens.\n`
      + ` *\n`
      + ` * A Server Action, because the Site alone holds its Area bridges. Only \`overlay-zones-client.tsx\`\n`
      + ` * imports it; what it renders, and for whom, is decided in \`@phis/ui\`.\n`
      + ` */\n`
      + `export async function loadPhiSiteOverlayZones(request: unknown) {\n`
      + `  return loadPhiCmsOverlayZones(loadPhiSiteAreaBridge, request);\n`
      + `}\n`,
    "src/runtime-modules/root-error-page.ts":
      `"use server";\n\n`
      + `import { renderPhiCmsRootErrorPage } from "@phis/ui/next/root-error-page";\n\n`
      + `import { PHI_CMS_ROOT_ERROR_AREA } from "@/runtime-modules/root-error-area";\n\n`
      + `/**\n`
      + ` * The Site's error page, rendered once a refusal is on screen.\n`
      + ` *\n`
      + ` * A Server Action, because the Site alone holds its root error Area. The root refusal routes hand it to\n`
      + ` * their placeholder, with the page's build beside the code (a request of another build is answered with a\n`
      + ` * skew, not rendered); what it renders is decided in \`@phis/ui\`.\n`
      + ` */\n`
      + `export async function loadPhiSiteRootErrorPage(request: unknown) {\n`
      + `  return renderPhiCmsRootErrorPage(PHI_CMS_ROOT_ERROR_AREA, request);\n`
      + `}\n`,
    "src/runtime-modules/overlay-zones-client.tsx":
      `"use client";\n\n`
      + `import { createPhiOverlayZonesLoaderProvider } from "@phis/ui/next/overlay-zones-client";\n\n`
      + `import { loadPhiSiteOverlayZones } from "@/runtime-modules/overlay-zones";\n\n`
      + `/**\n`
      + ` * The Overlay zones Action, imported here and nowhere on the server side.\n`
      + ` *\n`
      + ` * Imported by a root layout, the Action would bring every Area's bridge into that layout's graph and\n`
      + ` * every Area's Widget clients onto every page. From this Client file the page holds a reference only.\n`
      + ` */\n`
      + `export const PhiSiteOverlayZonesProvider = createPhiOverlayZonesLoaderProvider(loadPhiSiteOverlayZones);\n`,
  };
  const bridges = {
    "src/runtime-modules/area-bridges.ts":
      `import type { PhiSiteAreaBridgeLoader } from "@phis/ui/next/route-handlers";\n\n`
      + `/**\n`
      + ` * The Bridge of one Area, loaded rather than imported.\n`
      + ` *\n`
      + ` * A Bridge carries its Area's server catalog, and that catalog names the Area's Widget plugins, so a\n`
      + ` * static import of all six puts every Area's Builder and Admin Clients into whatever graph reaches\n`
      + ` * this file. The \`/api/site\` door answers every request and learns from the path whether a Bridge\n`
      + ` * is wanted at all.\n`
      + ` *\n`
      + ` * An Area this Site does not host answers null, and the caller refuses rather than guessing.\n`
      + ` */\n`
      + `export const loadPhiSiteAreaBridge: PhiSiteAreaBridgeLoader = async (area) => {\n`
      + `  switch (area) {\n`
      + areas.map((area) =>
        `    case "${area}":\n      return (await import("@/runtime-modules/${area}")).PHI_${area.toUpperCase()}_CMS_SITE_BRIDGE;\n`,
      ).join("")
      + `    default:\n      return null;\n  }\n};\n`,
  };
  return Object.assign(root, bridges, Object.fromEntries(areas.flatMap((area) => {
    const name = area === "public" ? "Public" : AREA_NAMES[area];
    const upper = area.toUpperCase();
    return [
      [
        `src/runtime-modules/${area}.ts`,
        `import { createPhi${name}CmsSiteBridge } from "@phis/ui/next/areas/${area}";\n\n`
        + `import { PHI_SITE_MODULES } from "@/generated/site-modules";\n\n`
        + `export const PHI_${upper}_CMS_SITE_BRIDGE = createPhi${name}CmsSiteBridge(PHI_SITE_MODULES);\n`,
      ],
      [
        `src/runtime-modules/${area}-client.tsx`,
        `"use client";\n\n`
        + `import { createPhi${name}RuntimeModuleClientBoundary } from "@phis/ui/next/areas/${area}-client";\n\n`
        + `import { PHI_SITE_MODULES_CLIENT } from "@/generated/site-modules-client-${area}";\n`
        // Only the Builder hosts authoring; every other Area must not reach that half of the projection.
        + (area === "builder"
          ? `import { PHI_SITE_MODULES_AUTHORING_CLIENT } from "@/generated/site-modules-authoring-client";\n\n`
            + `export const Phi${name}RuntimeModuleClientBoundary =\n`
            + `  createPhi${name}RuntimeModuleClientBoundary(PHI_SITE_MODULES_CLIENT, PHI_SITE_MODULES_AUTHORING_CLIENT);\n`
          : `\nexport const Phi${name}RuntimeModuleClientBoundary =\n`
            + `  createPhi${name}RuntimeModuleClientBoundary(PHI_SITE_MODULES_CLIENT);\n`),
      ],
    ];
  })));
}

/**
 * The projection itself, scaffolded empty and rewritten by `phis module`.
 *
 * Preserved on reconcile like `config/site-runtime.json`: it holds what an operator installed, and
 * regenerating the Skeleton must not silently uninstall a Site's Modules.
 */
export const PHI_SITE_MODULE_PROJECTION_FILES = [
  "src/generated/site-modules.ts",
  ...PHI_CMS_AREA_KEYS.map(siteModuleClientProjectionFile),
  "src/generated/site-modules-authoring-client.ts",
  "src/generated/site-modules-fonts.ts",
  "src/generated/site-module-packages.json",
] as const;

/**
 * The ignore file a generated Site starts with.
 *
 * `config/phis-site-credential` is the reason it is scaffolded at all rather than left to the operator: it
 * is the Site's key, and a Site whose first commit includes it has published a credential before anyone
 * looked. `config/site-runtime.json` is per instance. The build outputs are the ordinary rest.
 *
 * It is written once and never repaired, on the same terms as the runtime config -- a Site that adds
 * its own entries owns the file from then on.
 */
const PHI_SITE_GITIGNORE = [
  "node_modules/",
  ".next/",
  "dist/",
  "build/",
  "tsconfig.tsbuildinfo",
  "config/site-runtime.json",
  PHIS_SITE_CREDENTIAL_FILE,
  // The Server Actions key every build of the Site shares (`phis update`), a secret as the key above.
  "config/next-server-actions-key",
  // Build output of `phis update`, one directory per release; nothing in it belongs in the history.
  ".phis/releases/",
  // The build files of the last releases, which the web server sends (`phis site static`).
  "static-pool/",
  /*
   * The Module projection. It is what an operator installed, rewritten by `phis module` from the desired
   * state in the phis root, so it is build state: committed, it would make every installation a commit
   * of the Site's source and put Module names into a tree that is meant to know none.
   */
  "src/generated/",
  "*.log",
  "",
].join("\n");

/** Written on `init`, left alone on `reconcile`: the Site owns these once they exist. */
const PHI_SITE_OWNED_AFTER_INIT: readonly string[] = [
  "config/site-runtime.json",
  ".gitignore",
  ...PHI_SITE_MODULE_PROJECTION_FILES,
];

/**
 * What the root error routes rebuild before they render.
 *
 * Both halves are loaded rather than imported outright. These routes are the fallback boundary for the
 * whole app, so whatever this value reaches joins every route's Client manifest and every page's chunk
 * group -- the Bridge as much as the Boundary, because a Bridge carries its Area's server catalog and
 * that catalog names the Widget plugins. Public answers for every Area, and no Area carries refusal
 * routes of its own -- see the generated comment below for why one there could never catch anything.
 */
function rootErrorAreaFile() {
  return {
    "src/runtime-modules/root-error-area.tsx":
      `import dynamic from "next/dynamic";\n\n`
      + `import type { PhiNextRootErrorArea } from "@phis/ui/next/area-route";\n\n`
      + `/**\n`
      + ` * What the root error routes rebuild before they render.\n`
      + ` *\n`
      + ` * Both halves are loaded rather than imported outright. These routes are the fallback boundary for the\n`
      + ` * whole app, so whatever this value reaches joins every route's Client manifest and every page's chunk\n`
      + ` * group -- the Bridge as much as the Boundary, because a Bridge carries its Area's server catalog and\n`
      + ` * that catalog names the Widget plugins.\n`
      + ` *\n`
      + ` * Public answers for every Area, and these are the only refusal routes the Site has. One placed\n`
      + ` * inside an Area could never catch anything: existence is decided by the Area's shell rather than\n`
      + ` * by the Page, because deciding it below the shell arrives after the flush and answers 200 instead\n`
      + ` * of 404. The shell is the thrower, so the refusal is always caught above it.\n`
      + ` *\n`
      + ` * The 500 is not among them and needs none of this. It is reached once rendering has already\n`
      + ` * failed, so it resolves nothing and rebuilds nothing: a fixed page at \`src/app/global-error.tsx\`.\n`
      + ` */\n`
      + `export const PHI_CMS_ROOT_ERROR_AREA: PhiNextRootErrorArea = {\n`
      + `  loadBridge: () =>\n`
      + `    import("@/runtime-modules/public").then((m) => m.PHI_PUBLIC_CMS_SITE_BRIDGE),\n`
      + `  Boundary: dynamic(() =>\n`
      + `    import("@/runtime-modules/public-client").then((m) => m.PhiPublicRuntimeModuleClientBoundary),\n`
      + `  ),\n`
      + `};\n`,
  };
}

function siteModuleProjectionFiles() {
  // Exactly what `phis module` writes for no Modules, so the first `module add` changes only the lists.
  const { server, clients, authoringClient, fonts, packages } = buildSiteModuleProjection([], [], new Map());
  return {
    "src/generated/site-modules.ts": server,
    ...Object.fromEntries(PHI_CMS_AREA_KEYS.map((area) =>
      [siteModuleClientProjectionFile(area), clients[area]])),
    "src/generated/site-modules-authoring-client.ts": authoringClient,
    "src/generated/site-modules-fonts.ts": fonts,
    "src/generated/site-module-packages.json": packages,
  };
}

/**
 * One Area's routes, split into the branch that answers its root and the branch that answers every
 * page inside it.
 *
 * The root of an Area draws no Shell: it is either a landing page, whose point is to arrive without the
 * Area's chrome and its cost, or a redirect, which draws nothing at all. Making that two branches
 * rather than a condition inside one Layout is what lets Next mount and unmount the Shell on a client
 * navigation across the boundary -- a Layout that stayed would keep drawing chrome the branch no longer
 * has. The Area's own Layout keeps the guards, the providers and the Overlays, so crossing that
 * boundary rebuilds the Shell without rebuilding the Area.
 *
 * Both branches call the same factories; only `chrome` and the catch-all differ. The optional catch-all
 * cannot stay: it would match the Area root as well and collide with the root branch's own page.
 */
function staticAreaFiles(area: typeof AREAS[number]) {
  const name = AREA_NAMES[area];
  const upper = area.toUpperCase();
  const bridge = `PHI_${upper}_CMS_SITE_BRIDGE`;
  const areaPage = `import { ${bridge} } from "@/runtime-modules/${area}";\nimport { createPhiNextStaticAreaPage } from "@phis/ui/next/area-route";\n\nexport const dynamic = "force-dynamic";\n\nconst route = createPhiNextStaticAreaPage("${area}", ${bridge});\n\nexport const generateMetadata = route.generateMetadata;\nexport default route.Page;\n`;
  const files: Record<string, string> = {
    [`${SITE_APP}/${area}/layout.tsx`]: `import { ${bridge} } from "@/runtime-modules/${area}";\nimport { createPhiNextStaticAreaBoundary } from "@phis/ui/next/area-route";\nimport { Phi${name}RuntimeModuleClientBoundary } from "@/runtime-modules/${area}-client";\n\nexport const dynamic = "force-dynamic";\n\nexport default createPhiNextStaticAreaBoundary("${area}", ${bridge}, Phi${name}RuntimeModuleClientBoundary);\n`,
    [`${SITE_APP}/${area}/(root)/page.tsx`]: areaPage,
    [`${SITE_APP}/${area}/(pages)/[...path]/page.tsx`]: areaPage,
  };
  for (const [group, chrome] of AREA_BRANCHES) {
    files[`${SITE_APP}/${area}/${group}/layout.tsx`] = `import { ${bridge} } from "@/runtime-modules/${area}";\nimport { createPhiNextStaticAreaLayout } from "@phis/ui/next/area-route";\n\nexport const dynamic = "force-dynamic";\n\nexport default createPhiNextStaticAreaLayout("${area}", ${bridge}, ${chrome});\n`;
  }
  for (const [slot, regionType] of ROOT_SLOTS) {
    const slotPage = `import { PhiCmsRegionType } from "@phis/ui/cms/root-slot-page";\n\nimport { ${bridge} } from "@/runtime-modules/${area}";\nimport { createPhiNextStaticAreaSlotPage } from "@phis/ui/next/area-route";\n\nexport const dynamic = "force-dynamic";\n\nexport default createPhiNextStaticAreaSlotPage(\n  "${area}",\n  ${bridge},\n  PhiCmsRegionType.${regionType},\n);\n`;
    files[`${SITE_APP}/${area}/(root)/@${slot}/page.tsx`] = slotPage;
    files[`${SITE_APP}/${area}/(pages)/@${slot}/[...path]/page.tsx`] = slotPage;
    files[`${SITE_APP}/${area}/(root)/@${slot}/default.tsx`] = SLOT_DEFAULT;
    files[`${SITE_APP}/${area}/(pages)/@${slot}/default.tsx`] = SLOT_DEFAULT;
  }
  return files;
}

/**
 * The Public Area's routes. Same two branches as every other Area, addressed by locale rather than by
 * an Area segment -- so `/de` is its root and draws no Shell, exactly as `/builder` is the Builder's.
 */
function dynamicRootFiles() {
  const rootPage = `import { createPhiNextDynamicRootPage } from "@phis/ui/next/area-route";\nimport { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n\nexport const dynamic = "force-dynamic";\n\nconst route = createPhiNextDynamicRootPage(PHI_PUBLIC_CMS_SITE_BRIDGE);\n\nexport const generateMetadata = route.generateMetadata;\nexport default route.Page;\n`;
  const files: Record<string, string> = {
    [`${SITE_APP}/[root]/layout.tsx`]: `import { createPhiNextDynamicRootBoundary } from "@phis/ui/next/area-route";\nimport { PhiPublicRuntimeModuleClientBoundary } from "@/runtime-modules/public-client";\nimport { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n\nexport const dynamic = "force-dynamic";\n\nexport default createPhiNextDynamicRootBoundary(\n  PHI_PUBLIC_CMS_SITE_BRIDGE,\n  PhiPublicRuntimeModuleClientBoundary,\n);\n`,
    [`${SITE_APP}/[root]/(root)/page.tsx`]: rootPage,
    [`${SITE_APP}/[root]/(pages)/[...path]/page.tsx`]: rootPage,
  };
  for (const [group, chrome] of AREA_BRANCHES) {
    files[`${SITE_APP}/[root]/${group}/layout.tsx`] = `import { createPhiNextDynamicRootLayout } from "@phis/ui/next/area-route";\nimport { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n\nexport const dynamic = "force-dynamic";\n\nexport default createPhiNextDynamicRootLayout(PHI_PUBLIC_CMS_SITE_BRIDGE, ${chrome});\n`;
  }
  for (const [slot, regionType] of ROOT_SLOTS) {
    const slotPage = `import { PhiCmsRegionType } from "@phis/ui/cms/root-slot-page";\nimport { createPhiNextDynamicRootSlotPage } from "@phis/ui/next/area-route";\nimport { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n\nexport const dynamic = "force-dynamic";\n\nexport default createPhiNextDynamicRootSlotPage(\n  PHI_PUBLIC_CMS_SITE_BRIDGE,\n  PhiCmsRegionType.${regionType},\n);\n`;
    files[`${SITE_APP}/[root]/(root)/@${slot}/page.tsx`] = slotPage;
    files[`${SITE_APP}/[root]/(pages)/@${slot}/[...path]/page.tsx`] = slotPage;
    files[`${SITE_APP}/[root]/(root)/@${slot}/default.tsx`] = SLOT_DEFAULT;
    files[`${SITE_APP}/[root]/(pages)/@${slot}/default.tsx`] = SLOT_DEFAULT;
  }
  return files;
}

/**
 * The Public Area's static tree: the same two branches as `[root]`, reading nothing from the request.
 *
 * The proxy rewrites an anonymous read without a query to `/static-render/<marker>/<mode>/<locale>/...`
 * (`@phis/ui/next/site-proxy`). Its Layouts sit inside the catch-all, where they are given the page's
 * segments -- the dynamic tree's Layouts derive them from a request header this tree may not read. The
 * refusal route is given no params, so it reads the locale from \`next/root-params\`.
 */
function staticPublicFiles() {
  const bridgeImport = `import { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n`;
  // The Public Client boundary sits in the Area's Layouts and its not-found page, not in the root (root-static.ts).
  const publicBoundaryImport = `import { PhiPublicRuntimeModuleClientBoundary } from "@/runtime-modules/public-client";\n`;
  const noParams = `export async function generateStaticParams() {\n  return [];\n}\n`;
  const page = `import { createPhiNextStaticPublicPage } from "@phis/ui/next/area-route";\n${bridgeImport}\n${STATIC_SEGMENT_CONFIG}${noParams}\nconst route = createPhiNextStaticPublicPage(PHI_PUBLIC_CMS_SITE_BRIDGE);\n\nexport const generateMetadata = route.generateMetadata;\nexport default route.Page;\n`;
  const files: Record<string, string> = {
    [`${STATIC_APP}/layout.tsx`]: `import { generatePhiSiteStaticRootMetadata, PhiSiteStaticRootLayout } from "@/runtime-modules/root-static";\n\nimport "@/app/globals.css";\n\n${STATIC_SEGMENT_CONFIG}${noParams}\nexport const generateMetadata = generatePhiSiteStaticRootMetadata;\nexport default PhiSiteStaticRootLayout;\n`,
    [`${STATIC_APP}/not-found.tsx`]: `import { root } from "next/root-params";\nimport { createPhiNextStaticPublicNotFound } from "@phis/ui/next/area-route";\n${bridgeImport}${publicBoundaryImport}\nconst PhiStaticPublicNotFound = createPhiNextStaticPublicNotFound(\n  PHI_PUBLIC_CMS_SITE_BRIDGE,\n  PhiPublicRuntimeModuleClientBoundary,\n);\n\nexport default async function StaticPublicNotFound() {\n  return <PhiStaticPublicNotFound locale={await root()} />;\n}\n`,
    [`${STATIC_APP}/(root)/page.tsx`]: page,
    [`${STATIC_APP}/(pages)/[...path]/page.tsx`]: page,
    [`${STATIC_APP}/(root)/layout.tsx`]: `import { createPhiNextStaticPublicLayout } from "@phis/ui/next/area-route";\n${bridgeImport}${publicBoundaryImport}\n${STATIC_SEGMENT_CONFIG}\nexport default createPhiNextStaticPublicLayout(\n  PHI_PUBLIC_CMS_SITE_BRIDGE,\n  "none",\n  PhiPublicRuntimeModuleClientBoundary,\n);\n`,
    [`${STATIC_APP}/(pages)/[...path]/layout.tsx`]: `import { createPhiNextStaticPublicLayout } from "@phis/ui/next/area-route";\n${bridgeImport}${publicBoundaryImport}\n${STATIC_SEGMENT_CONFIG}\nexport default createPhiNextStaticPublicLayout(\n  PHI_PUBLIC_CMS_SITE_BRIDGE,\n  "shell",\n  PhiPublicRuntimeModuleClientBoundary,\n);\n`,
  };
  for (const [slot, regionType] of ROOT_SLOTS) {
    const slotPage = `import { PhiCmsRegionType } from "@phis/ui/cms/root-slot-page";\nimport { createPhiNextStaticPublicSlotPage } from "@phis/ui/next/area-route";\n${bridgeImport}\n${STATIC_SEGMENT_CONFIG}\nexport default createPhiNextStaticPublicSlotPage(\n  PHI_PUBLIC_CMS_SITE_BRIDGE,\n  PhiCmsRegionType.${regionType},\n);\n`;
    files[`${STATIC_APP}/(root)/@${slot}/page.tsx`] = slotPage;
    files[`${STATIC_APP}/(pages)/[...path]/@${slot}/page.tsx`] = slotPage;
  }
  return files;
}

/**
 * The doors a Site opens to Core, each forwarding and deciding nothing.
 *
 * `addons` is how a Module half reaches the Add-on half it ships with: the Add-on API lives on Core at
 * `/api/v1/addons/*`, and a Site that proxied only `/api/site` and `/api/auth` left every such call at
 * its own 404 page. Short outside and versioned upstream, exactly as `auth` already is.
 */
function proxyRoute(kind: "auth" | "site" | "addons" | "hooks") {
  const factory = kind === "auth"
    ? "buildPhiAuthProxyHandlers"
    : kind === "addons"
      ? "buildPhiAddonProxyHandlers"
      : kind === "hooks"
        ? "buildPhiHookProxyHandlers"
        : "buildPhiSiteProxyHandlers";
  // The hooks door faces outward: what arrives on it came from the open internet and must not pick up
  // a claim to have come from inside on the way through.
  const headerOptions = kind === "hooks" ? ", { internalToken: false }" : "";
  // The Site door hands over its Bridges, because a few paths under `/api/site` are answered from this
  // Site's own Modules rather than upstream. Which ones is @phis/ui's to decide and to revise; a Site's
  // route files are written once and then belong to the installation.
  const bridgeImport = kind === "site"
    ? `import { loadPhiSiteAreaBridge } from "@/runtime-modules/area-bridges";\n`
    : "";
  const bridgeOption = kind === "site" ? `  loadAreaBridge: loadPhiSiteAreaBridge,\n` : "";
  return `import { ${factory} } from "@phis/ui/next/route-handlers";\n\nimport {\n  buildPhiNextProxyHeaders,\n  getPhiNextUpstreamBaseUrl,\n  getPhiNextProxyTimeoutMs,\n} from "@phis/ui/next/proxy-runtime";\n${bridgeImport}\nexport const dynamic = "force-dynamic";\nexport const runtime = "nodejs";\n\nconst handlers = ${factory}({\n  upstreamBaseUrl: getPhiNextUpstreamBaseUrl(),\n  timeoutMs: getPhiNextProxyTimeoutMs(),\n  logLabel: "[phi-site][/api/${kind} proxy]",\n  missingBaseUrlMessage: "Missing phis.apiBaseUrl for /api/${kind} proxy.",\n  buildHeaders: (request) => buildPhiNextProxyHeaders(request, "phi-site-${kind}-proxy/1.0"${headerOptions}),\n${bridgeOption}});\n\nexport const GET = handlers.GET;\nexport const POST = handlers.POST;\nexport const PUT = handlers.PUT;\nexport const PATCH = handlers.PATCH;\nexport const DELETE = handlers.DELETE;\nexport const OPTIONS = handlers.OPTIONS;\n`;
}

function packageJson(context: PhiSiteScaffoldContext, manager: PhiSiteScaffoldPackageManager) {
  const versions = context.packageVersions;
  if (!versions["@phis/ui"]) throw new Error("The Site scaffold needs the @phis/ui version to pin.");
  return `${JSON.stringify({
    name: context.siteKey,
    version: "0.1.0",
    type: "module",
    private: true,
    scripts: {
      dev: "NEXT_TELEMETRY_DISABLED=1 next dev --hostname 0.0.0.0",
      build: "NEXT_TELEMETRY_DISABLED=1 next build",
      start: "NEXT_TELEMETRY_DISABLED=1 next start",
      typecheck: "tsc --noEmit",
    },
    dependencies: Object.fromEntries(Object.entries(versions).filter(([key]) => !key.startsWith("@types/") && key !== "typescript")),
    devDependencies: Object.fromEntries(Object.entries(versions).filter(([key]) => key.startsWith("@types/") || key === "typescript")),
    engines: { node: PHI_SITE_NODE_ENGINE },
    packageManager: `${manager}@${PACKAGE_MANAGER_VERSIONS[manager]}`,
  }, null, 2)}\n`;
}

/**
 * The files the scaffold writes.
 *
 * `config/site-runtime.json` is among them only when the context carries the runtime values, which only
 * `init` passes.
 */
export function buildPhiSiteScaffoldFiles(
  context: PhiSiteScaffoldContext,
  manager: PhiSiteScaffoldPackageManager = context.packageManager ?? "npm",
) {
  const files: Record<string, string> = {
    ...runtimeModuleFiles(),
    ...siteModuleProjectionFiles(),
    ...rootErrorAreaFile(),
    ...dynamicRootFiles(),
    ...staticPublicFiles(),
    ...Object.assign({}, ...AREAS.map(staticAreaFiles)),
    [`${SITE_APP}/layout.tsx`]: `import { generatePhiSiteRootMetadata, PhiSiteRootLayout } from "@/runtime-modules/root";\n\nimport "@/app/globals.css";\n\nexport const dynamic = "force-dynamic";\n\nexport const generateMetadata = generatePhiSiteRootMetadata;\nexport default PhiSiteRootLayout;\n`,
    [`${SITE_APP}/page.tsx`]: `import { PhiNextSiteIndexPage } from "@phis/ui/next/root-route";\n\nexport const dynamic = "force-dynamic";\nexport default PhiNextSiteIndexPage;\n`,
    "src/app/globals.css": "/* Site-specific global overrides may be added here. */\n",
    ".gitignore": PHI_SITE_GITIGNORE,
    [`${SITE_APP}/not-found.tsx`]: `import { createPhiNextRootErrorPage } from "@phis/ui/next/area-route";\nimport { loadPhiSiteRootErrorPage } from "@/runtime-modules/root-error-page";\n\nexport default createPhiNextRootErrorPage(404, loadPhiSiteRootErrorPage);\n`,
    [`${SITE_APP}/forbidden.tsx`]: `import { createPhiNextRootErrorPage } from "@phis/ui/next/area-route";\nimport { loadPhiSiteRootErrorPage } from "@/runtime-modules/root-error-page";\n\nexport default createPhiNextRootErrorPage(403, loadPhiSiteRootErrorPage);\n`,
    [`${SITE_APP}/unauthorized.tsx`]: `import { createPhiNextRootErrorPage } from "@phis/ui/next/area-route";\nimport { loadPhiSiteRootErrorPage } from "@/runtime-modules/root-error-page";\n\nexport default createPhiNextRootErrorPage(401, loadPhiSiteRootErrorPage);\n`,
    /*
     * The 500, and the only refusal route that is not a Page.
     *
     * It sits outside both route groups because it is the boundary of last resort: the root Layouts
     * are plausible throwers themselves, and a boundary below a Layout does not catch that Layout.
     * Being outermost, it replaces the document -- so it renders its own `<html>`, asks the CMS for
     * nothing, and there is no `/error/500` preset for a Site to edit in its stead.
     */
    "src/app/global-error.tsx": `"use client";\n\nexport { PhiNextGlobalErrorPage as default } from "@phis/ui/next/global-error";\n`,
    "src/proxy.ts": `import type { NextRequest } from "next/server";\nimport { proxyPhiNextSiteRequest } from "@phis/ui/next/site-proxy";\n\nexport function proxy(request: NextRequest) {\n  return proxyPhiNextSiteRequest(request);\n}\n\n/*\n * Every path but the two that carry a file's bytes: a CDN upload part and a Media upload streamed\n * through Core (a Local Storage Profile). Next copies a body the proxy sees and cuts it at\n * proxyClientMaxBodySize (10 MiB); the proxy only strips x-locale on backend paths, so leaving these\n * out costs nothing.\n */\nexport const config = {\n  matcher: "/((?!api/site/admin/cdn/uploads/[^/]+/parts/|api/site/media/uploads/[^/]+$).*)",\n};\n`,
    "src/app/api/auth/[[...path]]/route.ts": proxyRoute("auth"),
    "src/app/api/site/[[...path]]/route.ts": proxyRoute("site"),
    "src/app/api/addons/[[...path]]/route.ts": proxyRoute("addons"),
    "src/app/api/hooks/[[...path]]/route.ts": proxyRoute("hooks"),
    [`${SITE_APP}/builder/api/[[...path]]/route.ts`]: `export { POST } from "@phis/ui/builder-api-route";\n\nexport const dynamic = "force-dynamic";\nexport const runtime = "nodejs";\n`,
    "src/app/sitemap.xml/route.ts": `import { buildPhiSitemapRouteHandler } from "@phis/ui/next/seo-routes";\nimport { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n\nexport const dynamic = "force-dynamic";\nexport const runtime = "nodejs";\nexport const GET = buildPhiSitemapRouteHandler({ bridge: PHI_PUBLIC_CMS_SITE_BRIDGE });\n`,
    "src/app/robots.txt/route.ts": `import { buildPhiRobotsRouteHandler } from "@phis/ui/next/seo-routes";\nimport { PHI_PUBLIC_CMS_SITE_BRIDGE } from "@/runtime-modules/public";\n\nexport const dynamic = "force-dynamic";\nexport const runtime = "nodejs";\nexport const GET = buildPhiRobotsRouteHandler({ bridge: PHI_PUBLIC_CMS_SITE_BRIDGE });\n`,
    "next.config.ts": `import type { NextConfig } from "next";\nimport { withPhiNextConfig } from "@phis/ui/next/config";\n\nconst siteModulePackages = require("./src/generated/site-module-packages.json") as string[];\n\nconst nextConfig: NextConfig = {\n  output: "standalone",\n  reactStrictMode: true,\n  images: { localPatterns: [{ pathname: "/api/site/media/**" }] },\n  // Rendered Public pages live in this process's memory, addressed by the Site's change marker.\n  cacheHandler: require.resolve("@phis/ui/next/cache-handler"),\n  cacheMaxMemorySize: 0,\n  experimental: {\n    authInterrupts: true,\n    // A cached page the browser already holds is asked for again after this long, so a publish reaches an open tab.\n    staleTimes: { static: 30 },\n  },\n  // The installed Module packages, written by \`phis module\`; one from a tarball is compiled only when named.\n  transpilePackages: ["@phis/ui", ...siteModulePackages],\n};\n// Ant Design's structure, generated from the Ant Design installed here.\nexport default withPhiNextConfig(nextConfig, { dir: __dirname });\n`,
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { target: "ES2022", lib: ["dom", "dom.iterable", "esnext"], allowJs: false, skipLibCheck: true, strict: true, noEmit: true, esModuleInterop: true, module: "esnext", moduleResolution: "bundler", resolveJsonModule: true, isolatedModules: true, jsx: "react-jsx", incremental: true, plugins: [{ name: "next" }], paths: { "@/*": ["./src/*"] } }, include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"], exclude: ["node_modules"] }, null, 2)}\n`,
    "package.json": packageJson(context, manager),
    // Canonical, so it holds nothing that differs per instance: the address is filled in where the Site
    // runs. The key is no part of it (`config/phis-site-credential`, loaded by the Site's unit).
    "config/site-runtime.example.json": `${JSON.stringify({ site: { key: context.siteKey, publicUrl: "" }, phis: { apiBaseUrl: "" }, network: { internalApiTimeoutMs: 8000 } }, null, 2)}\n`,
  };
  if (context.runtime) {
    files["config/site-runtime.json"] = `${JSON.stringify({ site: { key: context.siteKey, publicUrl: context.runtime.publicBaseUrl }, phis: { apiBaseUrl: context.runtime.apiBaseUrl }, network: { internalApiTimeoutMs: 8000 } }, null, 2)}\n`;
  }
  return files;
}

async function exists(target: string) {
  try { await access(target); return true; } catch { return false; }
}

/**
 * The files the scaffold writes that are the Site's own: `config/site-runtime.json` names where Core
 * listens. Readable by their owner alone, the account the Site runs as. (The Site's key,
 * `config/phis-site-credential`, is written by `init` itself, 0600, never by the scaffold.)
 */
const PHI_SITE_SECRET_FILES: readonly string[] = ["config/site-runtime.json"];

type PhiFileOwner = { uid: number; gid: number };

/**
 * Makes `directory` and the parents it lacks; as root, hands every directory it made to `owner`, so a Site
 * whose tree `phis init` or `phis reconcile` wrote as root is still its own account's to build in.
 */
async function mkdirOwned(directory: string, owner: PhiFileOwner | null | undefined) {
  const first = await mkdir(directory, { recursive: true });
  if (!first || !owner || process.getuid?.() !== 0) return;
  for (let current = directory; ; current = path.dirname(current)) {
    await chown(current, owner.uid, owner.gid);
    if (current === first || path.dirname(current) === current) return;
  }
}

/**
 * Writes by renaming a fresh file over the old one, so the old one's mode would be lost: a secret file
 * is created 0600 here rather than corrected afterwards, and a temp file an interrupted write left
 * behind is removed first, because `mode` applies only to a file the write creates. The rename hands the
 * file to whoever wrote it; a write as root gives it `owner` instead -- every file the scaffold writes in a
 * Site's tree, and the directories it makes for them -- so a Site running as its own account can read a
 * file only its owner may, and change and build what `init` or `reconcile` wrote as root.
 */
async function writeAtomic(target: string, content: string, options: { mode?: number; owner?: PhiFileOwner | null } = {}) {
  await mkdirOwned(path.dirname(target), options.owner);
  const temporary = `${target}.phis-tmp-${process.pid}`;
  await rm(temporary, { force: true });
  await writeFile(temporary, content, { encoding: "utf8", ...(options.mode === undefined ? {} : { mode: options.mode }) });
  if (options.mode !== undefined) await chmod(temporary, options.mode);
  if (options.owner && process.getuid?.() === 0) await chown(temporary, options.owner.uid, options.owner.gid);
  await rename(temporary, target);
}

/**
 * Who a secret file belongs to: the owner of the file it replaces, else of the nearest directory that
 * existed before this run -- the Site root, or the configured Sites root `init` creates it in, which
 * `phis install` made for the account the Sites run as.
 */
async function readFileOwner(target: string): Promise<PhiFileOwner | null> {
  try {
    const info = await stat(target);
    return { uid: info.uid, gid: info.gid };
  } catch {
    return null;
  }
}

async function nearestExistingOwner(directory: string): Promise<PhiFileOwner | null> {
  let current = directory;
  while (true) {
    const owner = await readFileOwner(current);
    if (owner) return owner;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readJsonRecord(target: string) {
  try {
    const value = JSON.parse(await readFile(target, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * The Site's `package.json` with what the scaffold needs added to it.
 *
 * Adds, and does not reset. A dependency, script or field the Site already has keeps the Site's value:
 * the scaffold's versions are what a new Site starts from, not a floor an existing one is pulled back to
 * -- a Site that moved `@phis/ui` on would otherwise lose it on every `update`. A dependency counts as
 * present in either section, so moving one to `devDependencies` is not undone either.
 *
 * Two values are the scaffold's rather than the Site's. `engines.node` is a runtime requirement, and a
 * Site declaring an older floor would install on a Node that leaks under rendering. `packageManager`
 * follows a manager the operator named explicitly; otherwise the Site's own field stays.
 */
function mergePackageJson(
  current: Record<string, unknown>,
  canonicalText: string,
  explicitManager: PhiSiteScaffoldPackageManager | undefined,
) {
  const canonical = JSON.parse(canonicalText) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(canonical)) {
    if (!(key in merged)) merged[key] = value;
  }
  merged.scripts = { ...toPhiRecord(current.scripts) };
  for (const [name, command] of Object.entries(toPhiRecord(canonical.scripts))) {
    if (!(name in (merged.scripts as Record<string, unknown>))) (merged.scripts as Record<string, unknown>)[name] = command;
  }
  const installed = new Set([
    ...Object.keys(toPhiRecord(current.dependencies)),
    ...Object.keys(toPhiRecord(current.devDependencies)),
  ]);
  for (const section of ["dependencies", "devDependencies"] as const) {
    const next = { ...toPhiRecord(current[section]) };
    for (const [name, range] of Object.entries(toPhiRecord(canonical[section]))) {
      if (!installed.has(name)) next[name] = range;
    }
    merged[section] = next;
  }
  merged.engines = { ...toPhiRecord(current.engines), node: toPhiRecord(canonical.engines).node };
  if (explicitManager && readDeclaredManagerName(current.packageManager) !== explicitManager) {
    merged.packageManager = canonical.packageManager;
  }
  return `${JSON.stringify(merged, null, 2)}\n`;
}

function readDeclaredManagerName(value: unknown) {
  return typeof value === "string" ? value.trim().split("@")[0] : undefined;
}

/**
 * Which package manager a Site uses.
 *
 * The one an operator named, else the one the Site declares in `package.json`, else the one whose
 * lockfile it has. A new Site starts on npm, which every Node brings along. An existing Site that says
 * nothing is refused rather than assumed to be one: the guess used to decide which lockfiles were deleted.
 */
export async function resolvePhiSitePackageManager(
  root: string,
  explicit: PhiSiteScaffoldPackageManager | undefined,
  mode: "init" | "reconcile",
): Promise<PhiSiteScaffoldPackageManager> {
  if (explicit) return explicit;
  if (mode === "init") return "npm";
  const declared = readDeclaredManagerName((await readJsonRecord(path.join(root, "package.json"))).packageManager);
  if (declared) {
    if ((PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS as readonly string[]).includes(declared)) {
      return declared as PhiSiteScaffoldPackageManager;
    }
    throw new Error(`The Site at ${root} declares packageManager "${declared}", which PhiS does not run. Pass --package-manager.`);
  }
  const found: PhiSiteScaffoldPackageManager[] = [];
  for (const manager of PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS) {
    for (const lockfile of LOCKFILES[manager]) {
      if (await exists(path.join(root, lockfile))) {
        found.push(manager);
        break;
      }
    }
  }
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw new Error(`The Site at ${root} has lockfiles of ${found.join(" and ")}. Pass --package-manager to say which one it uses.`);
  }
  throw new Error(
    `The Site at ${root} names no package manager: package.json has no packageManager field and there is no lockfile. ` +
    "Pass --package-manager.",
  );
}

async function readPreviousManifestFiles(root: string): Promise<Record<string, string>> {
  const manifest = await readJsonRecord(path.join(root, ".phis/scaffold-manifest.json"));
  const files = manifest.files;
  return files && typeof files === "object" && !Array.isArray(files) ? files as Record<string, string> : {};
}

/** Removes the directories a removed file leaves empty, up to the Site root and no further. */
async function removeEmptyParents(root: string, target: string) {
  let directory = path.dirname(target);
  while (directory.startsWith(`${root}${path.sep}`)) {
    if ((await readdir(directory)).length > 0) return;
    await rmdir(directory);
    directory = path.dirname(directory);
  }
}

/**
 * The files an earlier scaffold wrote that this one does not, as the manifest of that run lists them.
 *
 * A route that moved -- every Area into `(site)` when the static tree arrived -- would otherwise stay at
 * its old address beside the new one, and Next refuses two routes for one path. Only a file still exactly
 * as it was written is deleted: one the Site edited is its owner's, and is reported instead.
 */
async function removeRetiredScaffoldFiles(
  root: string,
  previous: Record<string, string>,
  current: Record<string, string>,
  changes: PhiSiteScaffoldChange[],
) {
  for (const [relativePath, hash] of Object.entries(previous)) {
    if (relativePath in current) continue;
    // The Site's own files are never retired. `config/site-runtime.json` is written by `init` alone, so a
    // reconcile does not list it -- and unchanged since `init` is exactly what a token file usually is.
    if (PHI_SITE_OWNED_AFTER_INIT.includes(relativePath)) continue;
    const target = path.join(root, relativePath);
    if (!await exists(target)) continue;
    if (hashContent(await readFile(target, "utf8")) !== hash) {
      changes.push({ path: relativePath, action: "kept" });
      continue;
    }
    await unlink(target);
    await removeEmptyParents(root, target);
    changes.push({ path: relativePath, action: "removed" });
  }
}

export async function reconcilePhiSiteScaffold(root: string, context: PhiSiteScaffoldContext, mode: "init" | "reconcile") {
  const resolvedRoot = path.resolve(root);
  if (mode === "init") {
    if (!context.runtime?.apiBaseUrl.trim()) {
      throw new Error("phis init writes config/site-runtime.json and needs Core's address.");
    }
    if (await exists(resolvedRoot)) {
      const info = await stat(resolvedRoot);
      if (!info.isDirectory()) throw new Error(`Site target ${resolvedRoot} is not a directory.`);
      const entries = await readdir(resolvedRoot);
      if (entries.length > 0) throw new Error(`Site target ${resolvedRoot} already exists; use phis reconcile.`);
    }
  } else if (!await exists(path.join(resolvedRoot, "package.json"))) {
    throw new Error(`No Site at ${resolvedRoot} (no package.json); phis init creates one.`);
  }
  // Before the root is made: a root `init` creates as root says nothing about whom the Site runs as.
  const siteOwner = await nearestExistingOwner(resolvedRoot);
  await mkdirOwned(resolvedRoot, siteOwner);
  const manager = await resolvePhiSitePackageManager(resolvedRoot, context.packageManager, mode);
  // Only a manager the operator named replaces another one's lockfile; a Site's own choice is never undone.
  if (context.packageManager) {
    for (const other of PHI_SITE_SCAFFOLD_PACKAGE_MANAGERS) {
      if (other === manager) continue;
      for (const lockfile of LOCKFILES[other]) {
        if (await exists(path.join(resolvedRoot, lockfile))) await unlink(path.join(resolvedRoot, lockfile));
      }
    }
  }
  const files = buildPhiSiteScaffoldFiles(mode === "init" ? context : { ...context, runtime: undefined }, manager);
  const previousFiles = mode === "reconcile" ? await readPreviousManifestFiles(resolvedRoot) : {};
  const changes: PhiSiteScaffoldChange[] = [];
  for (const [relativePath, canonical] of Object.entries(files)) {
    const target = path.join(resolvedRoot, relativePath);
    const alreadyExists = await exists(target);
    const preservedOnReconcile = PHI_SITE_OWNED_AFTER_INIT.includes(relativePath);
    if (preservedOnReconcile && alreadyExists && mode === "reconcile") {
      changes.push({ path: relativePath, action: "unchanged" });
      continue;
    }
    const desired = relativePath === "package.json" && alreadyExists
      ? mergePackageJson(await readJsonRecord(target), canonical, context.packageManager)
      : canonical;
    const current = alreadyExists ? await readFile(target, "utf8") : null;
    if (current === desired) {
      changes.push({ path: relativePath, action: "unchanged" });
      continue;
    }
    // As root, every file goes to the Site's owner: the one it replaces had, else the Site's root's.
    const owner = await readFileOwner(target) ?? siteOwner;
    if (PHI_SITE_SECRET_FILES.includes(relativePath)) {
      await writeAtomic(target, desired, { mode: 0o600, owner });
    } else {
      await writeAtomic(target, desired, { owner });
    }
    changes.push({ path: relativePath, action: alreadyExists ? "repaired" : "created" });
  }
  await removeRetiredScaffoldFiles(resolvedRoot, previousFiles, files, changes);
  const manifest = {
    version: PHI_SITE_SCAFFOLD_VERSION,
    siteKey: context.siteKey,
    files: Object.fromEntries(Object.entries(files).map(([key, value]) => [key, hashContent(value)])),
  };
  const manifestFile = path.join(resolvedRoot, ".phis/scaffold-manifest.json");
  await writeAtomic(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { owner: await readFileOwner(manifestFile) ?? siteOwner });
  return { version: PHI_SITE_SCAFFOLD_VERSION, root: resolvedRoot, packageManager: manager, changes } satisfies PhiSiteScaffoldResult;
}

export function runPhiSitePackageCommand(
  root: string,
  manager: PhiSiteScaffoldPackageManager,
  args: string[],
  env: Record<string, string> = {},
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(manager, args, { cwd: root, stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env }, shell: process.platform === "win32" });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`${manager} ${args.join(" ")} failed with exit code ${code ?? "unknown"}.`)));
  });
}

export function resolvePhiSiteInstallArgs(manager: PhiSiteScaffoldPackageManager, frozen: boolean) {
  if (manager === "pnpm") return ["install", frozen ? "--frozen-lockfile" : "--no-frozen-lockfile"];
  if (manager === "npm") return frozen ? ["ci"] : ["install", "--package-lock-only=false"];
  if (manager === "yarn") return ["install", ...(frozen ? ["--immutable"] : [])];
  return ["install", ...(frozen ? ["--frozen-lockfile"] : [])];
}

/**
 * Where Next put `server.js` inside `.next/standalone`.
 *
 * At the top only when the Site is its own tracing root. Inside a workspace Next traces from the
 * workspace root and nests the app under its path from there -- `.next/standalone/<site dir>/server.js`,
 * with `node_modules` at the top. The nesting is the Site's path relative to one of its ancestors, so the
 * ancestors are tried nearest first rather than the output searched.
 */
async function findStandaloneAppDirectory(siteRoot: string, standaloneRoot: string) {
  let ancestor = siteRoot;
  while (true) {
    const relative = path.relative(ancestor, siteRoot);
    if (await exists(path.join(standaloneRoot, relative, "server.js"))) return relative;
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  throw new Error("Production build did not emit server.js under .next/standalone.");
}

/**
 * Closes a release, and the Site's build output, to everyone but the Site's account and its group.
 *
 * Next writes the Site's Server Actions key into every build: `.next/server/server-reference-manifest.json`
 * (`encryptionKey`), which the release carries, and `.next/cache/.rscinfo` in the Site's build output (where
 * a release's server, too, keeps the cache it writes). Whoever reads either forges the encrypted arguments
 * of every Server Action of the Site. So every directory of the release is 0750 and its `.next/cache`
 * 0700 (made here, so the server never creates one with its umask), owned by the account that built it
 * (the Site's: `phis update` refuses root) with that account's own group, which no setgid directory above
 * decides; the Site's `.next` is 0750 and its `.next/cache` 0700 the same way. `.next/static` and `public`
 * keep their modes -- what is in them is public -- but the web server reads neither here: it serves
 * `/_next/static/` from the static pool and proxies the rest, so its account needs no access to a release
 * and must not be in that group. POSIX modes only; Windows has none of these.
 */
async function closePhiSiteBuildModes(input: { siteRoot: string; release: string; appDirectory: string }) {
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const appRoot = path.join(input.release, input.appDirectory);
  const open = new Set([path.join(appRoot, ".next", "static"), path.join(appRoot, "public")]);
  async function close(directory: string, mode: number) {
    if (uid !== undefined && gid !== undefined) await chown(directory, uid, gid);
    await chmod(directory, mode);
  }
  async function walk(directory: string) {
    await close(directory, 0o750);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory() && !open.has(full)) await walk(full);
    }
  }
  await walk(input.release);
  const cache = path.join(appRoot, ".next", "cache");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await close(cache, 0o700);
  const buildOutput = path.join(input.siteRoot, ".next");
  await close(buildOutput, 0o750);
  const buildCache = path.join(buildOutput, "cache");
  if ((await lstat(buildCache).catch(() => null))?.isDirectory()) await close(buildCache, 0o700);
}

const SITE_RUNTIME_CONFIG = "site-runtime.json";
/**
 * The Site's Server Actions key file (`phis update`, src/cli/site-instances.mts), left out of a release like
 * the transport key. The key itself is in every build's server manifest (`closePhiSiteBuildModes`).
 */
const SERVER_ACTIONS_KEY = "next-server-actions-key";
/** What Next's file tracer copies out of `config/` and a release leaves out, by name. */
const RELEASE_EXCLUDED_CONFIG = new Set([SITE_RUNTIME_CONFIG, PHIS_SITE_CREDENTIAL_NAME, SERVER_ACTIONS_KEY]);

/**
 * The version of `@phis/ui` the Site resolves: `node_modules/@phis/ui/package.json` in the Site's root or the
 * nearest directory above it (a workspace hoists it). Missing or without a version is an error, never a guess.
 */
async function readResolvedPhiUiVersion(root: string): Promise<string> {
  for (let directory = root; ; directory = path.dirname(directory)) {
    const file = path.join(directory, "node_modules/@phis/ui/package.json");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      if (path.dirname(directory) === directory) {
        throw new Error(`@phis/ui is not installed for ${root}: no node_modules/@phis/ui/package.json in it or above. Run the package manager's install first.`);
      }
      continue;
    }
    const version = (JSON.parse(text) as { version?: unknown }).version;
    if (typeof version !== "string" || !version) throw new Error(`${file} names no version.`);
    return version;
  }
}

/**
 * Copies the build into `.phis/releases/<release id>/`.
 *
 * The release holds no `config/site-runtime.json`, and never the Site's key. The runtime file is per
 * instance, and Next's file tracer copies it -- and whatever else lies in `config/` -- into the standalone
 * output all the same, so both are left out of the copy by name, wherever the tracer put them. The key
 * reaches the release only as the unit's credential. The standalone server changes into its own directory
 * before it reads anything, so the release answers for the file with a relative link to the Site root's
 * copy instead: a release run from where `phis update` built it reads the Site's current file, and one
 * moved to another host is given that host's file at the link's place.
 *
 * Links inside the standalone output are copied as they are. Resolved, they would point back into
 * `.next/standalone`, which the next build replaces underneath a release that is still running.
 */
export async function buildPhiSiteReleaseArtifact(root: string): Promise<PhiSiteReleaseArtifact> {
  const resolvedRoot = path.resolve(root);
  const standaloneRoot = path.join(resolvedRoot, ".next/standalone");
  const appDirectory = await findStandaloneAppDirectory(resolvedRoot, standaloneRoot);
  const buildId = (await readFile(path.join(resolvedRoot, ".next/BUILD_ID"), "utf8")).trim();
  if (!buildId) throw new Error("Production build did not emit a BUILD_ID.");
  const uiVersion = await readResolvedPhiUiVersion(resolvedRoot);
  const packageText = await readFile(path.join(resolvedRoot, "package.json"), "utf8");
  const scaffoldText = await readFile(path.join(resolvedRoot, ".phis/scaffold-manifest.json"), "utf8");
  const releaseId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${hashContent(`${buildId}\n${packageText}\n${scaffoldText}`).slice(0, 12)}`;
  const releasesRoot = path.join(resolvedRoot, ".phis/releases");
  const target = path.join(releasesRoot, releaseId);
  const staging = path.join(releasesRoot, `.staging-${releaseId}`);
  const stagingApp = path.join(staging, appDirectory);
  await mkdir(releasesRoot, { recursive: true });
  // Closed from the start; `closePhiSiteBuildModes` opens it to the Site's group once it is complete.
  await mkdir(staging, { mode: 0o700 });
  await cp(standaloneRoot, staging, {
    recursive: true,
    force: false,
    verbatimSymlinks: true,
    filter: (source) => !RELEASE_EXCLUDED_CONFIG.has(path.basename(source)),
  });
  await mkdir(path.join(stagingApp, ".next"), { recursive: true });
  await cp(path.join(resolvedRoot, ".next/static"), path.join(stagingApp, ".next/static"), { recursive: true, force: false });
  // The web server sends these itself, compressed once here at the highest setting (`phis site config`).
  await precompressStaticDirectory(path.join(stagingApp, ".next/static"));
  if (appDirectory) {
    // The web server finds them at `<instance path>/.next/static` whether Next nested the app or not.
    await mkdir(path.join(staging, ".next"), { recursive: true });
    await symlink(path.join("..", appDirectory, ".next/static"), path.join(staging, ".next/static"));
  }
  const publicDirectory = path.join(resolvedRoot, "public");
  if (await exists(publicDirectory)) {
    await cp(publicDirectory, path.join(stagingApp, "public"), { recursive: true, force: false, verbatimSymlinks: true });
  }
  await mkdir(path.join(stagingApp, "config"), { recursive: true });
  await symlink(
    path.relative(path.join(target, appDirectory, "config"), path.join(resolvedRoot, "config", SITE_RUNTIME_CONFIG)),
    path.join(stagingApp, "config", SITE_RUNTIME_CONFIG),
  );
  if (appDirectory) {
    // One command starts every release, nested or not: `node server.js` in the release directory. The
    // nested server changes into its own directory, so nothing else about it moves.
    await writeAtomic(
      path.join(staging, "server.js"),
      `// Written by phis update: Next nested this Site's server under ${appDirectory}/.\nimport(${JSON.stringify(`./${appDirectory.split(path.sep).join("/")}/server.js`)});\n`,
    );
  }
  await writeAtomic(path.join(staging, "release.json"), `${JSON.stringify({
    releaseId,
    scaffoldVersion: PHI_SITE_SCAFFOLD_VERSION,
    buildId,
    uiVersion,
    appDirectory,
    createdAt: new Date().toISOString(),
  }, null, 2)}\n`);
  if (appDirectory) {
    // The Site reads its release from the directory it runs in (`/api/site/ready`), the nested one here.
    await symlink(path.relative(stagingApp, path.join(staging, "release.json")), path.join(stagingApp, "release.json"));
  }
  await closePhiSiteBuildModes({ siteRoot: resolvedRoot, release: staging, appDirectory });
  await rename(staging, target);
  return { releaseId, path: target, buildId, appDirectory };
}
