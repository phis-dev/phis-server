import type {
  PhisSiteTransferContentValue,
  PhisSiteTransferParts,
} from "@phis/contracts/site-transfer";
import { createPhiDraftCmsInstanceId, readPhiCmsInstanceIdDescriptor, type PhiCmsInstanceDomain } from "@phis/contracts/cms";
import { createPhiPageReference, readPhiPageReference } from "@phis/contracts/references";

import { isPhiRecord } from "../helpers/record.ts";

/**
 * The ids a transfer carries from one Site to another, found and replaced where REFERENCES.md says they
 * stand -- the grammar `collectSiteCmsReferences` indexes by, and nothing looser:
 *
 * - an Asset as the value of a field named `assetId` or ending in `AssetId`, as `phis:asset/<id>` inside
 *   any text, and as the `/api/site/media/<id>/` address a Theme keeps beside its Logo's id;
 * - a Site Page as the `reference` of a link target (`linkTarget`, `*LinkTarget`, a Navigation item's
 *   `target`) and as `phis:page/v1s<scope id>` inside any text. A Module Page's reference is derived from
 *   its identity and the same on every Site, so it is left alone.
 *
 * Pure: the plan collects with it and the import replaces with it, so the two cannot disagree about where
 * a reference is.
 */

const ASSET_URI = /phis:asset\/([1-9]\d*)/gu;
const PAGE_URI = /phis:page\/v1s([1-9]\d*)/gu;
const MEDIA_ADDRESS = /\/api\/site\/media\/([1-9]\d*)\//gu;

export type PhisTransferIdMaps = {
  assets: ReadonlyMap<number, number>;
  pages: ReadonlyMap<number, number>;
};

export type PhisTransferFoundReferences = {
  assetIds: Set<number>;
  pageScopeIds: Set<number>;
};

function isAssetIdField(key: string) {
  return key === "assetId" || key.endsWith("AssetId");
}

function isLinkTargetField(key: string) {
  return key === "linkTarget" || (key.endsWith("LinkTarget") && key.length > "LinkTarget".length);
}

type Visitor = {
  asset(id: number): number;
  page(id: number): number;
};

function readSitePageScopeId(value: unknown) {
  const parsed = readPhiPageReference(value);
  return parsed?.target.kind === "site" ? parsed.target.pageScopeId : null;
}

function visitText(text: string, visitor: Visitor) {
  return text
    .replace(ASSET_URI, (_match, id: string) => `phis:asset/${visitor.asset(Number(id))}`)
    .replace(MEDIA_ADDRESS, (_match, id: string) => `/api/site/media/${visitor.asset(Number(id))}/`)
    .replace(PAGE_URI, (_match, id: string) => `phis:page/v1s${visitor.page(Number(id))}`);
}

function visitTarget(target: Record<string, unknown>, visitor: Visitor) {
  if (target.kind !== "page") return target;
  const scopeId = readSitePageScopeId(target.reference);
  if (scopeId == null) return target;
  return { ...target, reference: createPhiPageReference({ kind: "site", pageScopeId: visitor.page(scopeId) }) };
}

function visit(node: unknown, visitor: Visitor, parentKey: string | null): unknown {
  if (typeof node === "string") {
    return visitText(node, visitor);
  }
  if (Array.isArray(node)) {
    return node.map((entry) => visit(entry, visitor, null));
  }
  if (!isPhiRecord(node)) {
    return node;
  }
  // A Navigation item's `target` and a Widget's link target say which kind they are; an external one is
  // a literal address the Site does not own, and nothing below it is read as a reference.
  const target = parentKey === "target" || (parentKey != null && isLinkTargetField(parentKey));
  if (target && (node.kind === "page" || node.kind === "external")) {
    return visitTarget(node, visitor);
  }
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(node)) {
    if (isAssetIdField(key) && Number.isInteger(entry) && (entry as number) > 0) {
      next[key] = visitor.asset(entry as number);
      continue;
    }
    next[key] = visit(entry, visitor, key);
  }
  return next;
}

/**
 * The parts' values a reference can stand in, translations excepted: their texts are the store's. And the
 * Asset ids the content entries show, which are values and not fields the walk recognises by name.
 */
export function collectPhisTransferPartReferences(parts: PhisSiteTransferParts): PhisTransferFoundReferences {
  const found: PhisTransferFoundReferences = { assetIds: new Set<number>(), pageScopeIds: new Set<number>() };
  for (const carrier of [
    parts.theme?.themes,
    parts.modules?.areas,
    parts.structure?.areas,
    parts.structure?.contents,
    parts.pages?.pages.map((page) => ({ tree: page.tree, content: page.content })),
    parts.pages?.contents,
    parts.navigation?.menus,
  ]) {
    if (carrier !== undefined) collectPhisTransferReferences(carrier, found);
  }
  const contents: PhisSiteTransferContentValue[] = [
    ...Object.values(parts.structure?.areas ?? {}).flatMap((area) => Object.values(area.content)),
    ...(parts.structure?.contents ?? []),
    ...(parts.pages?.pages ?? []).flatMap((page) => Object.values(page.content)),
    ...(parts.pages?.contents ?? []),
  ];
  for (const entry of contents) {
    if (entry.storage === "asset" && entry.value !== null) found.assetIds.add(entry.value as number);
  }
  return found;
}

