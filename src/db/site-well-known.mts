import { createHash } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { withPoolTransaction } from "../lib/db-transaction.ts";

/**
 * A Site's `.well-known` files (`phis.site_well_known_files`): what the Site answers under
 * `/.well-known/<name>` on every hostname it is served on -- app associations, password autofill, domain
 * verifications, `security.txt`. They prove control of the domain, so who wrote one is logged by the caller.
 *
 * The rules of a name, a size and a content type are here, once, for the operator's `phis site well-known`,
 * the administration routes and the read route. Plain `pg`, no `server-only`: the CLI shares it.
 */

type Db = Pick<PoolClient, "query">;

export const PHIS_SITE_WELL_KNOWN_MAX_BYTES = 128 * 1024;
export const PHIS_SITE_WELL_KNOWN_MAX_FILES = 20;
export const PHIS_SITE_WELL_KNOWN_NAME_MAX = 128;
export const PHIS_SITE_WELL_KNOWN_DEPTH_MAX = 4;

/** As first segment: the web server answers ACME challenges, the Site redirects the change-password address. */
export const PHIS_SITE_WELL_KNOWN_RESERVED = ["acme-challenge", "change-password"] as const;

export const PHIS_SITE_WELL_KNOWN_CONTENT_TYPES = [
  "application/json",
  "text/plain; charset=utf-8",
  "application/xml",
  "application/octet-stream",
] as const;

export type PhisSiteWellKnownContentType = (typeof PHIS_SITE_WELL_KNOWN_CONTENT_TYPES)[number];

export type PhisSiteWellKnownErrorCode =
  | "invalid_name"
  | "reserved_name"
  | "empty_file"
  | "file_too_large"
  | "too_many_files"
  | "content_type_required"
  | "invalid_content_type"
  | "invalid_json"
  | "invalid_text"
  | "markup_refused";

export class PhisSiteWellKnownError extends Error {
  readonly code: PhisSiteWellKnownErrorCode;

  constructor(code: PhisSiteWellKnownErrorCode, message: string) {
    super(message);
    this.name = "PhisSiteWellKnownError";
    this.code = code;
  }
}

export type PhisSiteWellKnownFile = {
  name: string;
  contentType: PhisSiteWellKnownContentType;
  bytes: number;
  updatedAt: string;
};

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** The name as it is stored, or the error that refuses it. */
export function assertPhisSiteWellKnownName(name: string) {
  const segments = name.split("/");
  if (
    name.length > PHIS_SITE_WELL_KNOWN_NAME_MAX
    || segments.length > PHIS_SITE_WELL_KNOWN_DEPTH_MAX
    || !segments.every((segment) => SEGMENT.test(segment))
  ) {
    throw new PhisSiteWellKnownError(
      "invalid_name",
      `A name is at most ${PHIS_SITE_WELL_KNOWN_DEPTH_MAX} segments separated by "/" and ${PHIS_SITE_WELL_KNOWN_NAME_MAX} `
        + "characters in all; a segment starts with a letter or digit and holds letters, digits, '.', '_' and '-'.",
    );
  }
  const first = segments[0]!.toLowerCase();
  if ((PHIS_SITE_WELL_KNOWN_RESERVED as readonly string[]).includes(first)) {
    throw new PhisSiteWellKnownError("reserved_name", `/.well-known/${first} is reserved and cannot be stored as a file.`);
  }
  return name;
}

/** The content type a file's own name fixes, or null where the caller has to name one. */
function contentTypeOfName(name: string): PhisSiteWellKnownContentType | null {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const lower = base.toLowerCase();
  if (base === "apple-app-site-association" || lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".xml")) return "application/xml";
  return null;
}

/*
 * An XML file is served with a type a browser renders, and can run script there. So it is not searched for
 * what is dangerous but read against what is allowed, and anything else refuses it: an XML 1.0 declaration
 * naming no encoding but UTF-8, comments, elements and attributes with ASCII names, text with the five
 * predefined and numeric references, and namespaces written out literally that are none of the W3C's
 * (XMLSchema-instance apart) -- which is where XHTML, SVG and MathML live. No DTD, no entity, no processing
 * instruction, no CDATA section. The Site also delivers every file sandboxed.
 *
 * A `host-meta` (XRD), a mail client's autoconfiguration and the like pass.
 */
