import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { PhiMemberTokenScope } from "@phis/contracts/member-token";

import { PHI_MEMBER_TOKEN_ROUTE_ROWS, resolvePhiMemberTokenRoute } from "./routes";

/*
 * Every method of every route under `src/app/api/site` is either in the token table or in the list below of
 * what no token opens. A new route, or a new method, fails here until somebody says which of the two it is.
 */

const NOT_FOR_TOKENS: Record<string, readonly string[]> = {
  "account/addresses": ["GET", "POST"],
  "account/addresses/*": ["PUT", "DELETE"],
  "account/avatar": ["GET", "PUT", "DELETE"],
  "account/billing-documents": ["GET"],
  "account/billing-documents/*": ["GET"],
  "account/billing-documents/*/open": ["POST"],
  "accounting/*": ["GET", "POST", "PUT", "PATCH"],
  "admin/access-log-grants": ["GET"],
  "admin/access-log-grants/*": ["PUT", "DELETE"],
  "admin/access-records": ["GET", "PUT"],
  "admin/addons/client-context": ["GET"],
  "admin/cdn/check": ["POST"],
  "admin/cdn/check/adopt": ["POST"],
  "admin/cdn/files/*/*/*": ["DELETE"],
  "admin/logs": ["GET"],
  "admin/logs/detail": ["GET"],
  "admin/media": ["GET", "PATCH"],
  "admin/media/spaces": ["GET"],
  "admin/media/spaces/*": ["PATCH"],
  "admin/media/storage": ["GET", "PATCH"],
  "admin/member-tokens": ["GET", "DELETE"],
  "admin/runtime": ["GET"],
  "admin/secrets/*": ["GET", "POST", "PUT", "DELETE"],
  "admin/settings": ["GET", "PATCH"],
  "admin/users": ["DELETE"],
  "admin/users-access": ["GET"],
  "admin/users-access/*": ["GET", "PUT", "DELETE"],
  // A way into the account, which belongs to the person on every Site: a session's act only.
  "admin/users/identities": ["GET", "DELETE"],
  "admin/users/second-factor": ["DELETE"],
  // They prove control of the domain: a session's act only.
  "admin/well-known": ["GET"],
  "admin/well-known/*": ["PUT", "DELETE"],
  "billing-documents/*/file": ["GET"],
  // Taking a submission back is a Publisher's too, over other people's work: a session's act only.
  "cms/area/modules/submit": ["DELETE"],
  "cms/area/submit": ["DELETE"],
  "cms/navigation/submit": ["DELETE"],
  "cms/page/submit": ["DELETE"],
  "cms/theme/submit": ["DELETE"],
  "groups": ["GET", "POST", "PATCH", "PUT", "DELETE"],
  "groups/*": ["GET", "POST", "PUT", "DELETE"],
  "media/*": ["DELETE"],
  "media/*/content": ["GET", "HEAD"],
  "media/*/owner": ["PUT"],
  "media/*/subsets/*": ["GET", "HEAD"],
  "media/*/variants/*": ["GET", "HEAD"],
  "media/spaces/*": ["PATCH"],
  "members/*/file": ["GET"],
  "products": ["GET"],
  "products/*": ["POST"],
  "settings/*": ["PUT"],
  "support/*": ["GET", "POST", "PATCH", "DELETE"],
  "threads": ["GET", "POST"],
  "threads/*": ["GET", "POST", "PATCH"],
  "translation": ["GET"],
  "translation/detect": ["POST"],
  "user-state": ["GET", "PATCH", "DELETE"],
};

/** `*` at the end of a listed path stands for the rest of it where it follows a prefix of one segment. */
const PREFIXES = ["accounting/", "admin/secrets/", "admin/users-access/", "groups/", "support/", "threads/", "settings/", "products/"];

const root = path.join(import.meta.dirname, "..", "..", "app", "api", "site");

function routes(directory = root): { route: string; methods: string[] }[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return routes(full);
    if (entry.name !== "route.ts") return [];
    const source = readFileSync(full, "utf8");
    const methods = [...source.matchAll(/^export (?:async )?(?:function|const) (GET|HEAD|POST|PUT|PATCH|DELETE)\b/gmu)]
      .map((match) => match[1]!);
    for (const list of source.matchAll(/^export (?:const )?\{([^}]*)\}/gmu)) {
      methods.push(...[...list[1]!.matchAll(/\b(GET|HEAD|POST|PUT|PATCH|DELETE)\b/gu)].map((match) => match[1]!));
    }
    const route = path.relative(root, directory).split(path.sep).map((segment) => segment.startsWith("[") ? "*" : segment).join("/");
    return [{ route, methods }];
  });
}

