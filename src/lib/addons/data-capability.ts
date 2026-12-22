import "server-only";

import type { PoolClient } from "pg";

import { PHIS_ADDON_QUERY_MAX_LIST } from "./contract.ts";
import type { PhisLevelRequirement } from "@phis/contracts/levels";
import type {
  PhisAddonManifestV1,
  PhisAddonQueryArguments,
  PhisAddonQueryPageRequest,
  PhisAddonQueryRow,
  PhisDataCapabilityV1,
  PhisDataTransactionV1,
} from "./contract.ts";
import {
  compilePhisAddonQueries,
  cursorColumnName,
  type PhisAddonCompiledOrdering,
  type PhisAddonCompiledQuery,
} from "./query-sql.ts";
import {
  decodePhisAddonCursor,
  encodePhisAddonCursor,
} from "./query-cursor.ts";
import { derivePhisAddonSchemaName } from "./schema-name.ts";
import type { PhisAddonRowAssets } from "./row-assets.ts";
import type { PhiDiscardedMediaObject } from "@/db/media-discard";
import { getPool, withTransaction } from "@/lib/db";

/**
 * Running an Add-on's declared queries.
 *
 * Two things happen here that the Add-on cannot influence. Core substitutes its own Site and actor
 * wherever a compiled statement asks for them, so no argument can aim a query at another tenant. And a
 * mutation is refused before it runs unless the row-level authority allows it -- the ladder is applied
 * by the write path rather than left to the Add-on to consult, because a check that has to be
 * remembered is one that eventually is not. An insert that names a group is refused the same way when
 * the actor does not stand in it.
 *
 * The one exception is declared in the descriptor rather than decided here: a query stating
 * `authority: "addon"` runs as the Add-on does in a job, whoever calls it, and the operator is shown it
 * as the bypass it is.
 *
 * `mayActOnRow` on the authorization capability answers the same question. It is for deciding what to
 * offer a user; this is what actually holds.
 */

/** The compiled catalog per Add-on build, keyed by manifest digest so a changed build recompiles. */
const compiledCatalogs = new Map<string, Map<string, PhisAddonCompiledQuery>>();

function resolveCatalog(manifest: PhisAddonManifestV1, manifestDigest: string) {
  const cached = compiledCatalogs.get(manifestDigest);
  if (cached) {
    return cached;
  }
  const compiled = manifest.schema && manifest.queries
    ? compilePhisAddonQueries(
      derivePhisAddonSchemaName(manifest.addonId),
      manifest.schema,
      manifest.queries,
    )
    : new Map<string, PhisAddonCompiledQuery>();
  compiledCatalogs.set(manifestDigest, compiled);
  return compiled;
}

export class PhisAddonQueryError extends Error {}

type Queryable = Pick<PoolClient, "query">;