const XML_DECLARATION =
  /^\uFEFF?(?:<\?xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])[Uu][Tt][Ff]-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>)?/u;
const XML_NAME = String.raw`[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?`;
const XML_START_TAG = new RegExp(String.raw`<(${XML_NAME})((?:\s+${XML_NAME}\s*=\s*(?:"[^<"]*"|'[^<']*'))*)\s*/?>`, "yu");
const XML_ATTRIBUTE = new RegExp(String.raw`(${XML_NAME})\s*=\s*(?:"([^"]*)"|'([^']*)')`, "gu");
const XML_END_TAG = new RegExp(String.raw`</${XML_NAME}\s*>`, "yu");
const XML_TEXT = /[^<]+/yu;
/** An `&` that starts neither a predefined nor a numeric reference. */
const XML_OTHER_REFERENCE = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9A-Fa-f]+);)/u;
const XML_SCHEMA_INSTANCE = "http://www.w3.org/2001/XMLSchema-instance";

function isAllowedXmlStartTag(element: string, attributes: string) {
  if (/^(?:html|svg|script)$/iu.test(element.slice(element.indexOf(":") + 1))) return false;
  for (const [, name, double, single] of attributes.matchAll(XML_ATTRIBUTE)) {
    const value = double ?? single ?? "";
    if (XML_OTHER_REFERENCE.test(value)) return false;
    if (name !== "xmlns" && !name!.startsWith("xmlns:")) continue;
    // No reference and no blank: what is written is what the browser compares.
    if (!/^[\x21-\x7E]*$/u.test(value) || value.includes("&")) return false;
    if (/w3\.org/iu.test(value) && value !== XML_SCHEMA_INSTANCE) return false;
  }
  return true;
}

function isAllowedXml(text: string) {
  let at = XML_DECLARATION.exec(text)![0].length;
  while (at < text.length) {
    if (text.startsWith("<!--", at)) {
      const end = text.indexOf("-->", at + 4);
      if (end < 0) return false;
      at = end + 3;
      continue;
    }
    XML_START_TAG.lastIndex = at;
    const start = XML_START_TAG.exec(text);
    if (start) {
      if (!isAllowedXmlStartTag(start[1]!, start[2]!)) return false;
      at = XML_START_TAG.lastIndex;
      continue;
    }
    XML_END_TAG.lastIndex = at;
    if (XML_END_TAG.test(text)) {
      at = XML_END_TAG.lastIndex;
      continue;
    }
    XML_TEXT.lastIndex = at;
    const run = XML_TEXT.exec(text);
    if (!run || XML_OTHER_REFERENCE.test(run[0])) return false;
    at = XML_TEXT.lastIndex;
  }
  return true;
}

function decodeUtf8(content: Uint8Array) {
  try {
    // A byte order mark stays in the text, so JSON with one is refused: the file is served as it is.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return null;
  }
}

/** The content type the file is stored and served with, after its content held what that type says. */
export function resolvePhisSiteWellKnownContent(input: { name: string; content: Uint8Array; contentType?: string }) {
  const { name, content, contentType } = input;
  if (content.byteLength === 0) throw new PhisSiteWellKnownError("empty_file", "The file is empty.");
  if (content.byteLength > PHIS_SITE_WELL_KNOWN_MAX_BYTES) {
    throw new PhisSiteWellKnownError("file_too_large", `A file is at most ${PHIS_SITE_WELL_KNOWN_MAX_BYTES} bytes.`);
  }
  const allowed = PHIS_SITE_WELL_KNOWN_CONTENT_TYPES.join(", ");
  if (contentType !== undefined && !(PHIS_SITE_WELL_KNOWN_CONTENT_TYPES as readonly string[]).includes(contentType)) {
    throw new PhisSiteWellKnownError("invalid_content_type", `The content type is one of: ${allowed}.`);
  }
  const fixed = contentTypeOfName(name);
  if (fixed && contentType !== undefined && contentType !== fixed) {
    throw new PhisSiteWellKnownError("invalid_content_type", `"${name}" is served as ${fixed}.`);
  }
  const type = fixed ?? (contentType as PhisSiteWellKnownContentType | undefined);
  if (!type) {
    throw new PhisSiteWellKnownError("content_type_required", `"${name}" needs a content type: ${allowed}.`);
  }
  if (type !== "application/octet-stream") {
    // Every text type is UTF-8: a zero byte is how UTF-16 and UTF-32 show without a byte order mark.
    const text = content.includes(0) ? null : decodeUtf8(content);
    if (type === "application/json") {
      try {
        JSON.parse(text ?? "");
      } catch {
        throw new PhisSiteWellKnownError("invalid_json", `"${name}" is not valid JSON in UTF-8 without a byte order mark.`);
      }
    } else if (text === null) {
      throw new PhisSiteWellKnownError("invalid_text", `"${name}" is not UTF-8 text.`);
    } else if (type === "application/xml" && !isAllowedXml(text)) {
      throw new PhisSiteWellKnownError(
        "markup_refused",
        "XML holds elements, text and comments alone: UTF-8, no DTD, processing instruction or CDATA, "
          + "no W3C namespace but XMLSchema-instance, and no html, svg or script element.",
      );
    }
  }
  return type;
}

