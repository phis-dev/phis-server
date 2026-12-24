/*
 * Which `/api/site/*` routes a member token opens, and with which scope (AUTHENTICATION.md, "Member
 * tokens"). The scope follows from the path and the method alone: no body field and no query can change it.
 * Whatever is not listed here is refused. The member's own role and level checks run afterwards, unchanged:
 * a token needs both.
 *
 * Pure, so the guard, the actor read and the tests ask the same table. `route.test.ts` next to it walks
 * every route under `src/app/api/site` and fails for a method that is neither here nor in its list of
 * routes no token opens.
 */

import { PhiMemberTokenScope } from "@phis/contracts/member-token";

const { Read, Content, Structure, Publish, Members, Settings, Commands, Media } = PhiMemberTokenScope;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
/** Path under `/api/site/`, `*` for one segment; the scope bits every listed method asks for. */
type Row = readonly [path: string, methods: readonly Method[], scopeFlags: number];

const NONE = 0;

export const PHI_MEMBER_TOKEN_ROUTE_ROWS: readonly Row[] = [
  // Read
  ["cms/pages", ["GET"], Read],
  ["cms/page/draft", ["GET"], Read],
  ["cms/area/draft", ["GET"], Read],
  ["cms/area/modules/draft", ["GET"], Read],
  ["cms/area/structures", ["POST"], Read],
  ["cms/navigation", ["GET"], Read],
  ["cms/navigation/draft", ["GET"], Read],
  ["cms/theme", ["GET"], Read],
  ["cms/theme/draft", ["GET"], Read],
  ["cms/revisions", ["GET"], Read],
  ["cms/module-usage", ["GET"], Read],
  ["editor/content", ["GET"], Read],
  ["editor/releases", ["GET"], Read],
  ["editor/texts", ["GET"], Read],
  ["editor/translations", ["GET"], Read],
  ["editor/entries/*", ["GET"], Read],
  ["editor/entries/*/categories", ["GET"], Read],
  ["editor/entries/*/curation", ["GET"], Read],
  ["addons", ["GET"], Read],
  ["addons/*/*/commands", ["GET"], Read],
  ["cms/export", ["POST"], Read],
  ["media", ["GET"], Read],
  ["media/*", ["GET"], Read],
  ["media/folders", ["GET"], Read],
  ["media/sources", ["GET"], Read],
  ["media/folders/*", ["GET"], Read],
  ["media/sources/items", ["GET"], Read],
  ["admin/cdn", ["GET"], Read],
  // Content
  ["editor/content", ["PUT"], Content],
  ["editor/content/submit", ["POST", "DELETE"], Content],
  ["editor/entries/*", ["PUT", "DELETE"], Content],
  ["editor/entries/*/submit", ["POST", "DELETE"], Content],
  // Content that goes live
  ["editor/content/publish", ["POST", "DELETE"], Content | Publish],
  ["editor/entries/*/publish", ["POST", "DELETE"], Content | Publish],
  ["editor/entries/*/curation", ["PATCH"], Content | Publish],
  ["editor/entries/*/categories", ["PUT", "DELETE"], Content | Publish],
  ["editor/translations", ["PATCH", "DELETE"], Content | Publish],
  // Structure
  ["cms/page", ["POST", "DELETE"], Structure],
  ["cms/page/create", ["POST"], Structure],
  ["cms/pages/*/path", ["POST"], Structure],
  ["cms/area", ["POST", "DELETE"], Structure],
  ["cms/area/modules", ["POST", "DELETE"], Structure],
  ["cms/navigation", ["POST", "DELETE"], Structure],
  ["cms/theme", ["POST", "DELETE"], Structure],
  ["cms/revisions", ["DELETE"], Structure],
  ["cms/revisions/restore", ["POST"], Structure],
  // Submitting a draft for release, nothing goes live. Sending one back (DELETE) is closed: it is open to a
  // Publisher, and Structure alone would let their token send back other people's submissions.
  ["cms/page/submit", ["POST"], Structure],
  ["cms/area/submit", ["POST"], Structure],
  ["cms/area/modules/submit", ["POST"], Structure],
  ["cms/navigation/submit", ["POST"], Structure],
  ["cms/theme/submit", ["POST"], Structure],
  // Structure that goes live
  // A Page or Area publish puts the tree's texts live with it, so it asks Content as well.
  ["cms/page/publish", ["POST"], Content | Structure | Publish],
  ["cms/area/publish", ["POST"], Content | Structure | Publish],
  ["cms/area/modules/publish", ["POST"], Structure | Publish],
  ["cms/navigation/publish", ["POST"], Structure | Publish],
  ["cms/theme/publish", ["POST"], Structure | Publish],
  ["cms/page/override", ["DELETE"], Structure | Publish],
  ["cms/area/override", ["DELETE"], Structure | Publish],
  // An import; which right it takes follows from the path, never from the body.
  ["cms/import", ["POST"], Structure],
  // It publishes the imported Widget content too.
  ["cms/import/publish", ["POST"], Content | Structure | Publish],
  ["cms/import/translations", ["POST"], Content | Publish],
  ["cms/import/settings", ["POST"], Settings],
  // Add-on commands, as oneself.
  ["addons/*/*/commands/*", ["POST"], Commands],
  // Members. `DELETE admin/users` (removing a person) is left out on purpose.
  ["admin/users", ["GET", "POST", "PUT", "PATCH"], Members],
  ["members", ["GET"], Members],
  ["grants", ["GET"], Members],
  ["grants/candidates", ["GET"], Members],
  ["grants/holders", ["GET"], Members],
  ["grants/standing", ["GET"], Members],
  ["grants/teams", ["GET", "PUT"], Members],
  ["grants/personal", ["PUT", "DELETE"], Members],
  // Settings
  ["admin/locales", ["GET", "PATCH", "DELETE"], Settings],
  ["addons/*/*/settings", ["GET", "PUT"], Settings],
  ["admin/addon-requests", ["GET", "POST", "DELETE"], Settings],
  // Media. `DELETE media/*` (deleting an Asset) is left out on purpose.
  ["media/uploads/init", ["POST"], Media],
  ["media/uploads/*", ["PUT"], Media],
  ["media/uploads/*/finalize", ["POST"], Media],
  ["media/uploads/*/heartbeat", ["POST"], Media],
  ["media/uploads/*/report", ["POST"], Media],
  ["media/folders", ["POST"], Media],
  ["media/folders/*", ["PATCH", "DELETE"], Media],
  ["media/*", ["PATCH"], Media],
  ["media/sources/import", ["POST"], Media],
  // CDN files that go live
  ["admin/cdn/uploads", ["POST"], Media | Publish],
  ["admin/cdn/uploads/*", ["GET", "DELETE"], Media | Publish],
  ["admin/cdn/uploads/*/parts/*", ["PUT"], Media | Publish],
  ["admin/cdn/uploads/*/complete", ["POST"], Media | Publish],
  ["admin/cdn/uploads/*/heartbeat", ["POST"], Media | Publish],
  ["admin/cdn/files/*/*/*/withdraw", ["POST"], Media | Publish],
  // The token itself: any live one.
  ["token", ["GET", "DELETE"], NONE],
];

const ROUTES = PHI_MEMBER_TOKEN_ROUTE_ROWS.map(([path, methods, scopeFlags]) => ({
  segments: path.split("/"),
  methods: new Set<string>(methods),
  scopeFlags,
}));

const PREFIX = "/api/site/";

/** What a request with a token needs for this method and path, or null where no token opens it. */
export function resolvePhiMemberTokenRoute(method: string, path: string): { scopeFlags: number } | null {
  if (!path.startsWith(PREFIX)) return null;
  const segments = path.slice(PREFIX.length).replace(/\/$/u, "").split("/");
  // HEAD is answered by the GET handler, without a body.
  const asked = method === "HEAD" ? "GET" : method;
  for (const route of ROUTES) {
    if (!route.methods.has(asked) || route.segments.length !== segments.length) continue;
    if (route.segments.every((segment, index) => (segment === "*" ? segments[index] !== "" : segment === segments[index]))) {
      return { scopeFlags: route.scopeFlags };
    }
  }
  return null;
}