/** Every Asset id and Site Page scope id a value carries. */
export function collectPhisTransferReferences(value: unknown, into?: PhisTransferFoundReferences) {
  const found = into ?? { assetIds: new Set<number>(), pageScopeIds: new Set<number>() };
  visit(value, {
    asset: (id) => {
      found.assetIds.add(id);
      return id;
    },
    page: (id) => {
      found.pageScopeIds.add(id);
      return id;
    },
  }, null);
  return found;
}

/**
 * The value with every Asset and Site Page id replaced through the maps. An id the maps do not hold is
 * an error: the plan refuses an import with an unmapped reference, so reaching one here is a bug.
 */
export function remapPhisTransferReferences<T>(value: T, maps: PhisTransferIdMaps): T {
  return visit(value, {
    asset: (id) => {
      const mapped = maps.assets.get(id);
      if (mapped === undefined) throw new Error(`Asset ${id} has no counterpart on the target Site.`);
      return mapped;
    },
    page: (id) => {
      const mapped = maps.pages.get(id);
      if (mapped === undefined) throw new Error(`Site Page ${id} has no counterpart on the target Site.`);
      return mapped;
    },
  }, null) as T;
}

/**
 * The draft-origin instance ids a tree defines for its own nodes: Layouts, Widgets and Overlays of a Page
 * or an Area, the custom items of a Navigation. These are the ids a portable import gives new values
 * (DB.md, CMS node identity: "Portable CMS import creates a target Draft and centrally remaps every
 * internal reference"); preset-origin ids are derived from the Module's identity and the same everywhere.
 */
export function collectPhisTreeDraftInstanceIds(tree: Record<string, unknown>, domain: PhiCmsInstanceDomain) {
  const lists = domain === "navigation"
    ? [tree.customItems]
    : [tree.layoutNodes, tree.contentWidgets, tree.overlays];
  const ids: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const node of list) {
      const id = isPhiRecord(node) ? node.id : null;
      const descriptor = readPhiCmsInstanceIdDescriptor(id);
      if (typeof id === "string" && descriptor?.origin === "draft" && descriptor.domain === domain) {
        ids.push(id);
      }
    }
  }
  return [...new Set(ids)].sort();
}

/** The Draft revision a draft-origin id was minted under, or null for any other id. */
export function readPhisDraftInstanceRevision(id: string) {
  const descriptor = readPhiCmsInstanceIdDescriptor(id);
  return descriptor?.origin === "draft" ? descriptor.draftRevisionId : null;
}

/** The highest sequence among draft-origin ids, of one Draft revision where named; 0 for none. */
export function readPhisMaxDraftSequence(ids: readonly string[], draftRevisionId?: number) {
  let max = 0;
  for (const id of ids) {
    const descriptor = readPhiCmsInstanceIdDescriptor(id);
    if (descriptor?.origin === "draft" && (draftRevisionId === undefined || descriptor.draftRevisionId === draftRevisionId)) {
      max = Math.max(max, descriptor.sequence);
    }
  }
  return max;
}

/**
 * New ids for `ids`, minted under the target's Draft revision from `firstSequence` on, in the order given
 * (sorted, so the same tree gets the same ids for the same Draft).
 */
export function mintPhisDraftInstanceIds(
  ids: readonly string[],
  domain: PhiCmsInstanceDomain,
  draftRevisionId: number,
  firstSequence: number,
) {
  return new Map(ids.map((id, index) => [
    id,
    createPhiDraftCmsInstanceId({ domain, draftRevisionId, sequence: firstSequence + index }) as string,
  ]));
}

const INSTANCE_ID_TOKEN = /[A-Za-z0-9_-]{16}/gu;

/**
 * The value with every occurrence of a mapped instance id replaced: as a whole string (a node's `id`, a
 * parent or root reference, a Navigation placement) and inside text (`cms:<id>` and `cms:<id>:<sub>`
 * signal receivers). Only the ids the map holds are touched, and only as whole 16-character tokens.
 */
export function replacePhisInstanceIds<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (map.size === 0) return value;
  const replace = (node: unknown): unknown => {
    if (typeof node === "string") {
      const whole = map.get(node);
      if (whole !== undefined) return whole;
      return node.replace(INSTANCE_ID_TOKEN, (token, offset: number, text: string) => {
        const before = offset > 0 ? text[offset - 1] : "";
        const after = text[offset + token.length] ?? "";
        if (/[A-Za-z0-9_-]/u.test(before) || /[A-Za-z0-9_-]/u.test(after)) return token;
        return map.get(token) ?? token;
      });
    }
    if (Array.isArray(node)) return node.map(replace);
    if (isPhiRecord(node)) {
      return Object.fromEntries(Object.entries(node).map(([key, entry]) => [key, replace(entry)]));
    }
    return node;
  };
  return replace(value) as T;
}