type Bound = {
  manifest: PhisAddonManifestV1;
  catalog: Map<string, PhisAddonCompiledQuery>;
  siteId: number;
  actorUserId: number | null;
  /**
   * Asked on the connection the write goes through, so a row this transaction inserted a statement
   * ago is a row the ladder can see.
   */
  mayActOnRow: (input: {
    table: string;
    id: unknown;
    intent: "update" | "delete";
    db: Queryable;
    groupFlags?: Map<number, Promise<number>>;
  }) => Promise<boolean>;
  /**
   * Whether the actor stands in the group an insert names. Injected for the same reason as above. `db`, here
   * and below, is the transaction's client where one is held: a second connection could starve the pool.
   */
  mayUseGroup: (groupId: unknown, db?: Queryable, groupFlags?: Map<number, Promise<number>>) => Promise<boolean>;
  /**
   * Whether the actor meets a requirement (`PhisLevelRequirement`, any one condition) on the Add-on's ladder,
   * the Admin and Manager rules included. Injected, like the two above; a job and a verified hook meet all.
   */
  meets: (requirement: PhisLevelRequirement, db?: Queryable) => Promise<boolean>;
  /**
   * A person acting, as opposed to a job, an event handler or a hook: the only caller who may name another
   * person as a row's owner (`ownerParameter`), because only a caller holds a level of their own.
   */
  caller: boolean;
  /**
   * The member an insert names as the row's owner: the user behind an entitlement subject of this Site, while
   * they are an enabled member of it; `null` for anybody else. Injected, like the questions above.
   */
  resolveOwner: (subject: unknown, db?: Queryable) => Promise<number | null>;
  /** True when nobody authenticated at all, which is the case for a hook and for nothing else. */
  unauthenticated: boolean;
  /**
   * What becomes of a row's files when the row goes. Absent where the Add-on has no assets capability.
   *
   * Here rather than in the assets capability because the act is a delete, and a delete is this
   * capability's. The two meet at the row: one owns the statement, the other owns the files it leaves.
   */
  rowAssets: PhisAddonRowAssets | null;
  /**
   * The group flags read in this transaction, so many rows of one group ask once. Absent outside a
   * transaction, where every call asks again.
   */
  groupFlags?: Map<number, Promise<number>>;
};

/**
 * The row a delete names, taken from the arguments the way the statement itself will take it.
 *
 * Read before anything happens, and only to know what to look up: whether the delete is allowed, and
 * whether it matches a row at all, is still the statement's answer and nothing here anticipates it.
 */
function deleteOwnerId(bound: Bound, name: string, args: PhisAddonQueryArguments) {
  const descriptor = (bound.manifest.queries?.queries ?? [])
    .find((entry) => entry.name === name && entry.kind === "delete");
  return descriptor && "idParameter" in descriptor ? args[descriptor.idParameter] ?? null : null;
}

function readArgument(
  args: PhisAddonQueryArguments,
  name: string,
  queryName: string,
) {
  if (!(name in args)) {
    throw new PhisAddonQueryError(`Query "${queryName}" needs an argument named "${name}".`);
  }
  return args[name] ?? null;
}

/**
 * Turns the compiled bindings into the values one call passes.
 *
 * `site` and `actor` never come from the arguments. That is the whole reason bindings are a list of
 * sources rather than a list of names: the Add-on has no way to supply a value for either.
 */
function resolveBindings(
  query: PhisAddonCompiledQuery,
  bindings: PhisAddonCompiledQuery["bindings"],
  bound: Bound,
  args: PhisAddonQueryArguments,
  descriptorParameters: { id?: string; group?: string; ownerUserId?: number },
  page: { size: number; keys: string[] },
) {
  return bindings.map((binding) => {
    switch (binding.from) {
      case "parameter": {
        const value = readArgument(args, binding.name, query.name);
        if (!binding.json || value === null) {
          return value;
        }
        // Serialised here rather than left to `pg`, which turns an object into JSON and an array into a
        // PostgreSQL array literal. `undefined` comes back for a value JSON cannot carry.
        const document = JSON.stringify(value);
        if (document === undefined) {
          throw new PhisAddonQueryError(
            `Query "${query.name}" was given a value for "${binding.name}" that is not a document.`,
          );
        }
        return document;
      }
      case "literal":
        return binding.value;
      case "actor":
        return bound.actorUserId;
      case "owner":
        // Resolved and checked in `run` before the statement; a binding without it is a compiler mistake.
        if (descriptorParameters.ownerUserId === undefined) {
          throw new PhisAddonQueryError(`Query "${query.name}" names an owner that was not resolved.`);
        }
        return descriptorParameters.ownerUserId;
      case "site":
        return bound.siteId;
      case "id":
        return readArgument(args, descriptorParameters.id!, query.name);
      case "group":
        return readArgument(args, descriptorParameters.group!, query.name);
      case "cursor":
        return page.keys[binding.index]!;
      case "limit":
        // One more than the page, which is how "is there another one" is answered without a count.
        return page.size + 1;
    }
  });
}

