import "server-only";

import { PHIS_CDN_FILES_PAGE_MAX, PHIS_CDN_QUERY_FLAG_MASK, PhisCdnQueryFlag, type PhisCdnCapabilityV1, type PhisCdnErrorCode, type PhisCdnFileV1 } from "./contract.ts";
import { countSiteCdnGrants, listSiteCdnFiles, listSiteCdnFilesPage, readSiteCdn, readSiteCdnFile, type SiteCdnFilesPagePosition } from "@/db/site-cdn.mts";
import { getPool } from "@/lib/db";
import { isPhisCdnFilePrivate, PHIS_CDN_LIST_LIMIT, presentPhisCdnFile } from "@/lib/cdn-core";

/**
 * `cdn:v1`: the Site's CDN catalogue, read-only.
 *
 * Bound to the Site of the call. A Site without a CDN answers empty rather than failing, so an Add-on
 * can offer CDN files wherever the operator set one up. Copies and links are read alike, `storage` tells
 * them apart, and a link's `url` is its source's address. Writing is `cdn-publish:v1`, a capability of its
 * own (`cdn-publish-capability.ts`), so reading the catalogue is not publishing under the Site's name.
 *
 * A Private file (`PhisCdnFileFlag.Private`) is read only with `PhisCdnQueryFlag.IncludePrivate`, which needs
 * the manifest's `cdn.private` (`forbidden` otherwise); without it the file reads as null and is not listed,
 * whoever asks. Read with it, a Private file answers `url: ""` and its `requires`: its bytes are reached only
 * through a minted address (`cdn-deliver:v1`). `grantCounts` reads Core's own count of mints in
 * `site_cdn_grants`, and needs `cdn.private` as well.
 */

/** `filesPage`'s default page; `PHIS_CDN_FILES_PAGE_MAX` is its ceiling and `files`'. */
const PAGE_DEFAULT = 100;

export class PhisCdnCursorError extends Error {}

function encodeCursor(position: SiteCdnFilesPagePosition | null) {
  return position ? Buffer.from(JSON.stringify([position.name, position.publishedMicros, position.key]), "utf8").toString("base64url") : null;
}

/** The position a cursor this capability answered names; anything else is refused rather than read as the start. */
function decodeCursor(value: unknown): SiteCdnFilesPagePosition | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 2048) throw new PhisCdnCursorError("cursor is the one a page answered.");
  try {
    const [name, publishedMicros, key] = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown[];
    if (typeof name === "string" && typeof publishedMicros === "string" && /^-?[0-9]{1,19}$/u.test(publishedMicros) && typeof key === "string") {
      return { name, publishedMicros, key };
    }
  } catch { /* refused below */ }
  throw new PhisCdnCursorError("cursor is the one a page answered.");
}
/** The most keys one `grantCounts` names. */
const GRANT_COUNT_KEYS_MAX = PHIS_CDN_FILES_PAGE_MAX;

/** A refusal of `cdn:v1` (`PhisCdnError`), read by its `name` and `code`. */
function cdnError(code: PhisCdnErrorCode, message: string) {
  return Object.assign(new Error(message), { name: "PhisCdnError" as const, code });
}

function readInstant(value: unknown, what: string): Date {
  const parsed = typeof value === "string" && value.length <= 64 ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) throw cdnError("invalid_input", `${what} must be an ISO instant.`);
  return parsed;
}

