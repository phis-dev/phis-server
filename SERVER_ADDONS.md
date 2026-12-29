# Phi Server Add-on Contract

## Status

This document defines the v1 contract for extending `@phis/server` and binding Site Modules to server
capabilities.

Common Site authentication methods and session authority remain in Core under
[AUTHENTICATION.md](./AUTHENTICATION.md); they are not optional Add-ons. A new authentication protocol may
be supplied by an audited Add-on, but it must resolve into the Core global-user, Site-membership, and
session contract. Its bound Site Module remains presentation-only and cannot become a second credential or
session authority.

The terminology is strict:

- Site/client extensions are **Modules**.
- Server extensions are **Add-ons**.
- **Core** is the built-in server capability provider.

Loading a package from request or database data, allowing a Module to install server code, or exposing
direct database access to browser code violates this contract.

### Not built

The following parts of this contract are not implemented. None of them is represented by a fallback:

- **DDL separation for `phis`.** An Add-on schema is owned by the migration role, and the serving role
  holds only usage and data access there. The Core schema is not separated the same way: the serving role
  owns the `phis` tables, because the operator setup page (`src/app/(operator)/setup/actions.ts`) applies
  `scripts/sql/001_create_phis.pgsql` through `src/db/bootstrap.ts`, and `phis schema apply` runs as the
  serving role (section 15).
- **`@phis/addon-sdk`.** The build-time half described in section 3 -- descriptor builders, result-type
  generation, a context double -- has no package.
- **Capabilities without a delivery.** `@phis/server/authentication:v1` is named in the Core catalogue
  but is not bound to an Add-on context. It is a name a Site Module asks about -- Core performs
  authentication -- and there is nothing to hand an Add-on about it.
  An Add-on requiring one of them is refused at dispatch, by the job runner, and when its service factory
  is resolved (section 13).
- **Site-admin activation and configuration.** A Site's request for an Add-on and its settings are
  written by `phis addon site` and `phis addon config`. There is no Site-admin API or page for either, and
  no provider setup flow.
- **Rollout reconciliation.** Every serving instance writes `phis.server_instances` at startup and on an
  interval, and `phis instance list` shows where instances disagree about the release or the Add-on set.
  `phis addon enable|upgrade` wait for every ready instance to serve the new Add-on set, and a load
  balancer probes `GET /api/v1/ready` (section 17). Rolling out across hosts is phis-host's.

Provider-owned viewer roles and the universal Core role claim are governed by
[AUTHORIZATION.md](./AUTHORIZATION.md). Add-on capability availability and viewer-role authorization
are separate gates.

## 1. Identities and terminology

### Module

A Module is a namespaced extension compiled into a Site application. It may contribute React UI,
widgets, layouts, presets, navigation, authoring Clients, controller Clients, and other Site-runtime
artifacts supported by the Module ABI.