function descriptorParametersFor(manifest: PhisAddonManifestV1, name: string) {
  const descriptor = manifest.queries?.queries.find((entry) => entry.name === name);
  if (!descriptor) {
    return {};
  }
  return {
    id: descriptor.kind === "update" || descriptor.kind === "delete"
      ? descriptor.idParameter
      : undefined,
    group: descriptor.kind === "insert" ? descriptor.groupParameter : undefined,
    ownerParameter: descriptor.kind === "insert" ? descriptor.ownerParameter : undefined,
    ownerDuty: descriptor.kind === "insert" ? descriptor.ownerDuty : undefined,
    requires: descriptor.authority === "addon" ? undefined : descriptor.requires,
    alsoAllowedBy: descriptor.authority === "addon" ? undefined : descriptor.alsoAllowedBy,
    addonAuthority: descriptor.authority === "addon",
    lists: (manifest.queries?.parameters[name] ?? [])
      .filter((parameter) => parameter.list === true)
      .map((parameter) => parameter.name),
  };
}

/**
 * The one argument a caller controls the size of.
 *
 * Everything else in this vocabulary is bounded by the descriptor: a page has a ceiling, a condition has
 * a fixed shape, a value is one value. A list is the exception, so it gets the bound here rather than
 * being trusted -- an unbounded list is the unbounded read paging removed, arriving through a parameter.
 *
 * Refused rather than shortened. A truncated list answers about some of the rows and reports it as an
 * answer about all of them, which is the failure the cursor exists to prevent in the other direction.
 */
function requireList(
  args: PhisAddonQueryArguments,
  name: string,
  queryName: string,
) {
  const value = args[name];
  if (value === undefined || value === null) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new PhisAddonQueryError(
      `Query "${queryName}" declares "${name}" as a list, and this call passed a single value.`,
    );
  }
  if (value.length > PHIS_ADDON_QUERY_MAX_LIST) {
    throw new PhisAddonQueryError(
      `Query "${queryName}" was given ${value.length} values for "${name}", ` +
      `and a list carries at most ${PHIS_ADDON_QUERY_MAX_LIST}.`,
    );
  }
}

function requireQuery(bound: Bound, name: string, kind: PhisAddonCompiledQuery["kind"]) {
  const query = bound.catalog.get(name);
  if (!query) {
    throw new PhisAddonQueryError(`No declared query named "${name}".`);
  }
  if (query.kind !== kind) {
    throw new PhisAddonQueryError(`Query "${name}" is a ${query.kind}, not a ${kind}.`);
  }
  return query;
}

/**
 * The order a select is read in: the one the call names out of the query's `orderings`, or the query's
 * own where it names none.
 *
 * Asked before anything runs, and refused loudly rather than read in some other order: a page in an
 * order the caller did not ask for looks like an answer and is not one, and a key the query does not
 * declare is a mistake in the Add-on, not a wish to narrow. The cursor is decoded against what this
 * answers, which is what turns away a cursor read in another of the orders.
 */
function chooseOrdering(
  query: PhisAddonCompiledQuery,
  name: string,
  requested: PhisAddonQueryPageRequest["ordering"],
): PhisAddonCompiledOrdering | null {
  if (requested === undefined) {
    return query.paging
      ? {
        ordering: query.paging.ordering,
        first: { sql: query.sql, bindings: query.bindings },
        next: { sql: query.paging.sql, bindings: query.paging.bindings },
      }
      : null;
  }
  const declared = query.paging?.orderings;
  if (!declared) {
    throw new PhisAddonQueryError(
      `Query "${name}" declares no orderings, so a call cannot choose one.`,
    );
  }
  if (typeof requested !== "object" || requested === null || typeof requested.key !== "string") {
    throw new PhisAddonQueryError(`Query "${name}" was asked for an ordering without a key.`);
  }
  if (requested.direction !== "asc" && requested.direction !== "desc") {
    throw new PhisAddonQueryError(
      `Query "${name}" was asked for ordering "${requested.key}" in a direction that is neither "asc" nor "desc".`,
    );
  }
  const chosen = declared.get(requested.key);
  if (!chosen) {
    throw new PhisAddonQueryError(`Query "${name}" declares no ordering "${requested.key}".`);
  }
  return chosen[requested.direction];
}