const concrete = (route: string) => `/api/site/${route.replace(/\*/gu, "x1")}`;

function deniedFor(route: string, method: string) {
  if (NOT_FOR_TOKENS[route]?.includes(method)) return true;
  return PREFIXES.some((prefix) => route.startsWith(prefix) && NOT_FOR_TOKENS[`${prefix}*`]?.includes(method));
}

describe("the member token route table", () => {
  const all = routes();

  it("finds the routes", () => {
    expect(all.length).toBeGreaterThan(150);
    expect(all.filter((entry) => entry.methods.length === 0)).toEqual([]);
  });

  it("places every method of every route: opened with a scope, or listed as closed", () => {
    const unplaced: string[] = [];
    const both: string[] = [];
    for (const { route, methods } of all) {
      for (const method of methods) {
        // HEAD follows GET.
        const opened = resolvePhiMemberTokenRoute(method, concrete(route)) !== null;
        const denied = deniedFor(route, method);
        if (!opened && !denied) unplaced.push(`${method} ${route}`);
        if (opened && denied) both.push(`${method} ${route}`);
      }
    }
    expect({ unplaced, both }).toEqual({ unplaced: [], both: [] });
  });

  it("names no route that does not exist", () => {
    const missing = PHI_MEMBER_TOKEN_ROUTE_ROWS.flatMap(([route, methods]) => methods
      .filter((method) => !all.some((entry) => entry.route === route && entry.methods.includes(method))
        // `media/*` also covers ids beside the static names.
        && !all.some((entry) => entry.route === route && method === "GET" && entry.methods.includes("HEAD")))
      .map((method) => `${method} ${route}`));
    expect(missing).toEqual([]);
  });

  it("opens submitting with Structure and the text list with Read, never taking a submission back", () => {
    const { Read, Structure } = PhiMemberTokenScope;
    for (const kind of ["page", "area", "area/modules", "navigation", "theme"]) {
      expect(resolvePhiMemberTokenRoute("POST", `/api/site/cms/${kind}/submit`), kind).toEqual({ scopeFlags: Structure });
      expect(resolvePhiMemberTokenRoute("DELETE", `/api/site/cms/${kind}/submit`), kind).toBeNull();
    }
    expect(resolvePhiMemberTokenRoute("GET", "/api/site/editor/texts")).toEqual({ scopeFlags: Read });
  });

  it("takes the scope from the path and the method alone", () => {
    const { Read, Content, Structure, Publish, Settings, Members } = PhiMemberTokenScope;
    expect(resolvePhiMemberTokenRoute("GET", "/api/site/cms/theme")).toEqual({ scopeFlags: Read });
    expect(resolvePhiMemberTokenRoute("HEAD", "/api/site/cms/theme")).toEqual({ scopeFlags: Read });
    expect(resolvePhiMemberTokenRoute("POST", "/api/site/cms/theme")).toEqual({ scopeFlags: Structure });
    expect(resolvePhiMemberTokenRoute("POST", "/api/site/cms/theme/publish")).toEqual({ scopeFlags: Structure | Publish });
    // What publishes texts asks Content as well.
    for (const path of ["cms/page/publish", "cms/area/publish", "cms/import/publish"]) {
      expect(resolvePhiMemberTokenRoute("POST", `/api/site/${path}`), path).toEqual({ scopeFlags: Content | Structure | Publish });
    }
    expect(resolvePhiMemberTokenRoute("POST", "/api/site/cms/import/translations")).toEqual({ scopeFlags: Content | Publish });
    expect(resolvePhiMemberTokenRoute("POST", "/api/site/cms/import/settings")).toEqual({ scopeFlags: Settings });
    expect(resolvePhiMemberTokenRoute("GET", "/api/site/admin/users")).toEqual({ scopeFlags: Members });
    expect(resolvePhiMemberTokenRoute("DELETE", "/api/site/admin/users")).toBeNull();
    expect(resolvePhiMemberTokenRoute("GET", "/api/site/admin/member-tokens")).toBeNull();
    expect(resolvePhiMemberTokenRoute("GET", "/api/v1/auth/me")).toBeNull();
    expect(resolvePhiMemberTokenRoute("GET", "/api/v1/auth/account/tokens")).toBeNull();
    expect(resolvePhiMemberTokenRoute("GET", "/api/addons/x/y")).toBeNull();
  });
});