A Module id is `<npm-package>/modules/<module>`, and everything the Module owns hangs off it as
`<npm-package>/modules/<module>/<namespace>/<leaf>`. The `modules` marker is required, including for a
package with a single Module: without it, nothing can tell a Module name from a namespace. The grammar
and its enforcement are normative in
[THIRD_PARTY_MODULES.md](https://github.com/phis-dev/phis-ui/blob/main/THIRD_PARTY_MODULES.md).

Examples:

```text
@phis/support/modules/support
@phis/github/modules/github
```

### Add-on

An Add-on is a namespaced, operator-installed server extension. It is never compiled into
`@phis/server`: it is installed at runtime as one artifact (section 7). It may contribute server
routes, webhook handlers, jobs, schema and query descriptors, server-side service providers, and
versioned capabilities supported by the Add-on ABI.

One package carries one product, and its name is the Add-on id. There is no `-server` postfix; the two
halves are told apart by their entrypoints rather than by two package names:

```text
package:  @phis/github
addonId:  @phis/github
modules:  @phis/github/modules/github
```

The halves may not carry separate versions, digests or URLs, because anything that can drift eventually
does ([DISTRIBUTION.md](./design/DISTRIBUTION.md), section 4).

Logical identity and physical package identity remain separate fields, and normally hold the same
string. A replacement package may be named differently; the logical Add-on id is API and persistence
identity and does not follow a repackaging.

### Core

Core is compiled into every `@phis/server` release, is never installed as an Add-on, and cannot be
disabled per Site. It participates in capability discovery as:

```text
@phis/server/core
```

### Capability

A Capability is a namespaced, versioned server interface supplied by Core or one Add-on. Capability
version is independent from provider package version.

```text
@phis/server/threads:v1
@phis/server/resource-links:v1
@phis/server/support:v1
@phis/github/issues:v1
```

The version sits in the id. A capability's `interfaceDigest` identifies it in a snapshot; for Core
capabilities it is derived from the id alone and describes no shape. A shape change raises the id to
`:v2`, Core stops offering `:v1`, and an Add-on requiring the old one is refused at dispatch by name
alone. A service kind has no version in its name and needs its interface digest to say the same thing.

### One supplier, and what happens when there are two

"Supplied by Core or one Add-on" is a count, not a turn of phrase. A capability names a single place an
installation goes for that interface, and two Add-ons claiming the same id is not a preference to
resolve but an installation that has not been decided.

It is refused in two places, and both are needed:

- **`phis` refuses the second install.** That is where a person makes the mistake, and it is the only
  place they can be told before anything depends on it.
- **Resolution refuses a double claim.** The capability is reported unavailable with a diagnostic code,
  and an Add-on requiring it is refused as though nobody offered it.

The CLI check alone would make this a request rather than an invariant: an install root is a directory,
and a directory can be written to by something other than `phis`. The resolver is what makes the
guarantee hold; the CLI is what makes it legible.

**Picking one is not an option.** Choosing by load order or alphabetically produces an installation that
works, routed through a supplier nobody selected, and the operator finds out when the behaviour is
wrong rather than when the configuration is. Refusing to start is the other overreach -- a misplaced
directory must not take the server down.

The end state is the same one an installation reaches when it names a capability nobody supplies: off,
with a reason. One state, not two.

### How a Capability reaches an Add-on

Declaring one is not receiving one. `requiredCoreCapabilities` decides whether the Add-on may run at
all; what it then gets is a bound object on its request context, built per request, with the Site and
the acting user closed over. There is no argument through which an Add-on could name another Site or
ask about somebody else -- the restriction is the shape of the thing rather than a check inside it,
which is the same reason a Storage Provider is handed its own secret instead of a reference it could
substitute.

Only declared Capabilities are present, and a Capability this release does not offer never arrives as a
broken object: the Add-on was already refused. An Add-on reaching for one it did not declare finds
`undefined` at the point where it made the mistake.

## 2. Module-to-server binding

Every Site Module declares exactly one server binding:

1. Core, optionally with required Core capabilities; or
2. exactly one logical Add-on id, with required capabilities supplied by that Add-on.

The relation from Module to server provider is single-valued:

```text
Site Module -> Core
```

or:

```text
Site Module -> one Server Add-on
```

The following rules apply:

- A Module must not bind to several Add-ons.
- A Module must not install, enable, import, or dynamically discover an Add-on.
- A Module binding never auto-enables its provider.
- A Module may require additional Core capabilities without changing its single provider binding.
- One Add-on may serve several Modules only when they intentionally share one integration owner,
  deployment lifecycle, and security boundary.
- Cross-domain composition uses Core contracts such as Threads, Resource Links, runtime signals, or an
  explicitly approved bridge contract; it is not hidden multi-Add-on ownership.
- A client-only Module with no special server service binds to Core without additional capability
  requirements.

Reference bindings:

```text
@phis/support/modules/support -> Core
@phis/github/modules/github  -> @phis/github
```

## 3. Package halves and module graphs

One package may carry a Module half, an Add-on half, or both, under one name and one version. The halves
are separated by entrypoint and by process, not by package:

```text
@phis/marketplace            Module half: ".", "./server", "./client", "./authoring-client"
@phis/marketplace/addon/*    Add-on half: "./addon/manifest", "./addon/runtime"
```

A file or a `./server` export of the Module half is not an Add-on and is never loaded by `@phis/server`.
`./server` belongs to the Module and runs in the Site process; the Add-on half is built from
`./addon/runtime` into one artifact and runs in the `@phis/server` process.

The separation is mandatory:

- Module entrypoints contain Site-runtime and authoring code.
- Add-on entrypoints contain server-only code.
- `@phis/server` never imports a Site or React package, and never imports an Add-on package by name.
- A Site application never imports an Add-on entrypoint.
- An Add-on never imports `@phis/ui`.
- Both sides may depend on the neutral, React-free `@phis/contracts` package for shared wire schemas.
- Server-only and Site/Client entrypoints remain physically separate module graphs.

Two neutral packages sit between the sides, and what separates them is when they run:

- `@phis/contracts/addon` states what an Add-on declares or implements.
- `@phis/contracts/access` states the authorization vocabulary `@phis/server` and `@phis/ui` both
  evaluate -- claim shapes, policy shapes, and the one evaluator, `canPhiAccessSubjectReach`. It lives
  there because both decide the same question in different processes and cannot defer to each other:
  `@phis/server` in its guards, the Site while rendering and in the browser. One compiled source is the
  only arrangement in which they cannot disagree. `@phis/server` depends on it, which is why nothing may
  enter it that does more than hand back data. Validation stays in Core: a check shipped to an Add-on
  runs in the Add-on's address space, at the version the Add-on chose, and only if the Add-on calls it,
  so it can never be the authoritative one.
- `@phis/addon-sdk` is to carry what an author uses while building -- descriptor builders, generation
  of result types from declared queries, and a context double for tests. It is not built yet. It
  depends on the contract and is a development dependency and nothing else: an Add-on with the SDK
  removed still runs.

The split is a boundary rather than a discipline. A package carrying runtime code can be installed twice
at two versions, and anything stateful inside it would then exist twice; keeping the SDK out of the
runtime path means that question is never asked.

Publishing a Module does not publish, install, authorize, or activate its corresponding Add-on.

## 4. Add-on and route namespace

Every Add-on uses a scoped logical id:

```text
@scope/name
```

Unscoped Add-on ids are invalid. Routes preserve both identity segments:

```text
@phis/github
-> /api/v1/addons/phis/github/...
-> /api/v1/hooks/phis/github/...
```

```text
@acme/github
-> /api/v1/addons/acme/github/...
-> /api/v1/hooks/acme/github/...
```

Lossy values such as `phis_github` are not canonical Add-on, route, or persistence identity. Inside an
internal technical identifier they may appear as a readable fragment, on one condition: that identifier
must be collision-free. A collision-resistant digest is how that is achieved when the identifier has to
be computed without a lookup. Where it is instead recorded once and uniquely indexed, the lookup does
the same work, and the readable fragment may stand alone -- which is what a schema name does, because an
operator reads it by hand and a digest would cost more there than it buys. What remains forbidden is
computing a lossy value and then treating it as identity.

## 5. Add-on manifest

Every Add-on exports a server-only manifest, `PhisAddonManifestV1` from `@phis/contracts/addon`:

- `manifestVersion`
- `addonId` (the logical id; the route namespace is derived from it), `packageName`, `packageVersion`
- `name`: the Add-on's display name in its `sourceLocale`, trimmed, 1 to 64 characters. **Required**, with no
  fallback to `addonId`: manifest validation reports a missing or malformed one and Core refuses to install
  or upgrade such a manifest. It is shown wherever people pick or see the Add-on and is not an identifier
- `serverAbi`: the compatible Add-on ABI range
- `capabilities`: provided capabilities with their interface digests
- `serviceProviders`: service-provider descriptors when the Add-on implements a Core-owned service kind
- `requiredCoreCapabilities`: Core capability ids
- `apiRoutes` and `hooks`: route descriptors with method, path, handler, authentication policy, body
  limit, rate-limit class, and timeout
- `jobs`
- `schema`: the schema descriptor, or `null` when the Add-on owns no tables, and `migrationVersion`
- `queries`: the declared query catalog
- optional `settings`, `roles`, `groups`, `groupWriter`, `occasions`, `notices` (with `notices:v1` and
  `sourceLocale`, see [`notices:v1`](#noticesv1)), `products`, `modules`, `media`,
  `users` (required with `users:v1`, see [`users:v1`](#usersv1)), `billing`, `payments` and `entitlements`
  (`delivers: { reason }` with `entitlements:v1`: it delivers products it does not supply, see
  [`entitlements:v1`](#entitlementsv1))

The manifest digest is the SHA-256 of the manifest's canonical JSON and therefore covers every field. The
manifest never contains runtime secrets.

### Route descriptors

An entry in `apiRoutes` (`PhisAddonApiRouteDescriptor`) and an entry in `hooks`
(`PhisAddonHookDescriptor`) share most of their fields. They differ in which of them may be left out,
because a hook has no authentication policy to fall back on and Core will not guess its limits for it.
`src/lib/addons/manifest.ts` validates the descriptors when the manifest is admitted, and
`src/lib/addons/dispatcher.ts` applies them on every request.

| Field | API route | Hook | Meaning |
| --- | --- | --- | --- |
| `id` | required | required | Lower-case descriptor id, unique across the Add-on's routes and hooks together. |
| `method` | required | required | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. `HEAD` is not declared: it reaches the `GET` of the same path. |
| `path` | required | required | The path below the Add-on's root, without leading or trailing slash; a segment may be a `:name` parameter. |
| `handler` | required | required | The key in `apiHandlers` or `hookHandlers` that serves it. |
| `auth` | required | -- | The minimum authentication policy; see below. A hook is unauthenticated by construction. |
| `siteScoped` | required | optional, absent means `false` | Whether the request names a Site (`x-phis-site-key`), which every capability needs. |
| `bodyLimitBytes` | optional, default 1 MiB | **required** | A body above it is refused with `413` before the handler runs. |
| `timeoutMs` | optional, default 15 s | **required** | The handler is aborted through its `signal` and the caller is answered `504`. |
| `rateLimitClass` | optional, absent means no limit | **required** | The bucket the request is counted in; see below. |
| `verification` | -- | optional | How Core checks the caller's signature; see [External hooks](#external-hooks). |

`auth` takes one of three values (`PhisAddonAuthPolicy`):

- `internal` -- the request carries the transport key of the Site `x-phis-site-key` names (route class
  `site`; the operator's `api.internalToken` is refused, as is another Site's key). The key authenticates
  the Site, not the caller: the Site relays browser requests under `/api/addons` to `/api/v1/addons/*` with
  its own key, so any visitor, signed in or not, reaches such a route (a guest checkout, a download or
  update feed), and the route must authorize the caller itself. No user is resolved; the handler sees an
  internal actor. `siteScoped` must be `true`: the key speaks for that one Site, and a handler without a
  Site would act beyond it.
- `site-user` -- the Site's transport key and a signed-in user of the Site. `siteScoped` must be `true`, and
  the route names its `area` and, in a staff Area, `requires`, which Core checks before the handler
  ([Areas and levels](#areas-and-levels)); refused with `403` otherwise. (`site-admin` is gone since 0.12.)
- `operator` -- an operator session. `siteScoped` is the descriptor's choice here, since an operator is
  not a user of any one Site.

`rateLimitClass` is a name, not a number. Every class has the same limit: 60 requests per client IP in a
fixed window of 60 seconds, after which Core answers `429` with a `Retry-After` header
(`src/lib/rate-limit.ts`). The counter is kept per Add-on, per class and per client IP, so two routes that
name the same class share one budget, and a route in a class of its own has its own. The counter lives in
the memory of the running instance: it is not shared between the instances of a load-balanced
installation, and it starts afresh when the process does. Callers whose address cannot be read share a
single bucket rather than each getting their own. One call is not counted: a hook read by the Site's own server
-- its confirmed key, and no forwarding header (`x-forwarded-for`, `x-forwarded-host`, `x-real-ip`,
`forwarded`) -- as a page render makes it. A visitor the Site relays carries those headers and is counted, by
the address where the Site names one.

### Media limits

`media: { maxFileBytes?, kinds?, maxPerField? }` states what the Add-on takes as Media through its own
Forms: the largest file in bytes, the kinds of file (`PhiMediaKind` values of `@phis/contracts/media`), and
the most Assets one multi-Asset field holds. Absent, and any limit left out, means no limit of the Add-on's
own beyond Core's. `src/lib/addons/manifest.ts` reads it strictly when the manifest is admitted: an object
with no other keys, the two numbers positive whole numbers, `kinds` a non-empty list of known kinds without
duplicates.

The Site UI applies it in the Media fields of the Add-on's Module (`media-asset`, `media-assets`): a field's
own `max` may be lower, never higher, and a file too large or of another kind is refused before it is sent.
The Add-on enforces it again where it stores a value, since a Form is not the only way in. **Core does not
check an upload against it:** an upload goes into the Media library, addressed to no Add-on.

The limits reach the Site through the capability snapshot (`/api/v1/site/capabilities`), where the Site
learns of an Add-on at all: the Add-on's provider entry (`PhiCapabilityProvider` of
`@phis/contracts/server-capabilities`) carries `media`, the manifest's object as it was admitted
(`composePhisCapabilitySnapshot` in `src/lib/addons/capability-snapshot.ts`). It is there whatever the
provider's state, since a Module whose provider is not `available` reads none of it, and it is absent
where the manifest states none, and for Core.

### Adding to the manifest

A field added after this manifest version is already in the wild is **optional, and defines what its
absence means**. A required addition would lock every installation out the moment Core is upgraded: the
stored manifest was written as it was built, its author had not forgotten the new field, and the digest
means the file cannot be repaired by hand either. The initial fields may demand an explicit `null`,
because no stored manifest predates them.

`manifestVersion` is for something else and is deliberately rarer: it changes when an existing field's
*meaning* changes, where an old manifest is not incomplete but wrong, and reading it under the new rules
would install something subtly incorrect. Refusing is right there, and it is expensive on purpose.

The package exposes two explicit server entrypoints, both under `addon/`:

```text
@scope/package/addon/manifest
@scope/package/addon/runtime
```

`addon/manifest` exports `phisAddonManifest` and must be safe for inspection without starting jobs,
opening connections, or reading secrets. `addon/runtime` exports `phisAddon`: the same manifest plus the
handler maps (`apiHandlers`, `hookHandlers`, `jobHandlers`, `eventHandlers`) and `serviceFactories`,
each optional (`PhisAddonRuntimeV1`). There is no
package-root fallback. The installed artifact is `addon/runtime` bundled into one file, and Core reads
the manifest from its `phisAddon.manifest` ([ADDON_HOWTO.md](./ADDON_HOWTO.md)).

The `addon/` prefix is what keeps the halves apart inside one package. A Module already spends `./server`
on its React Server Components -- code that runs in the *Site* process -- and an Add-on runs in this one.
Two different processes called "server" in one package name is the kind of collision that surfaces at
build time, in somebody else's build. The prefix also makes the one way these exports are ever resolved
visible: Core loads the artifact by file path against its digest (`src/lib/addons/installed.ts`) and
never by package name, so the only resolver that will ever meet `addon/runtime` is a Site build whose author reached for
the wrong half.

The prefix holds whether or not a Module half is present. A package with one half is not a different
kind of package, and a rule that only applies sometimes is one that has to be remembered.

## 6. Installation and deployment authority

Only `phis-cli` may:

- install, upgrade, or remove an Add-on artifact
- validate Add-on ABI and descriptor collisions
- execute reviewed Add-on migrations
- write and remove entries in the Add-on desired state
- globally enable or emergency-disable an Add-on
- build and deploy `@phis/server`
- distribute an artifact to every instance and reconcile the release across them

No browser route, Site Module, persisted CMS value, Add-on handler, or database row may:

- install a package
- submit or execute arbitrary SQL
- submit a migration manifest
- change a package name or version
- create a dynamic package import
- add a top-level Next.js route
- globally enable server code

Installation and upgrade are deployment operations, not Site configuration operations. They do not
require a release: an Add-on is installed into a running server, and only a change to `@phis/server`
itself is a build.

How an artifact reaches the machine in the first place -- configured sources, the package list an
instance compares against, what is recorded about an Add-on's origin, and how far update handling may
be automated -- is [DISTRIBUTION.md](./design/DISTRIBUTION.md). Nothing there widens this section: acquisition
is a deployment operation like the rest.

## 7. Install root and desired state

An Add-on is one self-contained ESM artifact. `phis-cli` places it in the install root and records the
entry -- its identity, its validated descriptors, two digests and its `flags` (`PhisAddonInstallationFlag`,
`Enabled` set by `phis addon enable`; an entry still carrying the earlier `enabled` is refused) -- in the
operator-owned desired state. No Add-on is compiled into `@phis/server`, and there is no second mechanism beside this one.

Self-contained is a requirement, not a recommendation. An artifact carries its dependencies and leaves
no bare import behind except `node:` builtins, because Node resolves a bare specifier by walking up:
one left in place reaches whatever `node_modules` sits above the install root, including the server's
own. An Add-on that cannot be bundled -- one needing a native binary or a runtime-loaded asset -- is
therefore not an in-process Add-on at all. Its capability belongs in Core, or in the separate-process
shape planned in [ADDONS_PLANNED.md](./design/ADDONS_PLANNED.md), section 3.

The artifact's address is derived, never stored:

```text
<install root>/<scope>/<name>/<version>/addon.mjs
```

Together, the install root and the desired state are the only authority for code loadable by a running
release:

- Every load address is computed from the logical Add-on id under a fixed root. A stored string is a
  selector among artifacts already on this instance, and never becomes an import specifier itself.
- No request, database value, environment value, or Module selection becomes an unrestricted import
  specifier.
- The artifact digest is verified against the file before the first load, and an artifact that no
  longer matches is refused rather than loaded.
- The descriptors in the desired state are bound to the artifact by the manifest digest, so a
  hand-edited entry cannot widen an Add-on's routes, capabilities, or schema.
- An Add-on present only in the database is not loadable.
- An Add-on present only in the install root is not effective until registry reconciliation succeeds.
- An installation without Add-ons produces an empty desired state while the fixed Core routes remain
  valid.

The install root is deployment state and must never be part of a build artifact or container image.
Because it is per-instance while the registry is shared, an artifact has to be present with a matching
digest on every instance before the registry may report the Add-on as enabled; enabling first makes it
answer on one instance and fail on the others.

Node cannot unload an ES module. The digest therefore travels in the load address as its cache key: a
new digest is a different specifier, so the next dispatch reaches the new code while requests already
in flight finish on the old one, and the superseded version stays resident until the process restarts.

### Getting out of a state this release cannot validate

A stored manifest can stop validating without the operator having touched anything: a Core release that
renames a capability or a service kind invalidates every entry that named the old one. The manifest was
right when it was written, and the digest means it cannot be edited by hand without breaking a second
check.

Reading the desired state in order to **run** an Add-on stays strict -- an invalid manifest is exactly
what must not be executed. Reading it in order to **describe or change** it does not:

```
phis addon list       shows invalid entries first, by name, with what fails
phis addon check      diagnoses before loading anything, and names the way out
phis addon upgrade    replaces the entry, even from the same artifact when the entry is broken
phis addon disable    and then remove, on an entry that does not validate
```

The exception in `upgrade` is the point of it: re-installing an unchanged artifact is normally refused
as a no-op, but when the stored entry is what is broken, re-writing it is the repair. What gets written
is validated either way, which is the check that actually protects anything.

`phis addon forget` is the last resort: it removes an entry from the desired state without reading it,
and leaves the artifact on disk for `phis addon check` to report.

## 8. Fixed Core routes

`@phis/server` owns two fixed optional catch-all Route Handlers:

```text
/api/v1/addons/[scope]/[name]/[[...path]]
/api/v1/hooks/[scope]/[name]/[[...path]]
```

The route files are Core-owned and are never generated per Add-on.

### Authenticated Add-on API

`/api/v1/addons/*` handles Site-, user-, or operator-authenticated Add-on operations. Core applies the
declared minimum authentication policy before dispatch; the policies, and the limits a route may leave
to their defaults, are listed under [Route descriptors](#route-descriptors).

```text
/api/v1/addons/phis/github/installations
/api/v1/addons/phis/github/repositories
/api/v1/addons/phis/github/resource-links
```

### External hooks

`/api/v1/hooks/*` handles external webhooks, OAuth callbacks, setup callbacks, and equivalent
provider-originated requests.

```text
/api/v1/hooks/phis/github/webhook
/api/v1/hooks/phis/github/oauth/callback
/api/v1/hooks/phis/github/setup/callback
```

Hook authentication is provider-specific but descriptor-controlled. Core still enforces method, body
limit, request identity, rate-limit class, logging envelope, and timeout policy. A hook has to state its body limit,
rate-limit class and timeout itself; the defaults an API route may rely on do not apply to it
([Route descriptors](#route-descriptors)). Authenticated APIs
and external hooks never share an implicit authentication policy.

#### A hook may be told its Site, and may still not write

A hook is unauthenticated by construction -- that is what makes it callable by a payment provider, or by
somebody else's Core reading a catalogue. Without a Site it has no capabilities at all, because every one
of them is Site-scoped: it can verify a signature and touch no data.

`siteScoped` on a hook descriptor changes only that. The Site comes from `x-phis-site-key`, the header
every Site-scoped route already uses, and a hook that asks for one and does not get it answers 404 --
which incidentally keeps the address out of indexes and off casual scanners. The header is not a secret
and this is not access control; it is hygiene, and it costs nothing.

What does not change is who is calling: nobody. The actor stays null, and null on a hook means something
it does not mean anywhere else. An internal caller arrives as `{kind:"internal"}`, an operator as
`{kind:"operator"}`, and a job carries system authority -- all three have no Site user id and none of
them is anonymous. Only a hook has no actor at all.

**A request with no actor may read and may not write.** All three mutations are refused before the
ladder is consulted, because there is no row-level question to be ambiguous about: this caller may change
nothing whatever the row is. Insert is the one that needed saying -- update and delete would have been
refused by the ladder anyway, while an insert has no row to judge and would otherwise have gone through,
writing owner-less rows on an address anybody may call.

This is why a public listing endpoint is a hook and not an API route: the reading it needs is available,
and the writing it must not do is impossible rather than merely undone.

**Payment ingress:** a Payment Provider hook may request
`@phis/server/payment-notifications:v1`. Its bound `receive` verifies the original request through the
registered Provider and reconciles Core-owned payment records. This is narrowly verified ingress,
not ambient write authority: the hook actor remains null, and the hook still cannot mutate Add-on
data or perform merchant actions. It does not use the generic raw-body HMAC delivery claim as a
completed-payment receipt. [PAYMENTS.md](./PAYMENTS.md) and [PAYMENTS_STRIPE.md](./PAYMENTS_STRIPE.md)
define profile ownership, verification, durable acknowledgement and retryable failures. The capability
is in the delivered catalogue and is bound only to the original Payment hook request.

#### A hook that needs to write says how it can be believed

`verification` on a hook descriptor is how an unauthenticated address stops being anonymous:

```ts
verification?: {
  scheme: "hmac-sha256";
  header: string;            // "x-hub-signature-256"
  prefix?: string;           // "sha256="
  secret: string;            // a secret name an operator has set for this Add-on on this Site
  deliveryIdHeader?: string; // "x-github-delivery"
  deliveryRetry?: "onFailure"; // only beside deliveryIdHeader
}
```

Core checks it before the handler is even looked up (`src/lib/addons/hook-verification.ts`), over the
**raw body**: parsing first and re-serialising would digest something the sender never sent, and every
key ordering would be a way for the two to differ. The comparison is timing-safe, and it is made here
rather than in each handler because a signature compared with `===` inside somebody's route is a
signature compared in variable time.

- `secret` is resolved per Site, through the same reference machinery `secrets:v1` uses, so a verified
  hook is necessarily `siteScoped: true` -- the manifest refuses one that is not.
- `deliveryIdHeader`, where stated, is claimed after the signature matched and before the handler runs.
  The claim is keyed by (Add-on, delivery id). A repeat answers `200 {"ok":true,"duplicate":true}`
  without invoking the handler. Signature verification precedes every claim and every duplicate check.
  The header must name an id the provider makes **unique provider-wide** -- across every Site, hook and
  account it delivers for, as GitHub's `X-GitHub-Delivery` is -- not one unique only per Site or per
  endpoint: the key holds no Site or hook, so an id two Sites' deliveries could share makes the second a
  duplicate of the first (or, with `deliveryRetry`, a 422 mismatch) and it is never handled.
- **Without `deliveryRetry`** the claim (`phis.addon_hook_deliveries`) is a plain one. A **2xx** answer
  keeps it: a repeat answers `200 {"ok":true,"duplicate":true}` without invoking the handler. A failed
  runtime load, a thrown handler error, an invalid response and a non-2xx answer release only that
  attempt's claim, matched on its own `received_at` at full database precision, so the same signed
  delivery id can be processed again and stale cleanup cannot delete a later reservation. A timeout
  stops Core waiting, not necessarily the handler: while it still runs its claim stays reserved and
  duplicates are acknowledged without starting concurrent work; its eventual 2xx keeps the claim, an
  eventual failure releases it. A process crash, a handler that never settles or a failed database
  release leaves the claim reserved, with no automatic recovery. Partial side effects still need
  idempotent Add-on operations; Core does not roll them back.
- **`deliveryRetry: "onFailure"`** (phis-contracts 0.15; the manifest refuses it without
  `deliveryIdHeader`) adds to that, in `phis.addon_hook_delivery_attempts`, a lease, a completion token and a
  binding to Site, hook and body, and settles by what the handler answered:
  - The first claim binds the id to the Site, the hook and the SHA-256 of the raw body. A delivery of the
    id for another Site, hook or body answers **422** and is not handled.
  - Each attempt holds a lease (the hook's `timeoutMs` plus a minute) with a completion token of its own.
    Only the current token settles the claim, and only when the handler has really ended.
  - A **2xx** answer, or a permanent refusal (**4xx** other than 408 and 429), completes the claim; later
    deliveries are duplicates.
  - A throw, an answer that is not a Response and a retryable status (**408, 429, 5xx**, also 1xx/3xx)
    release it; the next signed delivery of the id takes it with a new token.
  - A run past `timeoutMs` answers **504** and ends Core's wait, not the attempt: it stays Running until
    the handler settles it with its own token -- a late 2xx or permanent refusal completes it, a late
    failure releases it. Meanwhile the dispatcher renews the lease (a minute, every half minute), so a
    redelivery hears **409** rather than starting a second run beside the first.
  - While an attempt holds an unexpired lease, a delivery of the id answers **409** with `Retry-After`
    (the lease's remaining seconds): not done yet, not acknowledged.
  - The lease is crash protection only: one that ran out (the process died, or stalled past it) is taken
    over by the next delivery, and the old token then settles nothing.
  - A delivery id claimed in `addon_hook_deliveries` -- before the hook opted in -- is a duplicate; such
    claims have no outcome on record and are never replayed. Likewise an id claimed with the opt-in stays
    taken if a later version drops it.
  - Core never redelivers by itself; it only stops refusing a redelivery. GitHub requires manual or
    separately automated redelivery. The handler must be safe to run again after a partial run --
    idempotent on what it writes; Core does not roll its side effects back.
- Both tables are forgotten 30 days after the first claim by the Core job `hook-deliveries.prune` (or
  `phis maintain --task hook-deliveries`), never an attempt that still holds its lease.
- A missing or unreadable secret answers **503**, not 401. The caller did nothing wrong, and 503 is what
  makes the sender try again once the operator has finished configuring the Add-on.
- A bad signature answers **401** and nothing else happens.

**A verified delivery writes as a job does**: system authority over the Add-on's own tables, and the
actorless thread reach of section 18. An unverified hook keeps the rule above -- it may read `data:v1`,
and `threads:v1`, `resource-links:v1` and `support:v1` refuse it outright, reads included, because the
reach those three confer rests on a link a person wrote as consent and handing it to whoever found an
unsigned address would make that consent meaningless.

## 9. Dispatch contract

Before an Add-on handler receives a request, Core verifies:

1. the scoped logical Add-on id
2. presence in the local install root, with an artifact matching its recorded digest
3. global deployment enablement
4. registry reconciliation for the locally installed entry
5. Site enablement when the route is Site-scoped
6. package, Add-on ABI, and capability compatibility
7. applied migration version
8. required configuration and secret availability
9. an exact declared method and subpath match (`HEAD` matches the `GET`; Core drops the answer's body)
10. authentication and authorization policy
11. request size, rate limit, timeout, and audit requirements

The dispatcher never gives an Add-on control before these checks. An Add-on cannot claim another
namespace or register outside its own route namespace.

## 10. Handler context

An Add-on handler receives one argument, `PhisAddonRequestContext` from `@phis/contracts/addon`:

- `addonId` and `requestId`
- `method`, `url`, `headers`, the raw `body` bytes, the matched `path`, and its `pathParams`; `method` is
  `HEAD` where a `HEAD` reached a `GET` route or hook, answered as for `GET` without its side effects (a
  count, a write)
- `site`: `{ id, key, publicBaseUrl, timeZone, sourceLocale }` for a Site-scoped route, otherwise `null`;
  `sourceLocale` is the language the Site's own texts are written in (immutable, TRANSLATIONS.md), what a
  person on the Site types unless they say otherwise -- a Form's default, the language of a text an Add-on
  records for staff. A command's `site` carries it too.
- `actor`: a Site user, an operator, an internal caller, or `null` on a hook
- `locale`: the language the request is read in, as Core resolves it for its own reads -- the `x-locale` a
  Site sends for the page it draws, else `Accept-Language`, else `en` -- a locale key; `null` where no reader
  stands behind the request (an Add-on that runs a route for a command, which writes and reads the texts as
  written). What a handler hands `products:v1` and `translations:v1` to answer a reader in their language
- `client`: the client of the request, limited to what the manifest asked for in
  `requestContext` (see "Request context" below); `null` where Core verified no client address
- `capabilities`: the Core capabilities the manifest declared, bound to this Site and actor (section 13)
- `signal`: an `AbortSignal` that fires when the caller aborts or the declared `timeoutMs` elapses; a
  timed-out request answers 504, and the handler is not cancelled

`site.timeZone` is the Site's IANA zone as Core stores it (`phis site set --time-zone`): in its canonical
spelling, never empty, and `UTC` where the operator named none. It is the zone an Add-on counts days and
periods in -- sold per day, revenue per month -- because a day is the Site's day, not the host's and not
UTC's. Core offers no date functions in a declared query (`now` is an instant, and nothing turns one into
a day), so an Add-on that groups by day works the day out itself, in this zone, and stores it beside the
instant, e.g. `paid_on` (`YYYY-MM-DD`) next to `paid_at`. The job, event and command contexts carry the
same `timeZone` on their `site`. It is read with the Site's row Core resolves anyway, so it costs no
query of its own. A serving process holds that row, zone included, until it restarts: a zone changed
with `phis site set` reaches requests, hooks, events and jobs after the restart, and commands at once.

There is no database handle, no general secret accessor, no logger, and no outbound HTTP client on the
context. Mediated Module Storage is planned in [ADDONS_PLANNED.md](./design/ADDONS_PLANNED.md),
section 2.

Request values never define effective Site, Add-on identity, package name, secret namespace, or
database namespace.

Trusted in-process Add-ons are not a security sandbox. Code not trusted by the operator runs in a
separate process or container behind an authenticated service boundary.

### Internal service providers

An Add-on may implement a Core-owned in-process service kind through the same installation and
activation boundary. This is the only extension path for infrastructure implementations such as an
S3-compatible Media Storage Provider, a future LDAP/SCIM/Entra Directory Provider, a translation
unit ([TRANSLATIONS.md](./TRANSLATIONS.md)), or a place a Support ticket's work is forwarded to
(`@phis/server/service/support-forwarding`, [design/THREADS.md](./design/THREADS.md) section 12), a
place the Media picker can take files from (`@phis/server/service/media-source`), a tax service
(`@phis/server/service/taxes`, `PhisTaxProviderV1`) or a tax rate source (`@phis/server/service/tax-rates`,
`PhisTaxRateSourceV1`, both in `@phis/contracts/taxes`), or the renderer of billing documents
(`@phis/server/service/billing-renderer`, `PhisBillingRendererV1` in `@phis/contracts/billing-renderer`); a
private loopback HTTP route, dynamic import, or Module-owned adapter is not an alternative.

Each manifest descriptor declares:

```text
service kind
package-qualified provider key
interface digest
runtime factory export key
required Core capabilities
```

The runtime exports the matching factory map. Core resolves a factory only after validating the static
manifest, unique `(service kind, provider key)`, interface digest, Add-on and Site activation,
configuration, secret availability, migration state, and local instance readiness. The factory receives
a restricted server-only service context and schema-validated profile configuration; it never receives
arbitrary database or secret access.

A service-provider descriptor is not a Module binding and is not inserted as a second implementation of
one uniquely owned capability. A Core-bound Module calls its Core domain service; Core selects the
configured service implementation internally. Multiple Storage Provider implementations may therefore
coexist without changing the rule that one Module binds to exactly one Add-on or Core.

A Media Storage Provider states how a Client is to deliver an upload body, as a typed plan, and settles
the staged object when the Client reports it done. Core never assumes a transport on a Provider's behalf,
and an Add-on never gains a browser endpoint or a second upload lifecycle of its own; `init` and
`finalize` stay Core routes for every Provider.

Provider data remains bound to the concrete provider/profile identity that created it. Disabling or
removing a Provider preserves that binding and fails closed; Core must not reinterpret it through a
fallback Provider. Storage-specific profile, upload, delivery, and migration rules are normative in
[GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md). User/group Directory bindings, scoped synchronization,
and assertion provenance are designed in [DIRECTORY_PROVIDERS.md](./design/DIRECTORY_PROVIDERS.md).

A Media Source (`@phis/server/service/media-source`, `PhisMediaSourceAdapterV1` in
`@phis/contracts/media-source`) is a stock archive, a DAM or a brand portal that the Media picker
searches beside the Site's own library. Like Support Forwarding, nothing is configured in Core: every
implementation that resolves for the Site and probes `Usable` (`PhisMediaSourceProbeFlag`) is offered, each source addressed as
`<providerKey>#<key>`, and the factory is called with `(null, context)`. Core asks it to `list` a page
and, when an item is chosen, to `take` it: the Add-on hands over bytes, never an address for Core to
fetch, and Core imports them as an ordinary Asset of the Site Space. Nothing stores a reference into a
source. Every call carries Core's deadline as an `AbortSignal` (probe 5 s, list 15 s, take 60 s), and an
answer that does not hold the contract is logged and shown as "the source did not answer". The routes,
the checks and the import rules are in [design/MEDIA_SOURCES.md](./design/MEDIA_SOURCES.md).

An access-log source (`@phis/server/service/access-log`, `PhisAccessLogSourceAdapterV1` in
`@phis/contracts/access-log`) parses the lines of a web server's log -- nginx or Apache "combined", Caddy JSON,
IIS W3C -- into access records for Core. **A contract without a Core delivery yet**, as `identityProvider`
is: the kind, its interface (`probe`, `parse`; at most 1000 lines of 16 KiB per call, 5 s per call) and its
digest ship so an Add-on can be built against them, but Core does not yet read a journal or a file, resolve
an implementation or call one, so an installed one parses nothing. When it is delivered, Core reads the
lines (journal cursor or file offset, bounded per run) and hands them over; an implementation is a pure
function and reads no file and no journal itself. The Site's own records (below) need none of it.

The two tax kinds are registered with phis-contracts 0.10, digests included. Core calls them since it
delivers `taxes:v1` ([TAXES.md](./TAXES.md)): a tax service (`@phis/server/service/taxes`) is the engine of a
tax profile bound to its provider key (`phis tax profile add`), and its factory receives
`PhisTaxProviderConfigV1` (`profileKey`, `mode`, `accountIdentity`) and a context whose `readCredentials` reaches
exactly the profile's references into the Add-on's own Site secret namespace (`{}` where it has none). It must
answer `probe`, `calculate`, `record`, `reverse` and `recover`; Core reserves every `record` and `reverse` first,
sends one stable `providerIdempotencyKey` and Core's transaction id as the unique reference, and asks `recover`
with the same command where an answer was lost. A rate source (`@phis/server/service/tax-rates`) is configured
per Site in the administrator's one order (`phis tax sources add|order`); its factory receives
`PhisTaxRateSourceConfigV1` (`sourceKey`) and a context whose `readCredentials` answers `null` where the source
needs none. It answers `probe` and `reportRates`, and `preset` where its probe names presets. Core asks it only
for what its probe declared covered, one category per call, never during a checkout, and changes no rate by
itself: what it reports differently becomes a proposal a person confirms (TAXES.md section 3.1). Every call
carries Core's deadline (15 seconds) as an `AbortSignal`.

A billing renderer (`@phis/server/service/billing-renderer`, registered with the phis-contracts 0.11 draft,
digest included) prints an issued billing document as PDF for Core, the same one for every issuer (owner,
2026-12-06). The operator selects one per Site (`phis billing renderer set --site --provider`, `show`,
`probe`, `clear`, `retry`); the selection records the Add-on that declared the provider key, its probe and the
Site's branding, and resolves only to that Add-on. The factory is called with `(null, context)`
(`PhisBillingRendererServiceContext`: `providerId`, `providerKey`, `siteKey`): a renderer needs no
configuration, credential or capability. `probe` answers the formats (`application/pdf` required),
`PhisBillingRendererFlag` bits (`SwissQrBill`, `EpcQr`, `PdfA`) and its own words (`texts`: at most 200 keys
of the renderer's naming, each word one line of at most 1000 characters with `%1`, `%2` for what a document
fills in, no two different words sharing their first 50 characters), written in the manifest's
`sourceLocale`, which a manifest providing a renderer must state; Core checks it when it is recorded and
refuses, at `billing:v1` `issue` with `file: "render"`, a payment code it does not print. No language is
refused: Core records the words in the Site's translation store as the Add-on's (`translations:v1`'s
machinery under `<addonId>: billing document`, at `set`, `probe` and before every rendering) and translates
them like every other text of the Site. `render` is asked by Core's task for a document issued that way,
never by an issuer, after the probe is asked again, with the document as stored, its locale, its words in
that locale (`texts`: every declared key), the Site's time zone and branding (logo bytes of a PNG, JPEG or SVG Asset of
at most 1 MiB, accent colour), and answers at most `PHIS_BILLING_RENDER_MAX_BYTES` (10 MiB) of PDF. Every call
carries Core's deadline (probe 15 s, render 60 s). A failure keeps the document `pending` with the reason
shown to staff and is asked again; an issuer's own attached file wins over it
([PAYMENTS.md](./PAYMENTS.md#16-billing-documents-billingv1), rendered documents).

Payments use the same Provider installation/factory boundary. Their implemented service kind,
consumer capability, bound credentials and merchant profiles are normative in
[PAYMENTS.md](./PAYMENTS.md). Payment types are exported from `@phis/contracts/payments` and `/addon`;
the Payment service kind/version/digest and capabilities are admitted in runtime catalogues only
when Core can execute them. Multiple Payment Provider Add-ons do not supply competing implementations
of the consumer capability: Core is its sole supplier and selects the merchant profile's Provider.

### Jobs

A job is declared as `{ id, handler, schedule? }`, where `handler` names an entry in `jobHandlers` and
`schedule` says when Core runs it: `{ every, at?, weekday? }` with `every` one of `5m`, `15m`, `30m`,
`hourly`, `daily`, `weekly` (`PHIS_ADDON_JOB_INTERVALS`), `at` a time of day `HH:MM` in UTC for the
daily and weekly steps, and `weekday` an ISO weekday (1 = Monday) for the weekly step. A job without a
schedule runs only when an operator starts it.

**Core keeps the schedule.** Every serving instance runs the same clock (`src/lib/jobs/scheduler.ts`):
once a minute it computes, for every scheduled job and every Site the Add-on is ready on, the latest
moment the schedule names (`src/lib/jobs/slots.ts`), and claims that moment by inserting a row keyed on
it into `phis.job_runs`. The unique key admits exactly one instance; the others are told the moment is
taken. No leader is elected and no instance knows how many there are, which is why `@phis/server`
serving from several instances is no longer a reason for the operator to own a timer. The rules of the
ledger are in [DB.md](./DB.md#phisjob_runs):

- **One run per moment**, however many instances. A moment nobody claimed while every instance was down
  is run once at the next start -- the latest one only. A job does not receive a week of missed runs
  after a week of downtime.
- **A lease, and a takeover.** The runner renews a lease on its row while the job runs. A row unfinished
  past its lease belonged to an instance that died, and the next tick of any instance runs the job
  again. A job is therefore written to be repeatable: a run that is interrupted and run again must
  arrive at the same state, which `data:v1` upserts and `dedupeKey` on `notify` and `emit` give you.
- **No run beside itself.** A job still going when its next moment comes has that moment recorded as
  skipped, not run -- a run past its lease included, since that one is the next takeover's. A handler
  finishes well inside its own step or declares a longer one. A tick claims one moment after another
  and lets the runs go side by side, so a slow job of one Add-on delays nobody else's.
- **Five minutes at the shortest.** A job that would have to look more often is polling for an event,
  and an event is what it should be given (see Events). Jobs run per Site, so a short step multiplies by
  the Sites of a stage, and the services a job reads have quotas of their own.
- **The operator's switch.** `phis addon job --addon <id> --job <job id> [--site <site key>] --pause`
  stops the clock for one job, `--resume` starts it again; `phis addon jobs` shows every job's last
  outcome and the recent runs, with the instance that ran each and whether it succeeded, failed or was
  skipped.

Core's own owed work runs on the same clock as Core jobs owned by `@phis/server`: `addon-events.deliver`
and `notifications.deliver` every five minutes, the retries behind the two outboxes, `entitlements.expire`
every five minutes (it announces the entitlements that ended and those whose grace began, see [`entitlements:v1`](#entitlementsv1)),
`billing.documents.render` every five minutes (the billing documents Core renders through the Site's billing
renderer, see Internal service providers), `auth.prune` hourly
for expired sessions and finished sign-in transactions, and `job-runs.prune` daily. The housekeeping that
used to be `phis maintain` runs there too (see Maintenance without a timer). `phis mail drain` remains for
a retry the operator wants now.

**A job has no actor.** It is the Add-on acting on its own data, not a person acting through it, so the
row-level ladder has nobody to apply and `data:v1` writes with system authority. A job context carries
`addonId`, `jobId`, `runId`, `site` (`{ id, key, timeZone }`, the zone as on a request, section 10),
`capabilities`, and `signal`; the signal fires when the run loses
its lease to another instance. That is exactly why a job is started only by the scheduler or through the
internal-token route and never from a request: an Add-on able to start its own job from a handler would
have built itself a way around the ladder.

#### Running a job now

`phis addon job --addon <id> --job <job id> --site <site key> --api-base-url <url>` posts to the serving
instance's internal `/api/v1/addons/jobs` route and runs the job out of turn -- a job without a
schedule, or a scheduled one the operator wants now. The run claims a moment of its own in the ledger,
so it shows in `phis addon jobs` and is refused while the clock's run of the same job is still going.
`--api-base-url` is required: it is the server's address as seen from where the CLI runs, which the
phis root does not record (for the Debian package `http://127.0.0.1:5301` on the same host).

The job runs in the serving process rather than in the CLI, against the release that instance actually
serves. The CLI stays a caller instead of becoming a second runtime that would have to reproduce the
loader, the pool, and the capability bindings.

#### Maintenance without a timer

The cleanup that no request waits for is Core's own work on this clock. The operator installs no timer
and no systemd unit for it; an installation that has run only the server process has been doing it all
along. Each step is a Core job owned by `@phis/server`, run once per moment for the stage across every
Site, bounded per run, and recorded in the ledger like any other job:

| Job | Step | When (UTC) |
| --- | --- | --- |
| `payments.recover` | asks the Provider for the state of the payments with an unresolved operation, at most 100 a run; it replays no command and skips a payment another reconciliation holds | hourly |
| `upload-sessions.prune` | releases the reservations of upload sessions that ran out | hourly |
| `cdn-uploads.prune` | aborts CDN uploads and imports that ran out, finishes the ones whose hashing stalled, forgets ended ones after 30 days | hourly |
| `queues.prune` | forgets sent mails, processed payment receipts, delivered Add-on events, CDN grants (13 months) and resolved notices (`notices.resolvedRetentionDays`, 180 days) past their window | daily 02:10 |
| `hook-deliveries.prune` | forgets webhook deliveries older than 30 days | daily 02:25 |
| `addon-assets.collect` | collects the files of an Add-on that nothing links to any more | daily 02:40 |
| `support-tickets.close` | writes down as closed the resolved tickets whose requester stayed silent for the window | daily 02:55 |
| `taxes.operations.recover` | asks tax services to settle the tax recordings and reversals whose answer was lost, at most 100 a run, never recording twice | hourly |
| `runtime-metrics.prune` | forgets runtime measurements (`phis.runtime_metric_samples`) older than `runtimeMetrics.retentionDays` (30 days unless set) | daily 03:20 |
| `taxes.prune` | forgets tax calculations that expired unrecorded and tax id checks nothing refers to after 30 days | daily 03:40 |
| `taxes.rates.sync` | asks each Site's tax rate sources when its schedule (weekly unless set) falls due, and writes what differs as proposals a person confirms | daily 04:10 |
| `addresses.prune` | deletes the `Removed` addresses and the guests' addresses older than 30 days that no billing document within its retention and no Add-on share names; at most 1000 a run | daily 03:35 |
| `group-invitations.prune` | deletes joined, approved, declined, revoked and expired group invitations 30 days after they ended; bounded per run | daily 04:25 |
| `secret-instances.purge` | deletes the secret instances nobody bound and nothing read within 7 days of their creation (an abandoned credential form), with their sealed rows, an audit row each and `secret-instance.changed` (`deleted`) to the owner; at most 2000 a run | daily 03:50 |

A step that has more to do than one run allows is finished by the next one. The nights are staggered
and stay clear of `job-runs.prune` at 03:30.

`phis maintain` is the same steps started by hand: `phis maintain [--task <id>] [--dry-run]` runs the
tasks `queue-retention`, `hook-deliveries`, `upload-sessions`, `cdn-uploads`, `addon-assets`,
`support-requester-window` and `payments`, each of which calls the very function its job calls, and
`--dry-run` reports what a run would do without changing anything. One task is not a job:
`addon-storage` lists every Add-on store in full and costs what the stores hold, which is too heavy for
the server process, so it stays in `phis maintain` and an operator runs it when they want the counters
recounted.

### Commands

A command is something an operator tells an Add-on to do from the shell: add a product, cancel an
order, list the subscriptions. The manifest declares each under `commands` -- an `id` in the Add-on's
own vocabulary (`product.add`), the `handler` its runtime exports under `commandHandlers`, a one-line
`description`, and optionally `input`, a short note on what the input holds. `phis addon commands
[--addon <id>]` lists them from the desired state, without a running server.

`phis addon command --addon <id> --command <command id> --site <site key> --as <email|user id>
[--input <json|@file|->] --api-base-url <url>` posts to the serving instance's internal
`/api/v1/addons/commands` route, for the reason a job is started there. The input is one JSON value and
the answer is one JSON value, which the CLI prints. A command context carries `addonId`, `commandId`,
`runId`, `site` (`{ id, key, publicBaseUrl, timeZone }`, as on a request, section 10), `actor`, `input`,
`capabilities`, and `signal`.

A command has an actor, and that is the line between it and a job. `--as` names a member of the Site
who is not disabled, and the command's capabilities are bound to that person as a `site-user` route's
are: the command's `area` and `requires` are checked for them before its handler, `levels:v1` answers for
them, the guarded queries refuse what they may not do, and what
they write carries them as its author. A command can therefore do nothing that person could not do in
the browser. Naming somebody is safe because the route takes only the operator's token
(`api.internalToken`, route class `operator`), which no Site holds; no request to an Add-on's own routes
reaches it.

Over a Site's routes (`/api/site/addons/{scope}/{name}/commands`) a member runs a command as themself, and
only one whose manifest states `requires`: without it nothing says which member may. Such a command is left
out of the member list and answered `409 requires_not_held`; `phis addon command` runs it as before. An
Add-on that means members to run a command states `requires` on it.

A handler throws to refuse, and its message is what the operator reads (`422`). A command Core would
not start -- not installed, not declared, not enabled for the Site, a build the registry does not
describe -- is answered `409`, like a refused job.

### Events

A job is the Add-on asking. An event is Core telling -- or, since Add-ons may emit, another Add-on
telling.

An Add-on declares `eventHandlers: [{ id, event, handler }]`, where `event` is one of Core's own,
`thread.message.created`, `thread.message.updated`, `thread.status.changed`, `thread.link.removed`,
`payment.changed`, `entitlement.changed`, `product.changed`, `asset.changed`, `user.registered`,
`user.changed`, or an event an Add-on emits, named `@scope/name:what.happened`, and `handler` names
an entry in `eventHandlers` on the runtime. One handler per event: two would need an order Core does not
define, and an Add-on wanting two things to happen can do both in one function where the order is
visible.

**Order.** Events about the same subject arrive in the order they happened, and an event that fails holds the
later ones about its subject; events about other subjects go on. There is no attempt ceiling. What belongs
together counts as one subject:

- a subscription, the payments made for it and the billing documents of either;
- a payment outside a subscription and its documents; a document without a sale and what corrects it;
- everything about one person (`user.*`, `entitlement.changed`);
- one thread, one product, one Asset slot, one secret instance;
- everything one Add-on emits, as Core cannot tell its subjects apart.

A handler may not assume anything about the order across subjects: read the present state through the
capability the event belongs to. An event that keeps failing is tried again after everything that can still
arrive, and several take turns. One drain ends after 20 failures (3 where a request's commit started it) and at
a handler that does not finish in time, so an Add-on whose outside system is down is not asked once per subject.

Where the
oldest event an enabled Add-on is owed on a Site waits for longer than its threshold, Core tells the Site's
Admins with its notice `addon-events-stalled` (an Error, key the Add-on, values the Add-on's id, the number
waiting and the threshold in minutes), judged after every run of `addon-events.deliver`. It follows the number
while it is open and is resolved once nothing is owed to the Add-on. An Add-on switched off is left as it is:
its events wait for it on purpose.

The threshold is 30 minutes -- six runs of `addon-events.deliver` -- unless the manifest suggests another
beside its `eventHandlers`: `eventDelivery: { stallAfterMinutes }`, a whole number from 10 to 1440
(`PHIS_ADDON_EVENTS_STALL_MINUTES_*`, phis-contracts 0.15), for an Add-on whose handlers wait on a slow outside
system by design or whose delay a person should hear of sooner; `validatePhisAddonManifestAccess` refuses it
out of bounds or without `eventHandlers`. The operator decides per Site and Add-on in the stage configuration,
longer or shorter, and that value counts instead (`notices.addonEventsStallAfterMinutes`, keyed by Site key and
Add-on id, 10 to 1440; [INSTALL.md](docs/INSTALL.md)). Per Site and Add-on because the stream judged is one
Add-on's on one Site: a Site whose integration waits on a slow partner is not the measure of another. Both are
read strictly -- a value of another type or out of bounds fails `phis config validate` and the judgement of that
Site and Add-on (logged, `notice.core_failed`; the others are judged), and is never read as the default; a Site
key no Site has fails `phis config validate`. The oldest owed event is the head of the stream, `MIN(id)` over
the pending index.

#### Events an Add-on emits

An Add-on that has something to tell declares it under `emits: [{ id, description?, audience? }]` and
sends it through the `@phis/server/events:v1` capability: `context.capabilities.events.emit({ event,
facts?, dedupeKey? })`, from a job, a verified hook or a request handler. The rules:

- **The id carries the emitter.** `@acme/shop:order.placed` is `@acme/shop`'s and nobody else's: the
  manifest validator refuses an `emits` entry whose first half is not the declaring Add-on's own id, and
  Core's names stay bare, so a bare name is Core's and a prefixed one is an Add-on's. The second half is
  `^[a-z][a-z0-9.-]*$`.
- **Emitting is a write to the outbox and nothing more.** Core reads the installed manifests for every
  enabled Add-on whose `eventHandlers` names the id, writes one `phis.addon_event_outbox` row per
  listener that is asked for and configured on this Site, and delivers them the way it delivers its own
  events: after the fact, in key order per emitter, retried until they arrive. Nobody listening is zero rows, not an
  error. `audience: "self"` keeps the event to the emitter, for an Add-on that hands work to its own
  handler after the fact; the default, `"stage"`, is every Add-on of the Site, because the operator
  installed each of them.
- **Facts are values, never references.** `facts` is JSON of at most 16 KiB about what happened. A
  listener runs with system authority over its own tables only, so a fact it would have to look up in
  the emitter's tables is a fact it cannot read; hand it the value.
- **A key makes a repeat safe.** `dedupeKey`, unique within the Site and the event, meets a partial
  unique index: a second emit with the same key writes nothing for a listener already owed the first.
  A job that is run again after a lost lease therefore emits once. The key is remembered until the
  delivered row is removed, 30 days after delivery (the job `queues.prune`).
- **A chain ends.** The outbox row carries a hop count: zero for Core's events, the incoming hop plus
  one for an emit from inside an event handler. At `PHIS_ADDON_EVENT_MAX_HOPS` (4) the emit is refused
  and logged (`addon.event.hop_limit`), which is what stops two handlers answering each other forever.
- **An unverified hook may not emit.** An outbox row is a change, and an unsigned hook changes nothing.

A listener's context is the envelope: `event`, `subject: { kind: "emitted", emitter, occurredAt, hop,
dedupeKey, facts }`, and `deliveryId`, the outbox key, stable across retries. Core itself may listen
later -- a notification occasion raised by an Add-on's event, say -- which is why the envelope is
general and not shaped to any listener.

**Declaring an event is not receiving it.** An event reaches an Add-on only for a thread the Add-on
holds a `Synced` resource link to -- the same predicate that decides whether it may read that thread at
all. Delivering every thread event to every declaring Add-on would be the Site-wide listing `threads:v1`
refuses, arriving by push instead of by pull. A message the Add-on itself imported is never handed back
to it, which is what stops an echo.

Core writes the row in the transaction that caused it (`phis.addon_event_outbox`) and dispatches after
the commit. The request that caused it tries once and reports nothing -- the person was writing a
message, not operating an integration -- and `phis addon job run` drains what is still owed before the
job it was asked for. Delivery is in key order per subject ("Order" above), because events about one thread
are a sequence and applying them out of order leaves a state that never
happened. One drain at a time per Add-on and Site, across every instance of Core: the drain holds a
database advisory lock for its length, and a drain that finds it taken leaves the rows to the one that
holds it. Without that, the after-commit attempt on one instance and the `addon-events.deliver` job on
another read the same owed rows and handed the handler each of them twice. The holder reads again until
nothing is owed (at most ten batches of 200), so an event written during a drain does not wait for the job.
A handler Core stopped waiting for after 15 seconds keeps the lock until it settles, for at most another
minute, so its event is not handed over again while the first call still runs.

An event context carries `addonId`, `event`, `deliveryId` (the outbox key, stable across retries),
`site` (`{ id, key, timeZone }`, the zone as on a request, section 10), a discriminated `subject`,
`capabilities`, and `signal`. Current thread events use
`subject: { kind: "thread", threadId, messageId }`. Like a job, it runs with no
actor and system authority: Core is telling the Add-on about a thread it is already allowed to reach.

**Entitlement events:** `entitlement.changed` carries a `kind: "entitlement"` subject with the subject
reference and the product id, and no state. It is routed to every enabled Add-on of the Site that
declares a handler for it; see [`entitlements:v1`](#entitlementsv1).

**Asset events:** `asset.changed` carries a `kind: "asset"` subject `{ table, ownerId, slot }` (`ownerId` as a
string) and no state: the handler reads the slot through [`assets:v1`](#assetsv1). Like the Payment event it is
owner-directed and not broadcast: it reaches only the Add-on whose schema declares the slot, and only when
that Add-on declares a handler for it; without one no outbox row is written. It runs as any event handler
does -- with system authority and no actor, as a verified caller, never as an unverified hook -- so the handler
may use `assets:v1` (reads) and `products:v1` (register its own products) like a `payment.changed` handler.

**Product events:** `product.changed` carries a `kind: "product"` subject with the product id, and no
state. It is routed like the entitlement event; see [`products:v1`](#productsv1).

**User events:** `user.registered` carries `{ kind: "user", subject }`, `user.changed` `{ kind: "user",
subject, fields }` with the groups of fields that changed and never a value. They reach every enabled Add-on
of the Site that requires `users:v1` and declares a handler for them -- an Add-on that may not read people
hears nothing of them -- and the handler reads what it may through [`users:v1`](#usersv1), which for a
handler is the background road.

`user.removed` carries `{ kind: "user", subject, scope }`: the person is gone from the Site, `scope` `account`
where their account was deleted, `site` where only their membership of this Site ended. It reaches every
enabled Add-on of the Site that declares a handler for it and requires `users:v1` **or** `entitlements:v1`
(an Add-on that knows people only by subject, a licence, has to hear it too), once per subject and Add-on
(`dedupe_key`). It is written only where the person had a subject on the Site, in the transaction that
removed them, after Core removed what it keeps of them there (DB.md; `deletePhisAccount`). The handler
removes what the Add-on holds of the subject, keeps only what a retention requires, and is idempotent;
`users:v1` answers the subject alone from then on.

**Payment events:** `PhisAddonEventContext` also describes
`payment.changed` with a `kind: "payment"` subject containing payment/reference/version and nullable
operation/refund ids. The event is routed only to the consuming Add-on stored on the payment. It does
not require a thread link and is not broadcast. Current manifests are admitted against the delivered
`PHIS_ADDON_EVENTS` catalogue, including this payment event. Checked outbox payment subjects,
transactional persistence and owner-directed recipient routing accompany its admission;
see [PAYMENTS_STRIPE.md](./PAYMENTS_STRIPE.md#6-event-contract-extension). Current thread persistence
and enqueue functions are explicitly typed with `PhisAddonThreadEventId`, preventing payment facts
from being inserted into a thread row.

### Request context

An Add-on learns about the client of a request only what its manifest asks for:
`requestContext?: readonly PhisClientField[]`, a list of `ip`, `userAgent`, `platform`, `languages`, each at
most once (`validatePhisAddonManifest` refuses an unknown field and a duplicate, and the list is part of the
manifest digest). Core fills `context.client` (`PhisAddonClient`) for routes and hooks alike; a field not asked
for is `null` (`languages`: empty).

| Field | Where it comes from |
| --- | --- |
| `ip` | `readPhiClientIp`: `X-Forwarded-For` counted from the right through the trusted proxy hops (`TRUST_PROXY`, see the [README](./README.md)), never its first entry, which a visitor writes; `X-Real-IP` only where there is no list. Nothing else carries the address: there is no `clientIp` |
| `userAgent` | `User-Agent`, cut at 512 characters (as `user_sessions.user_agent`) |
| `platform` | `Sec-CH-UA-Platform` (Chromium over HTTPS; `"macOS"` is `macos`, `"Chrome OS"` and `"Chromium OS"` are `chromeos`, `"Unknown"` is `other`), else the operating system the User-Agent names; one of `android`, `chromeos`, `ios`, `linux`, `macos`, `windows`, `other` |
| `languages` | `Accept-Language` in order of preference, `q` above 0, `*` left out, at most 8, spelled as BCP 47 (`de-CH`), region kept; `locale` stays the resolved Site language |
| `flags` | `PhisClientFlag.GlobalPrivacyControl` for `Sec-GPC: 1`, always, whatever the manifest asks (it protects the visitor); `Mobile` for `Sec-CH-UA-Mobile: ?1` or "Mobi" in the User-Agent, only with `platform` asked for |

`client` is `null` where Core has no verified client address: a command, `TRUST_PROXY=0`, a forwarding chain
shorter than the hops claimed, and a Site rendering a page, which calls Core with its own User-Agent and no
forwarding header. Without a verified address the other headers are not a visitor's, so none of them is handed on.
A hook that a provider's server delivers directly carries that server's data.

Core removes the headers that speak of the client from `context.headers` and from the payment hook's headers:
`user-agent`, `accept-language`, `sec-ch-ua*`, `referer`, `dnt`, `sec-gpc`, `cookie`, `forwarded`,
`x-forwarded-*` and `x-real-ip`. Signatures (`stripe-signature`, `x-github-*`), `Sec-Fetch-*` and `Origin` stay.
An Add-on that read one of them reads `context.client` instead and states the field.

Nothing of it is stored by Core. The Site's admin sees which active Add-on asks for which fields at
`GET /api/site/admin/addons/client-context` (`{ addons: [{ addonId, name, fields }] }`, Site admin only), and
`phis addon check` prints `requestContext`; the Site's privacy notice should name them and what they are used for.

## 11. Deployment and Site activation

Code availability and Site use are separate states.

### Deployment state

Only `phis-cli` controls:

- installed package and version
- ABI compatibility
- migration state
- presence of the artifact in the install root, and its digest
- global enablement or emergency disablement
- release, manifest, and artifact digest

### Site state

An authorized Site administration surface may manage only an already installed and globally available
Add-on for its own Site. No such surface exists yet; the operator writes this state with
`phis addon site` and `phis addon config`:

- requested enabled/disabled state
- Site-scoped non-secret configuration
- provider installation/account mapping
- authorized OAuth or provider setup flow

A Site cannot install code, choose a package version, execute migrations, alter descriptors, read
secrets, or configure another Site.

### Effective state

An Add-on is effective for a Site only when:

```text
present in the local install root with a matching digest
AND globally enabled
AND registry reconciled
AND migrations applied
AND Add-on ABI compatible
AND Site requested enabled
AND required Site configuration valid
```

Disabling it for a Site stops Site-scoped routes, jobs, hooks, and capability projection for that Site.
It does not delete data, secrets, provider installation records, or migration history.

### Asking for an Add-on on a Site

Three switches stand between an artifact on disk and a handler that answers, and they are three
decisions by, in general, three different people:

| Switch | Where | Command |
| --- | --- | --- |
| the instance has it | desired state | `addon install` |
| the instance allows it | `server_addons.flags` | `addon enable` |
| the Site wants it | `site_server_addons` | `addon site --site … --enable` |

`addon config` and `addon storage` refuse a Site that has not asked for the Add-on and say that it
has to be enabled first. Enabling for a Site also creates the groups the manifest declares; disabling retires them.

What a Site asks for and what it gets stay separate columns. `effective_status` depends on the artifact
loading, the capabilities resolving and the configuration being complete, and writing it beside the
request would make it a guess.

`effective_status` is written by `reconcile` and read by no decision. Everything it could say is worked
out by the capability snapshot from the sources that determine it -- desired state, registry, digests,
migration level, request, configuration -- and reading a stored verdict back on top would make the
answer depend on when it was last written. It is a diagnosis an operator can read without reproducing
that reasoning.

`configuration_status` is derived rather than declared: a setting either has a value an operator wrote
or a default the manifest states, and an Add-on that declares nothing configurable is ready the moment a
Site asks for it. Only a setting that states `required: true` (`PhisAddonSettingDescriptor.required`) and
has neither keeps the Add-on from being ready; every other setting is optional, the Add-on reads null for it
and handles that. The manifest check refuses a `required` that is not a boolean. The status is re-derived
after every change, because clearing a setting can take a Site back out of readiness and a status that only
ever moves one way is one that lies.

A new release can add a mandatory setting (`required: true`, no default). The status stored for it is then stale, so
`phis addon reconcile` re-derives it for every Site that requested the Add-on against the manifest it
just registered and reports each change; `phis addon upgrade`, `check` and `list` show beforehand which
Sites would become `missing` and which settings are unanswered. A Site that is not `ready` is
`misconfigured` in the capability snapshot, and its Modules deactivate until the values are set.

### The Module half comes first

A manifest may name the Modules its package's other half contributes, and that is the one thing Core
cannot read off an artifact: whether a Module half exists at all. One package carries one product, so
the package name is the manifest's own and there is nothing to resolve.

**Enabling an Add-on for a Site requires that half to be there already.** The order is the opposite of
[DISTRIBUTION.md](./design/DISTRIBUTION.md), section 6, and there is no contradiction: that section is
about installing into an instance, this is about switching on for a Site.

The order costs nothing and removes a state. A Module whose Add-on is not enabled for the Site
deactivates itself -- the capability snapshot is per Site, and an unavailable provider drops the Module
out of routes, controllers, widgets, layouts and providers while its selection stays recorded. So the
Module can be installed and built first, harmlessly, and enabling is then the cheap step that takes
effect at once with no second build behind it. Enabling first would leave a Site with routes and no
surface until somebody remembers to build, and disabling first would leave a surface calling routes that
are gone.

`--without-module` enables the server half on its own, for the case that is genuinely meant.

Disabling needs no such rule: the Module deactivates itself the moment the Site's request is withdrawn,
so there is no window to protect. Removing it for good is `phis-site module del` and a build, in that order
and at leisure.

**A Service Provider is refused for a Site that never asked.** `resolvePhisServiceProvider`
(`src/lib/addons/services.ts`) checks the Site's request for the providing Add-on. The Site is taken from
the Storage Profile, whose `site_id` is `NOT NULL`, so no caller has to remember to pass it and none can
drop it by omission.

## 12. Persistent registry

The database stores operational state but never acts as a code loader.

The registry represents at least:

### Installed Add-ons

- logical Add-on id
- physical package name and version
- Add-on ABI version/range
- migration version
- manifest digest
- release/build id
- global enabled state
- installation, upgrade, activation, and disable timestamps

### Capabilities

- provider id
- capability id
- capability interface version
- interface/descriptor digest

### Site Add-on state

- Site id
- Add-on id
- requested enabled state
- configuration status and version
- provider installation/account reference
- effective status and diagnostic code

Secrets are not stored in registry records. A registry row carries the reference and the
configuration-state marker; the encrypted store described in section 16 is a separate table with
its own access path, and reading it is never part of reading the registry.

Persistent boolean state follows the existing `@phis/server` table convention and occupies explicit
bits in `flags INT` columns. Schema, configuration, and migration counters use `SMALLINT`; package
versions, capability interface versions, and release ids remain independent string identities.

Initial flag assignments are:

```text
phis.server_addons.flags       bit 0 = globally enabled
phis.site_server_addons.flags  bit 0 = requested enabled for Site
phis.server_instances.flags    bit 0 = ready
phis.job_runs.flags            bit 0 = succeeded, bit 1 = taken over, bit 2 = skipped, bit 3 = started by an operator
phis.job_states.flags          bit 0 = paused
```

Write authority is fixed:

- `phis-cli` writes installation, version, migration, release, and global state.
- `@phis/server` startup/reconciliation writes observed build and instance state.
- authorized Site administration writes only its Site's permitted enablement and configuration state
  (no such surface exists yet; see Status).
- normal Site clients have no registry mutation authority.

Package version, Add-on ABI version, capability version, migration version, and release build id are
independent version axes and are never inferred from one another.

## 13. Core capability registry

### A capability name is frozen once it is public

The version lives inside the id, and it covers the shape, not the name. Renaming the name half of
`@phis/server/<name>:v1` produces an id that was never offered, which to every consumer looks like a
capability that does not exist -- no version moved, so nothing signals a break.

A Module requiring a renamed capability deactivates itself, exactly as the contract says it must, and
the Site silently loses what that Module contributed -- a login route, for example.

From the first public release of `@phis/server`, a capability name may only gain a successor beside it, never
be replaced in place. An installation that updates `@phis/ui` and `@phis/server` independently through npm
has no other protection: they agree on capability ids and on nothing else.

`phis-site check` compares what a Site's Modules require against what its server offers
and names the Modules that lost theirs. The comparison happens in the Site, because `@phis/server` does not
depend on `@phis/ui` and cannot know what a Site requires. It reports the running Site, so it is the check
to run after an update rather than a prediction about one.

Core participates in the read-only discovery model as:

```text
@phis/server/core
```

The Core capabilities are the ones `PHIS_CORE_CAPABILITIES` in `@phis/contracts` names
(`phis-contracts/src/core.ts`), and that package owns the spelling. Every id in it appears in the Core
capability snapshot a Site's Modules are resolved against. Only the ones marked delivered are bound to an
Add-on's context (`src/lib/addons/core-capabilities.ts`); an Add-on requiring any other is refused at
dispatch, by the job runner, and when its service factory is resolved.

| Capability | Delivered to Add-ons | What it is for |
| --- | --- | --- |
| `@phis/server/authentication:v1` | no -- required by Core-bound Modules only | who the actor is; Core signs people in |
| `@phis/server/authorization:v1` | yes -- [`authorization:v1`](#authorizationv1) | may this actor act on a row, at a group level, on the Site |
| `@phis/server/data:v1` | yes -- [`data:v1`](#datav1) | the declared queries against the Add-on's own tables |
| `@phis/server/threads:v1` | yes -- [`threads:v1`](#threadsv1) | Core's conversations |
| `@phis/server/resource-links:v1` | yes -- [`resource-links:v1`](#resource-linksv1) | links from a thread or ticket into the Add-on's own system |
| `@phis/server/support:v1` | yes -- [`support:v1`](#supportv1) | Support tickets and their tasks |
| `@phis/server/groups:v1` | yes -- [`groups:v1`](#groupsv1) | group facts and display names; the Add-on's own groups |
| `@phis/server/storage:v1` | yes -- [`storage:v1`](#storagev1) | a private object store the Add-on keys itself |
| `@phis/server/assets:v1` | yes -- [`assets:v1`](#assetsv1) | files in the slots a table declared, in the Add-on's own Space |
| `@phis/server/secrets:v1` | yes -- [`secrets:v1`](#secretsv1) | reading what the operator set as a secret, and the secret instances of its kinds or granted to it |
| `@phis/server/settings:v1` | yes -- [`settings:v1`](#settingsv1) | reading what the operator configured for the Site |
| `@phis/server/levels:v1` | yes -- [Areas and levels](#areas-and-levels) | the actor's level and duties on the Add-on's ladder |
| `@phis/server/payments:v1` | yes -- [PAYMENTS.md](./PAYMENTS.md) §4 | checkout, capture, refunds, subscriptions |
| `@phis/server/payment-notifications:v1` | yes -- [PAYMENTS.md](./PAYMENTS.md) §7 and [External hooks](#external-hooks) | a Provider's notifications, in a bound hook |
| `@phis/server/notifications:v1` | yes -- [`notifications:v1`](#notificationsv1) | writing to a person; Core addresses and sends |
| `@phis/server/email-proof:v1` | yes -- [`email-proof:v1`](#email-proofv1) | having a visitor confirm an e-mail address by a code Core sends |
| `@phis/server/notices:v1` | yes -- [`notices:v1`](#noticesv1) | telling the Add-on's own staff, by a declared topic, that something needs a person |
| `@phis/server/events:v1` | yes -- [Events an Add-on emits](#events-an-add-on-emits) | announcing the Add-on's own events to the Site's Add-ons |
| `@phis/server/entitlements:v1` | yes -- [`entitlements:v1`](#entitlementsv1) | who holds which product, from when until when |
| `@phis/server/products:v1` | yes -- [`products:v1`](#productsv1) | the Site's product directory |
| `@phis/server/cdn:v1` | yes -- [`cdn:v1`](#cdnv1) | the Site's CDN catalogue, read-only: copies and links |
| `@phis/server/cdn-publish:v1` | yes -- [`cdn-publish:v1`](#cdn-publishv1) | importing a file into the Site's CDN from an address Core fetches, recording it as a link, or storing small bytes the Add-on generated |
| `@phis/server/cdn-deliver:v1` | yes -- [`cdn-deliver:v1`](#cdn-deliverv1) | a short-lived signed address for a Private file of the Site's CDN, for a person Core finds entitled |
| `@phis/server/media:v1` | yes -- [`media:v1`](#mediav1) | Media library Assets by id: `flags` (`Servable`), `path` and what a media tile draws |
| `@phis/server/media-release:v1` | yes -- [`media-release:v1`](#media-releasev1) | giving up Media library Assets; Core deletes one nothing references |
| `@phis/server/users:v1` | yes -- [`users:v1`](#usersv1) | a person of the Site, field by field by the acting person; the Site's address book |
| `@phis/server/translations:v1` | yes -- [`translations:v1`](#translationsv1) | the Add-on's own words as source texts of the Site's translation store, read in a reader's language |
| `@phis/server/billing:v1` | yes -- [`billing:v1`](#billingv1) and [PAYMENTS.md](./PAYMENTS.md) §16 | the Site's billing documents: reading them by the access rules, issuing the merchant's own as an allowed source |
| `@phis/server/taxes:v1` | yes -- [`taxes:v1`](#taxesv1) and [TAXES.md](./TAXES.md) | calculating, recording and reversing the tax of a sale on a granted tax profile |
| `@phis/server/site-identity:v1` | yes -- [`site-identity:v1`](#site-identityv1) | the Site's stable UUID and Ed25519 public key; signing a statement under the Add-on's id and a purpose |
| `@phis/server/access-log:v1` | yes -- [`access-log:v1`](#access-logv1) | the Site's access records (one normalized record per page request) by a gap-free cursor, as far as the Site's admin granted; Core owns collection, classification and retention |

Core descriptors are generated from the running release and reconciled into the registry. They are not
editable Site settings and cannot be disabled per Site.

This table, the schema descriptor's references (`core.site`, `core.user`, `core.group`,
`core.mediaAsset`) and asset slots, and Core's routes are what to check before an Add-on concludes that
Core lacks something; [ADDON_HOWTO.md](./ADDON_HOWTO.md#before-you-call-something-missing) says where
each is listed.

### `authorization:v1`

It answers "may this actor", in the
three places that question is decided: does the row belong to them, what level do they hold in its
group, and what may they do on this Site at all.

```text
mayActOnRow({ table, id, intent })  -> boolean
groupLevel(groupId)                 -> "member" | "author" | "editor" | "manager" | null
hasSiteAccess(access)               -> boolean
```

`mayActOnRow` is the reason it exists. `ownerScoped` and `groupScoped` mean Core wrote `owner_user_id`
and `group_id` on that table, so Core reads them back and applies the ladder itself. The Add-on names a
row and an intent and never reproduces the rule -- which is what keeps one rule from becoming one
implementation per package, each with its own mistakes. The schema is derived from the calling Add-on,
so `table` can only ever address one of its own; a name that is not in its manifest never reaches a
query. A table with neither scope answers false to everything: absence of a scope is not absence of a
restriction.

Both scopes require `siteScoped`, and `siteScoped` itself is stated rather than defaulted. Core weighs a
person on a Site everywhere it weighs one at all -- an authorization is read as a pair, and a disabled
membership answers no -- so ownership without a Site would be the one place that pair comes apart, the
same account reaching a row from a Site it was never admitted to on a comparison that looked at nothing
but a user id. And a table saying nothing at all about the Site would be the instance-wide one, which
makes silence the permissive answer in the one descriptor where it is permissive nowhere else. A table
that genuinely belongs to the Add-on rather than to a Site -- a category list, a currency table -- says
so with `false`.

A reference into a Site-scoped table is bound together with its Site, the way a group reference is:
Core writes `(column, site_id)` against the target's `(key, site_id)`, lays down the unique key that
pair needs, and requires both tables to be Site-scoped. The Site filter guards what a query *reads*; it
does not guard what a value *points at*, and an insert naming another Site's row by id is an ordinary
write that no declaration would show.

Such a reference may use either delete rule. `cascade` takes the referencing rows along; `setNull`
clears the referencing column alone (`ON DELETE SET NULL (column)`, PostgreSQL 15 and later), because the
key covers the Site column too and a plain `SET NULL` would clear that as well. A product whose category
is deleted keeps its Site and loses only its category. A `core.group` or `core.mediaAsset` reference
column follows the same rule: either delete rule, `setNull` only on a nullable column and clearing that
column alone. A product's cover declared `setNull` loses its picture when the Asset is deleted some way the
Media guard does not stand in; it does not take the product along.

`groupLevel` names the level instead of returning the bits. The numeric ladder stays Core's, so no
installed Add-on can come to depend on a value, and `hasSiteAccess` takes a symbolic access name rather
than a role flag for the same reason.

**It answers and grants nothing.** There is no operation here that changes a role, a membership, or an
owner, and there must not be one -- a single Capability declaration would otherwise be permission to
rewrite the authorization model instead of permission to consult it. Writes stay routes with their own
authority.

Two neighbours it is deliberately not: `authentication:v1` is who the actor is, and is spelled out
rather than shortened to `auth` because the shortening would sit one letter from this one and mean the
opposite half of the same word. `groups:v1` is group *facts* -- which groups exist, who is in them --
while what follows from them is decided here.

### `data:v1`

Running the queries the manifest declared. Five operations and a unit of work, and every call names a
query rather than describing one:

```text
select(name, args, page?)     -> a page of rows
aggregate(name, args, page?)  -> a page of counts and summaries
insert(name, args)            -> the inserted row, scope columns included
update(name, args)            -> the row as it now stands, or null
delete(name, args)            -> the removed row, or null
transaction(body)             -> whatever the body returns
```

`page` is `{ limit?, cursor?, ordering? }`: a wish for the page size, the previous page's cursor, and --
on a select that declares `orderings` -- which of them to read in (Declared queries, below).

There is no method taking SQL, a table, or a condition. An Add-on that could pass one of those at
request time would be holding a database handle with extra steps, which is what section 15 rules out.

Three things Core does here that an Add-on cannot influence:

- **The Site filter is in the statement, not in the caller.** Every compiled statement against a
  Site-scoped table carries it. That is what `siteScoped` promises beyond a column and a key: not that
  an Add-on remembers to filter, but that it has no statement in which the filter is missing.
- **The scope columns are written by Core on insert.** The descriptor has nowhere to name `site_id`,
  `group_id` or `owner_user_id`, so there is no form of the statement in which an Add-on picks its own
  Site, group, or owner. The Site and the owner come from the bound context; the group comes from a
  declared parameter, because a row may belong to any group -- and the row-level check refuses one the
  actor is not in. They stay readable: "the rows that are mine" needs `owner_user_id` by name.
- **`update` and `delete` are checked before they run.** Both address exactly one row by its primary
  key, and Core applies the same row authority `authorization:v1` answers with. A refused mutation
  answers `null`, which is also what a missing row answers: telling the two apart would report the
  existence of a row the caller may not have. An update whose declared `where` did not hold answers the
  same `null`.

  Every mutation answers with the row it wrote, and `null` for that same pair of refusals -- which
  withholds exactly as much, since a row comes back only where the write actually happened. On an
  `update` that is the row as it now stands rather than the values that were sent, and the two part
  company wherever a default, a constraint, or a column the query did not name had a say. On a `delete`
  it is the only moment those columns can be had at all: a row naming an object in the Add-on's store is
  the last record of that object, and once the statement has run there is nothing left to ask -- the
  bytes would stay, counted against the quota, belonging to nobody. Where the file was declared as an
  **asset** that question does not arise: Core takes the row's files with the row, down to the objects
  behind them. See *When the row goes* under `assets:v1`.

`mayActOnRow` and this enforcement answer the same question on purpose. The capability is for deciding
what to offer a user -- whether to render the delete control; the write path is what actually holds. A
check an Add-on has to remember to call is one that eventually is not called.

One query at a time may be taken out of the caller's hands. A query declaring `authority: "addon"` runs
with the Add-on's own system authority, the one a job writes under, whoever called the route: the
ladder, the group an insert names and a role are not asked for it. It lifts the row-level check and the
group check above and nothing else -- the Site filter is still in the statement, and the scope columns
are still Core's. `authorization:v1` keeps answering for the caller, so a surface deciding what to
offer still asks about the person in front of it. See *Declared queries* in section 15.

The transaction handle offers the same five operations and nothing else: no commit, no rollback, no
savepoint. Returning ends the unit of work, throwing undoes it, and an Add-on cannot leave one open
because it never holds the thing that would stay open.

The vocabulary is poorer than the schema descriptor's in one further way: **there are no joins.** A
join to a Core table would make the kernel's shape an installed Add-on's dependency, and a join between
two Add-ons' tables is already forbidden. A read is bounded by a required `limit`, capped at 500 --
"the caller will pass a sensible one" is not a bound. `LIKE` is absent for the reason regular
expressions are absent from the schema descriptor: escaping and collation differ between database
systems, and taking it would buy back the dependency the descriptor exists to remove.

### `storage:v1`

A private object store for one Add-on on one Site: `put`, `get`, `head`, `signedDownloadUrl`, `remove`,
`list`, `usage`.

Keys are the Add-on's own and relative. Core puts them under a prefix it derives from the Add-on id and
the Site key, and never hands the physical key back -- so there is no address an Add-on can store,
guess, or be tricked into passing, and another Add-on's objects are unreachable by construction rather
than by a check. The same rule the install root follows: a stored string never becomes an address.

The bytes go through the Site's configured Storage Provider, so an operator who moved a Site to S3
moved its Add-ons with it. The Site's `max_object_bytes` bounds a single object, because one limit is
easier to reason about than two.

Both directions are streams. A release artifact and an export waiting to be fetched are the two uses
here that grow, and a buffer would have made the largest object a Site allows the memory one call costs
on a path that only moves bytes. `put` therefore takes a `ReadableStream` and a declared `byteSize`, and
`get` answers with one; an Add-on that already holds its bytes wraps them in a one-chunk
`ReadableStream`.

An unverified hook may read and list, and may not `put`, `remove` or sign a download address.

The size is declared because the ceiling is booked before a byte is written -- nothing can be booked
that has not been stated. It is not taken on trust: Core counts while it writes, ends a body at the
first byte past what it claimed, and refuses one that turns out shorter, removing the object and the
booking together. A write that overwrote something has already destroyed it by then, which is why a
refused write leaves the key empty rather than restored.

What the store may hold in total is bounded separately, per Add-on and per Site, in bytes and in
objects -- two hundred thousand small files cost a listing, a backup and a provider bill even when the
bytes are unremarkable, and no byte limit says so. The operator sets both with `phis addon storage`;
`null` is no ceiling and is not the same as zero, which is a store that may hold nothing.

The ceiling is Core's, not the Add-on's: a package that could check its own limit could equally not
check it. A `put` is booked against the total before the bytes are written and given back if the write
fails, in one conditional statement -- two writes arriving together would otherwise both read the same
figure, both find room, and both proceed. An overwrite costs the difference and no object, so an Add-on
that rewrites one file each hour is not charged as though it kept every version.

A purge removes the objects too, after the rows and never before them: the rows are one transaction and
the bytes are not in it, so if the storage then refuses, what is left is objects nobody references --
untidy, findable, removable later. Removing the bytes first would lose them whenever the transaction
rolled back. The Sites are read before the purge, because `site_server_addons` is one of the tables it
empties. Disabling an Add-on for a Site keeps its objects, as it keeps its tables.

`phis addon storage --recount` sets the counters to what the store actually holds. They are a running
total and can drift -- an object removed with a bucket client, a Provider migration, a write the storage
accepted after Core had given the booking back. A ceiling reached by drift refuses writes against space
that is free, and the error mentions the ceiling rather than the reason. It is a command rather than a
background pass because it costs a full listing of the prefix.

`phis maintain` (task `addon-storage`, which is not a Core job) runs the same recount for every Add-on store the operator's
process can reach, and names the ones it cannot. It is the answer to the one drift `put` itself causes:
two writes of one new key at the same moment -- a retried request, an event delivered twice, a job on two
instances -- both find the key absent and both book an object. Preventing that would cost every write a
lock or a row per object; counting again repairs it together with every other drift. A write in flight
while a store is listed is left out of that figure, which errs towards room and is counted next time.

Objects an Add-on no longer refers to are its own business here. This capability hands out a key space
the Add-on manages, and no row of Core's describes what is in it, so which objects still matter is a
question only the Add-on can answer -- a declared job is where that answer belongs.

Declared **assets** are the other case and they are not in this key space at all: they are Media Assets
in the Add-on's own Space, so a row names each one and `phis addon storage --sweep` finds the ones
nothing points at with a join rather than a bucket listing. They arise because the cascade only runs one
way -- removing an Add-on's parent row takes its link rows, and a file is not the Add-on's to cascade.
The sweep clears expired upload reservations in the same pass, and notes every object it gives up in
`phis.media_discarded_objects` until it is removed from the store.

**Signed downloads.** `signedDownloadUrl({ key, expiresInSeconds, disposition?, filename? })` answers a
time-limited address the Site's storage serves the object from, `{ url, expiresAt }`, so a gated download
does not stream through Core: the Add-on's route checks who may have it (`entitlements.check`) and then
redirects (`302`, `Cache-Control: no-store`). `expiresInSeconds` is 60 to 3600 (`PHIS_SIGNED_DOWNLOAD_MIN_SECONDS`,
`_MAX_SECONDS`), `disposition` `attachment` by default, `filename` (no path, quote or control character) what
a browser saves it as, the key's last segment by default. It answers `null` for an object that is not there
and wherever the storage cannot presign -- the Local storage, a Provider whose probe did not set
`PresignedGet` -- and the Add-on then streams the object from `get` through its route as before. Core asks
the Provider (`PhisMediaStorageAdapter.createDownloadUrl`, S3: a SigV4 query-signed `GET`) only on a Profile
whose recorded probe set `PresignedGet`, and refuses at probe a Provider that declares the bit without the
method (the probe is recorded as claiming nothing). An unverified hook is refused; no acting user is needed.

`usage()` is what an Add-on may do with the figures: read them. It exists so a refusal can be explained
before it happens rather than arriving as an error, and a vendor who can see they are at their limit
does not file a bug about it.

This is not the Media library. What a person uploads, browses, and references belongs in a Media Space
with its folders, quotas, and delivery policies. This is what an Add-on keeps for itself: a release
artifact, a generated preview, an export waiting to be fetched. An Asset of the Media library is kept by
id in a `core.mediaAsset` column and read through [`media:v1`](#mediav1).

### `assets:v1`

Filling the slots a table declared. The schema descriptor says where a file may go; this is how one gets
there.

```text
begin(table, ownerId, slot, contentType, sizeBytes, sha256?, filename?)
                                 -> a reservation token and a delivery plan
finalize(table, token, completion?) -> the finished file
put(table, ownerId, slot, contentType, bytes, fileName?)
                                 -> the finished file, from bytes the Add-on holds
abandon(table, token)               -> gives an unredeemed reservation up
list(table, ownerId, slot?)         -> the files of a row
signedDownloadUrl(table, id, expiresInSeconds, disposition?, filename?)
                                 -> a time-limited address of one file, or null
remove(table, id)                   -> takes a file out of its slot, and the file with it
usage()                             -> what the Space holds, reserves, is allowed, and has room for
```

**Usage.** `usage()` answers `{ bytes, reservedBytes, quotaBytes, availableBytes }`. `quotaBytes` is the
Space's effective ceiling, `null` for none. `availableBytes` is the room for one more file now, the figure to
compare a file's size with: the smaller of what the Space's ceiling and the operator's limit on the Site's
whole media library leave, each less what is stored and held for uploads under it, never negative; `null`
where neither is set. It says nothing of the size of a single file and reserves nothing. Bytes only, no file
count; variants, subsets and staging files take disk space beyond them.

**Signed downloads.** `signedDownloadUrl` is `storage:v1`'s (above) for a file of the Add-on's slots, by
`{ table, id }` (`PhisAddonAssetView.id`): for a slot whose `delivery` keeps it from the public, the
Add-on's route checks who may have it and redirects. The `contentPath` of an `internal` slot answers
nobody: no delivery address serves an `Internal` Asset. Reading the file is reading the row -- the slot's
roles and the row's read authority apply as for `list`, and a job's system authority passes them as the
Add-on's own. `null` for a file that is not there and where the file's storage cannot presign; the default
file name is the one it was uploaded with.

**The event.** When a file has finally arrived in a slot (`finalize`, `put`) or has been removed from it (`remove`),
Core owes the owning Add-on `asset.changed` with the subject `{ kind: "asset", table, ownerId, slot }` (see
[Events](#events)), written in the same transaction as the link, so a change that rolls back announces
nothing. Replacing the file of a `one` slot is one event, not a removal and an arrival. Both ways a file
reaches a slot go through the same two functions (`linkPhisAddonAsset` and `unlinkPhisAddonAsset`): the Add-on's
own `finalize` and `remove`, and `put` (which links through the first of the two). A Site's upload widget only delivers the bytes to the staged reservation (Core's
upload route); the Media `finalize` route does not finish an Add-on reservation, so the Add-on's `finalize` is
the one place a file becomes part of a slot. A row's files that go with the row when the Add-on deletes it are
not announced.

**This is not a second upload lifecycle.** Core reserves, receives, measures and hashes without knowing
who asked; the purpose stated at `begin` is read back at the last step, where the finished object becomes
a Media Asset and a link row. The reservation is an ordinary Media upload session, delivered to the
ordinary Media upload route.

**No method takes an object key and none returns one.** A key an Add-on chooses is a key Core cannot
recognise later, and an object Core cannot recognise is one it can neither deliver nor account for. What
comes back is a Media Asset id, which a delivery URL is built from.

`begin` refuses where the slot is not declared, where the media type is not one it takes, where the size
is over the slot's ceiling or the Site's, where the Space is full, and **where the acting user may not
change the row**. That last one matters: putting a file on a row changes it, so it is the row's own
authority that decides. Without it this would be a second, quieter way past the ladder -- a caller who
may not edit an offering could still hang a package off it, which is editing it by another name.

A slot may also state `requires`, a requirement on the Add-on's ladder (any one of `{ ladder, minLevel }`,
`{ ladder, duty }`). It is asked first and refused loudly, as on a declared query, and it governs `begin`,
`list` and `remove` on that slot; `list` without a slot takes every slot's requirement. On an owner- or
group-scoped table it narrows -- the row's authority still has to agree. A table with neither has no row to
judge, so validation makes every slot on it state `requires`, and that is then the whole authority: that is
how a category icon or a shop logo carries a file.

Listing a `public` slot asks no role. Its files are fetched by anyone with the address, so which files a
row carries is no secret, and a catalogue showing a product's pictures to a visitor has to be able to ask.
`begin` and `remove` keep the role, a slot with another `delivery` keeps it for `list` too, and a `list`
without a slot still takes the role of every slot that is not public. The row's own authority is asked as
before.

**`put` takes bytes the Add-on holds.** `begin` and `finalize` are for a client that will send the file.
An Add-on that carries its pictures in its own package, or a job or event handler that produced one, has
the bytes already, and one call puts them into the slot of its own row: `put({ table, ownerId, slot,
contentType, bytes, fileName? })` answers the finished file as `finalize` does. Nothing is fetched from an
address -- an Add-on has no outbound client in its context, and `put` takes bytes only.

- *The same checks as an upload.* The slot is declared; the type is one the slot's `contentTypes` takes; the
  size is within the **least** of the slot's `maxBytes`, the Site's object ceiling and
  `PHIS_ASSET_PUT_MAX_BYTES` (8 MiB, because the bytes are in memory twice; a larger file goes through
  `begin` and `finalize`); the bytes must be what the type says (a signature that names another type
  refuses the file, an SVG with a script is refused); a `one` slot is replaced in the same transaction, a
  `many` slot accumulates; a `mirrorColumn` is written with the link. The file is stored in the Add-on's own
  Space through the Site's default Storage Profile, local or external, with the Provider's own write, and
  **counts against that Space's quota**: a `put` past it is refused and leaves neither a charge nor an
  object.
- *The authority is the Add-on's own over its own tables, with or without an actor.* Where an actor is
  present (a request) the row's authority applies as for `begin`, so a request cannot reach a row it may not
  change. Where Core runs the Add-on on its own account -- a job, an event handler, `phis addon site --enable`
  -- there is no actor and the system authority of the Add-on over its own rows applies, as it does to
  `data:v1` there. An unsigned hook holds neither and is refused. A row that is not there is refused.
- *Who made it.* `media_assets.created_by_user_id` and `owner_user_id` name users; neither is set, with an
  actor as without one (the Add-on made the file, not the person whose request it ran under), and the Asset's
  `meta` says `{ "source": "addon", "addonId": ... }`. No schema column was added for it. Width, height and the
  blur preview of an image are recorded, as for an import.
- *`asset.changed`* is owed to the Add-on as for an upload, in the same transaction -- and only when
  something changed.
- *Idempotent.* The same bytes (SHA-256) already in the same slot of the same row answer with the file that is
  there: no new Asset, no charge, no event. That lets a package put its picture on every enable. The same
  bytes already in the Add-on's Space for **another row, slot or table** are refused naming the Asset, exactly
  as `finalize` refuses a duplicate in the Space: a second row pointing at a file the first holds is a
  decision about custody, and there is one rule for it. Two concurrent `put`s of the same bytes are
  serialised on the digest and the second finds the first.

**The space is charged when the place is made, not when it is used.** A ceiling decided at the end would
bound the bookkeeping and not the store: ten clients could each write a gigabyte and have five of them
refused afterwards, with the bytes already paid for. Reserving is one conditional statement, so it is
also the check -- read the total, find room, then write, and two uploads arriving together both find the
same room.

`sha256` is the client's statement of what it is about to send. Where the Storage Profile's probe found
the endpoint verifies one, it is **signed into the presigned request** and the endpoint refuses anything
else -- so a wrong digest never becomes an object, and Core records the client's figure as true because a
wrong one would not have got that far. Where it was not, the plan routes the body through Core, which
hashes it in flight. Either way the digest is established rather than asserted, and where neither holds
nothing is recorded: `checksum_algorithm` and `checksum_value` stay null. An `etag` is an HTTP header,
and a recorded SHA-256 that is really an MD5 is worse than no checksum.

Above a single PUT that stops being true -- a multipart object's `ChecksumSHA256` is a composite of the
part digests and not the hash of anything. It does not arise under the two-gigabyte slot ceiling, which
is why the ceiling is worth keeping there.

`finalize` looks at the object rather than believing the report: nothing there is not a file, and a
different size than was reserved is not one either. On a single-valued slot the file being replaced goes
in the same transaction, and the reservation goes with it: while its row exists the bytes are held,
once the file is settled they are used, never both. A second `finalize` with the same token therefore
finds no reservation and is refused. A client whose answer was lost asks `list` whether the file is
there -- the finished row is the record, not the reservation that produced it.

As on the Media route, a reservation past its expiry is refused and released rather than redeemed (its
bytes are already discounted from the Space), a proxied body must have been recorded as arrived, and only
one `finalize` per token gets past the claim. The object is looked for in the Storage Profile the
reservation was made in, not in whatever the Space's default has since become.

#### The path on the row

A one-valued slot may name a **mirror column**, and Core keeps that slot's delivery path in it: written
when a file is settled, rewritten when a file replaces it, cleared when it is taken away.

Without one, showing a row's picture means asking for its files -- one question per row, so a page of
fifty costs fifty, and a public listing pays it on every request. With one the path arrives with the row,
in the statement that was being run anyway.

The column is Core's on both ends. It is created from the declaration rather than by the Add-on, it is
readable in a declared query like any other column, and no declared query may assign it -- a row that
could name its own file could name somebody else's. The path is kept rather than the Media Asset id
because a delivery path carries the cache revision, and reading that back would be the join the mirror
exists to avoid.

Only on a slot that holds one file. A slot that accumulates has no single path to mirror, and a column
holding the newest of several is a fact nobody asked for.

#### When the row goes

An Add-on never has to take its files away first. `data:v1`'s `delete` does it, and the order is the
whole of the design.

The links are read **before** the statement, because the foreign key takes them with the row and
afterwards there is nothing left to ask. The statement runs and may still refuse -- a delete the ladder
turns down comes back as a silent zero -- and only a row that actually went releases anything, because
files destroyed for an act that did not happen cannot be put back. The Assets, their variants and the
Space's figures then go in that same transaction, so a rollback takes the release with it.

The store is touched last and alone, because it cannot take part in a transaction. That is the one gap
no ordering closes: the moment the Asset row is gone, the storage key is gone with it, and a process that
dies before the object does leaves a file that nothing can name. So the key is **written down inside the
transaction** -- `phis.media_discarded_objects` -- and the removal that follows clears the note. What
stays there is a retry list, read by an index, drained a few at a time by whatever deletes next.

The Core job `addon-assets.collect` (and `phis maintain`, task `addon-assets`) asks the other question: which Assets in an Add-on's Space does no link name. The
note says what Core meant to remove; the join says what is actually unreferenced, and it is the only
thing that catches what no note was ever written for -- a restored backup, a schema dropped by hand, an
Add-on removed with its tables. It is the audit, not the mechanism.

### `secrets:v1`

`read(name, scope?)` and nothing else. The owner and the Site are bound, so another Add-on's secret cannot be
named, and the resolver checks the owner a second time because a wrong binding and a wrong argument are
different mistakes. Only what the manifest declares is read (`secrets`, below): a name and scope it does not
state is refused before the store is asked, and a manifest without `secrets` reads none.

The manifest's `secrets` (`PhisAddonSecretDescriptor[]`: `name`, `scope`, a one-line `description`, `flags`
with `PhisAddonSecretFlag.Required`) is optional for the reason `settings` is. A name is one an operator could
set and unique per scope. A verified hook's `verification.secret` is one of them with scope `site`: where the
manifest states `secrets`, a hook naming another is refused at install; a manifest from before the field
declares none, and its verified hooks answer 503 until it is rebuilt with the declaration. A required secret
that is not set is reported, not refused, by `phis addon check` (per Site the Add-on is enabled for) and by
`phis addon site --enable` (for that Site).

`scope` names which of the two secrets an operator can set: `"site"`, the default, is the one set with
`phis secret set --addon <id> --site <key>` for the Site the call runs on; `"addon"` is the one set
without `--site`, shared by every Site -- one credential for one external account, such as a single app
registration. Neither stands in for the other: a missing Site secret reads as `null`, never as the shared
one, so an operator who forgot a Site finds out on that Site.

There is no writer, and there should not be one. An operator sets a secret with `phis secret set`; a
package that could write its own could plant one, and the store would stop being the operator's record
of what they configured.

#### Secret instances

Static names fit one credential per Site; a record an Add-on creates at run time -- a registrar profile,
a mail relay, a payment account -- needs its own. An Add-on declares **kinds** in its manifest
(`secretKinds`, `PhisAddonSecretKind`: a key, a label, a description of where the operator gets the
values, one to eight fields, flags) and Core keeps **instances** of them: one set of values of a kind, made
per Site by an operator in Core's own form (`/api/site/admin/secrets/...`) or with `phis secret instance`.
The Add-on stores only the instance's id (a UUID) in its own rows and reads the values with
`readInstance({ kind, id })`. It has no writer here either: the browser posts to Core, Core encrypts, and the
Add-on's server never sees the request.

- **Fields.** `PhisAddonSecretFieldFlag`: `Optional` (may be left empty), `Multiline` (a PEM key, a JSON key
  file), `Public` (not a secret: a user name, an account id, a public key prefix, an endpoint -- kept in plain
  text on the instance, shown and prefilled in the form). A kind needs at least one field that is not
  `Public`. Names are unique within the kind ignoring case; `maxLength` is UTF-8 bytes, 4096 by default and
  16384 at most.
- **Authority.** The Site's Admin creates, replaces, withdraws, deletes and grants every instance. A kind
  with `PhisAddonSecretKindFlag.ManagerMayManage` lets a Manager on the Add-on's own ladder create, replace
  and withdraw instances of that kind -- nothing else: never delete, never grant, never see another kind; the
  manifest must offer the Manager level. The host operator (CLI) holds the Admin's authority. Core decides
  this in its own functions (`src/db/server-secret-instances.mts`), not in the routes.
- **Reading.** `readInstance` answers `active` (every field of one `version`, Public ones included, an
  empty optional one omitted), `withdrawn`, or `missing` -- one answer, after one statement, for an unknown
  id, another Site, another kind, another Add-on and not granted, so an id is no existence oracle. A kind the
  manifest declares neither in `secretKinds` nor in `secretUses` throws `invalid`; a value that cannot be
  decrypted throws `unreadable`, never `missing`. The answer is frozen and nothing is cached: read at the
  start of each call to the external system. `listInstances({ kind? })` lists metadata (`publicFields`,
  never a secret). A decrypting read sets `lastReadAt`, at most once a minute.
- **Binding.** `bindInstance(ref, label)` records what uses the instance (at most 160 characters, shown as
  "used by"); `releaseInstance(ref)` says nothing does any more. Both are allowed for any instance the
  caller can read, and change a label, not authority; an unverified hook is refused both. An instance that was never bound and never read is
  purged 7 days after its creation by the Core job `secret-instances.purge` (an abandoned form), audited.
- **Changing it.** A replace writes the whole set and raises `version` in one transaction, so a reader never
  sees a user name of one version beside a password of another; an optional field left empty is cleared. A
  withdraw deletes the values and keeps the row (`withdrawn`); a withdrawn instance is not replaced, a new
  one is made. A delete is refused while the instance is bound (`conflict`): withdraw it instead.
- **Sharing.** A kind with `PhisAddonSecretKindFlag.Shareable` may be granted: another Add-on declares the
  use (`secretUses: [{ from, kind }]`) and the Site's Admin grants one instance to it
  (`server_secret_instance_grants`). The grantee then reads exactly that instance; a revoked grant reads
  `missing`. Whether the owner is installed and its kind `Shareable` is checked when granting, so install
  order is free. No wildcard and no Site-wide grant.
- **Refusals.** `PhisSecretInstanceError` (`isPhisSecretInstanceError`) with `code` `invalid`, `forbidden`,
  `unreadable`, `not_found` or `conflict` and a fixed message: it carries an id, a kind, a version or a
  field's name, never a value or what was typed.
- **Event.** `secret-instance.changed` (`PhisSecretInstanceChangedEventFacts`: the id, `secretKind`,
  `action` -- `created`, `rotated`, `withdrawn`, `deleted`, `granted`, `revoked` -- and `version`) reaches
  the owner and, for a grant or its revocation, the grantee, where they require `secrets:v1` and declare a
  handler. Facts only; the handler reads through `readInstance`. Nothing needs the event for correctness.
- **Storage.** Each secret field is a `phis.server_secrets` row named `i.<uuid32>.<field>`
  (`phisSecretInstanceFieldName`) under the owner and the Site, so cascades, backups and key rotation are
  those of every secret; a `secrets` name starting with `i.` is refused at install. Metadata, grants and the
  audit trail are `server_secret_instances`, `server_secret_instance_grants` and `server_secret_audit`
  (DB.md). Site packages and Site exports carry no instance: a cloned Site's ids read `missing`.

### `groups:v1`

Group facts, bounded by the acting user: `myGroups()`, `members(groupId)`, `user(userId)`, and
`declared()`, which lists the groups this Add-on's manifest declared on this Site with their ids. Where
the manifest declares a `groupWriter`, the same object also writes this Add-on's own groups (see *Groups an
Add-on makes as it runs*).

One rule decides every read about people -- **an Add-on sees what its actor sees.** Every answer is one the acting
user could already have obtained through the Site's own group routes, projected exactly as those
project it: a display name, a company only where the group's own flag discloses it, and never an
address. That decision belongs to the group's Manager, and an Add-on inherits it rather than being
asked separately.

`user(userId)` answers null for somebody the actor shares no group with. That null is the point of the
method: it is what stops a row's owner id from becoming a lookup into a Site's whole user table. An
Add-on renders "listed by" and learns nothing else.

Sharing a group means being in it **directly** on both sides. A member through a nested group
([GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#nested-groups)) reaches the group -- its claim, its rows,
`myGroups()` lists it -- but `members` and `user` never name them and never answer them about others: an
edge grants reach, not acquaintance (owner, 2026-12-13). `groups:v1` gains no roster from nesting.

#### Groups an Add-on declares

An Add-on may declare the groups it needs in its manifest's `groups`, by key and name, and Core creates
them on every Site that asks for the Add-on. Who is in a declared group stays with whoever administers
the Site: `groups:v1` never writes one's members, so a package cannot hand out standing. The Site's group
administration fills them as it fills Core's own -- Maintainer and Admin, the group's Manager, and where
the manifest declares a `groupWriter`, whoever meets its `requires` (owner, 2026-12-13). A declared group
stating `nest: { maxLevel }` (`"member"`, `"author"` or `"editor"`; a Company or a Project) also takes the
Add-on's own groups as members through `nest`, at most at that level: the Shop collects every customer firm
under one `customers` group, and a policy on that key reaches them all.

The group lives in `phis.site_groups` beside Core's own, told apart by `provider_id`. That is what makes
it work everywhere without a second mechanism -- the ladder, the membership projection and the Site's
group administration all read one table, and an Add-on's group is a group like any other. Core already
filters group claims against the available providers, so a group belonging to a removed Add-on stops
granting anything without anybody having to clean up.

Groups are created when a Site asks for the Add-on, and caught up on `reconcile` for Sites that already
run it -- a new release may declare a group its predecessor did not. Removal retires rather than deletes:
a membership is a statement about a person made by whoever administers the Site, not the Add-on's data,
and uninstalling a package must not quietly undo fifty of them. A retired group grants nothing either
way, and a re-enabled Add-on finds its members still there.

#### Groups an Add-on makes as it runs

The `groups` list in a manifest is for the groups a Site always has -- known when the manifest was
written, created per Site when the Site asks for the Add-on; each states its `kind` (Company 2 or Project 3;
an Add-on declares no Team). `groupWriter: { requires }` is for the other kind: one per vendor, per tenant,
whose number and names nobody knew in advance. It adds these methods to `groups:v1`:

```text
create({ key, name, kind })                    -> the group, made or already there (kind Company or Project)
addMember({ groupId, userId, level })          -> boolean
removeMember({ groupId, userId })              -> boolean
retire({ groupId })                            -> boolean
nest({ groupId, memberGroupId, level })        -> boolean  (level member | author | editor; an upsert)
unnest({ groupId, memberGroupId })             -> boolean  (false where there was no edge)
nesting()                                      -> [{ groupId, memberGroupId, level }], retired groups' included
```

`groupWriter.members` says who writes the members of the groups the writer makes: `"addon"` (absent means
it) through `addMember`/`removeMember`, or `"site"`: the Site's group administration, exactly as for a
declared group, and then `addMember` and `removeMember` refuse -- one membership, one writer. The Add-on keeps
`create`, `retire`, `nest` and `unnest`; with `"site"` it cannot choose the people it nests either (owner,
2026-12-13).

`nest` makes one of the Add-on's groups a member of another: every member of `memberGroupId` holds `level` in
`groupId`, written by Core as rows of their own and rewritten whenever a membership, an edge or a retirement
changes. Both groups are the Add-on's own and in service; into a declared group only where it states `nest`,
up to its `maxLevel`. Refused with the graph's reason (`nesting_cycle`, `nesting_too_deep`, `nesting_fan_out`,
`nesting_refused`) where an edge would close a cycle, make a chain longer than three edges, make a group a
member of more than eight groups or give one more than 10 000 member groups. `retire` does not unnest: a
retired group relays nothing, and its edges come back with it. See
[GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#nested-groups).

It is a **declaration** rather than a capability an Add-on simply has: the manifest is covered by a digest
the running code cannot rewrite, so the author states who may cause a group and Core decides whether the
condition is met. Without it, "an Add-on may make groups" would mean "an Add-on may make itself an
authority container and fill it". `requires` is a requirement on the Add-on's ladder, met as a route's is
(the Admin holds every level). `create` refuses a Team and refuses a key that exists under another kind: a
group's kind never changes. `addMember` also refuses a user who
is not an active member of the Site: a membership disabled on the Site, or an account disabled
everywhere, counts as none.

`addMember` and `removeMember` also admit, without `requires`, the **Manager of the Add-on's own Company
group** being written (a vendor's contact naming colleagues): below Manager, never a row at Manager and
never their own. Creating, retiring and appointing a Manager stay with `requires`.

**Ownership bounds the rest.** A group made here carries the Add-on's id as its provider, and every
write checks that before it writes: group ids are integers out of one table, so without that check an
Add-on could administer Core's groups and another Add-on's by guessing a number. Membership rows carry
the Add-on as their source too, which is what keeps them apart from the ones a Site administrator wrote.

`create` is an upsert, because asking twice is how an id is learned: the key is the Add-on's to choose
and the id is the database's to assign. `retire` is not a delete -- access policies are serialized
against the provider-qualified key, and releasing it would let a later group of the same name inherit
them.

The groups the manifest declares are not the writer's. They are the ones a Site always has and its
administrators fill, and the writer's `requires` may sit well below them: `create` refuses a declared
key, and `addMember`, `removeMember` and `retire` refuse a declared group; `nest` takes one as `groupId` only
where it states `nest`.

Nothing else changes: it is `phis.site_groups` with a different provider, so the ladder, the membership
projection and the Site's group administration all keep reading one table. Core already filters group
claims against the available providers, so one of these stops granting anything the moment the Add-on is
gone -- and comes back with it, members included.

### `threads:v1`

Core's threads, bounded by whoever is behind the call: `list`, `get`, `create`, `reply`,
`addParticipants`, `setStatus`, `markRead`, `findByExternalRef`, `fileOf`.

**With an actor** the rule is the one `groups:v1` states, for the same reason -- an Add-on sees what its
actor sees. A thread is visible to its participants, and a group participates as a group, so its members
are resolved when the thread is read. Every read here goes through that same predicate; there is no
listing that steps outside it. An author is projected as `groups:v1` projects one: a display name and a
company, never an address.

**Without an actor** -- a job, a verified hook, an event handler -- the Add-on reaches the threads it
owns and the ones it is linked to. It owns what it opened with nobody behind it. It is linked to a
thread when a `resource-links:v1` row of its own carries `Synced` and points at that thread, at a
ticket, or at a ticket task whose thread it is, and that row was written by a person who could see the
thread. The link is that person's consent for one integration and one conversation, and unlinking ends
it. There is still no listing: an actorless Add-on arrives at a thread through the reference it
recorded, never by walking.

`list` and `markRead` are the two an actorless Add-on is refused, because both are questions about
somebody's own inbox.

A notice (`PhisThreadKind.Notice`) is out of reach with and without an actor, its sender's included, and
`create` refuses the kind: notices are raised through [`notices:v1`](#noticesv1).

What is withheld either way: an `Internal` message never reaches an Add-on, and a `Confidential` one
arrives with its text removed and its flag set, so an interface can say why there is nothing to show --
and with the text goes what hung on it, because an attachment travels inside the message rather than
beside it.

`create` and `reply` take `assetIds`, files from the Add-on's own Space written through `assets:v1`.
Custody follows whoever the write is attributed to: acting for a person an Add-on attaches that person's
files, acting as itself its own, and neither reaches into the other's Space. Who may read one is the
message's answer and never the Space's, so a file an Add-on attaches is read by everyone in the
conversation, and one it is shown does not thereby become its own.

**A person's file.** `fileOf({ subject })` answers `{ threadId }` of the person's file
(`PhisThreadKind.File`): Staff's record of one member of the Site, one per person and Site, opened on first
asking (empty, as Core's own, without owner, opener, subject or participants; `phis.thread_files` holds
whose it is and its key keeps it one when two requests ask at once). The subject is the person's
entitlement subject; one of another Site, an unknown one and one of somebody who is no member of the Site
answer `null`, and nothing is opened. With an actor, `fileOf` is allowed while the actor holds the Site
access `support` or `accounting` (asked from the request's one read of their authorization snapshot) and
refused otherwise, and refused for the actor's own file. Without an actor the contract answers an Add-on
to which the Site granted background access to `users:v1`: with nobody acting under system
authority (a job, an event handler, a verified hook), `fileOf` answers an Add-on whose manifest asks `name`
in `users.background` and to which the Site granted `name` (`phis.addon_users_grants`), writes the handout
to the access log on the background road (operation `fileOf`), and throws otherwise -- a request nobody
signed in to never stands on that road. Such an Add-on then reaches the file through `get` and `reply`
alone, while the grant stands; every other call, `findByExternalRef` included, and every other actorless
Add-on, owned or linked, find no file (`null`). Withdrawing the grant ends the reach at once, since the
reader predicate asks the grant row.

The file is reached through the same predicate as any thread, with one rule of its own: it has no
participants, and a person may reach it by its id while they hold the Site access `support` or
`accounting` (an Admin, a Maintainer, a Supporter or an Accountant) and are not the person it is about --
whatever they hold, nobody reads their own file. It is listed in nobody's inbox (`list`, `GET
/api/site/threads`) and in no Support queue, since no ticket carries it; Staff open it by its id. Every
message written into it is `Internal`, whatever the writer asked for. It takes no participants, is
neither archived nor locked, and is never opened through `create` or `POST /api/site/threads`. An Add-on
writes what happened with the person through `reply` (with `externalRef`), and only ever adds.

**`externalRef` with an actor.** `create` and `reply` keep the reference under the calling Add-on whoever
the message is attributed to: acting for a person, the message is theirs and the reference the Add-on's
(`thread_message_refs` with flag `0`, neither imported nor exported). So `reply` with a reference it already
wrote answers the thread as it stands and writes nothing -- an event delivered twice writes once with an
actor as without -- `findByExternalRef` finds the thread again, and `amendImported`, which asks for an
import, cannot change a person's message.

Attaching does not change how a slot's file is delivered. A person's own upload is narrowed to
`internal` when it is attached, because attaching it said "reached through this message"; an Add-on's file
keeps the policy its slot declares, because the slot still serves it and a file that is already public
discloses nothing by being attached. A file a message carries also outlives its row: deleting the row
takes the link, the file stays on the Add-on's Space for the message, and `--sweep` collects it once no
message names it.

### `resource-links:v1`

References from a Phi record into an Add-on's own system: `list`, `link`, `setState`, `unlink`,
`listByExternalId`. The subject is a thread, a Support ticket, or a ticket task, and one external record
may be linked from several subjects -- each link its own, so `listByExternalId` answers all of them.

Bounded twice. The provider is closed over, so an Add-on reads and writes its own links and sees no
other's -- two integrations on one ticket do not have to know about each other, and removing one takes
its references with it. And a subject has to be one the acting user may reach, asked of the subject's
thread, because there is one answer to "may this person see this conversation".

**Writing needs an actor.** A link is a person saying two records belong together, and it is that
statement the actorless reach above rests on; a hook that could write its own would be granting itself
the access the link is supposed to confer.

### `support:v1`

The workflow record around a conversation -- the type, the queue, the status, the work: `get`,
`findByThread`, `create`, `listTasks`, `getTask`, `addTask`, `setTaskStatus`, `awaitDelivery`, `markDelivered`,
`announceDelivery`, `allowance`, `grant`, `revokeGrant`. It exists so a package in its own
repository can reach a Site's tickets without depending on `@phis/support`, which is only the Module;
the tables and the rules are Core's.

Reach is the thread's answer and never a second one: a ticket is readable exactly when its thread is,
which for an actorless Add-on means the two ways above -- it opened the thread, or somebody linked it
and marked the link synced. `create` makes the ticket the Add-on's own only when nobody is behind the
call, as `threads:v1` does; a ticket opened for a person is that person's. There is no listing and no search, for the reason `resource-links:v1` has
none.

**It does not move a ticket's status.** An issue completes its task, and whether that finishes the
Support work depends on the type's close policy and on the other tasks -- which an integration cannot
see all of. A type and a queue are named by key rather than by id, because an id means nothing in an
Add-on's configuration; a key that names nothing is refused rather than quietly routed elsewhere.

**The opening message's language.** `create` takes `messageSourceLang`, on the terms of `threads:v1`
`create` (design/THREADS.md section 14): the language the ticket's first message is written in, where the
integration knows it -- a mail header, the locale of the page a form came from. A locale key of the
platform capability table, stored as it resolves (`zh-CN` as `zh-Hans`) and without `LangDetected`, and
never replaced by a language a translation recognises later. Absent, `null` or empty declares nothing, and
the first translation fills it in flagged `LangDetected`; any other key the table does not know is refused,
and no ticket is opened. `@phis/github` leaves it out, because an issue states no language.

**A release, announced (phis-contracts 0.15).** `awaitDelivery` holds a resolved ticket's requester window
from the merge, `markDelivered` starts it. `announceDelivery({ ticketId, expectedResolution, message,
externalRef })` does the release as one step: the reply and the start of the window (`delivered_at`,
`AwaitingDelivery` cleared) in one transaction, or neither. Every ticket answers `resolutionToken`: opaque,
issued anew each time the ticket arrives at `Resolved` (`phis.support_ticket_resolutions`), and `null` at every
other status. Core locks the ticket and answers `alreadyDelivered` where `externalRef` is already this Add-on's
message reference in the ticket's conversation -- the same release twice, or its answer lost after the commit;
`resolutionChanged` where the ticket no longer stands at `expectedResolution` (reopened, resolved again,
closed); `alreadyDelivered` where this resolution was delivered before, by an announcement or `markDelivered`;
otherwise `announced`. A resolution is delivered once: `awaitDelivery` answers false for one already delivered
rather than holding a window nothing would start again. An `externalRef` that names a message of the Add-on
elsewhere -- another ticket, another thread -- is refused, also where two calls race for it. The reply is
written on the terms of `threads:v1` `reply`, readable by the requester; a locked or archived thread refuses
the call and the window does not start, as does a reply that would move the ticket. Reach as everywhere here;
an unverified hook reaches none of it.

### `products:v1`

What a Site has that somebody can hold. A product in Core is an identity -- who supplies it, what it is
called, whether it can be acquired -- and nothing about how it is sold (a price, a period, a category:
the seller's listing) or delivered (a key, a file: the supplier's). The thing an entitlement entry names.
The design is [design/COMMERCE_COORDINATION.md](./design/COMMERCE_COORDINATION.md) section 4.

- **Id.** `@scope/name:key`: the supplier's Add-on id and its own key (`^[a-z][a-z0-9.-]*$`, at most 96
  characters), so two Add-ons cannot name the same product. A product exists once per Site.
- **Fields.** `supplier`, `publisher` (the supplier's reference for whose product it is, opaque to
  Core; `null` is the Site's own), `type` (the supplier's own word), `title`, `summary`, `imageAssetId` (an
  Media Asset of the Site -- what `assets:v1` answers as `mediaAssetId` for a file in a slot of the supplier, or one
  of the Site's Media library -- set to `null` when the Asset is deleted; `register` refuses an Asset that is
  unknown or of another Site, and one a visitor would not be served: it has to be **ready**, delivered
  **publicly**, and lie in the Site's Space or in the registering supplier's own Add-on Space -- an Asset of a
  User's or a Group's Space or of another Add-on's is refused, with a message that says why and does not say
  whether an Asset of another Site or Add-on exists. A slot file of the supplier's with `delivery: "public"`
  is the intended case), `imagePath` (the Site-relative address the picture is served from, built at read
  time from the Asset and its cache revision like `contentPath` of `assets:v1`, never stored; the Asset's own
  delivery policy still applies to what that address answers), `iconAssetId` and `iconPath` (the icon: a
  small picture -- a logo, an app icon -- shown beside the title on the product's page; accepted, refused,
  nulled and addressed exactly as `imageAssetId` and `imagePath`), `imageListPath` and `iconListPath` (the
  picture and the icon as a list or a table shows them: the Media library's `icon` image variant, 64 x 64
  fitted whole on a transparent ground, Site-relative with the delivery revision and the variant version so
  the address changes when the picture does; null without one or for an Asset that is no image; built at read
  time and never stored, as `imagePath`), `description` (the long text, Markdown, at most
  `PHIS_PRODUCT_DESCRIPTION_MAX` characters, in the product's `sourceLocale` like `title` and `summary`; `""` for
  none), `sourceLocale` (the language the three are written in, always stated: the product's own, else the
  Site's; **Language**, below), `translated` (`PhisProductText` bits: which text a read with `locale` answers
  as a translation), `gallery` (further pictures, first to last, at most `PHIS_PRODUCT_GALLERY_MAX`, none twice: written to
  `register` as Asset ids and read as `{ assetId, path, listPath }`, each accepted, refused and addressed exactly
  as `imageAssetId` -- so every `path` is one a visitor is served and a seller may hand on, to a storefront
  elsewhere or a feed -- and held by the Media library as the picture is: its delete guard names a product
  showing the Asset in its gallery, `media-release:v1` keeps it, and an Asset deleted anyway leaves the gallery),
  `link` (the product's button, `PhisProductLink`, null for none: `target` a `PhiLinkTarget` -- a Page by its
  reference, which whoever draws the button resolves to an address, or an `https` address; never a
  Site-relative path -- and `label`, at most `PHIS_PRODUCT_LINK_LABEL_MAX` characters in the product's
  `sourceLocale` like the title, `""` for the Widget's own wording; `register` reads it with the contracts'
  `readPhisProductLink`, so a label without a target, an unknown property or another kind of target is
  refused, and it is kept in `phis.product_links`; a target that is a Site Page must be a Page of this Site --
  live or deleted, not one of another Site or none -- and is a row of the CMS reference index like a link in
  a Page, so moving the Page counts it and the Page's Scope cannot be removed while the button leads there;
  `remove` and a `register` without the link take the row along. A Module Page or an https address is kept
  as given and indexes nothing, REFERENCES.md), `sale` (`own`,
  `referral` or `payout`), `referralUrl` (required, https, exactly for `referral`), `flags` (`PhisProductFlag`:
  `Counted` -- holding it has a quantity that adds up; `AccountRequired` -- it can only be acquired with an
  account, which Core does not enforce, an entitlement entry always has a subject with an account; `Free`;
  `Supplied` -- the supplying Add-on is switched on for the Site and globally, where it is not nobody
  delivers; `Released` -- below. The first three are the supplier's statement, the last two Core's), `parts`
  (the ids of a bundle's parts), `state`, `pendingTerms` (`{ sale, referralUrl, flags, parts }`, with only the
  `PHIS_PRODUCT_TERMS_FLAG_MASK` bits `Free` and `AccountRequired` in `flags`), `attributes`, `version`, the
  two timestamps. Title, summary and description are written in the product's `sourceLocale` and read in it,
  or in a reader's language with `locale` (**Words**, below). Core reads neither `type` nor `attributes`.
- **Language.** Several suppliers or publishers may sell through one Site, each writing in their own
  language, so the language belongs to the product (`phis.products.source_locale`, null for the Site's).
  One rule decides it for every way a product reaches Core (`@phis/contracts/products`, at the top):
  1. The language a hand-over states always wins: `PhisProductDraft.sourceLocale` of a `register`,
     `sourceLocale` of `@phis/products`' `product.add` and commands and of its Forms ("Language of the
     texts", first on the Form, the Site's language by default), and a Site package proposal's
     (`PhisSitePackageProductProposal.sourceLocale`: the package's `phis.sourceLocale`, `en` where it states
     none, which the CLI's hand-over to `POST /api/v1/module-products` carries and Core hands to `product.add`).
  2. Otherwise, for a text the Add-on ships itself -- the products of its manifest, its own
     `translations:v1` texts recorded without a language -- the manifest's `sourceLocale`. A manifest that
     declares products or requires `translations:v1` must state it, a locale key Core knows in its spelling;
     the manifest is refused otherwise (`validatePhisAddonManifest`). A manifest product names no language
     of its own.
  3. Otherwise the text was typed by a person on the Site -- a staff Form, the Shop's listing hint -- and is
     in the Site's source language. `@phis/products`' manifest language never stands in for what staff type
     into its Form: that is rule 3, unless the Form states another language, which is rule 1.
  `register` refuses a language Core does not know and keeps the Site's own as null; `register` is the whole
  statement, so a supplier writing a product back states it again (the product's `sourceLocale` is what it
  read). A change of the language is a change of every text: their messages and translations go. A command
  (`phis addon command`) takes the language in its input, as `product.add` does; there is no flag of its own.
- **Words.** Title, summary, description and the link's label are source texts of the Site's translation store
  (TRANSLATIONS.md, "Words Core records"): `register` records each in its transaction, under the product's
  own context `product <n> title`, `product <n> summary`, `product <n> description`, `product <n> link label`
  (`<n>` Core's number for the product, `phis.product_texts`), so Editor > Translations lists them as soon as a supplier wrote them --
  through the capability, a manifest sync, `@phis/products`' Forms and commands, or a Site package's
  proposal, which all end in `register`. A changed text is a new message and the old one goes with its
  translations; a removed product takes its messages along. `list({ locale })` and `get({ id, locale })`
  answer the three in that language, each product from its own: a translation held on the field's message
  (a person's, an import's) wins; a title or a summary nobody translated is had as the TR route has it --
  for a product in the Site's language the Site path, asked of the configured provider and kept on the
  field's message; for one in another language the external path (TRANSLATIONS.md, "External and
  non-canonical sources") under `[extern]product <n> title`, rendered into the Site's language once and every
  other language from that rendering -- one call per field (and per language) for the whole read, the
  provider told `product title` or `product summary`, never the product; the link's label is read as the
  title is (`product link label`, the `LinkLabel` bit in `translated`); a description nobody translated
  stays the source, because a Markdown document is never handed to a provider whole: `translated` says so
  (its `Description` bit unset), and a renderer translates it paragraph by paragraph from `sourceLocale`
  (phis-ui's Markdown record field). Without `locale`, or in the product's own language, they are the words
  as written: what a supplier reads to write its product back and a seller copies into an order. The
  operator's directory reads them as written.
- **States.** `draft` and `active` and `withdrawn` are the supplier's to set; `locked` is the operator's
  alone (`phis product lock|unlock`, or `POST /api/site/products/{id}/lock|unlock`). Only `active` can be
  acquired. A withdrawn product is held as it was; a locked one is held by nobody -- no entry for it counts
  while it is locked.
- **Release.** A product with a `publisher` carries `Released` only after the Site operator released it
  (`phis product release`, or `POST /api/site/products/{id}/release` from the Accounting Area); until then
  it cannot be `active`, and every field of it changes at once. The Site's own product (`publisher` null) needs none and always carries `Released`. Once released, a change of
  `sale`, `referralUrl`, `Free`, `AccountRequired` or `parts` is held as `pendingTerms` and the terms in force stay until the
  operator releases it again; title, summary, picture and `type` change at once. Asking for the terms in
  force again takes a pending change back. A product's publisher does not change after it was registered:
  turning a released publisher's product into the Site's own would skip the release.
- **The operator's directory.** `GET /api/site/products` (the Accounting Area's product directory, Core's
  accounting access) lists the same products a page at a time, each row in the capability's presentation,
  `imageListPath` and `iconListPath` included. Every read of a product, the capability's and the
  directory's, joins its picture's and its icon's Asset in the one statement that reads the product, so a list
  of 200 products costs no read per row. `POST /api/site/products/{id}/release` takes `{ expectedVersion }`,
  the version whose terms the operator compared; a product that has moved on since is refused with `409`,
  judged under the lock on its row, so terms nobody compared are never released.

The capability: `list`, `search`, `get`, `register`, `setState`, `remove`, `annotate`.

**Reads are open** to every Add-on that requires the capability. `list({ ids?, supplier?, publisher?, type?,
states?, released?, cursor?, limit?, locale? })` answers `active` products only unless `states` is given; `ids` asks for
exactly those products (at most 200, more is refused; unknown ids are missing from the answer) in every state
unless `states` says otherwise; `limit` is
at most 200 and 50 by default; the `cursor` is opaque and is passed back. `released: false` is the
operator's release list: products not released, and released ones with pending terms. `get` answers
`null` for a product the Site does not have.

**Search.** `search({ query, ids?, locale?, limit? })` answers `{ ids, limited }`: the `active` products whose
title or summary holds every word of `query`, those with all words in the title first, then in the order of
`list`. It looks in the source texts and in the texts as `locale` reads them; case and accents do not count.
`query` is 1 to 100 characters of at most 8 words; `ids` narrows to those products (at most 1000, none answers
none); `limit` is at most 1000, the default. A search in a language has up to 200 titles and summaries that
have no translation yet translated, as a read does, and then looks again, so the first searches of a language
are slower. `limited` says that the answer may not be all: more matched than `limit`, or more than 200 texts
were missing, so products found only by a translation not made yet may be absent. A caller then shows what it
got as possibly incomplete and does not treat a product's absence as "does not match"; the next search
translates the next 200 (`ids` narrows which products are filled; narrowing `query` does not). A text the
translation provider never answers stays missing and takes one of those places each time. A search makes one
pass over the Site's active products (two after a fill); there is no index.
An unverified hook may search.

**Writing.** The supplier is the calling Add-on and is not a parameter, so a supplier writes its own
products and another's is simply not found (`null`, `false`), not refused. `register` is idempotent on
the key: the same draft twice changes nothing and does not raise `version`; the draft is the whole
statement, and what it leaves out takes its default (`sale` `own`, no parts, `flags` 0, no picture). The
draft's `flags` carries `Counted`, `AccountRequired` and `Free` only; `Supplied` and `Released` are refused.
A new product starts as `draft`. `Counted` is fixed once an entitlement entry names the product.
`parts` are products that exist on the Site (of any supplier), none is the product itself, and nothing
reaches the product again through its parts, pending parts included; a bundle is not `Counted`.
`setState` moves between `draft`, `active` and `withdrawn`; `active` is refused for a publisher's product
that is not released, and every move on a locked product is refused. `remove` removes a product that no
entitlement entry ever named and that is no other product's part; otherwise it answers `false`. `annotate`
writes the calling Add-on's own entry of `attributes`, whole, `null` takes it away; an entry is a JSON
object of at most 8 KiB serialized, and it is display and filtering data, never authority.

**An unverified hook reads the catalogue and nothing else.** A hook that declares no way to believe its
caller -- a public read point, nobody signed in -- may `list` and `get`, and it sees only `active`
products: `list` answers `active` whatever `states` or `ids` ask for (and ignores `released`), `get` answers
`null` for a product that is not active, and `pendingTerms` is `null` in both. `attributes` are part of a
product and are public with it. `register`, `setState`, `remove` and `annotate` throw. The reason is that a
catalogue is public, while what is not yet or no longer in it (drafts, withdrawn and locked products,
terms awaiting release) is not. `entitlements:v1` stays closed to it entirely.

**Manifest products.** An Add-on declares the products its package carries under
`products: [{ key, type, title, summary, sale?, referralUrl?, flags?, parts? }]` (`flags` as a draft's) (a publisher and
a picture or an icon are not declared; keys unique per manifest). When the Add-on is switched on for a Site
(`phis addon site --enable`) and when a release is reconciled (`phis addon reconcile`), Core registers
them at the Site: a new one as `active`, because the operator switched the Add-on on and the product is
the Site's own; an existing one has its details compared and its state left alone. **What the manifest does
not speak of, the sync does not touch:** it names no picture and no icon, so neither `imageAssetId` nor
`iconAssetId` is set or cleared by it -- a cover or an icon a handler put on a declared product stays
through every enable and reconcile, and the same holds for the `gallery`. Title, summary, a `description`
and the other declared fields are the manifest's statement and are reconciled to it. A sync that changes
nothing raises no `version` and owes no `product.changed`. A product that
came from a manifest and is no longer declared is withdrawn, never removed. A declared product that
breaks a rule (a part that does not exist) is reported and does not stop the others. What an Add-on makes
at runtime it registers through `register`.

**Products a Site package proposes.** A Site package (Module) may propose products the Site keeps as its own,
under `phis.products` in its `package.json`: `[{ key, title, summary?, description?, link?, kind?, state?: draft|active,
flags?, picture?, icon?, gallery? }]` (`PhisSitePackageProductProposal`, read by `readPhisSitePackageProductProposals` in
`@phis/contracts/products`), which is what `@phis/products`' command `product.add` takes, the two yes-or-no
answers as `PhisSitePackageProductFlag` bits (`Counted` 1, `AccountRequired` 2) -- handed to `product.add` as the
product's own `flags` (`PhisProductFlag`, same bits, same type as Core's; `product.add` refuses the old
`counted`/`accountRequired` keys) --, `picture`/`icon` as the key
of one of the package's own `phis.media.files`, `gallery` as a list of such keys in order, and `link` as
`PhisProductLinkDraft` -- a Module Page of the package or an https address, since a package knows no Page of
the Site; the proposal reader refuses a label without a target -- which Core hands to `product.add` as it is. They are not a supplier's manifest products: Core does not
register them itself but has `@phis/products` -- the supplier of the products made by hand
(`PHIS_SITE_PACKAGE_PRODUCT_SUPPLIER`) -- make each one through `product.add`, so it is a product of the Site's
like any it made on the Products page, edited, withdrawn or removed there. The key is the package name's parts
and the proposal's key joined by dots (`@phis/phisys` and `phivoice-ai` are `phis.phisys.phivoice-ai`, the
product `@phis/products:phis.phisys.phivoice-ai`; `phisSitePackageProductKey`), which no two packages can share,
since neither part may hold a dot.

Core cannot read a Site's packages (its files may be elsewhere), so the Site's host hands them over: `phis-site update`
(after the media import) and `phis-site module products sync` post each installed package's whole list to `POST
/api/v1/module-products` as `{ package, proposals }` (the Site's key), and Core keeps it
(`site_module_product_proposals`), replacing what it kept of that package. **They are taken when a Site Admin
activates the package in the Builder**: publishing an Area's Module selection (`POST
/api/site/cms/area/modules/publish`) that holds one of the package's Modules (`<package>/…`) takes every kept
proposal of it not taken yet, as the person who published (`takeModuleProductProposalsOnActivation`). The
publish is answered as before whatever comes of them: one that cannot be taken keeps waiting, with why noted on
its kept row for `phis-site module check` -- `@phis/products` not on for the Site, a picture not imported, or the
admin lacking `@phis/products`' `editor` role (`supplier_refused`) -- and an error is logged, never answered. A
package already active when a proposal is handed over takes it at its next activation. Core, under a lock per
Site: answers a recorded one `taken` and asks nothing; records one whose product the
Site has already (`found`, `site_module_products` flag `Found`) and leaves the product as it is; lets one whose
picture, icon or any gallery picture is not in the Site's library yet wait (`media_missing`); and otherwise runs
`product.add` for `@phis/products` as that person (`runPhisAddonCommand`, exactly as `phis addon command` would,
so the person needs its `editor` role) with the description and the Asset ids the media names stand for, the
gallery in its order, and records it `created`. A proposal is taken once and never again: a product the Site changed, withdrew or removed
is not made or changed by a later sync, and a proposal the package drops changes nothing. Where `@phis/products`
is not on for the Site the proposal waits, and a refusal of `product.add` is reported; neither is recorded, so
the next sync asks again. `phis-site module check` validates the field and lists each proposal as `created`,
`found` or `waiting`, with why it waits; waiting fails nothing. Taking a proposal is a person's act and not a
job's, because a command has an actor (Commands, above): `phis-site update` only hands the proposals over,
and the Builder's activation is the person.

**A supplier that is switched off or removed.** Its `active` products go to `withdrawn` and are marked as
withdrawn for that reason; when the Add-on is switched on again, exactly those return to `active`. Products
and entries stay. A product the supplier left in `draft`, or the operator moved, is not touched. This runs
in `phis addon site` and `phis addon reconcile`, the commands that switch an Add-on on and off.

**The deliverer (phis-contracts 0.11).** `PhisProduct.deliverer` names the Add-on that claimed the product's
delivery by reporting it first with a manifest that declares it delivers ([`entitlements:v1`](#entitlementsv1),
Delivery), `null` where nobody did and the supplier reports; every reader sees it, and so does Accounting's
directory (`GET /api/site/products` rows carry `deliverer`). Only staff release it -- Admin and Accountant with
`POST /api/site/accounting/products/{id}/deliverer/release`, the operator with `phis product deliverer release`
([CLI.md](docs/CLI.md#products)) -- with who released it logged; the column is
`phis.products.deliverer_addon_id`. A product id is at most `PHIS_PRODUCT_ID_MAX` (255) characters as a whole:
`isPhisProductId` refuses a longer one, and registering a product whose supplier id and key make one is
refused, since no entitlement could hold it.

**The event.** Core emits `product.changed` when a product is registered, changed (its description, its
link -- another target, another label, or none -- and its gallery -- another picture or another order -- included), released, moved to
another state, loses or regains its supplier, its deliverer claims or is released, or has its attributes changed (not when a call changes
nothing, and not when a product is removed). The subject is typed, `{ kind: "product", productId }`, and
carries no state; the handler reads the product through the capability. It goes to every enabled,
configured Add-on of the Site that declares a handler for it, through the existing outbox, at least once.

**Not in it.** Prices, listings, stock and categories, delivery state (that is `entitlements:v1`'s
`reportDelivery`), the subscription binding of an
entitlement, resolving a bundle into its parts (which [`entitlements:v1`](#entitlementsv1) does on reading), and
a question one Add-on asks another through Core are not part of this service; see the design's sections 5 to 7.

### `entitlements:v1`

Who holds which product, from when until when. The vocabulary is neutral on purpose; licence keys,
devices, seats and prices are not Core's words. What holding a product *means* is the business of its
supplier.

- **Product.** What somebody can hold: a product id `@scope/name:key` of the Site's directory
  ([`products:v1`](#productsv1)). There are no kinds any more; the manifests are no catalogue, and there is
  no `kinds()`.
- **Subject.** Who holds it: a reference Core issues (`sub_` and 24 characters), one per user and
  Site, never a user id. Two Add-ons of one Site hold the same reference for the same person. A
  reference of another Site is nobody here.
- **Source.** The Add-on that wrote an entry, or `@phis/server` for an entry the operator wrote by hand
  with `phis entitlement grant` and `phis entitlement revoke` ([CLI.md](docs/CLI.md#entitlements)).
- **Entry.** One source's statement: subject, product, source, the source's own reference, start, end or
  none, the subscription it follows or none, quantity or none, and the flags `Revoked` (1) and `Suspended` (2).
- **Entitled.** At least one entry of the subject is valid -- on the product itself or on a bundle that
  contains it. An entry is valid when neither flag is set, it has started and not ended, judged by the
  database's clock, and its product exists and is not `locked`. Nothing is stored for that, so an entry
  that ends needs no write to stop counting. `until` is the moment the answer stops counting: the latest
  instant at which one of those valid entries stops counting, by the very rule that makes it valid -- its
  `endsAt`, or for an entry bound to a subscription the instant described below -- null when one has no end
  or nobody is entitled. Whether quantities add up is the product's `counted`: then
  `quantity` is the sum over the valid entries on the product itself, null on a product that does not
  count or when nobody is entitled; Core counts no use. An entry whose product does not exist (any more)
  is kept and does not count.
- **Bundles.** Whoever holds a bundle holds each of its parts (`parts` of [`products:v1`](#productsv1), the
  terms in force), also through a bundle inside a bundle, so a supplier asks `check` about its own product
  and never looks for the bundles it is sold in. A bundle is written as its one entry and resolved on every
  read; no entry is derived for a part. A locked product passes nothing on: a locked part is held through no
  bundle, and a locked bundle -- held directly or inside another bundle -- gives none of its parts. The
  state says through which products the subject holds the product, `via`: the product itself when it has
  a valid entry, then every bundle with a valid entry that contains it, in id order; empty when nobody is
  entitled. A bundle is never counted, so a counted product held through bundles only has `quantity` 0.
  `check` is one query: the product and the bundles above it are walked in the database (a recursive
  query over `products.parts`).
- **Bound to a subscription.** `grant({ subscriptionId })` binds the entry to a subscription of
  [`payments:v1`](./PAYMENTS.md): it has either a subscription or a written `endsAt`, never both. The
  subscription has to be one the calling Add-on created on this Site (a subscription belongs to its consumer;
  another's, or an unknown one, is refused alike), and `endsAt` is left out. The entry's validity is derived on
  every read from the subscription's record, never written: without a paid period (status `pending`, `period`
  null) it counts for nothing; otherwise it counts until the end of the latest paid period and -- as long as
  the subscription has not ended (no `endedAt`, status not `canceled`) -- for the subscription's own `graceDays`
  after it (0 to 30, set from what was sold and by an applied change; phis-contracts 0.9);
  an ended subscription counts to the paid period's end and no longer. A renewal therefore needs no call, a late
  payment does not switch anything off at once, and a period that stays unpaid ends the entitlement by itself.
  Under the collection mode `invoice` the open period's own grace counts too (`graceEndsAt`, from its invoice's
  due date): the entry counts until the later of the paid end plus `graceDays` and that instant -- for the first
  period, nothing paid yet, from the start until its grace ends (PAYMENTS.md 13.5).
  The entry's `endsAt` in an answer is the end of the latest paid period, without the grace; `state.until`
  is the instant the entry stops counting, so the period's end plus the grace while the subscription runs
  and the period's end once it has ended. During the grace an answer therefore carries `Entitled` with an
  `until` ahead, never one in the past, and what an Add-on derives from it (a signed offline proof) lasts as
  long as the entitlement does. `update` refuses to set `endsAt` on an entry that stays bound (`setFlags`,
  `clearFlags` and `quantity` stay possible); `update({ ..., subscriptionId: null })` takes the entry off its
  subscription -- it then counts without an end, or until the `endsAt` stated in the same call, and whatever
  hangs on it (a licence key) stays; only away from a subscription, never onto one, and an entry not bound is
  answered unchanged and without an event. Revoked, suspended and a locked product act as for any entry. The
  Site-wide grace (`phis.sites.entitlement_grace_days`) is gone with 0.9: the grace is the subscription's. A
  seller that runs its own subscriptions writes `endsAt` instead, and its grace is its own.

The capability: `subject`, `subjectForUser`, `check`, `checkMany`, `redeliver`, `list`, `listNamed`, `grant`, `update`, `revoke`, `reportDelivery`, `groupRules`, `setGroupRule`, `removeGroupRule`.

**What was paid, and whether it renews (phis-contracts 0.10).** Beside `until` (grace included) a state
answers `paidUntil`: the latest `endsAt` the counting entries show -- for a bound entry the end of its
subscription's latest paid period, without the grace -- and null as `until` is (an entry without an end, or
nobody entitled). During a grace it lies in the past while `Entitled` is set and `until` is ahead; that
stretch is the grace a supplier may show. `PhisEntitlementStateFlag.Renews` is set while at least one counting
entry is bound to a subscription that has not ended and is not cancelled at its period end
(`CancelAtPeriodEnd` unset), `past_due` included; an entry without a subscription never sets it, so `Renews`
never stands without `Entitled`. Both are derived on every read, in the one query `check` already is.
Cancelling or resuming at the period end moves `Renews`, so it is announced as the other subscription changes
are (`writePhisPaymentSubscription`).

**In the grace (phis-contracts 0.11).** `PhisEntitlementStateFlag.InGrace` is set exactly while the payment for
the current period is overdue -- for every counting entry -- and `until` lies ahead: the answer counts by a grace
alone. Overdue means past the paid end (`paidUntil`), except under the collection mode `invoice`, where it means
past the due date of the open period's linked invoice, never before the paid end: a renewal invoice not yet
issued or not yet due is not overdue, whatever its `dueDays` (`OVERDUE_SINCE_SQL`). A supplier that stops a service at the paid
end (its own setting, D1) does so on it in its own system; Core never sets `Suspended` for an unpaid period --
only an entry's own source sets it, on its own decision. Core emits `entitlement.changed` once per entry and paid
period when the grace begins -- the job `entitlements.expire` marks the bound entry's `grace_event_at`, owed again
once the overdue instant moved past it --, when a period paid during the grace clears the bit (the paid end moves,
announced by `writePhisPaymentSubscription`), and when the grace ends unpaid (the ending, as before).

**Replaced entries (phis-contracts 0.11).** `grant({ ..., replaces: { product, reference } })` records the entry of
the same source the new one takes the place of -- the product a subscription moved from on an upgrade or a
downgrade -- on the new entry (`PhisEntitlement.replaces`, `phis.entitlements.replaces_product` and
`replaces_reference`) and nothing else: the old entry is not touched, and the source revokes it itself. It must
name an entry this source has on the Site by that product and reference, whatever its standing, and not the
entry being granted; a repeated grant answers the first entry whatever it names. A supplier reads a switch as
one move from it (re-point a key, resize a service) rather than a deprovisioning and a provisioning.

**Group rules (phis-contracts 0.15; owner 2026-12-15).** A rule says "members of this group hold this product"
(`PhisEntitlementGroupRule`, `phis.entitlement_group_rules`, one per group and product). Who is a member is
`groups:v1`'s answer -- directly or through nested groups, at any level -- and Core follows it: a subject that is
a member holds one entry per rule (`phis.entitlement_group_origins`), however many ways it is in the group. That
entry is an ordinary one -- source `@phis/server`, reference `group-rule:<rule>:<subject>`, no end, quantity 1 on
a counted product and null otherwise -- with `origin: { kind: "group", groupId }`; every other entry answers
`origin: { kind: "source" }`. No source's `update` or `revoke` reaches it (staff's `phis entitlement revoke`
neither, and a grant by hand under a `group-rule:` reference is refused): it is the group's.

- **Joining** -- a membership of one's own, or one an edge relays -- writes the entry in the transaction of the
  membership, or takes a revoked one of the same rule back into force. While the product is not `active`
  joining gives nothing, as a `grant` would be refused; what was given before stays. The product's move back to
  `active` -- the supplier's `setState`, its supplier switched on again -- gives every member without an entry
  one in the move's transaction, and `entitlements.expire` gives whatever is still due and missing.
- **Availability.** A member counts as their group claims do (`projectPhiEffectiveGroupClaims`): only while the
  group's provider and the provider the membership came from are available on the Site (Core always). An Add-on
  that stops being available -- misconfigured, globally disabled, its build disabled, its deployment not
  matching the registry -- takes back what its groups and the rows it relayed gave, and gives it again once
  available; the write paths judge it as they move a membership, `entitlements.expire` within five minutes
  otherwise.
- **Leaving** -- the membership removed, an edge removed, the group (or the group it relays through) retired,
  the Add-on that provides it disabled or purged (which retires its groups) -- revokes that entry and nothing
  else: what the subject holds by a purchase, an invitation or staff's hand stays, and so does an entry another
  rule gave. A group put back in service gives its members their entries again. A membership that runs out
  (`valid_until`) or ends with the person's Site membership writes nothing at that moment; the job
  `entitlements.expire` revokes those entries within five minutes.
- **Setting** a rule on a group that has members gives each of them an entry in the rule's own transaction;
  **removing** it revokes every entry it gave. Rules are written under the Site's nesting lock, so a member who
  joins meanwhile is either seen by the rule or judged after it.
- **Events.** Each change is announced as `entitlement.changed` (subject and product, the parts of a bundle
  too). The database marks it owed (`entitlement_group_origins.flags` 1) in the change's transaction; the
  server writes the outbox rows right after the commit, in batches of 500 (one statement each), and `entitlements.expire` writes
  whatever is still owed (the CLI's changes among them) -- an event is written or owed, never lost, and the
  dispatcher delivers them in its own batches.
- **Who sets rules.** An Add-on, through `setGroupRule({ groupId, product })`, on its own groups in service
  (provider = this Add-on) and for products it may `grant`: a source the operator allowed for the product's
  supplier, or the supplier of its own `Free` product. Refusals: `invalid_input` (shape), `not_found` (the group
  or the product is not on this Site), `forbidden` (another provider's group, a source the operator did not
  allow), `invalid_state` (the product is not `active`, the group retired). An upsert: an existing rule is
  answered unchanged, whoever set it. `removeGroupRule({ groupId, product })` ends a rule on one of its own
  groups, whoever set it, and answers it, or `null` where there is none (`forbidden` for another provider's
  group). `groupRules({ product? })` answers the rules on its own groups and those on products it supplies,
  whoever set them, in id order. An unverified hook reaches none of them. Staff set rules on any group and
  product through Core: `phis entitlement group-rule list|set|remove` ([CLI.md](docs/CLI.md#entitlements));
  `setBy` is then `@phis/server`.

**Delivery.** `reportDelivery({ entryId, product, state, link? })` is the report on how far one entry is
delivered -- `pending`, `delivered` or `failed` -- and where the person finds it, by the product's
**deliverer**, else its supplier (D13, phis-contracts 0.11). A deliverer is an Add-on whose manifest declares
`entitlements: { delivers: { reason } }` (one line of 1 to 300 characters, only with `entitlements:v1`): the first
such Add-on that reports for a product claims it -- recorded as `PhisProduct.deliverer`, with `product.changed`,
under the product's row lock in the report's own transaction -- and from then on every other Add-on, the
supplier included, is refused with the code `delivery_claimed`. While nobody has claimed a product its supplier
(the Add-on whose id is the product id's first half) reports and claims nothing by it, declaration or not; an
Add-on that neither supplies the product nor declares that it delivers is refused, the seller included.
Staff release a claim (`phis product deliverer release`), after which the supplier reports until the next
declaring Add-on that reports claims it. Staff report and correct by hand through Core whatever the claim --
a product no Add-on delivers, such as a domain registered by staff -- with
`POST /api/site/accounting/entitlements/{entryId}/delivery` (Admin and Accountant, `{ product, state, link?, linkLabel? }`) or
`phis entitlement delivery` ([CLI.md](docs/CLI.md#entitlements)); they claim nothing, and the row records
`@phis/server` as reporter and the acting person (`reported_by_user_id`: the signed-in Admin or Accountant; the
operator at the shell is nobody's user). `product` is the entry's own
or a part of the bundle the entry is on, directly or through nested bundles (otherwise refused), so each part
is reported on its own. Any entry of the Site, of any source and standing; no acting user is needed, an
unverified hook is refused. The
`link` is `{ page, label }`: `page` a Page reference (a Module Page of the supplier usually; a Site Page must
be one of this Site), never a Site path, and `label` 1 to 80 characters in the supplier's `sourceLocale`;
absent or `null` removes one. A report replaces the previous one for that entry and product
(`phis.entitlement_deliveries`); one that changes nothing writes and announces nothing; one that does is
announced as `entitlement.changed` for the entry's subject and its own product only -- the bundle, for a part
-- since a report changes no answer. Every entry answers `delivery`: one report per product, in product id
order, empty until somebody reports; `phis.entitlement_deliveries.reporter` keeps who did. A delivery never makes an entry count or stop counting. The answer is
the entry as it now stands, or `null` for an entry id the Site does not have. A link is resolved to an
address wherever it is drawn; Core keeps the reference.

Staff's route reads the link as the `link-target` Form field holds a Page -- `link: { kind: "page", reference }`
(its Area, fragment and new-tab choice are the drawing side's and not kept; route `params`, an external address
and a Site path are refused) -- with its words beside it in `linkLabel`: absent, `null` or `""` is the product's
title, cut to 80 characters. `link` absent keeps the link the previous report has (none for a first report),
`null` removes it. Accounting lists a member's entries with
`GET /api/site/accounting/entitlements?userId=` (Admin and Accountant; `cursor`, `limit` 1 to 100), newest
first, every source's and standing: each with its product's title, `until` (when it stops counting), the
subscription it follows (`{ id, status, consumerAddonId }`) and `deliveries`, one per product it delivers --
its own, each part of its bundle, any product a report names that is no part any more -- with the report and
who made it (`reporter: { source, userId, name }`, the name of a member for staff), or `null` where nobody
reported yet.

**Flags and standing (phis-contracts 0.9).** An entry answers `standing` instead of a yes/no: `valid`, or the
first that applies of `revoked`, `suspended` (its flags), `product-locked` (its product locked or gone),
`not-started`, `ended`. A state answers `flags` with `PhisEntitlementStateFlag.Entitled`. `list` takes `flags`
(`PhisEntitlementListFlag.ResolveBundles`) instead of `resolveBundles`, `update` takes `setFlags` and
`clearFlags` (only `PhisEntitlementFlag.Suspended`, not both for the same bit) instead of `suspended`; another
bit throws. `listNamed({ entries })` reads up to 100 named entries -- `{ source, reference, product, subject? }`
-- in one statement, one answer per name in the order asked: the entry, or `null` where there is none or it is
not `subject`'s (else the acting person's; with nobody acting a name without a subject answers `null`).
Another person's entry is not found, never refused.

**Reads are open** to every Add-on that requires the capability, and cover the entries of every source.
`subject()` and a call without a subject act for the acting user; with nobody acting there is no subject,
and `list` answers nothing. `checkMany({ products, subject? })` is `check` for several products in one
read -- the same query, the walk to the bundles started from every product at once -- answering one state
per product asked for, in the order asked, a product asked twice answered twice. It takes at most 100
products and throws beyond, and throws for an entry that is not a product id (where `check` answers a
non-id as held by nobody); an empty list answers an empty one without a read. A licence of a bundle of
twenty parts refreshes with one call rather than twenty. `list({ subjects })` lists the entries of several
subjects in one statement -- an Admin table of keys asks for its page at once rather than per row --
narrowed by `product` and the `ResolveBundles` list flag as for one subject, in id order, each entry naming its subject.
It takes at most 100 subjects and throws beyond, for an entry that is not a string, and beside `subject`;
an empty list answers nothing without a read, and a reference that is nobody on the Site has no entries.
A listing answers at most 500 entries, for one subject as for several: one that would hold more throws
(`ask for fewer subjects or one product`) rather than answering a part that would read as the whole.

**Another person's subject.** `subjectForUser({ userId })` answers the subject of a member of the Site,
issued on first asking as `subject()` issues it, for staff acting on a person's behalf -- a licence granted
by hand is the case that asked for it. It is allowed only while the acting user holds the Site access
`accounting` or `support` (an Admin, an Accountant, a Supporter or a Maintainer) or at least Editor on the
calling Add-on's own ladder (its staff, in its own staff routes), asked from the request's one read of their
authorization snapshot; it throws for anybody
else, with nobody acting, and for a `userId` that is not a positive whole number. A user who is not a member
of the Site answers `null` and is issued nothing. The Add-on keeps the subject and never the user id, which
it holds only for the call; writing for the subject is `grant`'s question, as for any subject. The user id
comes from the Site member picker, `GET /api/site/members` (`{ items: [{ userId, displayName }] }`, searched
by name, address or telephone number, a page at a time), which is open to the same staff, so whoever may name a member here
can find them there; the Site UI offers it to any Form's select as Core's options Provider
`PHI_CORE_RUNTIME_DATA_PROVIDER_KEYS.siteMembers`. `list({ product, flags: PhisEntitlementListFlag.ResolveBundles })` also lists the subject's entries on
every bundle that contains the product, directly or through nested bundles and whatever the bundle's
state, each entry as it is (its `product` is the bundle's id, its `standing` its own); without the bit it lists
the product's own entries only, and without `product` it changes nothing.

**Writing.** `grant` and `update` are refused (the call throws) unless the calling Add-on may write for
the product: the Site's operator allowed it, for every product or for the products of the product's
supplier (`phis entitlement source allow`, one row per source and Site in `entitlement_sources`), or the
caller is the product's supplier and the product carries `PhisProductFlag.Free`. `grant` is also refused for a new entry when
the product does not exist or is not `active`; the check is made under a lock on the product, so it cannot
be removed or moved in between. `grant` is idempotent on `(product, reference)`: a second call answers the
first entry unchanged, emits nothing and is not refused for the product's state, so a payment handler
delivered twice entitles once, also after the product was withdrawn. A counted product needs a whole
quantity of at least 1 and an uncounted one takes none; `endsAt` must be after the start. A bundle is
written as the one entry; the reads resolve its parts (above). The source is the calling Add-on and is not a
parameter: `update` and `revoke` find only the caller's own entries, and another source's entry is not
found (`null`), not refused. `update` and `revoke` of an existing entry go through whatever became of the
product; `revoke` needs no leave, so a source whose leave was withdrawn can still take back what it
stated. A revoked entry stays revoked: `update` does not touch it.

**An unverified hook reaches nothing**, reads included: every call from a hook that declares no way to
believe its caller throws, as with `support:v1`.

**The event.** Core emits `entitlement.changed` when an entry is written, changed or revoked, and when
one ends. The subject is typed, `{ kind: "entitlement", subject, product }`, and carries no
state; the handler reads the current answer through the capability. It goes to every enabled,
configured Add-on of the Site that declares a handler for it; delivery is the existing outbox, at least
once. An entry on a bundle changes the answer for its parts as well, so each part -- through the `parts`
in force, directly or through nested bundles, whatever their state, and of any supplier -- is owed the
event too, with the part as `product`: one event per subject and product and listener, however many of the
changed entries lead to it, the changed product first. That holds for every source of the event below. An ending is the one change nobody writes: the Core job `entitlements.expire`, every five minutes,
marks each ended entry once and enqueues one event per subject and product. For a bound entry the job
announces the expiry -- the period's end plus the grace, or the period's end for an ended subscription --
once per expiry (a renewal that later runs out is owed again), and the beginning of its grace once per paid
period (`InGrace`); payments' own writes announce the other changes: when a paid period is booked (which also
clears `InGrace`), when the subscription ends, and when an invoice linked to an open period under `invoice`
moves its grace. Those two ride on the one place where
payments writes a subscription (`writePhisPaymentSubscription`) and change nothing of what payments does. A product that is locked or
unlocked changes the answer without an entry changing; that is announced as `product.changed`, for that
product only -- also when it is a bundle whose parts it changes, and when a bundle's `parts` are released.

**Catching up.** `redeliver({ product })` owes `entitlement.changed` again to the calling Add-on alone, for
every subject that holds `product` on the Site now -- a valid entry on the product or on a bundle that
contains it, directly or through nested bundles, by the walk `check` answers with (a locked or unknown
product is held by nobody) -- one event per subject, with `product` as the event's product. It is for an
Add-on that starts acting on a product only later, such as a licence rule added after purchases were made.
It needs an acting user holding the Site access `accounting` (`support` is not enough) and a handler for
`entitlement.changed` in the caller's manifest, as an enabled listener; it throws otherwise, from an
unverified hook and for an entry that is no product id. The rows are written by one `INSERT ... SELECT` into
the outbox, addressed to the caller only, and the dispatcher delivers them in its batches. It answers `{
queued }`; while rows of an earlier call for the same Add-on, product and Site are still owed, a call queues
nothing and answers `0`, also when two arrive at once.

**Refusals.** Every refusal throws a `PhisEntitlementError` (`src/lib/addons/entitlement-error.ts`; the
database layer throws it for the two it finds under its locks): `name` `"PhisEntitlementError"` and a `code`
of `PhisEntitlementErrorCode` -- `invalid_input`, `not_found`, `forbidden`, `invalid_state`, `conflict`,
`delivery_claimed`. Which method throws which is the contract's JSDoc (`entitlements.ts`); an Add-on reads
it with `isPhisEntitlementError`, never by the message. `products:v1` throws `PhisProductError` alike
(`src/lib/addons/product-error.ts`, `isPhisProductError`); the directory's own `PhisProductRuleError` and a
draft's `PhisProductDraftError` are kinds of it, carrying their code. A fault that is no refusal throws as
it is.

**Not in it.** Signing a desktop app in, licence keys, devices and seats, reconciling store purchases,
using a quantity up, an access policy in `@phis/ui` and delivery
state are not part of this service; see
[design/ENTITLEMENTS.md](./design/ENTITLEMENTS.md) sections 7 and 9 and
[design/COMMERCE_COORDINATION.md](./design/COMMERCE_COORDINATION.md) section 5.

### `users:v1`

A person of the Site, as far as whoever is behind the call may read them (`@phis/contracts/users`, whose
header is the specification): `describe({ subjects, fields })`, `addresses({ ids })`, `createAddress({
subject, address, flags, replaces? })`, `shareAddress({ addressId })`, `endAddressShare({ addressId })`. Built by `src/lib/addons/users-capability.ts`; the reads, the address
book and the log are `src/db/site-users.ts`.

**The manifest.** `users: { fields, background?, shared? }` is required with the capability and refused without it:
`fields` a non-empty list of `PHIS_USER_FIELDS` (`name`, `email`, `phone`, `address`, `customerNumber`) without duplicates,
`background` a part of them. A field `fields` does not list is refused on every road: `describe` naming one
throws, and so do `addresses` and `createAddress` without `address`. `shared: { level }` names a
`PhisGroupLevel` the Add-on's own ladder offers (`levels`) and needs `address` among `fields`; the manifest
reader refuses it otherwise. See **Shared addresses** below.

**The roads**, decided per person asked about, never by the Add-on:

| Road | Who | What |
| ---- | --- | ---- |
| staff | an actor holding the Site access `support` | name, e-mail, telephone, customer number |
| staff | an actor holding `accounting` (an Admin, an Accountant) or `site-admin` | and the addresses |
| self | the actor, about themself | all of their own |
| background | nobody acting, under system authority: a job, an event handler, a verified hook | the fields the Site granted and the manifest still asks in `users.background` |

Anybody else is answered nothing: an actor without either access about somebody else, a request nobody
signed in to (an `internal` route reached through the Site), an operator's request. Those have no actor and
no system authority and so stand on no road, whatever the Site granted. An unverified hook is refused every
call. The accesses are asked from the request's one read of the actor's authorization snapshot, shared with
`authorization:v1`.

Fields that may not be read are absent from the answer, not an error. `describe` takes at most
`PHIS_USERS_DESCRIBE_MAX` (100) subjects, answers in the order asked with duplicates where they stand, and
answers a subject that is unknown, of another Site or of somebody who is no member here as `{ subject }`.
`customerNumber` (bit 16, owner 2026-12-16) is the person's customer number on the Site as it was given once
from the Site's customer number series and stored (`site_customer_numbers`; PAYMENTS.md, customer numbers)
-- the number the registration answer tells and the billing documents print -- `null` where none was given.
It is a personal identifier, naming the same person on every document and record that carries it: a field
like the others, listed in the manifest, granted for `background`, logged, and read by the roads that read
`name`.
`name` is the profile's names and company (absent where the person has no profile yet), `email` the
primary address, `phone` `{ phone, mobile }` from the profile, `addresses` the person's current addresses
on this Site. Nothing is read that nobody on the call may be told.

`addresses({ ids })` answers the Site's addresses by id whatever their flags, in the order asked without
duplicates, at most 1000 ids: anybody's for staff with `address`, the actor's own on the self road, anybody's
in the background with `address` granted; an id of another Site, or one the road does not reach, is absent.

**Shared addresses** (`phis.addon_address_shares`, DB.md). A fourth, narrower road for what a person handed to
the Add-on for a record of its own. `shareAddress({ addressId })` works only on the self road: the acting
person owns the address, it is current (neither `Superseded` nor `Removed`) and not a guest's, and the
manifest declares `users.shared`; it is idempotent and marks the address handed out. From then on
`addresses({ ids })` also answers that id (not `describe`) to an actor holding at least `users.shared.level`
on the Add-on's own ladder, the Site Admin holding every level, and logs it on the road `shared` (5). No
grant: the declaration is the Admin's to see and the person's choice of the address is the consent. The
person cannot withdraw a share while the Add-on uses it; the Add-on calls `endAddressShare({ addressId })`
(any road, its own share only, `{ ended }`) when none of its records points at the address any more, the
address's deletion takes its shares, and the Site Admin ends every share of an Add-on with `DELETE
/api/site/admin/users-access/{addonId}/shares` (`{ ended }`). The account's `GET /api/site/account/addresses`
names, per address, `sharedWith: [{ id, name }]` (`name` the manifest's, as `GET /api/site/addons`), and
the Admin's `GET /api/site/admin/users-access` rows carry `shared` (the level or null) and `shares` (the
count).

**The address book** (`phis.site_addresses`, DB.md) is per Site and never changes an entry's text.
`createAddress` writes for the person themself, for a member by an actor holding `accounting`, or for a guest
(`subject: null`) by anybody but an unverified hook -- a checkout without an account is a request nobody
signed in to, and what it is answered is only what it just gave, so a guest's address replaces nothing and
holds no default, and every one is a new row. A subject that is no member of the Site is refused; so is a
subject from the background road, which reads and never writes a person's address. The flags are the
caller's `Billing`, `Shipping`, `DefaultBilling` and `DefaultShipping` (at least one purpose, a default only
with its purpose); `Superseded` and `Removed` are Core's. An address equal in every part to one of the
person's current ones is that one, given the purposes and defaults asked besides, rather than a second; a
default moves from the address that held it; `replaces`, one of the person's current addresses, becomes
`Superseded`. Every address answered to an Add-on is marked handed out: that is what keeps it as `Removed`
when the person removes it, since Core cannot see the Add-on's records; one never handed out is deleted.
The person keeps their own through the account routes: `GET` and `POST /api/site/account/addresses`, `PUT`
(a new version) and `DELETE` (`{ outcome: "deleted" | "removed" }`) `/api/site/account/addresses/{id}`,
under the same rules, never marking an address handed out. Their numbers are `PATCH
/api/v1/auth/profile/phone`, read back from `/api/v1/auth/me` (`user.profile.phone`, `.mobile`).

**The access log.** Every answer that carries personal data is written to `phis.users_access_log` before it
is handed over: who, which Add-on, which road (`checkout` for a guest's address written with neither an
actor nor system authority, `shared` for an address read by the staff of the Add-on it was shared with), which call, which subjects and addresses, which fields. It is kept for the
Site's `users_access_log_days` (90 unless `phis site set --users-access-log-days` says otherwise); the Core
job `users-access-log.prune` and `phis maintain` (`users-access-log`) forget older rows.

**The background grant** (`phis.addon_users_grants`) is the Site's, per Add-on, and withdrawn by deleting
it. The Site Admin lists, grants and withdraws it through `/api/site/admin/users-access` (`GET`, `PUT` and
`DELETE /{addonId}` with `{ fields }`), sets the log's retention (`PUT .../retention`, `{ days }`) and reads
the log (`GET .../log`). The operator does the same from the shell: `phis addon users --site <key>` lists per
Add-on requiring `users:v1` what it reads, what it asks in the background, what is granted, what of that
counts and what awaits a grant; `--addon <id> --grant [--fields name,email]` grants what the manifest asks
(or that part of it), `--revoke` withdraws. A manifest that asks for more keeps the old grant until it is
granted again.

**The user events** are written with the change into the outbox (DB.md, `phis.addon_event_outbox`):
`user.registered` when a person becomes a member of the Site, `user.changed` with `name`, `email` or
`phone` on every Site the person is a member of when their names, primary e-mail address or numbers
change, and with `address` on the Site when their current address there is replaced or removed;
`user.removed` when the person is removed from the Site or their account is deleted, also to Add-ons that
require only `entitlements:v1`. See [Events](#events).

### `translations:v1`

An Add-on's own words as source texts of the Site's translation store: what an administrator writes into an
Add-on's tables and a visitor reads -- a listing's hint ("20 % off"), a category's name -- translated where a
Page's words are, by the same people, the same files and the same provider. `record({ context, texts })` and
`translate({ context, locale, texts })` (`PhisTranslationsCapabilityV1`), both with an optional `sourceLocale`.

- **Which language.** `sourceLocale` is the texts' language, refused where Core knows none such. Absent, it is
  the manifest's `sourceLocale` -- right for what the Add-on ships itself (rule 2 of `products:v1`'s
  **Language**) and required in a manifest that requires the capability -- and what a person typed on the
  Site is in the Site's language, which the Add-on states (`context.site.sourceLocale`, rule 3): the Shop's
  listing hint does. A text in the Site's language is filled on its own message; one in another takes the
  external path under `[extern]<addonId>: <context>`. A translation held on the recorded message wins either
  way. Give `record` and `translate` the same language.
- **Whose words.** The Site's, so the Site store (`tr_site_msg`). Core keeps
  them under `<addonId>: <context>` (`<addonId>` alone when it names none): `context` is the Add-on's own natural-language word for what the texts
  are (`listing hint`, at most `PHIS_ADDON_TRANSLATION_CONTEXT_MAX` characters, no leading `[`, never an id or
  an address; optional, and left out, empty or blank it is stored as the bare `<addonId>`), and Core puts the Add-on's id in front, the whole at most 128 characters, -- the rule the global store applies to another
  application's strings (TRANSLATIONS.md, "Somebody else's strings in the global store"): the stored context
  is Core's construction, so an Add-on's texts cannot land in a register of the platform's or of another
  Add-on, and the translator reads whose they are. The same text under the same context is one message
  however many rows carry it.
- **Recorded on save.** The Add-on calls `record` where it writes the texts, before the write, with what it is
  about to save; a text recorded twice changes nothing, an empty one is skipped, and one that opens with the
  same 50 characters as another of its context is refused (the hash covers the opening; "word it
  differently"), so the save can say so before anything is written. Editor > Translations then lists it, and
  `phis translations export --site` exports it. Nothing is deleted when a text changes or its row goes: the
  message may be another row's, and `phis translations usage` finds what nobody reads. `record` is refused to
  an unverified hook.
- **Read in the reader's language.** `translate` answers each text at its position: the translation held, else
  the configured provider's -- one request for the missing ones, told the stored context, the answers kept as a
  Widget's are -- and the text as written where `locale` is null, the texts' language or no language a
  translation is kept in, and for a text never recorded, which `translate` never records: what a public hook
  reads, an administrator wrote. The answer's `flags` carries `Provisional` (`PhisTranslationResultFlag`)
  where an answer is the text standing in for a provider that failed. A public hook may translate; the hook hands `context.locale`.
- **The order a seller follows.** Record on save, translate where a visitor reads, never translate into the
  stored row. The Shop's listing hint is the first user (phis-shop README, "A listing's hint").
- **At most** `PHIS_ADDON_TRANSLATION_TEXTS_MAX` texts per call, each at most `PHIS_ADDON_TRANSLATION_TEXT_MAX`
  characters.

### `billing:v1`

`@phis/server/billing:v1` (`@phis/contracts/billing`, `PhisBillingCapabilityV1`; owner, 2026-11-27): every
billing document of the Site in one place -- the Provider's, archived by Core after a payment, and those
Add-ons issue -- read by the access rules of PAYMENTS.md section 16. The capability: `list`, `get`, `open`,
`issue`, `preview`, `readFile`, `attachFile`, `void`, `recordSettlement`, `writeOff`, `listSeries`, `terms`. An
unverified hook reaches none of it.

- **Reading.** Without `subject`, `list` answers what the Add-on issued and what documents its own sales
  (`consumerAddonId`); `references` (at most 100) narrows to its own sales' references; with `subject` it
  answers that person's documents across issuers, and only for an acting person who is that subject or holds
  the Site role Admin or Accountant (otherwise it throws). Newest first, `limit` 1 to 100 (default 50), the
  answer's `cursor` to go on. Every further filter narrows: `paymentStates`, `dueBefore`/`dueAfter`,
  `issuedFrom`/`issuedTo`, `number` (exact), `correctsId` and `issuerAddonId` (overdue: `paymentStates: ["open",
  "partially-paid"]` with `dueBefore` now). `get` answers `null` for a document the caller may not read. `open`
  answers a signed address (300 seconds by default, at most 900) for an acting person who may open the
  document, and throws for a document that is not `available`. `readFile` streams the stored file of an
  `available` document to the Add-on that issued it or whose sale it documents, without an acting user;
  `null` for anybody else and for a document without a file.
- **Issuing.** The manifest states the kinds the Add-on issues, `billing: { issues: [...] }` (only with
  `billing:v1` required), and the Site's operator allows it as a source for some of them (`phis billing source
  allow --site <key> --addon <id> --kinds invoice,credit-note`); an Add-on issues for another Add-on's sales
  only where that one's manifest names it in `billing.issuedBy`. `issue` writes the document and, for an
  invoice, credit note or reminder, numbers it from the open series of the key it names, which must list the
  Add-on in its sources and the kind in its kinds. `listSeries` answers the open series it may number from. `terms` answers the Site's payment term, `{ dueDays }` (0 to 90, 30 until the Site saved one under Accounting > Settings > Billing settings): an issuer computes `content.payment.dueAt` and `collection.dueDays` from it unless a person changed it for that draft.
  `attachFile` streams the PDF of a `pending` document once (size and sha256 checked); `void` withdraws one
  still `pending`. The content is a full invoice's (PAYMENTS.md section 16, Content): a buyer with address on an
  invoice, credit note and reminder, each line's `reference`, `kind` and `taxability`, payment terms with a
  payment code checked by its scheme, and `payRoute`, the id of one of the issuer's own `GET` `site-user`
  routes, which Core's Billing page links to with `?documentId=`. A reminder is its own document referring to
  its invoice (`content.reminder`; its own lines only a fee or interest). `recordSettlement` and `writeOff` are
  the issuer's; `paymentState` follows from them and is never set. An invoice paid at issue passes `settlement` with `issue`, recorded in the same transaction, so the renderer (which is told `document.paymentState` when it is asked) prints it as paid -- `recordSettlement` after `issue` races with the first rendering, and a rendered PDF is never printed again. `issuedBy` and `recordedBy` are only ever
  the acting user's own subject. Every refusal throws a `PhisBillingError` with its code.
- **Delivery** (contracts 0.11.1). Core delivers every invoice, credit note and reminder (`delivery`): by
  e-mail itself, or on paper from Accounting's list "to print". `issue` takes `buyerAddressId` (the subject's
  own address entry, a guest's for a document without a subject) and an optional `delivery`, the issuer's
  default -- `paper` for physical goods, `email` for digital ones; the buyer's `PaperDocuments` wish at the
  address wins over it unless a person issues by hand (`issuedBy`). The issuer sends no mail of its own about a
  document Core delivers. PAYMENTS.md section 16, Delivery.
- **Dunning.** Core reminds of every open invoice itself (`IssuedByCore` reminders, `DunningEnded` on the
  invoice). Such a reminder carries the invoice's source, consumer and reference, so it reaches the same lists
  and events, but `void`, `recordSettlement` and `writeOff` refuse it (`forbidden`): its lines are staff's.
- **Preview.** `preview` answers the PDF `issue` would make now, marked as a preview and without a number,
  through a renderer declaring `PhisBillingRendererFlag.Preview`; it takes the issue input without
  `idempotencyKey`, `file` and `number` (refused where given), needs no recorded tax yet, and records nothing.
- **The event.** `billing-document.changed` (`{ kind: "billing-document", documentId, reference, version }`,
  no state) reaches the document's source Add-on and, where different, its consumer Add-on, where they
  declare a handler; also when a document went out (`delivery.at`) or its dunning ended.

### `taxes:v1`

`@phis/server/taxes:v1` (`@phis/contracts/taxes`, `PhisTaxesCapabilityV1`): the tax of a sale, calculated by
Core's rates engine or a tax service on a tax profile the Site's operator granted the Add-on
(`phis tax profile grant --operations calculate,record,reverse,read`), recorded when the sale is binding and
reversed when money goes back. The capability: `listTaxProfiles`, `taxProfileFeatures`,
`refreshTaxProfileFeatures`, `coverage`, `calculate`, `record`, `reverse`, `validateTaxId`, `getCalculation`,
`getTransaction`, `listTransactions`. No grant, no access; an unverified hook reaches none of it (`forbidden`).

- **Calculating** changes nothing a consumer counts and takes no key; the same input under an hour answers
  the same calculation. Show it with the code that shows a payment's totals (`base`, `additions`, `total`).
  No row is `no_rate`: a destination that sells where the table says nothing does not sell there.
- **Recording** is for a sale no payment carries (an invoice on account, at issue); `record` and `reverse` take
  an idempotency key, the same key answering the same transaction. A payment under `stated` names its
  calculation and Core records it when the payment is captured, and reverses it for a refund (PAYMENTS.md
  section 12): `record` of a calculation such a payment states is refused (`invalid_state`).
- Every refusal throws a `PhisTaxError` with its `PhisTaxErrorCode`.

### `cdn:v1`

The Site's CDN catalogue, read-only: `configured()`, `file(key, { flags? })`, `files({ name?, limit?, flags? })`
and `filesPage({ name?, limit?, cursor?, flags? })`, each file as `PhisCdnFileV1` with its key, name, version,
file name, size, SHA-256, content type, publication time, `url`, `storage`, `os`, `arch`, `flags` and
`requires`. Bound to the Site of the call; nothing in it depends on who asks, so a public hook may read it.

Copies and links are read alike. `storage: "cdn"` is a file Core holds in the bucket, its `url` the CDN's
base and the encoded key; `storage: "link"` is a file whose bytes stay at its source, its `url` the address
Core recorded when it was linked. `os` and `arch` are `PhisCdnFileOs` and `PhisCdnFileArch` bits, 0 where
nobody stated them.

A Site without a CDN is not an error: `configured()` is false and the reads answer empty, so an Add-on can
offer CDN files wherever the operator set one up. A withdrawn file is not listed and reads as null. `files`
is ordered by name, newest first within a name, and capped at 500, cut without saying so; `filesPage` reads
the same order a page at a time (`limit` 100 by default, at most `PHIS_CDN_FILES_PAGE_MAX` 500) and answers
`{ files, cursor }`, the cursor opaque and `null` on the last page, so a public listing passes it on rather
than stopping at one page. Without `flags` everything `cdn:v1` reads is public at its `url`: a Private file
(`PhisCdnFileFlag.Private`, [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#private-files)) reads as null and
is not listed, whoever asks. `PhisCdnQueryFlag.IncludePrivate` takes it in -- `url: ""`, `flags: Private`, its
`requires` -- and needs the manifest's `cdn.private` (`PhisCdnError` `forbidden` without it; a bit nothing names
is `invalid_input`). A listing an Add-on hands to the public skips a `Private` file whatever it was given.
`grantCounts({ keys?, since, until? })` answers Core's own count of addresses minted per Private file in
`[since, until)` -- mints without `PhisCdnMintFlag.Resume` as `grants`, their distinct subjects as `subjects`,
files without a grant left out -- and needs `cdn.private` as well. Writing is not `cdn:v1`'s: it is
[`cdn-publish:v1`](#cdn-publishv1), so being able to read the catalogue is not being able to publish under
the Site's name. What a CDN is and how it is run is [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#a-sites-cdn).

### `cdn-publish:v1`

Putting a file into the Site's CDN catalogue (`PhisCdnPublishCapabilityV1`), as `context.capabilities.cdnPublish`:

- `import(request, { signal? })` hands Core an `https` address, the size and the SHA-256 the source states
  (null where it states none), and optionally a content type and the `os`/`arch` bits. Core fetches the
  file itself, uploads it to `<name>/<version>/<fileName>` and records it, before it resolves.
- `link(request)` takes the same fields with a SHA-256 required, and records the address as a link
  (`storage: "link"`): nothing is fetched and nothing stored.
- `put({ name, version, fileName, contentType?, body, os?, arch?, flags? })` stores bytes the Add-on generated
  itself -- an immutable versioned copy of a signed manifest, an appcast snapshot -- `body` a `Uint8Array` or a
  string (its UTF-8), at least one byte. Core computes the SHA-256, records the file with origin `addon` and no
  address, and counts it in the Site Space as a copy. At most `PHIS_CDN_PUT_MAX_BYTES` (16 MiB, one part) and
  the Site's `max_object_bytes`, whichever is less (`too-large`): it is for generated files, a model or a
  package is imported. `flags` (`PhisCdnFileFlag`) takes no bit yet. No host list applies; every other rule
  below does. The same bytes under the key again answer `Already`, other bytes `key-taken`: what changes goes
  under a new version.

- `withdraw({ key })` withdraws one file this Add-on imported, linked or put, public or Private, and deletes
  its bytes before it resolves, as `phis cdn withdraw --delete` does: a copy leaves the bucket and the Site
  Space, a link keeps its entry. It answers `{ ok: true, already }` -- `already` where the file was withdrawn
  and its bytes gone before this call -- or `{ ok: false, refusal, message }`: `not-configured`, `not-found`
  (no such key; an import still running is not in the catalogue), `not-yours` (another origin, or withdrawn
  by the operator with its bytes kept, which this leaves alone), or
  `storage-failed` (the file is withdrawn all the same; asking again removes the bytes). The key stays taken
  for good. Core keeps no record of who names a key, so there is no refusal for a file something still
  refers to: check that first.

`import`, `link` and `put` answer `{ ok: true, file, flags }` -- `PhisCdnPublishResultFlags.Already` where the key was there with
the same SHA-256 (for an import without one: the same size and address, by this Add-on), so a job that lost
its lease can ask again -- or `{ ok: false, refusal, message }`. A request that is not of the contract's
shape throws.

Bound to the Site and to the calling Add-on, which becomes the file's origin (`site_cdn_file_origins`,
origin `addon`, with the address; none for a put). What bounds it is Core's, not the Add-on's:

- **The operator's host list.** Every hop of an import -- and a link's address -- must be `https` on 443,
  without credentials, its host on the Site's import hosts, which only the operator sets with `phis cdn import-hosts`
  ([docs/INSTALL.md](./docs/INSTALL.md)); empty, the default, imports and links nothing (`host-not-allowed`).
  Core resolves each host once, refuses it where any address is private, loopback, link-local, ULA or
  multicast, and connects to the address it checked. At most five redirects.
- **The name.** An Add-on imports and links only under a name that is new or holds nothing but its own
  files (`name-not-yours`): not under the operator's, a Maintainer's or another Add-on's.
- **The type.** HTML, SVG, XML and JavaScript are refused as `phis cdn publish` refuses them, and so is a
  source that answers `text/html` (`content-type-refused`).
- **The size.** At most the Site's `max_object_bytes` (`too-large`), for a link too. A copy counts in the
  Site Space and is refused past its quota or the operator's limit on the Site's media library
  (`quota-exceeded`, the message naming which); a link counts nothing.
- **The bytes.** Read once in 16 MiB parts, two in flight, hashed as they are read and compared before the
  upload is completed: another length is `size-mismatch`, another hash `checksum-mismatch`, and nothing is
  left behind.
- **Interrupted imports.** An import with a stated SHA-256 and more than one part that stops for a temporary
  cause -- the signal (a job's lease), the network, DNS, a timeout, a source answering 408, 429 or 5xx, a
  storage or database that is unreachable, busy or failing -- keeps its parts and its reservation for 36 hours. It still answers `source-failed` or
  `storage-failed` (or throws, as before). The next `import` of the same file -- key, size, SHA-256, content
  type, `os`/`arch` and `flags`; the address may be another -- asks the source for the missing bytes with
  `Range` (a source that ignores it is read from the start), and records the file only after reading the
  assembled object back from the bucket and finding the stated SHA-256; otherwise the object is deleted
  (`checksum-mismatch`) and the call after starts from zero. A request for other bytes under the key starts
  from zero. Until that read-back the unchecked bytes lie at the file's key; a run that stops before the hash
  is verified deletes them, unless Core dies meanwhile or the storage does not delete. Without a SHA-256, or
  with one part, nothing is kept. An import Core died under is taken over
  once it has shown no sign of life for 60 seconds.
- **One upload per key.** An upload of the key open elsewhere, an import that is running, a put or a
  Maintainer's, is `busy`.

A job, a route and a command get it; an unverified hook gets a capability whose every call throws, because
nobody stands behind such a request. Files of another origin are withdrawn on the Site's CDN page or with
`phis cdn withdraw`. A private source is not supported: a later
optional `credential` field naming one of the Add-on's own secrets is meant for it.

`import` and `put` take `flags: PhisCdnFileFlag.Private` with `requires` (1 to 20 products of the Site): the
bytes go to the private bucket and the file is Private. A CDN without a private bucket answers
`private-not-configured`, `requires` that is empty, too long, names an unknown product or one twice -- or comes
without `Private` -- `requires-invalid`; a Private `link` is `link-not-private`. A bit `PhisCdnFileFlag` does not
name throws.

### `cdn-deliver:v1`

`mint({ key, subject?, ttlSeconds?, fileName?, flags? })` hands out a Private file of the Site's CDN as a
short-lived signed address (`PhisCdnSignedAddressV1`: `url`, `expiresAt`, `via: "cdn-host"`, `sizeBytes`,
`sha256`, `contentType`, `fileName`). Core decides: the file's `requires` against `entitlements:v1` for the
subject (`Entitled`, grace included) -- the acting user's when `subject` is absent; another subject needs the
manifest's `cdn.deliver.onBehalf` (`on-behalf-refused` otherwise). The Add-on only says who the person is. A
route answers `302` to `address.url` with `cache-control: no-store`; the address is a bearer for that one file
until `expiresAt`, never stored or cached.

- `ttlSeconds` 60 to 3600, 300 by default; outside, a key that is no key, a bit `PhisCdnMintFlag` does not name
  or a `fileName` other than the file's own (the CDN host serves the key's name; another is not built) throw
  `invalid_input`.
- Refusals: `not-configured` (no private bucket or secret), `not-found` (unknown or withdrawn), `not-private`,
  `subject-required` (nobody acting, no subject), `not-entitled` (with `requires`), `on-behalf-refused`.
- `flags: PhisCdnMintFlag.Resume` for a continuation (`Range: bytes=N-` with N above 0, or a mint after the host
  answered `410`): recorded, not counted by `cdn:v1.grantCounts`.
- Every mint writes one `site_cdn_grants` row with the subject, the Add-on and the nonce; no address and no
  signature is stored.
- A job, a route and a command get it; an unverified hook gets calls that throw `forbidden`.

### `media:v1`

Assets of the Site's Media library by id, read-only: `get({ ids })`, at most 200 positive integer ids, answers
`PhisMediaAssetV1[]` -- `id`, `name`, `title`, `contentType`, `byteSize`, `width`, `height`, `alt`,
`flags` (`PhisMediaAssetV1Flag`), `path`, `thumbnailPath`, `previewPath` and `blurDataUrl` -- each Asset once, in the order of its
first mention. It is for an Add-on that keeps Asset ids in its own `core.mediaAsset` columns (a cover, an
icon, a gallery) and has to show them, or check on save that a visitor would be served one.

Bound to the Site and to the calling Add-on. In reach is what `products:v1` accepts as a picture: an Asset of
the Site's Space or of this Add-on's own Add-on Space. Anything else -- a User's or a Group's Space, another
Add-on's, another Site, no Asset at all -- is left out of the answer, never refused, so the answer says nothing
about what exists elsewhere. `Servable` is the rest of `register`'s check: ready and delivered publicly.
`path` is Core's Media address with its cache revision, built where `imagePath` is built, and null exactly
where `Servable` is not set; read it when it is used and do not store it.

The rest is what the Foundation's media tile draws. `name` is the file name the Asset was uploaded or
imported under, `title` and `alt` are in the Site's source language or null. `thumbnailPath` and
`previewPath` are the addresses the Media library's own listing gives as `thumbnailUrl` and `previewUrl`,
from the same builders: `/api/site/media/<id>/variants/<key>?r=<revision>&v=<variant version>`, for an Asset
whose content type is an image only, since Core makes these variants of images alone. Both are null for
any other Asset and wherever `Servable` is not set, and like `path` they carry revisions: read when used,
never stored. `blurDataUrl` is the small blurred `data:` URL Core keeps for an image to show while it
loads, null without one.

An unverified hook is answered only Assets carrying `Servable`. Giving an Asset up is `media-release:v1`, a grant of its
own. Whether a row's picture belongs in such a column or in a slot of `assets:v1` is
[ADDON_HOWTO.md, *A picture for an Add-on row*](./ADDON_HOWTO.md#a-picture-for-an-add-on-row-slot-or-media-library-reference).

### `media-release:v1`

`release({ ids })`, at most 200 positive integer ids: the calling Add-on gives up its use of Assets of the
Site's Media library, and Core deletes each one nothing references any more. The answer is one
`{ id, released }` per distinct id, in the order of its first mention, `released` being `deleted`, `kept` or
`not-found`. A separate capability from `media:v1`, so that an operator reads in `requiredCoreCapabilities`
that this Add-on may delete what the Site's people uploaded, and an Add-on that only shows Assets cannot.

- **In reach** is an Asset of the Site's Space only. A file of the Add-on's own slots goes the `assets:v1`
  way; any other Space, another Site, or no row answers `not-found`, the same way in every case.
- **The Add-on clears its own references first.** Core counts every reference there is -- what the Media
  library's delete refuses on (Pages, Navigation, Content, Areas and Themes in a revision still pointed at,
  a product's picture, every `core.mediaAsset` column of every installed Add-on, the caller's own included)
  plus Module media names of the same Site and a message's attachment -- and deletes only at zero.
  Automatic release protects every same-Site Module media mapping, including hand bindings and mappings
  left after package removal. Manual Media library deletion protects a mapped Asset or Folder only
  while a release the Site's hosts reported holds the package (and while none has reported at all); Folder deletion
  includes mapped descendants. A manual refusal names the package/key, so the operator can rebind the
  name or remove the package first. External deletion still leaves a target that the next Module media
  sync repairs, including an orphaned hand binding.
  Anything left, or an Asset in a locked Folder, is
  `kept`: nothing happens, it is not an error, and what holds the Asset is not said. The order is: read
  the ids, delete or clear the rows naming them through `data:v1`, and call `release` once that has
  committed -- `release` runs in transactions of its own and counts what is committed, so a call from
  inside the `data:v1` transaction that removed the rows still finds them.
- **One transaction per Asset** holds its row lock (`FOR UPDATE`) through the count and the delete. Every
  counted reference is a foreign key on the Asset, and writing one takes a key-share lock on that row, so it
  waits and then either was counted or fails because the Asset is gone. A reference the count does not see
  but a foreign key still holds (a stale index row) refuses the delete, and the answer is `kept`. An id an
  Add-on keeps where no foreign key holds it is no reference Core can see, before or after.
- The delete is the Media library's: variants, font subsets and the row in that transaction, the objects
  written down as discard notes and removed from the store after the commit, the emptied Folder branch
  pruned, the Site configuration cache cleared. **Deleted is final**: the Media library has no trash, and
  `release` keeps nothing to restore from. An Add-on that may want a picture back does not release it.
- Every outcome is logged as `addon.media.released` with the Add-on (`pluginKey`), the acting user where
  there is one, the Asset and the outcome. Refused to an unverified hook; a job or a verified hook may call it.

### `site-identity:v1`

The Site's own key pair (`PhisSiteIdentityCapabilityV1`, `@phis/contracts/site-identity`), as
`context.capabilities.siteIdentity`. It is for an Add-on that has to prove which Site it runs on to somebody
outside -- a paid Add-on to its vendor's licence server, where the licence is bound to the Site and must
survive a host move, a restored backup and a reinstall of the Add-on (whose own tables, and a key kept in
them, a reinstall drops). Core offers neutral helpers and **decides nothing about licences**: it does not
know what was bought, from whom, or whether it is valid, and nothing it signs grants anything on this Site.

- `read()` answers `{ siteUuid, publicKey, kid, algorithm, createdAt, previous }`. `siteUuid` is the Site's
  stable UUID for this purpose (not the numeric `site.id` of the context, which is local, and not the Site's
  key, which can change); `publicKey` is base64url without padding of the raw 32-byte Ed25519 key; `kid` the
  first 16 lowercase hex digits of SHA-256 over those 32 bytes (the `@phis/licenses` proof rule); `algorithm`
  `"ed25519"` (`PhisSignatureAlgorithm`). `previous` is the key before the last rotation, with `retiredAt`,
  for 30 days after it (`PHIS_SITE_IDENTITY_PREVIOUS_KEY_DAYS`), otherwise `null`.
- `sign({ purpose, payload })` answers `{ signature, kid, signedAt }`: the Ed25519 signature (base64url) by
  the current key named by `kid`. `purpose` is the Add-on's own word for the statement, `^[a-z][a-z0-9.-]{0,63}$`
  (`PHIS_SITE_IDENTITY_PURPOSE_PATTERN`); `payload` a string (signed as its UTF-8 bytes) or a `Uint8Array`, at
  most 64 KiB (`PHIS_SITE_IDENTITY_PAYLOAD_MAX_BYTES`). Anything else throws before a key is read.

**The signed bytes.** Core signs the UTF-8 bytes of four lines, each ending in LF, the last one too
(`encodePhisSiteIdentitySignedText`):

```text
phis-site-identity:v1
<the calling Add-on's id, e.g. @acme/crm>
<purpose>
<base64url without padding of SHA-256 over the payload's bytes>
```

The Add-on id is the manifest's, closed over by Core, never an argument: an Add-on cannot make the Site sign
in another Add-on's name, and a signature made for one purpose does not verify as another. `signedAt` is not
covered; a time, a nonce or the `siteUuid` the verifier must see bound goes into the payload. A licence server
verifies with the public key the Add-on handed it, rebuilding the four lines with the Add-on id and purpose it
expects: `crypto.verify(null, bytes, publicKey, signature)` in node.

**Where the key lives.** In Core's database (`phis.site_identities`, `phis.site_identity_keys`,
[DB.md](./DB.md)), made on the first `read`, `sign` or `phis site identity show` for the Site, and never with
the Site itself: a Site whose Add-ons never ask has none, and older Sites need no sweep. The private key is
sealed as every server secret is (AES-256-GCM under `secrets.encryptionKey`), is read, used and dropped inside
Core, and never leaves it. A database backup restored with the same runtime key keeps the identity -- intended:
the restored Site is the same Site. A staging copy restored from production therefore is the same Site too
until its operator runs `phis site identity rotate` ([docs/CLI.md](./docs/CLI.md#phis-site-identity-showrotate---site-site-key)).
A rotation makes a new key with a new `kid`, destroys the old private key and keeps its public key as
`previous`; the UUID stays. There is no HTTP route.

Bound to the Site and to the calling Add-on. A job, a route, a command, an event handler and a verified hook
get it; an unverified hook gets a capability whose every call throws (`PhisAddonSiteIdentityError`), because
nobody stands behind such a request and the first call makes a key.

### `access-log:v1`

The Site's access records (`PhisAccessLogCapabilityV1`, `@phis/contracts/access-log`), as
`context.capabilities.accessLog`: one normalized record per page request, read by cursor. It is for an Add-on that
turns requests into statistics (daily views, distinct visitors, browser and device splits, bots, top paths). The
name is not `access:v1`: "access" already names the Site's access policies. Core owns collection,
classification, retention and the grant; the Add-on keeps its own aggregates.

**Where records come from.** The first source is built in: the Site process notes every page request in a
buffer and posts it to `POST /api/v1/access/records` (the Site key, [docs/API.md](./docs/API.md)), with no file
access and no log format. Web-server logs (journal, file) are further sources behind the same record; their
parsers are the service kind `@phis/server/service/access-log` ([Internal service providers](#internal-service-providers)),
a contract without a Core delivery yet. Core normalizes and classifies every record the same way for every
source: the method (`OTHER` for what is not a standard one), the path without query or fragment (at most 1024
characters), the status where the source knew it (the Site sets it on the buffered record for a redirect or a
not-found page, so Core only accepts it), the locale of the path prefix, the primary language, the referring
host (external only), and the agent: kind (`Browser`, `Bot`, `Tool`, `Monitor`, `Unknown`), browser and major
version, platform (`readPlatform` of `client-context.ts`, as `context.client.platform`), device (desktop, mobile,
tablet) and, for a bot, its name. Bots are recognised with `isbot` (Unlicense, no dependencies), after the
monitors and command-line tools Core names itself.

**Recording is the Site admin's.** The Site records only while the access Module (`PHIS_ACCESS_MODULE_ID`,
`@phis/ui/modules/access`) is in the published Module selection of some Area *and* some Add-on holds a grant on
the Site: no consumer, no collection. Only a grant of an Add-on that is installed, running on the Site and still states
`accessLog` counts, both for whether the Site records and for which fields are stored; the grant of one that is gone or
switched off stays in the table and counts for nothing until it runs again. Core states it as one boolean in the Site's resolved config
(`GET /api/v1/site`): `accessRecording`, with `accessSendIntervalSeconds` (5 to 300, default 10), how long the
Site buffers before it posts. The interval, the retention and the burst thresholds are the Module page's
settings (`GET|PUT /api/site/admin/access-records`), kept on the Site's source row (`phis.access_sources`).
Posting while it is off is answered `disabled`, which the Site drops.

**The grant.** A grant (`phis.addon_access_log_grants`) is per Site and Add-on and held by the Site admin. Without
one, `read` and `sources` throw (`PhisAddonAccessLogError`) and the Add-on sees no record at all. The grant names
which optional fields are given beyond the classes: `ipPrefix`, `visitorKey`, `userAgent`
(`PHIS_ACCESS_FIELDS`); an empty list grants the classes only. What counts is the intersection of the grant
with the manifest's `accessLog.fields`, so a manifest asking for more keeps the old grant until it is granted
again; a field not counted is `null` in every record. The manifest states `accessLog` (`{}` for none) with the
capability and only with it; it is part of the digest. The admin grants with
`GET|PUT|DELETE /api/site/admin/access-log-grants[/{addonId}]`, the operator with
[`phis addon access-log`](./docs/CLI.md).

**Privacy.** The address is never stored whole and never handed out whole. It crosses from the Site to Core inside
the batch, over the internal hop the Site key guards, and is dropped after normalization. Of it, `ipPrefix` is the
IPv4 /24 or IPv6 /48 as CIDR text, and `visitorKey` is 32 hex characters of HMAC-SHA256 over the UTC day's random
salt, the Site, the whole address and the User-Agent, so it cannot be linked across days or Sites. The salt
(`phis.access_visitor_salts`) is 32 random bytes per day shared by all instances, never derived from a persistent
secret, and deleted after the next day. The raw `userAgent` (at most 512 characters) may be granted. A record of a
client that sent Global Privacy Control (`PhisAccessRecordFlag.GlobalPrivacyControl`) carries no `ipPrefix`,
`visitorKey` or `userAgent`, whatever was granted, and is still counted with its classes. The columns are filled
only while some grant on the Site asks for the field. Core's buffer keeps a source's records for its retention, 7
days unless the Site's admin set another and 30 at most (`access-records.prune`, hourly, and `phis maintain
--task access-records`). The Site's privacy notice should name the recording, the data, the daily key, the
retentions and that GPC is honoured.

**Bursts.** Core marks unusual frequency while it still holds the whole address: it counts requests per address and
per network prefix (an IPv6 address by its /64), over a minute and a sliding ten minutes, per Site, in memory per instance.
A record counts in the minute it was made (`ts`), not the one its batch arrived in, and a batch Core already stored
(a repeat of the same `batchId`) is not counted again. A record that leaves a
count above the Site's threshold (`burstAddressPerMinute`, `burstPrefixPerMinute`; ten minutes count five times as
much) carries `PhisAccessRecordFlag.Burst`, and Core logs `access.burst` (Site, kind, window, count, and the prefix only where it is stored
for that record; never the address), at most once per key and ten minutes. Blocking is not this pipeline's job: batches arrive seconds late,
and real-time defence stays at the web server (rate limits, fail2ban).

**Reading.** `read({ after, limit })` (`limit` 1 to 1000) answers `{ records, next, flags }`; pass `next` as `after`
next time (`null` starts at the oldest record). The consumer's own scheduled job pulls and keeps `next`; Core holds
no consumer state, and there is no per-line event. The cursor is opaque and gap-free: rows carry the transaction
that wrote them (`tx xid8`), and `read` answers only rows whose transaction every other has seen finish
(`tx < pg_snapshot_xmin(pg_current_snapshot())`), ordered by `(tx, id)`, so a batch committed late by another
instance is never skipped. `PhisAccessReadFlag.Gap` is set when the cursor cannot be read or its row is gone
while later records remain -- retention reached past it, and what lay between may be lost -- and the answer then
continues from what is left. `sources()` answers `[{ id, kind, origin, lastAt, oldestTs, lagging, dropped }]`;
`lagging` means nothing arrived for ten minutes or three send intervals while recording, which a quiet Site shows
as well. A job, a route, a command, an event handler and a verified hook get the capability; an unverified hook gets
calls that throw.

**What the Site's endpoint accepts.** The Site's key vouches for the Site's own statements. Core refuses a batch of
more than 500 records whole (400) and answers 429 with `Retry-After` above 120 batches a minute per Site; otherwise
it answers 200 `{ status: "accepted" | "duplicate" | "disabled", accepted, rejected, foreign }`. A repeated
`batchId` is `duplicate` and changes nothing (`phis.access_batches`, forgotten with the records). A record whose
`ts` lies outside now minus 15 minutes to now plus one minute, or that is malformed, is `rejected`; one whose host is
not the Site's own is `foreign`. The Site retries a batch with the same `batchId`.

Not built yet (TODO): the country of a record (derived from the address before it is dropped), the reverse-DNS
verification of search-engine bots, and the journal and file sources with `phis access source add`.

### `settings:v1`

`read(name)` and `all()`. What an operator configured with
`phis addon config --addon <id> --site <key> --name <setting> [--value <value>]` (without `--value` the
setting is cleared; without `--name` the command lists the settings), stored in
`site_server_addons.configuration_json` -- the row that already says whether the Add-on runs on that
Site, which is where what it runs with belongs.

Distinct from `secrets:v1` on purpose: a commission rate is not a credential, and asking the secret
store to hold one would make what is configured unreadable to the operator who configured it.

The declared descriptors are the shape of the answer, not the stored row. A value nobody set falls back
to its declared default, else reads null (a setting is optional unless it states `required: true`, and only a
required one without value or default keeps the Add-on from being ready); a stored key nobody declares is ignored; a stored value of the wrong type falls
back rather than being handed over. An Add-on therefore reads exactly what it declared it would read,
whatever has accumulated in the column across versions. As with secrets, the Add-on has no writer.

The operator writes through the CLI or through Core's generic route `GET`/`PUT /api/site/addons/{scope}/{name}/settings`
([API.md](./docs/API.md)), which an Add-on's own settings page (a Form over the route, relayed like Core's other site
forms) uses: the Admin and the Manager on the Add-on's own ladder (its manifest `levels`) may read and save, partially,
each value checked against the declared type (the body is one key per setting, as a relayed Form sends it), `null` clearing a setting, and the readiness of the Add-on recomputed from
what is stored. An Add-on without a ladder is configured by the Admin alone. Secrets are never part of it.

### `notifications:v1`

`notify({ occasion, recipient, params, dedupeKey? })` and nothing else. The call names **who** and
**what happened**; Core does the rest -- resolves the address, picks the language, writes the salutation,
renders the lines through its own layout and translation, chooses the Site's sender, and sends through
the notification outbox with its retry and its record ([DB.md](./DB.md#phisnotification_outbox)). There
is no subject, body, `from`, header or attachment on the call, because each of those is a decision about
how a Site speaks, and a Site speaks with one voice whether the occasion came from Core or from an Add-on.

**The words are declared, not composed.** An occasion is an entry in the manifest's `occasions`: a name,
a class, a subject line, body lines and the parameters they take (`PhisAddonOccasionDescriptor`). Each
line is a sentence with `%1`, `%2`, ... standing for the named parameters, the way Core's own templates
are written, so it translates as one unit and the values go in afterwards. The manifest digest seals the
words: what a Site can say in an Add-on's name is readable at install and cannot change under a running
Site without a reconcile. A line whose placeholders and parameters disagree, or a parameter no line
names, is refused at install, which is the only moment the author is there. `recipientName` and
`siteName` are Core's parameter names and cannot be declared.

**Every declared occasion is asked-for.** `class` admits `asked-for` and nothing else this release: the
person's own action is the reason for the message -- an order they placed, a request they made -- so no
consent bit is consulted and no unsubscribe footer is offered. The sent class, a message somebody decided
to send to people who did not ask today, is not declarable by an Add-on until the day it is. Core keeps no
consent for it (owner, 2026-11-24): the Add-on that sends a circular will hold its readers' consent and
name them, and Core will add the footer and the headers it owes and skip whoever left the occasion
([design/NOTIFICATIONS.md](./design/NOTIFICATIONS.md) section 9).

**Three recipients.** `{ kind: "user", userId, locale? }` is a member of this Site, named by id: the
address is resolved when the row is drained, so a corrected address is used and a membership that is gone
takes the message with it; somebody who is not a member of this Site is refused before anything is
written. `{ kind: "contact", address, locale, name? }` is a person who has no account here and gave the
Add-on their address for exactly this purpose -- a guest who placed an order, somebody who filled in a
form. It is the one place an Add-on hands Core an address, and the rule of [ADDON_HOWTO.md](./ADDON_HOWTO.md)
§4 still holds in the direction that matters: the Add-on never *obtains* an address from Core. The
recipient's address is kept on the outbox row for 90 days, so that it can be checked afterwards what was
sent to whom; only `params` is cleared when a mail is settled (sent, dropped or given up), and the row then
leaves 90 days later (the job `queues.prune`). `locale` is required because there is no profile to ask. `{ kind: "subject", subject,
locale? }` is a person named by their entitlement subject (`entitlements:v1`), which is all an event handler
knows of a buyer: Core turns it into the member it stands for and writes to them as to a `user`, so the
Add-on never learns the user id or the address. A subject that stands for nobody on this Site any more --
gone, no longer a member -- is not written to, and the call answers `{ notificationId: null }`, as for a
repeat, because a handler cannot know beforehand.

**Parameters are values about the event, never about the person.** A `text` parameter is inserted as
written, escaped where it lands. A `path` parameter is a Site-relative path (`/shop/order/1234`) that
Core turns into an absolute link on the Site's public address in the recipient's locale -- an occasion
cannot put another host into a Site's outgoing mail. A call must bring exactly the declared parameters.

Having a visitor confirm that an address is theirs is not an occasion: that is
[`email-proof:v1`](#email-proofv1), never a code of your own through this capability.

`dedupeKey` is unique within the Site for this Add-on; a second call with the same key writes nothing and
answers `notificationId: null`, which is what makes a repeated job run safe. The key is remembered until the
sent row is removed, 90 days after the send (the job `queues.prune`). The request that wrote the
row attempts the send once itself, as Core's own messages do; what that attempt leaves behind,
the job `notifications.deliver` drains. An unverified hook may not call `notify`: a message written down is a change, and
a request with no actor may change nothing.

An occasion is rendered from the manifest installed at the moment of sending, so a reconciled manifest
speaks with its current words, an occasion that was withdrawn settles the row without sending, and an
Add-on that is disabled keeps its message owed until it is enabled again.

### `email-proof:v1`

Confirming that a visitor reads an e-mail address: Core mails a six-digit code to the address the visitor
typed and judges the code typed back. A right code gives a **proof**, an opaque text the Add-on hands to the
browser and shows Core again later, to learn that this address was confirmed for this purpose and this one
undertaking. It signs nobody in, is no second factor, confirms no account's address and is no consent. Core
never looks up whether the address has an account. Types: `@phis/contracts/email-proof`.

**Declared.** The manifest states `emailProofs` exactly with the capability: at most 16 entries of
`{ purpose, description, mailLine? }`. `description` is what the operator reads at `addon install`, `upgrade`
and `check`. `mailLine` is one sentence for the mail ("You need it to finish your order."): English, at most
300 characters, no line break and no `%`, and nothing a mail program reads as a link: no `://`, `www.`, `@`,
domain name, IPv4 address or `mailto:`, `tel:`, `sms:`, `data:` or `javascript:` scheme. The contract's reader
refuses it, so an Add-on's build check says what `addon install` and `upgrade` say. Core translates it under
`<addonId> email proof <purpose> line`; where the translation reads as a link, the mail takes the English line.

**The calls.** Every call names `{ purpose, subject, address }`; the Site and the Add-on are Core's.
`subject` is the one undertaking the address is confirmed for, 1 to 200 characters; make it something nobody
can guess (a random UUID the visitor's browser holds), else whoever knows the address can use up its tries or
replace its code.

**The address.** Core makes one canonical address of what was typed and uses it for everything: the limits, the
code, the proof and the recipient of the mail. It is trimmed, normalised (NFKC) and lower-cased, and its domain
is written in ASCII (`bücher.example` and `xn--bcher-kva.example` are one). Refused as no address: an
invisible, format, control or space character anywhere; a quoted local part, or one that is not dot-separated
atoms of at most 64 characters, holds `=?` or a compatibility form (fullwidth letters); a domain that is not at
least two host name labels, the last one no number. Keep the address as typed for your own records; the check
normalises it the same way. `+tag` variants count against one budget; variants a provider takes to one mailbox
and Core cannot know of (dots at some providers, other sub-address separators, catch-all domains) count apart.

| Call | Adds | Answers | Where |
| --- | --- | --- | --- |
| `send` | `locale` | `sent` (`expiresAt`, `resendAfterSeconds` 60), `wait` (`expiresAt`, `retryAfterSeconds`), `limited` (`retryAfterSeconds`), `invalid_address`, `failed` | while handling a route |
| `confirm` | `code` | `confirmed` (`proof`, `expiresAt`), `wrong`, `expired`, `too_many_tries`, `limited` | while handling a route |
| `check` | `proof` | `{ confirmedAt, expiresAt }` or `null` | route, job, command, event handler, verified hook |

A visitor reaches `send` and `confirm` through an `internal` route of the Add-on, which the Site relays.
What a visitor can cause is an answer. `PhisEmailProofError` (`isPhisEmailProofError`) is what only the
Add-on's author can cause: `invalid_input` (an undeclared purpose, an argument that is no string, an empty or
over-long subject, a `locale` that is no language tag) and `forbidden` (any call from an unverified hook;
`send` or `confirm` where no route is being handled). A malformed `code` is `wrong` and counts as a try; a
malformed `proof` is `null`. What is no address answers `invalid_address` (`send`), `expired` (`confirm`) or
`null` (`check`).

**Numbers**, fixed: a code lives 15 minutes and takes five tries, counted before the comparison; the next
mail of the same target after 60 seconds, and it replaces the code; a proof lives 60 minutes from the first
right code, the same code gives the same proof again, `check` does not use it up, and a new code leaves it
standing. A mail that did not go out leaves no code and no wait, and counts against neither the address nor the
Site's mails; it does count against the visitor, and the Site may have as many failed mails a day as its limit
allows mails.

**Limits**, per Site over the last 24 hours: 12 mails to one address (`+tag` variants count as one), 6 that
one visitor caused to one address, 20 an hour and 100 a day that one visitor caused, and 500 in all, which
the operator changes (`phis site set --email-proofs-per-day`, [docs/CLI.md](./docs/CLI.md)); besides, 10
`send` and 30 `confirm` per visitor and minute. A visitor is the address Core knows the route's request by
(IPv6 by its /64). It is the one `X-Forwarded-For` entry the Site sends, so the Site's web server has to write
that header and the Site's `TRUST_PROXY` has to count its proxies; where no address can be told, all such
visitors of a Site share every per-visitor limit, and the log says so once an hour
(`email_proof.visitor_unknown`). `limited` does not say
which limit; its time is rounded up to a full quarter of an hour, and the log names the limit
(`email_proof.limited`). At 80 % of the Site's limit its Admins get the notice `email-proofs-limit-near`,
resolved below 60 %.

**The mail** is Core's: the Site's name, the code (never in the subject), how long it lasts, not to pass it
on, what to do if one did not ask, and the purpose's `mailLine`. No link and no greeting by name.

Core keeps the code sealed and the address and subject as keyed digests in `phis.email_proofs` for 24 hours
([DB.md](./DB.md#phisemail_proofs)); the mail's outbox row holds the recipient's address as every mail's does.

### `notices:v1`

`raise({ topic, key?, params })`, `resolve({ topic, key?, params? })` and `listOpen()`
(`PhisNoticesCapabilityV1`, `@phis/contracts/notices`): telling the Add-on's own staff that something on the
Site needs a person -- one thread per topic and key (`PhisThreadKind.Notice`, [design/THREADS.md](./design/THREADS.md)
"Notices"). Works with and without an actor; an unverified hook is refused `raise` and `resolve`.

**Declared, not composed.** The manifest's `notices` declares each topic: `name`, `severity`
(`info` | `warning` | `error`), `audience`, `subject`, `lines`, `resolved` and `parameters` (`text` |
`path`), the words source texts in `sourceLocale`. The audience is on the Add-on's own ladder only -- `{ level }`
a level its `levels` offers, `{ duty }` one of its `duties`, or `"admins"` (the one audience of an
Add-on without a ladder) -- and the call names nobody. `validatePhisAddonManifestAccess` reads the topics
strictly at install and reconcile (`readPhisAddonNotices`: at most 32, every parameter a line names
declared, `%n` matching) and requires `notices:v1` in `requiredCoreCapabilities` and `sourceLocale` beside
them; the digest seals them, so the audience cannot widen under a running Site.

**The call.** `raise` takes the values the subject and lines name, `resolve` those the resolved lines
name; any other declared one may be given, an undeclared one is refused, each a string of at most 500
characters, a `path` a Site-relative path. A key matches `PHIS_NOTICE_KEY_PATTERN`; absent or null is no key.
`raise` opens the thread, counts a repeat of an open one (no message, no unread, no mail) or reopens a
resolved one; it answers the notice's state (`PhisNoticeState`: topic, key, severity, flags `Resolved`,
occurrences since it was (re)opened, first and last raise, last resolve). `resolve` writes the resolved
lines, flags it `Resolved` and archives the thread, and answers `null` where none is open for the topic
and key -- safe to repeat. `listOpen` answers this Add-on's open notices on the Site, so a job resolves only
what it raised. A raise beyond 50 unresolved notices of the Add-on or 20 keys of one topic throws and is
logged (`notice.refused`); raise once per run and cause, not once per record.

**What Core does.** Who is addressed is read whenever the thread is read: Staff whose standing on the
Add-on's ladder meets the audience, while the ladder counts on the Site, and the Site's Admins where nobody
does; the Admin may always open one. Core mails the audience (`staff_notice`) on opening and reopening a
Warning or an Error, a reopening at most once a day, and on resolving where the opening was mailed. The
Add-on never learns who was addressed, whether the fallback applied, or what staff replied -- the thread is
out of `threads:v1`'s reach. Core raises notices of its own under `@phis/server/core` the same way.

### Areas and levels

Who may do what in an Add-on is two questions, answered by Core before the Add-on's code runs (0.12):

1. **Which Area** -- a Core role's business. Every `site-user` route and every command names one Area of
   the registry (`PHI_CMS_AREAS`: `public`, `app`, `admin`, `builder`, `editor`, `accounting`, `intra`).
   Whoever's effective Core roles (their own and their Teams') the Area `admits` enters it; the Admin enters
   every Area. `accounting` admits the Accountant and the Admin; `intra` every Core role, Staff included.
2. **Which level or duty** -- the Add-on's ladder. A route or command in a staff Area states `requires`, a
   non-empty any-of list of `{ ladder, minLevel }` and `{ ladder, duty }` on the Add-on's own ladder (its
   id). Reading needs at least Member.

```ts
{ id: "orders", method: "GET", path: "orders", handler: "orders", auth: "site-user", siteScoped: true,
  area: "intra", requires: [{ ladder: "@acme/shop", minLevel: "member" }] }
{ id: "invoice", method: "POST", path: "orders/:id/invoice", handler: "invoice", auth: "site-user", siteScoped: true,
  area: "accounting", requires: [{ ladder: "@acme/shop", minLevel: "manager" }, { ladder: "@acme/shop", duty: 0 }] }
{ id: "mine", method: "GET", path: "my/orders", handler: "mine", auth: "site-user", siteScoped: true, area: "app" }
```

The dispatcher checks both and answers `403` before the handler exists; a command run with `--as` is
checked the same way and refused before its handler. A level never opens an Area and an Area never stands
in for a level. A route in `public` or `app` states no `requires` -- customers hold no level, and staff work
never sits behind a customer's door; the validator refuses one. `internal` and `operator` routes name
neither. The route policy `site-admin` is gone: a Manager-only route is `area: <staff Area>, requires:
[{ ladder, minLevel: "manager" }]`. A read route used from two staff Areas declares `intra`, whose admission
contains `accounting`'s.

**The ladder.** Levels are the group levels, Member 1 < Author 3 < Editor 7 < Manager 15, cumulative and
named at the Add-on boundary (`"member"`...`"manager"`). The manifest declares which of them the ladder offers
(owner, 2026-12-09): `levels`, `PhisLadderLevels` flags (Member 1, Author 2, Editor 4, Manager 8) with Member
among them -- exactly the levels the Add-on asks for, e.g. `levels: PhisLadderLevels.Member |
PhisLadderLevels.Manager`. Without `levels` the Add-on has **no ladder**: it states no `requires` and no
`duties` (the manifest is refused otherwise) and does not appear where levels are granted. A condition asking
for a level the ladder does not offer is refused; Core grants only offered levels, and a grant of a level the
ladder stopped offering counts as the highest offered one below it (AUTHORIZATION.md, "Offered levels").
The manifest also states `levelDescriptions` (a non-empty sentence per offered level, keyed by level name, exactly
the offered levels) and, with `levels`, the `sourceLocale` they are written in; `GET /api/site/grants` answers
them translated. Duties are at most five, fixed bits 0 to 4,
declared in the manifest with a label and description in the Add-on's `sourceLocale` (required with duties),
which the Site translates:

```ts
duties: [{ bit: 0, label: "Issue invoices", description: "Sells on invoice, writes off, credits." }],
```

A bit is a duty's identity and is frozen from its first grant; a duty that goes away leaves its bit unused.
The Admin holds every level and duty of every ladder, a Manager every duty of theirs, and a person's
standing is the maximum of their own grant and their Teams' (AUTHORIZATION.md, section 5).

**Below the route.** Queries, slots and `groupWriter` state only `requires` (queries also `alsoAllowedBy`,
inserts `ownerParameter` with `ownerDuty`), never an Area: they also run from jobs, events and verified
hooks, where nobody acts and the requirement is not asked (the Add-on's own authority).

**In the handler.** `@phis/server/levels:v1` answers the finer rules a descriptor cannot state -- a second
duty on top of a level, a summary that shows a Manager more:

```ts
type PhisLevelsCapabilityV1 = {
  level(ladder?): Promise<"member" | "author" | "editor" | "manager" | null>; // Admin -> "manager"
  hasDuty(duty: number, ladder?): Promise<boolean>;                           // Manager and Admin -> true
  duties(ladder?): Promise<number>;                                            // mask
};
```

The default ladder is the Add-on's own; another Add-on's ladder is refused with an error. Nobody acting
answers null, false and 0. There is no writer: granting goes through Core (`/api/site/grants`, `phis grant`).

**Validation.** Core runs `validatePhisAddonManifestAccess` from `@phis/contracts/levels` as part of the
manifest check. A manifest built before 0.12 (`roles`, `requiresRole`, `alsoAllowedByRole`, `ownerRole`, a
slot's `requiresRole`, `groupWriter.allowedBy`, `auth: "site-admin"`) is refused by name at install; an
installed one is left out of the serving process's state -- the Add-on is offline (`invalid_manifest`,
logged as `addon.build_manifest.invalid`) until `phis addon upgrade` installs a build of the current contract.

**Merchant actions.** A payment profile's merchant action policy names `requires` on the consumer's ladder
(empty: no member; the Site's Admin and the operator need none), beside its jobs and events (`PhisPaymentMerchantActionPolicy`).
The action `refund` covers `recordRefund` too, a refund paid outside the Provider (PAYMENTS.md section 5).

### Capabilities an Add-on supplies

Section 1 says a Capability is supplied by Core **or one Add-on**. A manifest states `capabilities`, the
registry records them under `provider_id`, and the capability snapshot reports per provider whether what
a Site's Modules require is offered. Nothing lets a second Add-on reach such a Capability; the design is
in [ADDONS_PLANNED.md](./design/ADDONS_PLANNED.md), section 1.

## 14. Capability requirements and diagnostics

A Module's single server binding declares the capabilities and compatible versions it requires.
Resolution occurs server-side against the effective Site snapshot. A browser claim never proves server
availability.

Observable states are:

- `available`
- `missing`
- `disabled`
- `incompatible`
- `misconfigured`
- `unavailable`

When a required provider or capability is unavailable:

- the Module does not blindly start the affected Controller Client
- the affected widget or route renders a localized scoped diagnostic
- a deduplicated structured log records Site, Module, provider, capability, expected version, observed
  state, release id, and correlation id
- unrelated Modules, routes, and content continue to work

`phis-cli` validates known Module/Add-on compatibility during build or deployment whenever it has both
manifests. Runtime resolution remains mandatory to detect operational drift.

## 15. Database and migration boundary

Browser and Module code never receive database credentials, raw SQL, DDL, or an unrestricted query API.

Neither does an Add-on. An Add-on describes the tables it needs and the queries it runs; Core derives
the statements. That is what lets an Add-on outlive a change of database system, and it is what turns
most of the rules below from something checked afterwards into something that cannot be expressed.

Core domain services use Core-owned normalized tables. A trusted Add-on may own relational tables when
its domain requires them, subject to these rules:

- an Add-on ships a versioned, checksummed schema descriptor, never SQL text
- only `phis-cli` derives and executes DDL, with deployment migration authority
- normal runtime credentials have no DDL authority
- descriptor versions and applied state are persisted
- activation occurs only after required migrations succeed
- disabling never drops tables or rows
- destructive uninstall is a separate explicit operator operation
- cross-Add-on table access is forbidden unless exposed by an approved Core service

Separate credentials carry migration authority. The role a running instance serves requests with holds
no DDL grant, and the role `phis-cli` migrates with is not the role that serves.

### Keeping the Core schema current

`scripts/sql/001_create_phis.pgsql` is idempotent. The operator setup page applies it on the first
bootstrap; afterwards a release that adds a Core table reaches a running installation through
`phis schema`:

```text
phis schema check           what this release declares that the database does not have
phis schema apply           applies the script, and re-grants the Core reference tables
phis schema drop [--force]  drops every Add-on schema and then `phis`; without --force it only lists them
```

`check` and `apply` run as the **serving role**, from `database.uri` and deliberately not from
`database.migrationUri`: Core's tables belong to the serving role, exactly as bootstrap leaves them, and a
table created by anyone else is one the application cannot later alter. `migrationUri` is DDL authority
for Add-on schemas, which are not Core's tables; `drop` needs it for that reason.

`apply` re-grants `REFERENCES` on the Core reference tables to the migration role every time, because a
table this release adds may be one an Add-on is allowed to point at, and that grant is per table.

### Table ownership

Add-on tables live in their own PostgreSQL schema. Ownership is recorded once and read in two halves:
the catalog row maps the Add-on to its schema, and PostgreSQL maps that schema to its tables. There is
no third register that could disagree with either, and `phis-cli` removes an Add-on's data by dropping
the schema its catalog row names. Core tables stay in `phis`, and no Add-on names a schema at all -- the
descriptor has nowhere to put one.

Core derives the schema name from the logical Add-on id, never from the physical package name:
`phis_addon_`, then the id without its `@`, with `/` and `-` both replaced by `_`. `@acme/github`
becomes `phis_addon_acme_github`. The two names normally hold the same string, so this looks like a distinction
without a difference until the day it is not: a replacement package under section 1 may be named
differently, and deriving the schema from the physical name would demand a rename with rows already in
it. An Add-on id is a valid npm package name in which neither `_` nor `.` occurs. Lowercase follows
from the first half rather than from a rule of ours: npm has refused uppercase in new package names
since 2014, and an Add-on package is always new, because it needs a manifest. The two characters we do exclude, we exclude for one reason -- both would have to be mapped to
`_`, and three characters collapsing into one would multiply the collisions the unique index has to
catch for nothing in return. Excluding `_` also buys something: every underscore in a schema name then
marks a boundary that was there before.

The derivation is lossy and therefore not injective: `@acme-a/b` and `@acme/a-b` reach the same name. It
is a suggestion computed once, not a rule applied repeatedly. `phis-cli` records the name it derived in
the Add-on's catalog row under a unique index, and the database is then what guarantees that two
installed Add-ons never share a schema -- a guarantee that survives someone working around the CLI,
which a check inside the CLI does not. Recording it also means a later change to the derivation leaves
existing installations on the name they already carry instead of orphaning their tables. A derived name
past the identifier length limit is refused rather than truncated, and an Add-on that owns no tables
records no schema at all.

Foreign keys cross that boundary in one direction only. An Add-on table may reference a Core table;
Core never references an Add-on table, because the kernel must not come to depend on something an
operator may uninstall.

An Add-on names a Core table symbolically -- the Site, the user -- from a list Core maintains, and never
writes `phis.sites(id)`. Core is then free to rename its own tables without breaking an installed
Add-on, and which Core tables an Add-on may point at becomes a decision instead of a consequence of what
happens to be reachable.

A referencing column chooses between `ON DELETE CASCADE` and `ON DELETE SET NULL`, and the descriptor
offers no third value. An Add-on must not be able to refuse a Core deletion: an operator who cannot
delete a user because an installed package forbids it is looking at a constraint error from code they
may not know they have. `CASCADE` also settles the common case without asking the Add-on anything -- a
user's rows in an Add-on table go when the user goes, whether or not the Add-on is currently enabled.

The Media library's delete guard is not an exception to that. It refuses a person's delete of an Asset
that an Add-on row names in a `core.mediaAsset` column (`409 media_asset_in_use`, a reference of scope
`addon`; see [Files a row carries](#files-a-row-carries)), but it is Core's own question, asked before
the delete and answered with the row it found -- the same answer a Page's reference gets. The foreign key
underneath still only cascades or clears, wherever an Asset goes some other way.

Site binding belongs to Core. A table states that it is Site-scoped; Core adds the column, the foreign
key to `phis.sites(id)`, and the cascade, and Core is what puts the Site filter into every query that
reads the table. The Add-on neither writes the column nor is able to forget it. User binding works the
same way. Deleting a Site stays complete, and data that outlives its Site is not a feature of Add-on
ownership.

Two further scopes work the same way and exist for a different reason: they carry authority rather than
a boundary.

A table states that it is **owner-scoped**; Core adds `owner_user_id`, its foreign key to the user, and
answers whether a row belongs to the acting user. The column is nullable and a deleted user leaves it
null rather than taking the rows along, so a row without an owner belongs to nobody and no membership
level reaches it through ownership.

**Beside it Core writes `created_by_user_id`, and never writes it again.** The owner is authority and
moves; the author is history and stays, which is what keeps a handed-over row attributable afterwards.
Media keeps the same pair for the same reason. They hold the same value until the first handover and
part company there.

`phis addon owner --addon … --site … [--from <user>] --to <user>` is that handover: every owned row of
one Site moves from one account to another in one transaction, because a half-finished one would leave
the successor holding part of a vendor's entries and nothing recording where the line was drawn. Left
out, `--from` names the rows nobody owns -- what a deleted account leaves behind, and the case a
successor is most often appointed for. Which tables are owned is read from the catalog rather than from
a manifest: what makes a table owned is that Core put the column on it, and the database holds that fact
already.

A table states that it is **group-scoped**; Core adds `group_id` and binds it, and the group membership
levels then apply to that table. Group scope requires Site scope, because a group has no meaning without
a Site, and Core binds the pair `(group_id, site_id)` against the unique key `site_groups` carries for
exactly this purpose. The group id alone would let a row name a group belonging to a different Site, and
neither the Add-on nor the database would see that it had. A `core.group` reference column is bound the
same way and is therefore also confined to a Site-scoped table, and so is a `core.mediaAsset` column
against `media_assets (id, site_id)`. Such a column keeps the delete rule it declares: `cascade`, or
`setNull` on a nullable column, which Core writes as `ON DELETE SET NULL (column)` (PostgreSQL 15 and
later) -- a plain `SET NULL` would clear the Site column along with it. `group_id` on a group-scoped
table is not nullable and always cascades.

The reason these two belong to Core and not to each Add-on is that the rule they encode -- a person may
edit and delete what they created, and a group's members reach the group's rows by their level -- is one
rule. Left to the packages it becomes one implementation per package, each with its own mistakes, and no
consistent answer to who could do what.

Making a Core table referenceable is also an operational act, not only a contract one: the role that
migrates an Add-on's schema needs `REFERENCES` on that table, and the Add-on's foreign key fails at
migration time without it.

Because Core writes the statements, these rules are mostly guaranteed rather than requested. The
verification that remains is addressed at Core's own generator: after applying a descriptor,
`phis-cli` reads `information_schema` and refuses the result when a table sits outside the Add-on's
schema, when a foreign key points at an Add-on from Core, when a delete rule is neither of the two
permitted, or when a Site-scoped table is unbound. That is the point where a generator bug is still
cheap.

### The schema descriptor

A descriptor states the shape an Add-on's schema should have, not the steps to reach it. It names
tables; a table names columns, a primary key, indexes, unique constraints, foreign keys, and
constraints. Column types are abstract, and Core maps them: identity, integer in three widths,
unbounded text, bounded string, boolean, instant, JSON document, UUID, binary. A column states
nullability and may state a default from a closed vocabulary -- a literal, or the current instant.

An index states what it is for rather than how it is built: `ordered` for equality, ranges and the
orderings a paged select runs under, `text` for substring search over one text column. Core maps `text`
to a trigram (`gin_trgm_ops`) index, which is what makes `contains` a lookup rather than a scan. A text
index cannot be unique and cannot span columns, because it indexes fragments rather than values. The
`pg_trgm` extension it needs is created by the Core schema script, so it is there before any Add-on asks
for it. Where a provider forbids the extension, migrating an Add-on with a text index fails;
`phis schema check` and `phis schema apply` report the missing extension beforehand.

Constraints are declared in structured form: a range on a number, an enumeration of permitted values,
non-emptiness on text, a comparison between two columns of the same row, and null cardinality across a
group of columns, for the polymorphic row where exactly one of several columns is set. Regular
expressions are not offered; their syntax differs between database systems, and taking them would buy
back the dependency the descriptor exists to remove.

Constraints belong in the first version of a descriptor and are the one part that does not wait. A
column can be added later and an index can be added later; a constraint added later meets the rows that
are already there.

**In a Site-scoped table, unique means unique within the Site.** Core prepends the Site column to every
uniqueness rule the table declares -- to `unique` on a column and to a unique index alike. The Add-on
cannot say this itself: it may not declare `site_id`, so it has nowhere to name the pair. Left as plain
uniqueness the rule would reach across every tenant on the instance, and the second Site to install the
Add-on would collide with the first over a value neither of them can see. Instance-wide uniqueness is
therefore not expressible on a Site-scoped table, which is the answer and not a gap: an Add-on holding
rows for several Sites has no business enforcing a rule across them, and one that genuinely needs a
globally unique value keeps an unscoped table for it. A non-unique index is only an access path and is
left exactly as it was written.

What a descriptor cannot say is the point of it. There are no triggers, functions, views, expression or
partial indexes, and no free-form check expression, because each of those is SQL and would put back
exactly what the descriptor takes away. An Add-on that needs one of them is either cut wrong or needs a
Core service.

### Files a row carries

A table may declare **assets**: named slots where a file belongs. The names are the Add-on's -- `logo`,
`package`, `screenshots` -- and each slot states its cardinality (`one` replaces, `many` accumulates), a
`maxBytes`, the exact media types it takes, and who may fetch it. That last one is per slot because the
answers really do differ within one package: the logo on a listing has to be readable by anyone who can
see the listing, and the release artifact behind it must not be. Assets require `siteScoped`.

**The file itself is a Media Asset.** Core already records where an object is, how big it turned out,
what type it is and which digest it carries -- once, for every upload it has ever handled. An Add-on's
asset table holds a link to one of those and nothing else:

```text
site_id · id · owner_id · slot · media_asset_id
```

Three of those five are Core's scope columns and `slot` is the only fact that belongs to the Add-on.
Copying the object's properties in would be a second record of one thing, and two records of one thing
eventually disagree. It also means **delivery comes for nothing**: the file is a Media Asset, so the
delivery Core already has serves it.

The files live in a Media Space of the Add-on's own -- a fourth Space kind, one per Add-on per Site, not
browsable. That is what makes the Space's quota **the Add-on's quota**: one account over one set of
bytes, rather than two that drift apart.

The link is bound to the Site and cascades **both ways**, which is worth reading twice:

- Removing the Add-on's parent row takes its link rows with it. The Media Assets survive, because a file
  is not the Add-on's to delete, and `--sweep` collects the ones nothing points at any more.
- Removing the file in the Media view takes the link. **The parent row survives and simply has nothing
  to deliver for that slot.** That is deliberate: it makes deleting a file a usable answer to somebody
  uploading rubbish, without destroying the record it was attached to. These link rows are not counted.
  What the delete guard does count, beside the CMS references, are two kinds of row outside the CMS. A
  **product's picture, icon or gallery picture**: an Asset that a product of the Site wears as `imageAssetId` or
  `iconAssetId` or shows in its `gallery` is refused with `media_asset_in_use` and a reference of scope `product`
  (the product's id in `fieldPath`), like a Page's. The foreign keys stay as the last safeguard (`SET NULL` for
  the picture and the icon, the gallery's row deleted). And an Asset that a row of an installed
  Add-on -- enabled or not -- names in a column of its own declared with `references: "core.mediaAsset"` is
  refused the same way, with a reference of scope `addon`, with `addon: { addonId, packageName, table, column, rowId }` (`rowId` the
  row's primary key as text, a composite key's values joined by `,`) and `<table>.<column>` in `fieldPath`.
  Only the columns the database already holds are read, so a pending schema upgrade does not break the
  delete. An Asset id kept anywhere else -- a JSON list, a text, a plain integer column -- is not counted.

Every row in that table is a finished file, so the rule for a single-valued slot is a plain unique index.
A transfer in flight is recorded in Core's upload session, never in this table.

A slot is one of two ways a row carries a picture; the other is a `core.mediaAsset` column naming an
Asset of the Media library, read through [`media:v1`](#mediav1). Which one a row wants, and how a gallery
of either kind is laid out, is decided in
[ADDON_HOWTO.md, *A picture for an Add-on row*](./ADDON_HOWTO.md#a-picture-for-an-add-on-row-slot-or-media-library-reference).

### Declared queries

An Add-on does not query its tables. It declares the queries it needs -- what to read, under which
filters, in which order, how many -- and Core derives each statement from the declaration. A handler
calls a query by name through `data:v1` and passes parameters.

The reason is the one that governs Site binding. Core builds the statement, so Core puts the Site filter
in: a query against a Site-scoped table is bounded by the Site in the handler context, not by a
predicate the Add-on remembered to write. An Add-on cannot express a query that reaches past its own
Site, and cannot express one that reaches past its own schema.

Two further properties follow. No statement is assembled from values at request time, so there is no
injection surface to reason about. And Core knows every query an Add-on will ever run before it is
installed, which makes an admission judgement possible where runtime SQL allows none: an unbounded scan,
a write without a filter, an ordering with no index behind it are visible in the manifest rather than
only while the Add-on is serving.

The declaration form carries what a real query needs and refuses what does not survive the boundary:

- a filter may be declared optional, as `whenPresent` over a nullable parameter, and the parameter being
  absent is what switches it off. It compiles to one statement, `($n::TYPE IS NULL OR col = $n)`, and
  not to one statement per combination.

  The null-tolerant predicate keeps the index because Core calls the database with statement text and
  values and never with a statement `name`: an unnamed statement is planned at bind time with the real
  values, the null test is folded away, and the comparison goes into the index condition as a
  hand-written filter would. Under a *prepared* statement the index condition disappears, which is why
  the unnamed form is load-bearing (`src/lib/addons/data-capability.ts`).
- ordering is declared, and paging is by key rather than by offset. Core issues the cursor and reads it
  back; an Add-on passes it on without being able to see what it is made of.

  There is no unpaged read to reach for: `select` answers with a page and a cursor, always. Core
  completes the declared ordering with the table's primary key so the order is total -- without that,
  two rows sharing a sort value may come back either way round and the page boundary falls between them
  differently on each call, which puts one row on two pages and another on none. Every ordering column
  must be `NOT NULL`, because where nulls sort is not something the descriptor can state and a keyset
  comparison against null ends the paging early and silently. The cursor carries a signature of the
  ordering it was made for; a query with a different one refuses it rather than paging on a foreign
  order.
- a select may declare `orderings` in place of `orderBy`: the orders a caller may choose between, each
  under a key of the Add-on's own and written as `orderBy` is, with `defaultOrdering` (`{ key, direction }`)
  naming the one a call that chooses none is read in. A call names its order beside the page,
  `select(name, args, { ordering: { key, direction }, cursor, limit })`: `asc` reads the ordering as
  declared, `desc` turns every entry of it around, the primary key Core completes it with included, so the
  rows come back in exactly the declared order reversed and the order stays total. A list a person sorts
  by its columns is then one query rather than one per column and direction, each repeating the filters
  and the limit.

  Nothing is chosen at request time beyond which statement runs: every declared order is compiled both
  ways round when the catalogue is, and an operator can read each of them from the manifest. Each order is
  held to `orderBy`'s rules -- at least one column, every column `NOT NULL` -- and validation refuses
  `orderBy` beside `orderings` (the default would be named twice), a `defaultOrdering` that names none of
  them, and either on anything but a select. A call naming a key the query does not declare, a direction
  other than `asc` or `desc`, or an order on a query that declares no `orderings` -- an aggregate among
  them, which its grouping orders -- is refused before a statement runs. The cursor is the chosen order's:
  read in one order, it is refused by a call naming another, as a cursor of another query is. Core asks
  for no index behind an order, as it asks for none behind `orderBy`; an order over many rows that no
  index serves sorts them for every page.
- text is searched with `contains`, which takes a column and a value and is the only search the
  vocabulary offers. It is an operator rather than a pattern: Core writes the statement and escapes the
  value, so a `%` in a search term is a character to look for rather than a wildcard that quietly
  matches everything.
- a query may state `requires`, a requirement on the Add-on's ladder (any one of `{ ladder, minLevel }`,
  `{ ladder, duty }`), and Core refuses to run it for an actor who does not meet it, the Admin holding every
  level and duty. It is what makes a table nobody owns writable: without an owner and without a group Core
  has no row to judge, so such an update or delete must state `requires`, and validation refuses it
  otherwise. Where a row does have an owner or a group, the requirement narrows rather than replaces.
- `alsoAllowedBy` is the other direction, and the one moderation needs. `requires` asks *on top of* the
  row ladder, which on an owned table means level and owner both -- something nobody moderating a
  stranger's row can ever be. This one widens: the row is judged first, and a caller the ladder turned down
  is let through on the requirement instead, while the owner keeps reaching their own row without holding
  anything. It is asked after the row, because a level standing in for an authority the row did not grant
  can only be weighed once the row has answered. The refusal stays the ladder's silent zero. Only on an
  update or a delete, only on a table that has authority to stand in for, and never together with
  `requires`. Where no person acts -- a job, an event handler, a verified hook -- neither is asked.
- `authority: "addon"` is the case between the caller's authority and a job's. A guest, or a customer
  holding no role, sets off a write only the Add-on may make in their name: a seat taken from a
  capacity, a code redeemed up to its limit, a download counted, a one-time code spent. Nobody owns the
  count and no role names it, so on the caller's authority the write is refused to exactly the people it
  is for. With the declaration the query runs with the Add-on's own system authority, as in a job,
  whoever calls the route. It is a bypass and is written down as one: the Add-on vouches for this query,
  and neither the ladder, nor the caller's standing in the group an insert names, nor a role is asked.
  It never stands beside `requires` or `alsoAllowedBy`, since a level narrows or widens the caller's
  authority and this query does not run on it. On a table nobody owns it meets the requirement to state
  `requires`. On an owned or grouped table it reaches any row of the Site, as a job does.

  What it does not lift is in the statement. The Site filter stays, so the Add-on's authority ends where
  the Site does. An update or a delete still changes one row, addressed by its key. An insert still has
  Core write the scope columns: the Site, the caller as owner -- null for a guest -- and the group from
  `groupParameter`, which the foreign key keeps on this Site but which the caller no longer has to stand
  in. `actor` still names the caller; the authority changes, the person acting does not. A request
  nobody authenticated, an unverified hook, still writes nothing. Everything else the request runs keeps
  the caller's authority, inside a `transaction` too, because the authority belongs to the query and not
  to the call. The route's rate limit and body limit apply as declared.

  A capacity wants a guarded update, `add: -quantity` beside `compare capacity >= quantity`: test and
  write are one statement, and two guests cannot both get the last seat. Nothing requires the guard, but
  an unguarded write under this authority is one any caller can repeat as often as the route allows.
  `phis addon install`, `phis addon upgrade` and `phis addon check` list every such query by name, kind
  and table (`addonAuthorityQueries` in `--json`), and a `delete` among them a second time under
  `warnings`.
- `ownerParameter` with `ownerDuty` (contracts 0.12; owner, 2026-12-07) lets an insert hand its row to the
  person staff act for: an accountant taking an order by telephone writes a row that is the customer's. Both
  or neither; only on an insert into an `ownerScoped` table; never with `authority: "addon"`; the parameter a
  declared `text` that is neither nullable nor a list, carrying the person's subject (`subjectForUser`), never
  a user id; `ownerDuty` a duty (`{ ladder, duty }`) the manifest declares. Core asks the duty as `requires` is
  asked, refuses a call without a person acting (a job, an event handler, a hook -- which hold no duty) and a subject
  that is no enabled member of the Site, and then writes that member as `owner_user_id`; `created_by_user_id`
  and `actor` stay the caller. The manifest check refuses every other form; install, upgrade and check list
  such queries (`ownerHandoverQueries` in `--json`).
- `in` comes in two forms. One takes values fixed in the descriptor -- a state, a kind, a handful of
  names the Add-on knows. The other names a `list` parameter and takes what the caller brings, which is
  what makes a second question about a page possible: read a listing, then ask something about exactly
  those keys. Core writes `= ANY($n::TYPE[])` rather than expanding the values into the text, so the
  statement has one shape however many arrive -- an expanded list would be a statement assembled at
  request time, with a plan and a cache entry per length. A list is capped at
  `PHIS_ADDON_QUERY_MAX_LIST` and refused above it rather than truncated: a shortened list answers
  about some of the rows and reports it as an answer about all of them.
- `aggregate` counts and summarises instead of returning rows: `count`, `sum`, `avg`, `min`, `max`.
  Without it an Add-on reads every row to count them -- the unbounded read paging exists to prevent --
  or keeps a running total in a column Core cannot hold true. It reaches no row a select could not have
  read: what a query may see is what the query says, and an aggregate over rows the caller may not read
  one by one is one the Add-on wrote that way. `sum` and `avg` want an integer column, and validation
  says so rather than letting the first call raise it. Without `groupBy` the answer is one row and there
  is no cursor. With it there is one row per group, paged like a select -- and the grouping columns *are*
  the ordering, total by construction because `GROUP BY` yields each combination once, which is also why
  they must be `NOT NULL`. A nullable column groups where the aggregate's own `where` leaves its nulls
  out -- `{ kind: "isNull", column, negated: true }`, alone or in an `all` -- since there is then no null
  group to page past: sales per listing, say, where a line keeps no listing once the listing is deleted.
  There is no ordering by an aggregated value: ranking by an average would page
  on a key that is neither unique nor known before the group is computed.
- an `update` or `delete` addresses exactly one row by its primary key, through `idParameter`; there is
  no bulk form. Every mutation answers with the row it wrote.
- an `update` may carry a `where`, joined to the key with `AND`: the same conditions a select takes,
  `flags`, `compare` and `whenPresent` included. It narrows the one row the key addresses and never
  reaches another; when it does not hold, nothing is written and the answer is `null`, the same as for
  an id that is not there. That is what makes a change of state happen once. Deciding in the handler and
  writing afterwards leaves a gap in which a second delivery of the same event decides the same and
  writes again; here the test and the write are one statement, and under READ COMMITTED a concurrent
  writer to the row is waited for and the condition tested again against what it left. A `delete` takes
  no `where`: validation refuses one rather than ignoring it, since it would delete the row whether or
  not the condition held.
- an `update` may add to a column rather than overwrite it, with `{ column, add }` in place of
  `{ column, value }`: `column = column + add`, negative to take away. Reading a count, doing the
  arithmetic in the handler and writing it back loses every change that reached the row in between;
  here the database adds to the row it is changing. Only on an integer column (`smallInteger`, `integer`,
  `bigInteger`), only in an `update`, and the amount is an integer literal or a non-nullable `integer` or
  `bigInteger` parameter -- a null amount would make the column null. A null column stays null. A `range`
  constraint on the column still holds and refuses a sum outside it with an error; where falling short is
  an expected outcome, a `where` says so and the answer is `null` instead. Together: stock is taken only
  while there is enough with `add: -quantity` beside `compare stock >= quantity`, and a flag bit is set
  once with `add: BIT` beside `flags none BIT`.
- several calls run as one unit of work inside `data:v1`'s `transaction(body)`. Without it, every write
  stands alone and no invariant spanning two tables can hold.
- there are no joins, not even between the Add-on's own tables. A join onto a Core table would fix
  Core's shape inside an Add-on and undo what the symbolic reference buys; what an Add-on may know about
  a user comes from a Core service.

#### Condition and value reference

A `where` -- on a select, an aggregate or an update -- is a tree built from a closed set of conditions
(`PhisAddonQueryCondition` in `@phis/contracts/addon`, `phis-contracts/src/queries.ts`). `src/lib/addons/query-descriptor.ts` validates
it when the manifest is admitted, and `src/lib/addons/query-sql.ts` turns it into the statement. Every
`column` must name a column of the query's table; the tree nests at most eight levels deep.

| Condition | Shape | Statement | Rules |
| --- | --- | --- | --- |
| `compare` | `{ kind, column, operator, value }` | `column <op> value` | `operator` is one of `=`, `<>`, `<`, `<=`, `>`, `>=`. |
| `isNull` | `{ kind, column, negated? }` | `column IS NULL`, or `IS NOT NULL` with `negated: true` | -- |
| `contains` | `{ kind, column, value }` | `column ILIKE '%' \|\| value \|\| '%'`, with `%`, `_` and `\` in the value escaped | Case-insensitive. The column must be `text` or `string`; the value a parameter or a literal, not `actor` or `now`. It wants a `text` index on the column: without one it reads the whole table, and `phis addon check` reports it. |
| `in` (fixed) | `{ kind, column, values }` | `column IN (...)`; an empty list is `FALSE` | The values are fixed in the descriptor. |
| `in` (list) | `{ kind, column, parameter }` | `column = ANY($n::TYPE[])` | The parameter must be declared with `list: true`. `values` and `parameter` are never both given. A call with more than `PHIS_ADDON_QUERY_MAX_LIST` (500) values is refused. |
| `flags` | `{ kind, column, mask, match }` | `all`: `(column & mask) = mask`; `none`: `(column & mask) = 0` | The column must be an integer column (`smallInteger`, `integer` or `bigInteger`). `match` is `"all"` or `"none"`. `mask` is a parameter or a literal; a literal mask must be a positive integer, because a mask of no bits matches every row under both. |
| `all` | `{ kind, conditions }` | the conditions joined with `AND`; empty is `TRUE` | -- |
| `any` | `{ kind, conditions }` | the conditions joined with `OR`; empty is `FALSE` | -- |
| `whenPresent` | `{ kind, parameter, condition }` | `($n::TYPE IS NULL OR condition)`; `$n::TYPE[]` for a `list: true` parameter | The parameter must be declared `nullable`; passing null switches the condition off. A list parameter is tested as the array it is, so `whenPresent` over an `in` (list) on the same parameter is an optional "only these". An empty list is not null: it keeps the condition on and matches nothing. |

A value (`PhisAddonQueryValue`) says where the thing a condition compares with, or an assignment writes,
comes from:

| Value | Shape | Meaning |
| --- | --- | --- |
| `parameter` | `{ kind: "parameter", name }` | A parameter the query declares, bound when the handler calls it. A `json` parameter is a document: it may be assigned to a `json` column, and validation refuses it as the value of any condition. |
| `literal` | `{ kind: "literal", value }` | A string, number or boolean fixed in the descriptor, bound like a parameter rather than written into the statement. |
| `actor` | `{ kind: "actor" }` | The acting user's id, substituted by Core so a query cannot be aimed at somebody else. Null when nobody is acting, which matches nothing. |
| `now` | `{ kind: "now" }` | The database's current instant (`NOW()`), not the process's. |

An assignment in an insert's `values` or an update's `set` takes one of two shapes
(`PhisAddonQueryAssignment`, `PhisAddonQueryIncrement`), never both at once, and names a column at most
once per query:

| Assignment | Shape | Statement | Rules |
| --- | --- | --- | --- |
| value | `{ column, value }` | `column = value` | A `json` column takes a `json` parameter and nothing else, and a `json` parameter goes nowhere else. |
| add | `{ column, add }` | `column = column + add` | Only in an `update`. The column must be `smallInteger`, `integer` or `bigInteger`; `add` an integer literal or a non-nullable, non-list `integer` or `bigInteger` parameter. A null column stays null; a `range` constraint still refuses a sum outside it. |

Core's scope columns and a slot's mirror column are never assigned.

Whose authority a query runs under is said on the query itself, by at most one of three fields
(`PhisAddonQueryDescriptor`):

| Field | On | Authority | Rules |
| --- | --- | --- | --- |
| `requires` | every kind | the caller's, narrowed: a level or duty on top of the ladder | A requirement on the Add-on's ladder. Required on an update or delete of a table with neither owner nor group, unless `authority` is `"addon"`. Refused loudly when the caller does not meet it. |
| `alsoAllowedBy` | `update`, `delete` | the caller's, widened: a level or duty where the ladder said no | Only on an owned or grouped table. Never with `requires`. The refusal stays the ladder's `null`. |
| `authority` | every kind | `"caller"`, the default, or `"addon"`: the Add-on's own system authority, as in a job | `"addon"` never stands beside `requires` or `alsoAllowedBy`, and asks neither the ladder nor the caller's group. Site filter, one row per key and Core's scope columns hold as for any query. Listed by `phis addon install`, `upgrade` and `check`; a `delete` also as a warning. |

A parameter is declared per query with a `name`, a `type` (`integer`, `bigInteger`, `text`, `boolean`,
`instant`, `uuid` or `json`), and optionally `nullable` and `list`. A `json` parameter cannot be a list.

Result types are to be generated from the declared queries at the Add-on's own build time by
`@phis/addon-sdk` (section 3, not built), because an Add-on is built separately and cannot read
`@phis/server`'s generated artifacts.

### Applying and removing a schema

`phis addon migrate` brings the Add-on's schema to the shape its descriptor declares. Against nothing it
creates the schema. Against a schema that exists -- installations hold rows nobody may discard -- it
executes the differences that lose nothing and refuses every other one with an instruction to purge and
recreate.

The comparison is with the database, not with the descriptor applied before: Core records only that
descriptor's checksum, and the catalog is the one record of what is actually there. What is added:

- a table, with everything the generator makes beside it (keys, indexes, an asset table);
- a column that may be null or has a default, outside the primary key and without `unique` -- a
  reference among them, with its foreign key;
- an index, and a foreign key or uniqueness key the generator now derives.

What is refused, each named in the error: a table, column, CHECK, uniqueness rule or foreign key that is
in the database and no longer declared; a column whose type or nullability differs; a new column that is
required without a default, unique, or part of the key; a new CHECK on a table that exists; a changed
primary key; a change to the scope columns (`siteScoped`, `groupScoped`, `ownerScoped`) or to the asset
slots of a table that exists. Defaults and the expressions of existing CHECK constraints are not
compared, because the catalog spells them its own way: a changed one stays as the database has it.

The statements an extension runs are the generator's own, so an extended schema is the schema a fresh
migration of the same descriptor builds; the result is read back like a fresh one and planned again, and
anything still missing fails the run. An extension may keep the descriptor's `version` or raise it; the
applied-version row is updated or a new one recorded, and a lower version is refused.

The recorded checksum covers the canonical serialization of the descriptor, not the text of anything.
Reformatting is therefore not drift; a changed shape is. A descriptor whose checksum changed while
nothing in the database had to is recorded and said so.

`phis-cli` creates the schema before applying anything into it, grants the serving role usage on the
schema and data access on its tables -- never DDL -- and arranges for objects created by later versions
to carry the same grants. A migration that succeeds while leaving the serving role unable to read the
result is a failure that would otherwise surface as a bug in the Add-on.

An applied-version row references the installed Add-on, so the Add-on is registered before its schema is
applied; `phis addon migrate` registers it when reconciliation has not yet run, rather than requiring
the operator to reconcile twice. `server_addons.migration_version` holds the highest applied version and
is written by the migration runner alone.

Removal has two steps and only the second is destructive. Disabling an Add-on and uninstalling its
package leave the schema, its rows, its role assignments, and its `storage:v1` objects untouched.
`phis addon purge` drops the schema; deletes the Add-on's Site assignments, role assignments,
applied-version rows, registry capabilities, and stored secrets; retires its groups (memberships stay);
deletes its catalog row; and then removes the `storage:v1` objects of every Site it was enabled on.

**The catalog row is also what the Add-on's Media Space hangs on**, and it cascades: the Space, its
Assets, their variants. Nothing in that chain can reach a store, and afterwards nothing can name the
objects either -- they sit under the Site's ordinary Media prefix, which the purge's `storage:v1` removal
does not touch, in a Space `phis addon storage --sweep` can no longer ask about. So the purge writes their
keys to `phis.media_discarded_objects` in the same
transaction, before the cascade runs, and reports how many. Removing them is then a drain like any
other.

One case stays open and is not solvable here: an Add-on that was itself the Storage Provider. Its
objects can only be reached through code that left with it, so the keys are recorded and the bytes are
the operator's to remove with a client of their own. `phis addon purge` reports the objects it had to
keep in that situation.

## 16. Secrets

Secrets are server-only and namespaced by logical Add-on and, where applicable, Site.

Examples include GitHub App id, private key, webhook secret, and OAuth client secret.

Secrets never appear in:

- Site packages
- an installed Add-on artifact or its desired-state entry
- generic Module Storage documents
- Site-visible capability responses
- browser state

The registry may store only an opaque secret reference or configuration-state marker. Secret creation
and rotation use `phis-cli` or an explicitly authorized server-side provider setup flow and do not
require a schema migration.

### Where a secret is kept

A reference names a secret; it does not state where the secret is kept. Resolution goes through a
registered resolver, so a deployment may hold secrets in the database, in an instance's runtime
configuration, or in an external manager without any caller changing. The reference is what travels
through the registry, the Storage Profile row, and the handler context.

The default store is the database, encrypted. A file-backed store cannot serve more than one instance
without copying every secret to every host and copying them again on every rotation; a database row is
written once and read by all of them. Ciphertext, initialization vector, and authentication tag are
stored in separate columns, as `user_auth_factors` already stores an enrolled factor, and every row
records the version of the key that produced it. That column is worth nothing until the first rotation
and impossible to add afterwards, because by then there is ciphertext whose key is no longer known.

The root key is the one secret that stays out of the database, held in each instance's runtime
configuration. It is the only material a new host needs before it can serve, and it changes far less
often than what it protects. It is `secrets.encryptionKey` with `secrets.encryptionKeyVersion` in the
runtime configuration, created with `phis secret init-key` (version 2 on a new installation).

Every value is sealed with its place as additional authenticated data -- a `server_secrets` row with its
full reference, a Site identity key with its key id -- so a ciphertext copied to another row, by anyone
with write access to the database, does not decrypt there. Version 1 is the format before release 0.14,
sealed without it: such a row is read without AAD while its key is held, and nothing is sealed under version
1 any more (a write answers "run `phis secret rotate-key`").

Rotation is three steps, because every instance has to hold the new configuration before anything is
sealed with it: `phis secret rotate-key` writes a new current key and keeps the replaced one in
`secrets.previousKeys`, which only read; after every instance was restarted with that file,
`phis secret reencrypt` moves every value below the current version to it in batches (`FOR UPDATE SKIP
LOCKED`, safe to run twice and beside the server); once `phis secret check` reports nothing below the
current version, `phis secret drop-previous-keys` forgets the old keys. The 0.14 rollout runs this once on
every installation, which converts every row to the bound format.

A secret row records the Add-on and, where applicable, the Site it belongs to, so removing either takes
its secrets with it and an uninstall leaves nothing readable behind. Resolution is server-only and
scoped: a handler resolves references in its own namespace and can neither enumerate nor reach another
Add-on's.

## 17. Load-balanced releases

A global Add-on row does not prove that every serving instance has the same code.

Every instance reports:

- instance id
- release/build id
- local Add-on manifest digest
- local Add-on package versions
- local capability digests
- readiness and last-seen timestamp

Instances write this to `phis.server_instances` at startup and on an interval. `phis instance list`
shows where they disagree and exits `1` while they do (`converged: false` with `--json`), so a rollout
script can wait on it; `phis instance drain` takes an instance out of rotation (its ready bit off, the
Drained bit on, until the process starts again), and `phis instance prune` removes instances that stopped
reporting. `GET /api/v1/ready` is what a load balancer probes: `200` or `503` with `{ ready, instanceId,
release }`, from the instance's own state -- secret store readable, Add-on desired state readable,
heartbeat getting through, not drained (seen within two seconds) -- with no token and no query that fans
out. A state it cannot read is `503`, never `500`.

Global activation completes only after the expected Add-on set is served by every ready instance:
`phis addon enable` and `phis addon upgrade` write the desired state and then wait until every ready
instance reports its digest (an instance picks it up at its next heartbeat), 120 seconds by default
(`--timeout <seconds>`, `--no-wait`), and exit `1` naming the instances that lag; the `phis addon
reconcile` that activates the change comes after. A drained or silent instance takes no traffic and is not
waited for.

**Expand only while a rollout runs.** Two releases serve at once until the last instance has restarted, so
a release only adds to the schema -- Core's and an Add-on's alike -- and removes or narrows nothing the one
before reads; that waits for a later release (DB.md). Rolling out across several hosts is phis-host's; for
one host, CLI.md shows the order ("Rolling out on one host").

Failure behavior:

- unknown or disabled Add-on/path: `404`
- enabled but absent or incompatible on the receiving instance: `503`
- temporarily unavailable external hook: `503` so retry-capable providers can redeliver

Capability responses include local release identity so rollout drift is attributable.

## 18. Threads and Resource Links

Threads and Resource Links are Core services rather than Support-owned Add-ons, and both are
implemented: they reach Add-ons as `threads:v1` and `resource-links:v1`, and a Site session reaches
threads under `/api/site/threads`. Threads are no longer Support's own -- Support is one kind of thread
among Direct, Group and CrossGroup, and membership is `site_groups` rather than a Support-owned table.
[design/THREADS.md](./design/THREADS.md) records the reasoning; [DB.md](./DB.md) holds the tables.

A thread carries its Site, its kind, its lifecycle, its participants, its messages, and per-reader read
state. Two message flags decide what leaves and what is seen: `Internal` is who may read it -- Staff
participants, and not the requester a Support note is written past -- and `Confidential` is where it may
go, which is nowhere outside Core, an Add-on included.

A Resource Link identifies a domain object without importing the Module that owns it:

```text
provider: @phis/github
type: 20 (the provider's own vocabulary)
externalId: owner/repository#123
```

Core stores the relation, indexes it per Site and provider, and authorizes it through the subject's
thread. What `20` means, and what a state of `3` means, belongs to the Add-on that wrote the row -- the
same arrangement a role name has. A link carrying `Synced` additionally grants that Add-on actorless
reach to the subject's thread, which is the one thing here that is not merely a reference.

## 19. Runtime coordination

Server persistence and Client runtime coordination are separate.

Authoritative changes flow through Core or Add-on APIs. Runtime signals may notify active controllers
and widgets about a new projection or synchronization state, but they are neither authorization
evidence nor persistence authority.

Support does not declare GitHub-specific receiver schemas. It may declare generic Resource Link or
external-resource receivers using Core-owned schemas, and GitHub may emit those generic projections.

Support can display a GitHub issue status without importing GitHub:

1. the GitHub Add-on synchronizes provider state
2. Core stores or projects the Resource Link
3. the Support Module renders the generic resource projection
4. an optional runtime signal refreshes the visible projection immediately

Arbitrary React injection into another Module's widget and direct cross-Module draft mutation are not
part of this contract.

## 20. Reference bindings

### Support

```text
Site package:        @phis/support
Site Module:         @phis/support/modules/support
Server binding:      Core
Required capability: @phis/server/support:v1
Required capability: @phis/server/threads:v1
Required capability: @phis/server/resource-links:v1
Server Add-on:       none
```

### GitHub

An illustrative binding; no GitHub package exists.

```text
Package:             @phis/github
Site Module:         @phis/github/modules/github
Server binding:      @phis/github
Add-on entrypoints:  @phis/github/addon/manifest, @phis/github/addon/runtime
Provided capability: @phis/github/issues:v1
Core requirement:    @phis/server/threads:v1
Core requirement:    @phis/server/resource-links:v1
```

## 21. Non-negotiable invariants

- Site/client extensions are Modules; server extensions are Add-ons.
- One package carries one product. Both halves ship under one name and one version, and the Add-on half
  lives under the `addon/` entrypoint prefix.
- Every Module binds to exactly one Add-on or to Core.
- Module activation never installs or auto-enables an Add-on.
- Only `phis-cli` controls installed server code, migrations, the install root, and global activation.
- A Site may enable or disable only an already installed Add-on for itself.
- The database records operational state but never selects an import target.
- Catch-all routes dispatch only to exact entries in the local desired state, backed by an artifact
  whose digest still matches.
- Add-on identity is scoped and collision-safe.
- Browser code never receives direct database, migration, DDL, or secret access.
- Core and Add-on capabilities use the same versioned discovery format.
- Deployment availability and Site enablement are separate.
- Load-balanced activation is release- and instance-aware: `addon enable|upgrade` wait for every ready
  instance (section 17).
- Missing server capabilities fail locally and observably without breaking unrelated Modules.
- Internal service implementations use the one manifest-declared service-provider registry; Add-ons and
  Modules must not create provider-specific import, loopback-route, or fallback paths.
- An Add-on owns tables only inside its own schema, and the catalog is what says which are its.
- Foreign keys point from an Add-on at Core and never the other way; an Add-on cannot refuse a Core
  deletion. The Media delete guard counting `core.mediaAsset` columns is Core's own check, which names
  the row it found; the foreign key under it only cascades or clears.
- A Media Asset id an Add-on keeps sits in a `core.mediaAsset` column, one per Asset. An id in JSON or
  text has no foreign key, is not counted by the delete guard, and is invisible to `media-release:v1`.
- A secret reference does not name a storage location, and the key that decrypts a secret never lives
  where the secret does.
- An Add-on ships no SQL and no DDL. It describes its tables and its queries; Core derives the
  statements.
- Core owns physical naming, Site binding, and the Site filter in every query against a Site-scoped
  table; an Add-on cannot write them and cannot omit them.
- A derived technical name is either digest-backed or recorded under a unique index. A lossy value is
  never computed and then treated as identity.
- Every query an Add-on will run is declared before it is installed, so no statement is assembled from
  request or database values.
- The Add-on SDK is a development dependency. An Add-on runs without it.