/**
 * How large a page actually is: the smallest of what was asked, what the Add-on allows, and the ceiling.
 *
 * A request that asks for nothing gets the Add-on's own limit, which is what an unpaged call used to
 * return and keeps the ordinary case unchanged. A request for zero or nonsense gets one row rather than
 * an error -- the page size is a wish, and a wish that cannot be granted is narrowed, not refused.
 */
function pageSize(requested: number | undefined, allowed: number) {
  if (requested === undefined || !Number.isFinite(requested)) {
    return allowed;
  }
  return Math.max(1, Math.min(Math.floor(requested), allowed));
}

async function run(
  db: Queryable,
  bound: Bound,
  name: string,
  kind: PhisAddonCompiledQuery["kind"],
  args: PhisAddonQueryArguments,
  request: PhisAddonQueryPageRequest = {},
) {
  const query = requireQuery(bound, name, kind);
  const parameters = descriptorParametersFor(bound.manifest, name);
  const ordered = chooseOrdering(query, name, request.ordering);
  const held = db === getPool() ? undefined : db;

  for (const list of parameters.lists ?? []) {
    requireList(args, list, name);
  }

  if (bound.unauthenticated && kind !== "select" && kind !== "aggregate") {
    /*
     * No actor at all, no writing -- and said before the ladder rather than after, so all three
     * mutations answer the same way. The ladder would refuse an update and a delete on its own, but
     * silently, with a zero that means "no row for you"; here there is no row-level question to be
     * ambiguous about, because this caller may change nothing whatever the row is. An insert has no row
     * to judge at all, and is the one that would otherwise go through.
     *
     * Narrower than "no user": an operator and an internal caller both have a null user id, and a job
     * has none either, while none of the three is anonymous. Only a caller who never identified
     * themselves lands here -- today that is a hook, and nothing else.
     *
     * A query declaring the Add-on's own authority lands here too. That authority is what a verified
     * hook is given and an unverified one is not, and a declaration in the descriptor is no reason to
     * believe a caller nothing else vouched for.
     */
    throw new PhisAddonQueryError(
      `Query "${name}" changes rows, and this request has no actor behind it.`,
    );
  }

  if (parameters.requires) {
    /*
     * Before everything else, including the read of the row: whether this caller may run this query at
     * all is a question that does not depend on which row they aimed it at, and answering it first is
     * what stops a refusal from telling them a row exists.
     *
     * Refused loudly, unlike the row ladder. A missing level is not "no row for you" -- there is nothing
     * to withhold, and an Add-on that offered the action to the wrong person wants to hear so.
     */
    if (!await bound.meets(parameters.requires, held)) {
      throw new PhisAddonQueryError(
        `Query "${name}" requires a level or duty this actor does not hold.`,
      );
    }
  }

  /*
   * The Add-on's own authority, for this query and nothing else: the ladder and the group check below are
   * passed over exactly as they are for a job, and a level guard was never declared beside it. Read from
   * the descriptor on every call rather than from the capability, so the query before and the query
   * after it in the same request -- in the same transaction -- keep the caller's authority.
   *
   * What it does not pass over is in the statement rather than here: the Site filter, the one row the key
   * addresses, and the scope columns Core writes on insert.
   */
  if ((kind === "update" || kind === "delete") && query.scoped && !parameters.addonAuthority) {
    /*
     * Before the statement, never after: a refused write must not have happened.
     *
     * Only asked where there is something to ask about. A table with no owner and no group carries no
     * row authority, so the ladder answers no to every row in it -- and putting that question to it
     * anyway would make the level guard above decorative, allowing the attempt and then refusing it with
     * a silent zero. Such a table's writes must state `requires` or the Add-on's own authority, which
     * validation enforces, and that is then the whole of the authority rather than half of it.
     */
    const id = readArgument(args, parameters.id!, name);
    if (!await bound.mayActOnRow({ table: query.table, id, intent: kind, db, groupFlags: bound.groupFlags })) {
      /*
       * The declared bypass, and the only thing that is asked after the row rather than before it.
       *
       * Order is the whole of it. `alsoAllowedBy` stands in for an authority the row did not grant, so it can
       * only be weighed once the row has answered -- ask it first and the owner's own path stops being
       * reachable without it. And the refusal stays the ladder's: a caller with neither the row nor the
       * level gets the same silent zero as before, because the alternative would turn a moderation query
       * into a way of asking whether a row exists.
       */
      if (!parameters.alsoAllowedBy || !await bound.meets(parameters.alsoAllowedBy, held)) {
        return { rows: [] as PhisAddonQueryRow[], rowCount: 0, cursor: null };
      }
    }
  }

  if (kind === "insert" && parameters.group && !parameters.addonAuthority) {
    /*
     * The group is the only scope column an insert names, because a row may belong to any group the
     * actor is in. That makes it the only way an insert could reach outside the actor's standing, so it
     * is checked rather than trusted -- Core writes the Site and the owner itself, and this is what
     * keeps the group as narrow as they are.
     *
     * Refused loudly, unlike the ladder above. There a silent zero is the point, because it does not say
     * whether the row exists; here there is nothing to withhold, and a swallowed insert would look to
     * the Add-on exactly like one that happened.
     */
    const groupId = readArgument(args, parameters.group, name);
    if (!await bound.mayUseGroup(groupId, held, bound.groupFlags)) {
      throw new PhisAddonQueryError(
        `Query "${name}" names a group the acting user does not stand in.`,
      );
    }
  }

  let ownerUserId: number | undefined;
  if (kind === "insert" && parameters.ownerParameter && parameters.ownerDuty) {
    /*
     * The row is handed to the person the caller names (`ownerParameter`). Only a person acting may do it, and
     * only with the duty the query names (`ownerDuty`): a job, an event handler and a verified hook act for nobody and hold
     * no level of their own, so the answer they would get -- the Add-on's yes -- is not asked at all.
     * Then the subject must be an enabled member of this Site, as a group must be one the caller stands in.
     * Refused loudly, like a group: a swallowed insert would look like one that happened.
     */
    if (!bound.caller) {
      throw new PhisAddonQueryError(
        `Query "${name}" names the row's owner, and this call has no person acting: a job, an event handler or a hook cannot hand a row to somebody.`,
      );
    }
    if (!await bound.meets([parameters.ownerDuty], held)) {
      throw new PhisAddonQueryError(
        `Query "${name}" names the row's owner, which needs duty ${parameters.ownerDuty.duty} on ${parameters.ownerDuty.ladder} this actor does not hold.`,
      );
    }
    const owner = await bound.resolveOwner(readArgument(args, parameters.ownerParameter, name), held);
    if (owner === null) {
      throw new PhisAddonQueryError(`Query "${name}" names an owner who is no enabled member of this Site.`);
    }
    ownerUserId = owner;
  }

  if (!query.paging || !ordered) {
    // db-boundary-exempt: the Add-on brought this SQL and owns the tables it names.
    const result = await db.query(
      query.sql,
      resolveBindings(query, query.bindings, bound, args, { ...parameters, ownerUserId }, { size: 0, keys: [] }),
    );
    return {
      rows: result.rows as PhisAddonQueryRow[],
      rowCount: result.rowCount ?? 0,
      cursor: null,
    };
  }

  /*
   * Every select is paged, and the page is the whole of what a caller can reach in one call. The first
   * page runs the plain statement; every page after it runs the one with the keyset clause, whose
   * comparison values come out of the cursor rather than out of the arguments -- an Add-on cannot aim a
   * page at a row it did not just read.
   */
  const { paging } = query;
  const keys = request.cursor
    ? decodePhisAddonCursor(name, ordered.ordering, request.cursor)
    : [];
  const size = pageSize(request.limit, paging.limit);
  const statement = keys.length > 0 ? ordered.next : ordered.first;
  /*
   * Called with text and values, never with a `name`, and that is load-bearing rather than a style.
   *
   * A declared optional filter compiles to `($n::TYPE IS NULL OR col = $n)`, and an unnamed statement is
   * planned at bind time with the real values: PostgreSQL folds the null test away and `col = 'x'` goes
   * into the index condition, exactly as a hand-written filter would. Give this call a `name` and it
   * becomes a prepared statement that may be planned generically -- measured on 200k rows, the index
   * condition disappears and 2475 rows are read and discarded to return 25.
   *
   * So: no `name` here, and no prepared-statement layer above it. The server-side `plan_cache_mode` does
   * not reach this -- that one governs the cache for prepared statements, and there is none.
   */
  // db-boundary-exempt: the Add-on brought this SQL and owns the tables it names.
  const result = await db.query(
    statement.sql,
    resolveBindings(query, statement.bindings, bound, args, parameters, { size, keys }),
  );

  // The extra row is read and then dropped: it was never part of the answer, only of the question
  // whether there is one after it.
  const raw = (result.rows as PhisAddonQueryRow[]).slice(0, size);
  const more = result.rows.length > size;
  const last = raw[raw.length - 1];
  const cursor = more && last
    ? encodePhisAddonCursor(
      name,
      ordered.ordering,
      ordered.ordering.map((_, index) => last[cursorColumnName(index)]),
    )
    : null;
  /*
   * The cursor columns are Core's and leave with Core. An Add-on that saw them would start reading
   * them, and then the way a cursor is carried would be part of the contract instead of an
   * implementation detail -- the same reason the cursor itself is opaque.
   */
  const rows = raw.map((row) => {
    const projected: Record<string, unknown> = { ...row };
    for (let index = 0; index < ordered.ordering.length; index += 1) {
      delete projected[cursorColumnName(index)];
    }
    return projected as PhisAddonQueryRow;
  });
  return { rows, rowCount: rows.length, cursor };
}