export function buildPhisAddonCdnCapability(input: {
  siteId: number;
  addonId: string;
  /** The manifest declares `cdn.private`: it may read Private files and their grant counts. */
  readsPrivate: boolean;
}): PhisCdnCapabilityV1 {
  const { siteId } = input;

  /** Whether a read takes Private files: `IncludePrivate`, declared; a bit nothing names or an undeclared ask throws. */
  const includesPrivate = (flags: unknown, call: string) => {
    if (flags === undefined) return false;
    if (typeof flags !== "number" || !Number.isInteger(flags) || flags < 0 || (flags & ~PHIS_CDN_QUERY_FLAG_MASK) !== 0) {
      throw cdnError("invalid_input", `cdn.${call}: flags holds bits PhisCdnQueryFlag does not name.`);
    }
    const asked = (flags & PhisCdnQueryFlag.IncludePrivate) !== 0;
    if (asked && !input.readsPrivate) {
      throw cdnError("forbidden", `${input.addonId} reads Private files without declaring cdn.private in its manifest.`);
    }
    return asked;
  };

  return Object.freeze({
    async configured() {
      return (await readSiteCdn(getPool(), siteId)) !== null;
    },

    async file(key: string, query?: { flags?: number }): Promise<PhisCdnFileV1 | null> {
      const withPrivate = includesPrivate(query?.flags, "file");
      if (typeof key !== "string" || key.length === 0 || key.length > 620) return null;
      const pool = getPool();
      const cdn = await readSiteCdn(pool, siteId);
      if (!cdn) return null;
      const row = await readSiteCdnFile(pool, siteId, key);
      if (!row || (!withPrivate && isPhisCdnFilePrivate(row))) return null;
      return presentPhisCdnFile(row, cdn.publicBaseUrl);
    },

    async files(query?: { name?: string; limit?: number; flags?: number }): Promise<PhisCdnFileV1[]> {
      const withPrivate = includesPrivate(query?.flags, "files");
      const pool = getPool();
      const cdn = await readSiteCdn(pool, siteId);
      if (!cdn) return [];
      const name = typeof query?.name === "string" && query.name.length > 0 ? query.name : null;
      const limit = typeof query?.limit === "number" && Number.isFinite(query.limit) ? query.limit : PHIS_CDN_LIST_LIMIT;
      const rows = await listSiteCdnFiles(pool, siteId, { name, limit, access: withPrivate ? "all" : "public" });
      return rows.map((row) => presentPhisCdnFile(row, cdn.publicBaseUrl));
    },

    async filesPage(query?: { name?: string; limit?: number; cursor?: string | null; flags?: number }) {
      const withPrivate = includesPrivate(query?.flags, "filesPage");
      const after = decodeCursor(query?.cursor);
      const pool = getPool();
      const cdn = await readSiteCdn(pool, siteId);
      if (!cdn) return { files: [], cursor: null };
      const name = typeof query?.name === "string" && query.name.length > 0 ? query.name : null;
      const asked = typeof query?.limit === "number" && Number.isFinite(query.limit) ? Math.trunc(query.limit) : PAGE_DEFAULT;
      const limit = Math.min(Math.max(1, asked), PHIS_CDN_FILES_PAGE_MAX);
      const page = await listSiteCdnFilesPage(pool, siteId, { name, limit, after, access: withPrivate ? "all" : "public" });
      return { files: page.rows.map((row) => presentPhisCdnFile(row, cdn.publicBaseUrl)), cursor: encodeCursor(page.next) };
    },

    async grantCounts(query) {
      if (!input.readsPrivate) {
        throw cdnError("forbidden", `${input.addonId} reads grant counts without declaring cdn.private in its manifest.`);
      }
      const since = readInstant(query?.since, "since");
      const until = query?.until === undefined ? new Date() : readInstant(query.until, "until");
      let keys: string[] | null = null;
      if (query?.keys !== undefined) {
        if (!Array.isArray(query.keys) || query.keys.length > GRANT_COUNT_KEYS_MAX
          || query.keys.some((key) => typeof key !== "string" || key.length === 0 || key.length > 620)) {
          throw cdnError("invalid_input", `keys must be a list of at most ${GRANT_COUNT_KEYS_MAX} file keys.`);
        }
        keys = [...query.keys];
      }
      if (until.getTime() <= since.getTime() || (keys !== null && keys.length === 0)) return [];
      return countSiteCdnGrants(getPool(), { siteId, keys, since, until });
    },
  } satisfies PhisCdnCapabilityV1);
}