type Row = { name: string; content_type: PhisSiteWellKnownContentType; bytes: number; updated_at: Date };

const COLUMNS = `name, content_type, octet_length(content) AS bytes, updated_at`;

function toFile(row: Row): PhisSiteWellKnownFile {
  return { name: row.name, contentType: row.content_type, bytes: row.bytes, updatedAt: row.updated_at.toISOString() };
}

export async function listPhisSiteWellKnownFilesWithDb(db: Db, siteId: number) {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phis.site_well_known_files WHERE site_id = $1 ORDER BY name COLLATE "C"`,
    [siteId],
  );
  return rows.map(toFile);
}

/** The bytes to serve; null for a name the Site holds no file under, a refused name included. */
export async function readPhisSiteWellKnownFileWithDb(db: Db, siteId: number, name: string) {
  const { rows } = await db.query<{ content_type: PhisSiteWellKnownContentType; content: Buffer }>(
    `SELECT content_type, content FROM phis.site_well_known_files WHERE site_id = $1 AND name = $2`,
    [siteId, name],
  );
  return rows[0] ? { contentType: rows[0].content_type, content: rows[0].content } : null;
}

/** Creates or replaces one file of the Site. */
export async function setPhisSiteWellKnownFileWithDb(
  pool: Pick<Pool, "connect">,
  input: { siteId: number; name: string; content: Uint8Array; contentType?: string },
) {
  const name = assertPhisSiteWellKnownName(input.name);
  const contentType = resolvePhisSiteWellKnownContent({ name, content: input.content, contentType: input.contentType });
  return withPoolTransaction(pool, async (client) => {
    // Two writes of one Site at once would both count nineteen.
    await client.query(`SELECT 1 FROM phis.sites WHERE id = $1 FOR NO KEY UPDATE`, [input.siteId]);
    const { rows: held } = await client.query<{ files: number; present: boolean }>(
      `SELECT count(*)::int AS files, COALESCE(bool_or(name = $2), FALSE) AS present
         FROM phis.site_well_known_files WHERE site_id = $1`,
      [input.siteId, name],
    );
    const created = !held[0]!.present;
    if (created && held[0]!.files >= PHIS_SITE_WELL_KNOWN_MAX_FILES) {
      throw new PhisSiteWellKnownError("too_many_files", `A Site holds at most ${PHIS_SITE_WELL_KNOWN_MAX_FILES} .well-known files.`);
    }
    const { rows } = await client.query<Row>(
      `INSERT INTO phis.site_well_known_files (site_id, name, content_type, content)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (site_id, name) DO UPDATE
         SET content_type = EXCLUDED.content_type, content = EXCLUDED.content, updated_at = NOW()
       RETURNING ${COLUMNS}`,
      [input.siteId, name, contentType, Buffer.from(input.content)],
    );
    return {
      file: toFile(rows[0]!),
      created,
      sha256: createHash("sha256").update(input.content).digest("hex"),
    };
  });
}

/** The removed file, or null where the Site holds none of that name. */
export async function removePhisSiteWellKnownFileWithDb(db: Db, siteId: number, name: string) {
  const { rows } = await db.query<Row>(
    `DELETE FROM phis.site_well_known_files WHERE site_id = $1 AND name = $2 RETURNING ${COLUMNS}`,
    [siteId, name],
  );
  return rows[0] ? toFile(rows[0]) : null;
}