/**
 * Runs the body on a client, opening a transaction where there is not one already.
 *
 * `pending` says which case this is. Inside an Add-on's own transaction the commit is somebody else's
 * and the objects must wait for it, so they are handed up rather than removed here.
 */
async function withRowDeleteTransaction<T>(
  db: Queryable,
  pending: PhiDiscardedMediaObject[] | null,
  body: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (pending) {
    return await body(db as PoolClient);
  }
  return withTransaction(async (client) => {
    const result = await body(client);
    return result;
  });
}

function buildOperations(
  db: Queryable,
  bound: Bound,
  /** Where discarded objects go while a transaction is still open, or null outside one. */
  pending: PhiDiscardedMediaObject[] | null,
): PhisDataTransactionV1 {
  return Object.freeze({
    async select(name, args = {}, page = {}) {
      const result = await run(db, bound, name, "select", args, page);
      return { rows: result.rows, cursor: result.cursor };
    },
    async aggregate(name, args = {}, page = {}) {
      const result = await run(db, bound, name, "aggregate", args, page);
      return { rows: result.rows, cursor: result.cursor };
    },
    async insert(name, args = {}) {
      return (await run(db, bound, name, "insert", args)).rows[0] ?? null;
    },
    async update(name, args = {}) {
      // The row as it stands after the write. A refusal comes back as an empty result and so answers
      // null, which is what a row that was never there answers too -- and so does a declared `where`
      // that did not hold, which is how a repeated change of state learns it already happened.
      return (await run(db, bound, name, "update", args)).rows[0] ?? null;
    },
    async delete(name, args = {}) {
      // The removed row, not a count. A refusal comes back as an empty result and so answers null, which
      // is what a row that was never there answers too.
      const query = bound.catalog.get(name);
      const rowAssets = bound.rowAssets;
      const ownerId = query && rowAssets?.slotted(query.table)
        ? deleteOwnerId(bound, name, args)
        : null;
      if (!query || !rowAssets || ownerId == null) {
        return (await run(db, bound, name, "delete", args)).rows[0] ?? null;
      }

      const { row, objects } = await withRowDeleteTransaction(db, pending, async (client) => {
        /*
         * Read first, delete second, give up third.
         *
         * The links name the files and the cascade takes them with the row, so afterwards there is
         * nothing left to ask. Reading before the statement costs an indexed lookup on a row that may
         * turn out to be untouchable -- and that is the cheap half of the trade: the alternative is
         * deleting files for a statement that then refuses, which nothing can undo.
         */
        const assetIds = await rowAssets.collect(client, query.table, ownerId);
        const deleted = (await run(client, bound, name, "delete", args)).rows[0] ?? null;
        if (!deleted || assetIds.length === 0) {
          return { row: deleted, objects: [] as PhiDiscardedMediaObject[] };
        }
        return { row: deleted, objects: await rowAssets.discard(client, assetIds) };
      });

      if (objects.length > 0) {
        // Outside the transaction either way: the store cannot be rolled back, so it is touched only
        // once the rows are certain. Inside an Add-on's transaction that certainty comes later still.
        if (pending) {
          pending.push(...objects);
        } else {
          await rowAssets.drain(objects);
        }
      }
      return row;
    },
  } satisfies PhisDataTransactionV1);
}

export function buildPhisAddonDataCapability(input: {
  manifest: PhisAddonManifestV1;
  manifestDigest: string;
  siteId: number;
  actorUserId: number | null;
  mayActOnRow: Bound["mayActOnRow"];
  mayUseGroup: Bound["mayUseGroup"];
  meets: Bound["meets"];
  /** A person acting rather than a job, an event handler or a hook (`Bound.caller`). */
  caller: boolean;
  resolveOwner: Bound["resolveOwner"];
  unauthenticated: boolean;
  /** Absent where the Add-on declares no asset slots, and then a delete is only ever a statement. */
  rowAssets?: PhisAddonRowAssets | null;
}): PhisDataCapabilityV1 {
  const bound: Bound = {
    manifest: input.manifest,
    catalog: resolveCatalog(input.manifest, input.manifestDigest),
    siteId: input.siteId,
    actorUserId: input.actorUserId,
    mayActOnRow: input.mayActOnRow,
    mayUseGroup: input.mayUseGroup,
    meets: input.meets,
    caller: input.caller,
    resolveOwner: input.resolveOwner,
    unauthenticated: input.unauthenticated,
    rowAssets: input.rowAssets ?? null,
  };
  // The pool itself is queryable in the same way a client is; only the transaction needs a client.
  const pooled = buildOperations(getPool() as unknown as Queryable, bound, null);
  return Object.freeze({
    ...pooled,
    async transaction(body) {
      const pending: PhiDiscardedMediaObject[] = [];
      // The handle offers the four operations and nothing else, so an Add-on has no way to commit,
      // roll back, or leave the transaction open. Returning ends it; throwing undoes it.
      const result = await withTransaction((client) => body(buildOperations(client, { ...bound, groupFlags: new Map() }, pending)));
      // Only now: a rollback would have put the rows back, and the objects have to still be there
      // when it does. Notes written inside the transaction leave with it.
      if (pending.length > 0) {
        await input.rowAssets?.drain(pending);
      }
      return result;
    },
  } satisfies PhisDataCapabilityV1);
}
