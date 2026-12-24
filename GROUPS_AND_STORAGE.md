# Site Groups, Media Spaces, and Storage Provider Contract

This document defines the contract for Site-scoped groups, Media ownership,
folders, quotas, binary Storage Providers, and protected Asset delivery in `@phis/server`. The Asset
Collection, Picker, Inspector, and CMS reference projections in `@phis/ui` consume this
contract; they must not define another ownership, authorization, or Storage model.

Authentication and global user identity are governed by [AUTHENTICATION.md](./AUTHENTICATION.md).
Roles, group claims, and shared resource visibility are governed by
[AUTHORIZATION.md](./AUTHORIZATION.md). Server extension loading and Storage Provider factories are
governed by [SERVER_ADDONS.md](./SERVER_ADDONS.md). Stable CMS Asset references are governed by
[REFERENCES.md](./REFERENCES.md). Local and future external user/group Directory providers are governed
by [DIRECTORY_PROVIDERS.md](./design/DIRECTORY_PROVIDERS.md).

Folders are not groups, an Asset has no ambiguous `user_id` owner, there is no global `local | s3`
switch, no persisted public URL, and no delivery by Storage key.

## 1. Separation of concerns

The following concepts are independent:

- a Site role describes which Site capability a viewer may exercise;
- a Site group describes which audience or collaborative domain a viewer belongs to;
- a Media Space owns one isolated collection of folders and Assets;
- a Media Folder organizes Assets inside one Space and never represents membership;
- a Storage Profile binds an Asset to one physical Storage Provider and configuration;
- an Asset delivery policy determines who may read its binary representation.

Rights come from groups in exactly one way (0.12, owner decision 2026-12-08): a group of kind **Team**
carries what the Admin (Core roles, never Admin, Maintainer or Staff) and a ladder's Manager (levels up to Editor,
duties) granted it, for its members (AUTHORIZATION.md, section 5). A Company or a Project never carries a
right, and no group's membership is read as a role by itself: a grant states it, and the user-management
surface shows its origin ("Accountant through Team Accounting"). Group membership in a Team never grants
Admin or Maintainer. A Storage Provider must not decide application-level viewer authorization.

## 2. General Site groups

Core owns normalized Site group persistence and authorization projection:

```text
site_groups
├── id
├── site_id
├── provider_id
├── key
├── name
├── kind          Team 1, Company 2, Project 3 (fixed at creation)
├── flags
├── retired_at
├── created_at
└── updated_at

site_group_members
├── group_id
├── user_id
├── site_id
├── source_provider_id
├── source_connection_key
├── source_binding_or_assertion_key
├── membership_flags
├── valid_until
├── provider_revision
├── created_at
└── updated_at
```

`(site_id, provider_id, key)` is unique and stable. A group id is an internal relational identity;
serialized access policies use the provider-qualified stable key. A member must have a matching
`user_site_memberships` row. Cross-Site memberships are invalid.

Core membership flags have these cumulative meanings:

```text
Member   = may discover and read group resources
Author   = may create, and may update and delete what they created
Editor   = may update what anyone created
Manager  = may delete what anyone created, and administers membership
```

Assignment validation enforces `Manager => Editor => Author => Member`; a higher level cannot exist
without the lower effective levels, and the `site_group_members_flags_check` constraint refuses such a
row. The bits (Member `1`, Author `1|2`, Editor `1|2|4`, Manager `1|2|4|8`) are `PhiGroupMembershipFlags`
in `@phis/contracts/site-groups` and are not repeated elsewhere.

`Author` is a narrowing of `Editor`, not something beside it: "may edit only their own" is the same
right with a smaller reach, so it sits below on the same ladder. Two consequences follow from the
ordering rather than from a separate decision. An Editor inherits deleting their own work, so deletion
is not wholly a Manager matter -- what still needs a Manager is deleting *someone else's*. And
"their own" needs the resource to say who owns it, and ownership is not authorship: `media_assets` carries
`owner_user_id` beside `created_by_user_id`, and an Add-on table states `ownerScoped` so Core adds and
answers for the same column (see the database boundary in [SERVER_ADDONS.md](./SERVER_ADDONS.md)). A row whose owner is
null belongs to nobody, and no level reaches it through ownership.

The membership path is assertion- and provenance-aware from v1. Local Core membership and later LDAP,
SCIM, Entra, or other Directory assertions may contribute independently to one effective membership.
The effective flags are the union of active source rows; removing one source must not remove another
source's contribution. Exact provider bindings, synchronization, expiry, and account-linking behavior
follow `design/DIRECTORY_PROVIDERS.md`.

Provider-owned group kinds may add provider-local metadata, but they use the same Core membership and
authorization path. They must not create another effective group table or Client-only evaluator.

Changing effective group membership increments the affected user's Site
`authorization_revision`. Group claim caches are keyed by `(site_id, user_id,
authorization_revision)` and must not survive a revision change.

### Group kinds

Every group states what it is in `site_groups.kind` (`PhiSiteGroupKind` in `@phis/contracts/site-groups`):

- **Team** (1): an internal staff group; the only kind that carries rights. Created by a Maintainer or the
  Admin; Module seeds may declare one (Support queues are Teams).
- **Company** (2): a customer or vendor firm; its level reaches the firm's rows in an Add-on (a vendor's
  offers, a firm's licences), never a right. Created by a Maintainer, the Admin, or an Add-on (`groups:v1`
  `create` with `kind`).
- **Project** (3): a working group, the general group of 0.11. Created by a Maintainer, the Admin, or an
  Add-on.

The kind is stated at creation, required on every path (`POST /api/site/groups { key, name, kind }`, the v1
route, Module seeds, an Add-on's declared and runtime groups) and never changed; asking for an existing key
under another kind is refused. There is no CHECK on the value list: Core checks it at creation, and a value
this build does not know carries no rights. Groups that existed before 0.12 were classified by the hand
script (Support's seed group Team, the Marketplace's Company, Core's own groups Project).

The group level reaches an Add-on's rows of that group for every kind. Who administers which kind is
[section 6, "Who administers a group"](#who-administers-a-group): a Team carries rights, so its members are
the Admin's and its Manager's; a Company or Project carries none and is administered as every group was
before 0.12. Managers also invite people by address ([AUTHORIZATION.md](./AUTHORIZATION.md),
"Group invitations").

### Groups are flat, deliberately

Effective membership is flat: a group's effective members are rows, and the read path never walks a
graph. Directories resolve their own nesting before Core sees it: a Provider or the reconciliation service flattens it under explicit depth,
entry-count, cycle, and timeout limits, and Core stores the resulting effective assertions. Provenance
survives that flattening -- `source_binding_or_assertion_key` names the group a membership actually came
from, so "member through Dev-Team-Zurich" stays answerable while the stored row hangs on the outer group.

Staying flat now costs nothing later, because the shape that would be expensive to change is the
projection, not the storage. An effective membership is a flat set of stable, provider-qualified keys,
persisted access policies compare against that set, and the read path never resolves recursively. A
derived membership enters that set exactly like a direct one, so nesting can be introduced without
touching a single stored policy.

What is decided now is only the shape nesting must take when it arrives, because getting it wrong is
what would be expensive:

- it is a directed graph, never a tree. A Directory group can be a member of several groups at once, so
  a single `parent_id` on `site_groups` cannot express it and must not be added;
- the relation reads "B is a member of A", and its effect runs upward: B's users become effective
  members of A. A field named `parent` invites the opposite reading;
- an edge carries its own level and never forwards the child's, or a Manager of a small group would
  become a Manager of the group it is embedded in;
- an edge, like any source assertion, contributes at most Editor;
- the effective membership stays flat and materialized whoever resolves it, so the read path is
  unaffected either way.

That shape is now built for local nesting (below); Directory-provided edges are still out.

### Nested groups

Since 0.14.x (owner, 2026-12-13) a group may be a member of another: `site_group_edges` holds one row per
edge, `groupId` (A, the group that gains members) and `memberGroupId` (B). Every member of B holds the
edge's level in A -- Member, Author or Editor, never Manager, and never the member's own level in B. A
policy on A's key therefore reaches the members of every group nested into it, and a group made later needs
only its own edge, not a policy edit. Nothing is called a parent.

**Who writes which edge.**

```text
writer                         A (gains members)                         B (member group)
Maintainer | Admin             a Core group in service, no Team          any group in service, any provider and
(/api/site/groups/nesting)                                               kind (a Team too)
an Add-on (groups:v1 nest)     its own group in service: a runtime       its own group in service
                               group, or a declared group stating
                               `nest`, at most at `nest.maxLevel`
```

A Team is never A: a Team's rights reach its direct members only, and its ladder grants count only rows of
its own provider. Nobody writes an edge into an Add-on's group but that Add-on, and a group's Manager writes
none -- they would reach people outside the group. An edge is kept by the provider that wrote it; an
Add-on's edges are listed in administration and not editable there.

**Limits**, checked at the write under an exclusive advisory lock per Site (409s on the route): no cycle
(`nesting_cycle`), at most three edges on any chain through the new edge (`nesting_too_deep`), a group a member
of at most eight groups and a group with at most 10 000 member groups (`nesting_fan_out`). A retired group, a
Team as A, or an A that is not Core's answer `nesting_refused`.

**Materialized.** What an edge implies is written into `site_group_members` as rows of their own:
`source_connection_key` `'nested'` (reserved for Core), binding `group:<B>`, `membership_flags` the edge's level,
`valid_until` the latest of the rows it came from (NULL when any is NULL, so expiry needs no recompute), and
`source_provider_id` the provider of the row it came from -- B's own provider for a direct row, and further up
a chain the provider the membership started at. So an Add-on that goes away drops every row its groups
relayed, however far up a Core group sits, through the provider filter every claim read already applies.
Core rewrites a person's derived rows on the write path (`recomputePhiNestedMemberships`): when one of their
memberships is set or removed, when an edge is written, rewritten or removed (everybody B reaches), and when a
group is retired or put back (everybody it reaches). It walks upward from the person's valid direct rows,
only through groups in service, so a retired group relays nothing and takes nothing relayed; its edges stay
and come back with it. Whoever's rows changed has their `authorization_revision` moved. Every membership and
retirement write takes the nesting lock shared, so a recompute sees one graph; the people's Site
memberships are locked in id order, so two writes for one person serialize. Removing somebody's direct row in
A leaves the rows they hold in A through B.

**Reach, not acquaintance.** An edge grants reach -- claims, an Add-on's rows at the edge's level, the group's
Space, threads the group takes part in. It never makes anybody a colleague. The "who may see whom" readers
count direct rows only, on both sides: the roster a member reads (`GET /api/site/groups?groupId=` lists the
direct members, and only to somebody who is in the group directly), `?scope=mine` (the groups one is in
directly), `groups:v1` `members` and `user`, the candidates' `member` marker, and the
staff selection and author disclosure in threads. Administration -- Maintainer, Admin, the group's Manager,
and whoever its members are delegated to -- reads every row, a derived one with `via: { groupId, name }`, the
immediate member group; the nesting route explains a longer path. A group's `memberCount` counts people.

### Groups an Add-on brings

A Module does not create groups. An Add-on that needs groups for its own domain declares them in its
manifest: `groups` for the groups every Site running it has, `groupWriter` for groups created at runtime
(see [SERVER_ADDONS.md](./SERVER_ADDONS.md)). Either way the result is an ordinary Core group under the
Add-on's provider id, not a second kind of group, and it outlives the Add-on like any other group data.

A Module declares which Space kinds it needs. It does not switch availability on and it does not become a
layer in quota resolution; both are covered in section 7.

Core owns persistence, the provider-neutral `@phis/server/groups:v1` capability (`/api/v1/groups`), the
local provider, and enforcement, because Pages, Navigation, Assets, and independent Modules may depend on
group visibility. Deactivating the Groups Module does not disable Core group enforcement or erase data.

### Who sees a group's members

Membership is what grants it: someone in a group sees who else is in it. Work is assigned to a person
as readily as to a team, so a list only Managers could read would put every future "assign this to
someone" behind an authority nobody needs for it.

What a member sees of the others is narrower than what administration sees. A colleague is recognized
by name, so name and level are shown and the address is not -- an assignment needs the address on the
server, not in the hands of whoever picks. The company sits in between: unremarkable in one team,
telling in a group where people from several companies work together. That is a judgement only the
group's Manager can make -- for a Project. A Team and a Company always show it: `site_groups.flags` carries
`ShowMemberCompany`, set when any group is made and fixed on for the kinds 1 and 2 (a `PATCH` turning it off
answers 409 `group_flag_fixed`, and `setSiteGroupFlags` keeps the bit), so only a Project's Manager can switch
it off. When it is off the field is absent from the answer rather than hidden in the interface.

Direct adding finds people through `GET /api/site/groups/candidates?groupId=`, not through the Site's user
list, which stays Maintainer-only. It is matched on name or address, capped, and answering with the name and
company rather than the address that may have been searched by. Whom it answers is the group's kind's question
(`siteGroupCandidateScope`), so the group is named:

- **Team**: its Manager finds Staff accounts only (enabled, holding a Core role, their own or a Team's) --
  the only people they may admit -- never themselves; the Admin finds every member; a Maintainer, who
  administers no Team's members, is refused.
- **Company and Project**: Maintainer and Admin find every member. The group's Manager and a delegate add
  nobody directly, so they are answered `403 invite_only`; they invite by address
  ([AUTHORIZATION.md](./AUTHORIZATION.md), "Group invitations").

Without a group only Maintainer and Admin search, every member.

`ShowMemberCompany` is a display bit and never a right. Authority lives in the membership level; a right
stored here would mean two places decide the same question, and the second one would be the one nobody
remembers to check.

Two further flags say what a group does with conversations rather than what it discloses.
`Threads` lets its members hold a group thread, and `CrossGroupThreads` lets it address, and be
addressed by, another group. They are not the switch that decides whether such conversations exist on
the Site at all -- that is the union of what the Site's active Modules declare, materialized into
`site_thread_config` (see [design/THREADS.md](./design/THREADS.md)). A Site can therefore run the groups
Module and still have most of its groups be what they always were. `CrossGroupThreads` brings `Threads`
with it and clearing `Threads` takes `CrossGroupThreads` away, because a group that may address others
and may not hold a conversation is a state with no meaning; the rule lives in Core's `PATCH
/api/site/groups`, so a second administration surface cannot come to a different conclusion about it.

These are still not rights in the sense the membership level is: a flag says the group may, and who in
it may is the level. What makes them the group's own is the same judgement `ShowMemberCompany` is --
the Manager knows whether their group is a place where people talk.

The Groups Module's Admin `/groups` Page is where a Site administers them: the groups with their member
count and Space usage, the members of whichever group is selected, the form that creates one, and the
level of a membership edited in the cell it is read in. A membership a provider contributes is listed but
not editable -- it is read here and changed at its source. Entry is Maintainer, widened to Admin by the
Core override, because creating a group is Site administration. A group's own Manager administers their
group on the Module's App `/groups` Page.

A browser session reaches all of it through `/api/site/groups` -- one address for the resource, with
`?scope=site` for every group and the bare route for the ones the actor is in. Those are the same
question asked with a different scope rather than two things, and splitting them once meant the same
membership write lived in two files. `groups:v1` under `/api/v1` stays separate: that is the
provider-neutral capability a Module speaks to, not a session surface. Both end in the same typed
control-plane functions.

Both lists are paged in SQL when they name a page (`page`, `pageSize`, capped like every list route)
and then carry the whole count as `total`; the group list and the member list of `?groupId=` alike. The
member scope is narrowed to the actor's claims in the query rather than read whole and sorted out
afterwards, and the Spaces of a page are read at once. A Form that offers groups to choose from names no
page and gets every group in service, because a choice that silently left some out would be wrong.

The Groups Module is `@phis/ui/modules/groups` in the shared package, eligible in `admin` and `app`. It
declares that a Site's groups need Group Spaces, carries the Admin and App Pages, and binds only to Core.
Whether it moves to a separate package is an open question in the phis-ui `TODOS.md`.

A later external Directory Add-on synchronizes provider assertions through the approved Core service.
When that provider is disabled, missing, incompatible, misconfigured, or stale beyond its configured
bound, its effective assertions are omitted and protected resources fail closed while local and other
healthy source assertions remain effective.

Support keeps a profile of its own because routing, queues, and ticket assignment are not generic
membership properties. Its membership is not: a `support_queues` row names exactly one Site group, and
who its people are is `site_group_members` like everybody else's. The Support-domain membership table is
gone, and with it the second group system threads used to resolve against.

## 3. Media Spaces

Every Media Asset belongs to exactly one Media Space:

```text
Site Space    (1) = Site presentation, CMS content, theme, and published download Assets
User Space    (2) = one user's private application data inside one Site
Group Space   (3) = one Site group's shared application data
Add-on Space  (4) = what one Server Add-on keeps on one Site
```

The normalized owner is:

```text
media_spaces
├── id
├── site_id
├── kind                 SMALLINT: Site, User, Group, or Add-on
├── user_id              nullable
├── group_id             nullable
├── addon_id             nullable
├── default_storage_profile_id
├── quota_bytes          nullable override
├── used_bytes
├── reserved_bytes
├── flags
├── created_at
└── updated_at
```

The Space kind determines the only valid owner columns:

- Site Space has no owner column and is unique per Site;
- User Space has exactly one `user_id` and is unique per `(site_id, user_id)`;
- Group Space has exactly one `group_id` and is unique per `(site_id, group_id)`;
- Add-on Space has exactly one `addon_id` and is unique per `(site_id, addon_id)`.

The Site Space is not represented by a duplicate persisted `site` group. Its management authority is
derived from the Core role matrix. User and Group Spaces may be created lazily on first authorized use.
An Add-on Space is created on the Add-on's first use of the `assets` capability, on the Site's default
Storage Profile. It is not browsable and appears in no Space listing; its contents are the Add-on's, its
capacity is the Site's (section 7).

A Group Space is materialized by the first authorized *write*, which is an Author operation.
Discovery is a Member right and must not create the row: a group appears in the selectable Space list
from its membership alone, and reading it before anything has been written returns an empty Space. So
a group nobody has stored anything in leaves no trace, while everyone entitled to see it does.

No surface deletes a group; retiring one is what ends its service, and the section below is the form.
The foreign key from `media_spaces` to `site_groups` does not cascade, so a stray delete against the
database fails rather than taking a Space, its folders, and every Asset in it along. The constraint is
`DEFERRABLE INITIALLY DEFERRED` rather than `RESTRICT`: it is checked at commit, so deleting a whole Site
still cascades through in one transaction while deleting a lone group with a Space fails.

### Retiring a group

Nothing deletes a group; whether a Directory reconciliation may ever remove one is a Directory question.

- **A retired group keeps its `(site_id, provider_id, key)`.** Access policies are serialized against
  that provider-qualified key. Releasing it would let a new group of the same name inherit every policy
  the old one had, silently and with nothing to notice -- an authorization defect rather than an
  inconvenience. The key stays taken.
- **That costs Directory groups nothing.** Their key is the source's immutable identifier, an AD
  `objectGUID` or `SID`, never a display name. The same group returning carries the same key and finds
  its own retired row, which is what makes reactivation possible at all; a genuinely new group with the
  same display name carries a different key and collides with nothing. Only locally chosen keys can
  collide, and there the answer is to surface the retired group and offer to reactivate it, or to pick
  another key.
- **`site_groups.retired_at` records when.** `updated_at` cannot answer "retired since when", because
  every later edit overwrites it. Reading the state from one timestamp keeps it to a single source;
  `flags` is deliberately left out of it.
- **A retired group grants nothing.** The filter sits in `readEffectiveGroupFlagsWithDb`, the one claim
  projection every authorization decision reads, so the rule holds everywhere at once rather than at
  each caller that remembered it. Its memberships stop contributing, it takes no new members, it leaves
  group and Space selection, and every affected member's `authorization_revision` moves inside the same
  transaction that writes the state -- in one statement, because the group's claim identity comes from
  that row alone and so every member of it is affected without exception.
- **Selection asks for the groups in service.** `GET /api/site/groups` answers with those by default and
  includes retired ones only for `?scope=site&includeRetired=1`. Administration is the one surface that
  asks: the key stays taken, so the place that reports a name collision has to be able to show what is
  holding the name.
- **A Manager retires, Maintainer and Admin reactivate.** A Manager runs the team and may end it, from
  the App page they run it on. The way back cannot be theirs: retiring removes the very level that would
  authorize it, so requiring Maintainer or Admin there keeps the way back open instead of making it
  depend on a right the operation itself took away. Reactivation is therefore only offered where retired
  groups are listed at all, which is administration.
- **Its Media Space is not retired with it.** A Space belongs to a group that is retired; it is not
  itself in a state. It stays where it is and comes back with the group.

A Directory going away is a separate case and needs none of this: an unreachable source's assertions
become ineffective while local and other healthy sources remain, and recovery reuses the existing
binding. The group row, its key, and its Space are untouched throughout.

An Asset records immutable `created_by_user_id` attribution separately from custody. An uploader is not
the Asset's custodian; the owning Space is. The two are not the same question -- see section 6. Moving
an Asset between Spaces is not implemented; the planned transfer of custody is in
[GROUPS_AND_STORAGE_PLANNED.md](./design/GROUPS_AND_STORAGE_PLANNED.md).

## 4. Folders

`media_folders` organizes Assets. Each Folder belongs to exactly one Space and may have one parent Folder
in the same Space. `(space_id, parent_id, lower(name))` is unique.

Folder identity is metadata only. Storage keys must not be derived from the mutable Folder path, and
renaming or moving a Folder must not move binary objects. A Folder cannot be moved between Spaces.

Collection and Inspector APIs use `folderId` and `folderPath`. The server returns only Spaces and Folders
visible to the current viewer.

### Addressing a Space

The destination Space travels in the `spaceId` query parameter on every Media route, reads and writes
alike, so there is one parsing rule rather than a query variant and a body variant that can disagree.

```text
<number>      an existing Space, by id
user          the actor's own User Space
group:<id>    a group's Space, whether or not it has a row yet
user:<id>     one user's Space, named by administration on their behalf
```

A number can only ever address a Space that already exists. The three semantic forms exist for the cases
where the row legitimately may not: an actor's first use of their own Space, a group nobody has stored
anything in, and an administrator assigning capacity before anyone has uploaded. A malformed value is
rejected rather than read loosely.

A Space with no row is still listed -- with `id: null` and its `address` -- because discovery is a Member
right that must not create it. The Core Admin override reaches every Space, so an interface that lists
one for a Maintainer or Admin can also open it.

## 5. Asset persistence

`media_assets` retains its stable positive id and media metadata but uses these authoritative
relationships:

```text
site_id
space_id
folder_id nullable
created_by_user_id nullable
updated_by_user_id nullable
owner_user_id nullable
storage_profile_id
storage_key
original_name
content_type
variant_version nullable
bytes
checksum_algorithm and checksum_value, both null or both set
width, height, blur_data_url, meta (including focal metadata), title, and alt_text
lifecycle_status
delivery_policy
delivery_revision
presentation_flags
timestamps
```

An Asset has no `user_id` or `group_id` owner column, no provider string, no bucket fields, and no
stored public URL. A delivery URL is transient and is never persisted as Asset identity. Asset id plus
Storage Profile plus Storage key is canonical, and `(storage_profile_id, storage_key)` is unique.

Image variants (`image_asset_variants`) and font subsets (`font_asset_subsets`) keep `(asset_id,
variant_key)` or `(asset_id, subset_key)` identity and record their concrete Storage Profile, Storage
key, and checksum pair. They do not resolve through the currently configured default Provider. Changing a
Space's default profile affects only future objects.

Lifecycle, delivery, and presentation are separate closed contracts:

- lifecycle includes pending, ready, archived, quarantined, and failed states;
- delivery includes public, authenticated, user, group, and internal access;
- presentation flags include non-security properties such as featured or mask behavior.

The numeric values are `PhiMediaLifecycleStatus` and `PhiMediaDeliveryPolicy` in `@phis/contracts/media`.
Presentation flags never carry authorization.

## 6. Authorization matrix

Site Space management uses one centrally declared Core Media policy:

```text
create, use, update, and unreferenced delete
= Builder | Author | Publisher | Maintainer, plus the Core Admin override
```

Supporter and Accountant do not receive Site Media management authority. Public or authenticated
delivery never grants mutation authority.

User Space operations require the authenticated user to own that Space. Group Space reads require
Member and writes require Author; creating, renaming, moving, and deleting a Folder are such writes and
need no Media role in one's own User Space or a group's. In a group's Space, renaming, moving, or deleting a
Folder somebody else created (or one that names no creator) requires Editor; a delete counts every Folder of
the branch, and Maintainer and Admin pass. Setting and clearing a Folder's lock takes Media
authority. Every protected read and mutation is enforced server-side from the
trusted Site session and current authorization revision. Client visibility is presentation only.

Two gates, not one. The Space answers whether an actor may put something here at all; the Asset answers
whether they may act on *that*. Creating passes the Space gate alone. Reading, updating, and deleting one
existing Asset are decided against its `owner_user_id`: an Author reaches what is theirs, an Editor reaches
what anyone wrote, and removing someone else's stays a Manager act. A User Space needs no owner column for
this -- it belongs to one person by construction and the Space is the answer.

### Owner is not author

`media_assets` carries both, and they mean different things. `created_by_user_id` is history: who brought
the Asset in, unchanging, and the reason a handed-over Asset stays attributable. `owner_user_id` is
authority: who may act on it now. Both start equal and diverge at the first handover.

They have to be separate, or the ladder would be unsafe in the ordinary case. A receipt uploaded against
an invoice would remain its uploader's to delete for as long as the row existed, however far the booking
had progressed. With the handover, the accounting group takes ownership on acceptance, and the uploader --
an Author -- reaches only what is still theirs.

Handing over is its own operation, `PUT /api/site/media/:id/owner`, and its own authority: the owner gives
away what is theirs, an Editor reaches into someone else's ownership, whether that means taking it,
passing it on, or releasing it to nobody. The recipient must already be in the group, because ownership
carries rights and handing it outside would grant across the group boundary rather than inside it.

### The group is the owner when nobody is

There is no group owner column, because the Space already is one: an Asset in a Group Space is the
group's, and `owner_user_id` only says whether some member holds it personally on top of that. A null
owner therefore reads as "the group's, nobody's in particular" -- which is the ordinary destination for
a receipt handed to a case, not merely the residue of a deleted account.

A second column would have been worse than redundant. It could disagree with the Space, and it would
make the owner polymorphic -- person or group -- for every check from then on.

What follows from that shape:

- an Author reaches nothing that is unowned; that is what "given to the group" means for the person who
  gave it;
- an Editor updates it and a Manager deletes it, by level rather than by ownership;
- an Editor may set themselves as owner, and that is a *signal* -- "I am working on this" -- not a
  permission they needed. They could already edit it. Nothing breaks if they never bother.

Maintainer and Admin pass all of this, as they do everywhere here. Site Media authority passes none of
it: by id too, a Group Space answers to its members and to Maintainer or Admin, as its listing does, and
a member holding a Media role updates and deletes by their level in the group like any other. A User Space and an Add-on Space answer only to their owner and to Maintainer or
Admin.

Folders remain Space-scoped: they organize a Space rather than belonging to anyone inside it.

### Who administers a group

Creating a group is Site administration, not a group operation: a group is an authorization unit that
Pages, Navigation, and Assets refer to, and group membership must never confer the authority to create
more of them. Administering the members of an existing group is the group's own business and does not
belong to Site administration either, or every membership change would queue behind an Admin.

The kind decides. A Team carries rights (Core roles, ladder levels and duties for its members), so who
is in it is the Admin's and the Team Manager's, and a Maintainer -- who looks after the Site, not its
staff's standing -- creates, renames and retires a Team and nothing else. A Company or a Project carries
none and keeps the rules every group had before 0.12.

```text
                                          Team                          Company / Project
create                                    Maintainer | Admin            Maintainer | Admin; an Add-on
                                                                        (groups:v1); a Project also the
                                                                        Manager of a Team or Project, who
                                                                        becomes its Manager
rename (PATCH { name }, Core's own)       Maintainer | Admin            that group's Manager, Maintainer | Admin
retire                                    Maintainer | Admin            that group's Manager, Maintainer | Admin
reactivate                                Admin; Maintainer only while  Maintainer | Admin
                                          it carries no grants
display and conversation flags            Admin, the Team's Manager     that group's Manager, Maintainer | Admin
grant or revoke the Manager level         Admin                         Maintainer | Admin
set Member, Author and Editor levels      Admin, the Team's Manager     that group's Manager, Maintainer | Admin
add somebody new directly                 Admin (anybody); the Team's   Maintainer | Admin
                                          Manager (Staff accounts only,
                                          Maintainers included)
add or change oneself                     nobody                        as above
leave (remove oneself)                    every member, Manager too     every member below Manager
invite by e-mail address                  Admin, the Team's Manager     that group's Manager, Maintainer | Admin,
                                                                        a delegate
give a Team Core roles                    Admin                         --
give a Team a ladder's level or duties    Admin, or that ladder's       --
                                          Manager (up to Editor)
set the Site's Group Space quota ceiling  = Maintainer | Admin
set that group's Space quota, up to the Site ceiling
                                          = that group's Manager, or Maintainer | Admin
point that group's Space at another Storage Profile
                                          = Maintainer | Admin
write in the group's Media Space          = Author
read and discover the group's Media Space = Member
```

`GET /api/site/groups?groupId=` reports what the actor may do as `can` (`siteGroupAbilities`), and the
routes enforce the same functions (`decideSiteGroupMembershipWrite`, `decideSiteGroupCreation`), on
`/api/site/groups` and `/api/v1/groups/{id}/members/{userId}` alike.

A Manager's write authority ends below their own level: a membership row carrying the Manager bit is
untouchable for them, since the levels are cumulative and both demoting and removing such a row would
be a demotion. A group therefore cannot lose its last Manager from the inside, and only Maintainer or
Admin (for a Team: the Admin) can leave one without. A Team's Manager may still leave it.

Reactivating a Team that carries Core roles or ladder grants gives those rights back to every member at
once, so it is the Admin's alone (`403 reactivate_admin_only` to a Maintainer); a Team that carries nothing
a Maintainer may put back as any other group.

Every member needs a matching `user_site_memberships` row. A Company's or Project's Manager (and a delegate)
changes and removes members but adds nobody: `PUT` for somebody not directly in the group answers
`403 invite_only`, whatever the id is, and they invite instead. A
Team's Manager admits Staff accounts only; somebody who is not Staff yet reaches a Team by invitation, whose
acceptance becomes a request the Site's Maintainer or Admin decides ([AUTHORIZATION.md](./AUTHORIZATION.md),
"Group invitations").

**Who writes an Add-on group's members.** The Site's group administration writes the members of a group
when the group is Core's own, when it is a group an Add-on's manifest declares (`groups` -- the Site's to fill,
as it always said), or when it is one of the groups an Add-on makes at runtime and the manifest says
`groupWriter.members: "site"` -- and for an Add-on's group only while the Add-on is available on the Site
(owner, 2026-12-13). There, besides Maintainer, Admin and the group's Manager, whoever meets the manifest's
`groupWriter.requires` (a Shop Manager for the Shop's groups) administers the members: a direct member's level
at any value, removal, and invitations; members only -- the name, the flags and retirement are not delegated,
and they add nobody directly. A delegated write carries the group's own provider and connection
`'local'`, the very row `addMember` wrote, so nothing written before needs moving. With `members: "site"` the
Add-on's `addMember` and `removeMember` refuse: one membership has one writer. Every other group of an Add-on
is read here, `can.members` is false and a write answers `409 membership_refused` naming its provider.

An Add-on's own Company group (a vendor firm the Marketplace made) is administered through `groups:v1`
under the manifest's `groupWriter.requires`, and additionally by that group's Manager: a vendor's contact
adds and removes colleagues (`addMember`/`removeMember`) without meeting the writer's policy -- below
Manager, never a Manager's row, never themselves. Creating, retiring and appointing a Manager stay with the
writer. And a Manager administers the local assertion only:
a membership contributed by a Directory source is not locally editable, which means the effective
membership can be raised locally but never cut below what a source asserts.

Asset deletion additionally requires a zero authoritative reference count. CMS reference indexing and
delete diagnostics follow [REFERENCES.md](./REFERENCES.md). The count also covers a product's picture
and every `core.mediaAsset` column of an installed Add-on, which answer `media_asset_in_use` with a
reference of scope `product` or `addon` ([SERVER_ADDONS.md](./SERVER_ADDONS.md#files-a-row-carries)).
An Add-on gives up an Asset it used through `media-release:v1`, which deletes it only at a count of
zero. A delete is final: there is no trash.

Builder, Editor, and Public CMS resolution use only Site Space Assets. A User or Group Asset cannot be
embedded into published Site content merely because its id is known. Validating an Asset's delivery
audience against the Page audience at publish is planned, not implemented.

### Custody, audience, and transfer

A Space answers who pays for an Asset's bytes and who administers them. Delivery derives part
of the audience from custody: policy `User` requires the Asset to sit in that user's User Space. Separating
the two axes and moving Assets between Spaces are designed in
[GROUPS_AND_STORAGE_PLANNED.md](./design/GROUPS_AND_STORAGE_PLANNED.md) and not implemented; there is no
transfer operation.

## 7. Quotas and upload reservations

The Site Media configuration (`site_media_config`) owns the default User-, Group-, and Add-on-Space
quotas, the Group Space quota ceiling, the maximum object size, and the allowed Storage Profiles. What a User or Group
Space accepts is derived from the active Modules (below). A Space-level `quota_bytes` value is an explicit
override; `NULL` inherits the Site default. Per-user administration writes the User Space override and
does not alter global account identity.

The Site configuration additionally owns a maximum override for Group Spaces. A group's Manager may set
that group's `quota_bytes` up to that ceiling; only Maintainer or Admin may move the ceiling itself, and
the ceiling does not bind the overrides they set. Without it, delegating capacity would delegate the Site
budget: an actor who can raise their own allowance has no allowance. No other Space kind has a ceiling,
because nobody but Maintainer and Admin sets their override.

Both go through `PATCH /api/site/media/spaces/<address>`, `{ quotaBytes?, storageProfile? }` with at
least one of them. `quotaBytes` is the override (`null` hands the Space back to the Site default); a
Manager who names more than the ceiling, or `null` while a ceiling is set, gets 403
`quota_ceiling_exceeded`. `storageProfile` is the key of the Storage Profile the Space writes new files
to, Maintainer and Admin only (403 `space_forbidden` to a Manager), for a Group or User Space. It must be
one of the Site's media Profiles -- never a CDN Profile -- among the offered ones
(`allowed_storage_profile_ids`), and, where it changes the Space's Profile, not a paused one (400
`invalid_storage_profile`); every serving Instance must hold its Provider, as for `phis storage use` (409
`storage_provider_not_ready`). Existing Assets stay on the Profile they were written to. A group whose
Space does not exist yet gets one from this route, once the request has passed every check: assigning
capacity or storage is an administrative decision made ahead of use. The groups administration
(`GET /api/site/groups?scope=site`) reports each row's `spaceStorageProfile`, the key of the Profile its
Space writes to (`null` without a Space, where the Site's default for new Group Spaces will decide); the
member scope does not carry it.

Narrowing the allowed list (`allowed_storage_profile_ids`, `PATCH /api/site/admin/media/storage`
`allowedProfileIds`) is refused with 400 while the Site Space, a default Profile or any User or Group
Space still writes to a Profile that would fall out of it. The `details` name the Spaces by address
(`user:<id>`, `group:<id>`, the first few and a count of the rest); point them elsewhere first.

`phis storage del` likewise refuses while Spaces, Assets, image variants, font subsets or upload
sessions still name the Profile, with the counts; expired sessions are released by
`phis maintain --task upload-sessions`, never deleted by the command.

### Availability is separate from capacity

Whether a Space kind exists at all is a capability, not a quota, and it is declared by the Modules that
need it. A Module states which Space kinds it requires; the Site's availability is the union of those
declarations across its active Modules.

```text
@phis/ui/modules/groups   group: image, video, audio, pdf, markdown, document, archive
@phis/ui/modules/avatar   user:  image
```

One switch, not two. A Site that activates none of them has no User or Group Space, and activating a
Module is the administrative act that grants what the Module needs -- which is the same act an
administrator already performs per Area. Two Modules requiring the same kind do not collide, and
removing one leaves the kind available while the other still declares it.

Being authorized is never sufficient: the lazy creation on first authorized use described in section 3
requires the kind to be available first, and a request that fails this check is rejected as unavailable
rather than as over quota. The two rejections stay distinguishable so an interface can tell "not
enabled" from "quota exceeded" without inspecting quota numbers.

The Site Space is not governed by any declaration. It always exists and is governed by the Core Media
role matrix in section 6. A Group Space additionally requires its group to exist, which is ordinary
Core data rather than a second switch.

A Space kind that stops being available hides its Spaces rather than deleting anything. The Assets remain, they keep counting against their quota, and Maintainer and
Admin must still be able to see that they are there -- the same reasoning that keeps a group with a
Space from being deleted.

A Module declares a need; it never writes the availability itself. Only User and Group Spaces are
declarable (`PHI_DECLARABLE_MEDIA_SPACE_KINDS` in `@phis/contracts/media`): the Site Space always exists,
and an Add-on Space comes with its Add-on.

#### How a declaration reaches the control plane

Module definitions live in the shared UI and the control plane holds no Module metadata -- it stores the
active Modules of an Area as opaque ids. The declaration therefore travels with the Area preset, and the
control plane materializes the result rather than re-deriving it:

```text
PhiRuntimeModuleDefinition.mediaSpaces           { user?: { kinds }, group?: { kinds } }
└── resolvePhiDeclaredMediaSpaces()              the Builder derives the Area's union when it saves
    preset.config.modules.mediaSpaces            the Area's Modules revision carries it, next to runtimeModules
    └── publishing an Area's Modules             the control plane unions every Area's *published* selection
        site_media_config.flags                  User/Group Spaces enabled bits
        site_media_config.user_space_content_kinds
        site_media_config.group_space_content_kinds
```

`resolvePhiDeclaredMediaSpaces` lives in `@phis/ui` (`plugins/runtime-modules/settings.ts`) and is called
by Builder persistence. The control plane reads `tree_json #> '{preset,config,modules,mediaSpaces}'` of
every Area's published Modules revision (`site_area_scopes.published_modules_revision_id`,
`materializeSiteMediaAvailabilityWithDb` in `src/db/media-spaces.ts`).
A Space kind is available when any published Area declares it; its content kinds are the sorted union of
the declared `kinds`. A declared Space kind with an empty `kinds` list accepts nothing.

`flags` and the content-kind columns are authoritative at request time and nothing writes them except
this materialization. `PATCH /api/site/admin/media` rejects `userSpacesEnabled` and `groupSpacesEnabled`,
the installation configuration seeds capacity only, and a Site that wants a kind activates a Module that
needs it. Upload `init` rejects a content type whose kind the destination User or Group Space does not
accept; the Site Space and Add-on Spaces have no content-kind list.

Publishing is the materializing act because publishing is what changes which Modules the Site actually
runs. A draft therefore never widens a running Site, and the pointer and the availability it implies
move in one transaction so the two are never observable apart. Deactivating the last Module that
declared a kind narrows availability again on the next publish, which hides its Spaces without deleting
anything -- the rule above.

A Space kind the control plane does not know is ignored rather than rejected: a newer Module must not make an
older control plane refuse a publish, and an undeclared kind is simply unavailable.

### Configuration layers

Default quotas use the same two-layer split the platform already applies to the Site source locale: a
versioned operator-owned installation default, and an effective per-Site value. Availability is not part
of this: it comes from the Module declarations described above.

```text
config/phis-config.json               versioned installation seeds, operator owned
└── media.defaults.userQuotaBytes     seeds site_media_config for a newly created Site
    media.defaults.groupQuotaBytes
    media.storageKeyPrefix            seeds the Local Storage Profile config
    media.local.rootDir               seeds the Local Storage Profile config

site_media_config                     the effective per-Site Media policy
└── default_user_quota_bytes
    default_group_quota_bytes
    default_addon_quota_bytes
    max_group_quota_bytes
    max_object_bytes
    allowed_storage_profile_ids
    flags, user_space_content_kinds, group_space_content_kinds   (derived, see above)

media_storage_profiles.config         the effective Provider configuration
```

Capacity resolves in exactly two steps -- a Space's own override, otherwise the Site default for its
kind -- and a Module never becomes a third.

The same rule governs both rows: configuration seeds them once at materialization and is never
consulted again at request time. A Provider's configuration belongs to its Profile, so the Local
adapter reads its key prefix and root directory from `media_storage_profiles.config` rather than from a
global switch.

The JSON layer is read exactly once, when a Site's Media configuration row is first materialized. It is
operator-owned and is never written by Site administration, because a Site Admin must not be able to
change instance-level configuration.

After that the row is authoritative and there is no request-time fallback to the JSON layer. Raising an
installation default therefore does not silently widen existing Sites, and a Site that has been
configured keeps its values across releases. The row is also what makes the values correct once a Site
runs on more than one Instance: a JSON file lives on one host, while every Instance reads the same row.

### The largest single object

`max_object_bytes` is one number per Site, it defaults to 128 MiB, and it is the one value in this row
that configuration never seeds -- a Site starts with it rather than inheriting it. It bounds a Media
upload and an Add-on's `storage:v1` write alike, because an operator who raised it for one raised it for
the other, and one limit is easier to reason about than two.

It states what this Site is willing to accept, not what a path can carry. Those are much larger and they
differ: the proxied stream ends where the reverse proxy does, a single presigned PUT where the Provider
does. Nothing derives the number from either, and `uploads/init` checks it before it resolves the Space
-- so before it could know which Storage Profile or which plan applies. A per-path ceiling is designed
in [GROUPS_AND_STORAGE_PLANNED.md](./design/GROUPS_AND_STORAGE_PLANNED.md) section 6 and is not
implemented.

What the number costs has been kept off the delivery path deliberately. Serving an object streams it
from the Provider rather than reading it, so a large Asset costs what is in flight instead of its whole
size, and the same holds for `storage:v1` in both directions. Only code that has to look at every byte
-- image processing, font subsetting, content sniffing -- holds one, and what those accept is bounded by
what they are for rather than by this column.

### Resolving an effective quota

`quota_bytes` on a Space is capacity only, and resolution is live rather than a creation-time snapshot:

- `NULL` resolves against the current Site default for that Space kind, so changing the default changes
  every Space that has not been overridden;
- `0` is an explicit administrative revocation of capacity. The Space and its existing Assets remain,
  and remain readable; only new reservations fail;
- a positive value is that Space's own capacity.

Lowering a default or an override below current usage never deletes or hides an Asset. The Space simply
accepts no new reservation until usage falls below the effective quota.

All four kinds resolve this way, and the fourth needs it most. An Add-on Space has no owner: no user
whose page shows the figure, no group Manager to notice it filling. If it did not inherit
`default_addon_quota_bytes` it would be the one delegated Space born unlimited, and nothing would say so
until the disk did.

Setting one is the ordinary Space route, `PATCH /api/site/media/spaces/<id>`, because an Add-on Space is
a Space. What it needs beyond the others is a way to be found: it is deliberately absent from every Space
listing, so `GET /api/site/admin/media` reports the Add-on Spaces a Site holds beside the defaults. What
is *in* them stays the Add-on's business; what they cost is the Site's.

Quota enforcement is transactional:

1. resolve the trusted destination Space and operation policy;
2. validate declared size and reserve it in `reserved_bytes`;
3. create a short-lived upload session bound to Site, Space, actor, Folder, and Storage Profile, and
   record the upload plan the Provider issued for this body;
4. deliver the body the way that plan states, and verify the object;
5. atomically create the Asset, then move reserved bytes to used bytes and close the session in one
   transaction -- while the session row exists its bytes are reserved, while it is gone they are used,
   never both and never neither;
6. release reservations on abort, and on expiry through the next request that reserves against the same
   Space. A reservation only reduces its own Space's headroom, so nobody but the next uploader into
   that Space is waiting for it; a Space nobody uploads into needs no sweep. Staging objects are not
   chased from there: what no request can reach belongs to a bucket lifecycle rule for S3 and to a
   deliberate operator command for Local, to the maintenance contract in `AGENTS.md`.

### The operator's limit on a Site

`phis site add` and `phis site set --media-quota-bytes <n|none>` limit a Site's whole media library. No
route and no configuration file sets it; a Site has none until the operator gives it one. It is a row of
`phis.site_media_limits`, and no row is no limit.

The total covers exactly what a Space quota covers, over all four Space kinds: `used_bytes` and the live
`reserved_bytes`, copied CDN files and open CDN uploads included, since they are booked in the Site Space.
Not in it: CDN links (no bytes), an Add-on's `storage:v1` store and Core's billing documents (each has an
operator limit of its own, and a full picture library must never stop an invoice), and image variants and
font subsets (booked in no Space). It counts bytes only and no files: Core keeps no file count per Space,
so an object limit would need a new counter on every write path. Real disk use is therefore higher than the
total, by variants, subsets, staging files and objects waiting for removal.

It is checked where every quota-checked write already reserves (`reserveMediaSpaceQuotaWithDb`), in the
reserving transaction: the Site's limit row is locked (`FOR NO KEY UPDATE`), the Spaces are summed by a
second statement, then the Space's conditional `UPDATE` runs. So two uploads into different Spaces cannot
both take the last room, and a Site without a limit takes no Site lock. The Site's answer comes before the
Space's. Nothing may wait for a Provider inside that transaction: a writer of bytes it holds writes the
object first, then books it, and discards it on a refusal.

A refused upload or import answers `413 site_media_quota_exceeded` (`reason` in Module media and media
import), "The site's media storage is full." -- `media_quota_exceeded` keeps meaning that the Space is full.
The CDN's routes answer their `quota_exceeded`, and `cdn-publish:v1` `quota-exceeded`, with a message naming
the Site's limit. `usage().availableBytes` of `assets:v1` is the smaller of what the Space and the Site leave.

A limit below what is held is allowed: nothing is deleted or hidden, running uploads finish, and new
reservations are refused until use falls below it. `0` takes nothing new. Space quotas and defaults may add
up to more than the limit. `phis cdn publish`, CDN adopt and the Support attachments account deletion moves
into the Site Space are counted without a check, as against a Space quota, and may pass it.

`GET /api/v1/site/media/settings` and `GET /api/site/admin/media` report `siteUsage`
(`{ quotaBytes, usedBytes, reservedBytes, spaces: { site, user, group, addon } }`, each space
`{ usedBytes, reservedBytes }`); `phis site list` shows the limit and the use. The Admins get the notice
`media-site-limit-near` (a thread of kind Notice, mailed on opening) once 90 % of the limit is stored,
resolved below 85 % or when the limit is lifted; the hourly job `upload-sessions.prune` judges it.

### When a body stops arriving

The session's expiry bounds a whole upload and is checked before one starts. It is not what catches a
body that stops mid-transfer: that session is valid and that request is open, so without a second
measure Core would hold the request, the connection and the reservation for as long as the network is
willing to pretend the socket is alive.

Two endings hide behind that, and step 4 keeps them apart because they are answered differently:

- **The Client is gone.** The transport says so. There is nobody left to answer, so the reservation is
  released, the torn object removed, and the event recorded at `info` -- a closed tab is the most common
  thing that happens to an upload, and filing it as a Server fault would make it the loudest line in the
  log and bury the faults somebody has to act on. Its rate is what is worth reading, which is why it is
  an event of its own rather than a variant of `media.upload.failed`.
- **The Client is silent.** The connection is open and no byte has arrived for
  `PHI_MEDIA_UPLOAD_STALL_TIMEOUT_MS`. Nothing announces this; the absence of bytes is the only evidence,
  so it is measured -- between two bytes, not across the upload, and armed before the first byte as well,
  since a request that sends nothing at all is the same silence. Recorded at `warn`, because it is also
  the shape a timeout set too tight for an honest slow network takes, and that is a question nobody can
  ask of a log that calls both endings "failed".

Both raise the abort on the read itself and not only on the Adapter's `signal`, which is optional: an
Adapter is entitled to ignore it, and ending the read is what makes the write end regardless of who wrote
the Provider. An Adapter that honours it stops paying for the write as well, which for a remote Provider
is a request in flight.

Nothing about the abort is kept in the session row. The reason is read by whoever is still listening --
the Client that is still there gets it in the response, and the operator gets it in the log. A Client
that has gone reads nothing, and a Client that comes back starts a new upload rather than asking why the
old one ended, so a stored reason would be kept for a reader who never arrives. Deleting the row stays
what makes the release happen exactly once.

### The upload plan

How a body reaches storage is the Provider's to state and the Client's to carry out. `init` answers with
a typed plan, and a generic executor obeys it without knowing which Provider issued it. The Client holds
no knowledge of where or how a body goes; that differs between Local storage and a Provider that takes a
body directly.

Two kinds exist: `proxy-stream`, where the body streams through Core with the Site session, and
`presigned-put`, where the body goes to the Provider's own endpoint and Site credentials must not travel
with it. The union is meant to grow -- a Provider that needs several requests for one body adds a kind
rather than a second upload lifecycle -- and an executor refuses a kind it does not know instead of
falling back to a transport that would send the body to the wrong place.

Which of the two a Profile may be given is decided by measurement, not by its Provider. `presigned-put`
is only safe where the endpoint checks a declared SHA-256 against the bytes it stores: the digest is then
established by the refusal of anything else, and Core can take the client's figure as true without having
seen a byte. One adapter serves AWS, MinIO and Garage alike and they do not agree, and no field of the
configuration says which is behind it, so the answer comes from a probe recorded against the Profile.

Absent means no, and that makes when the probe runs part of the design rather than an operator's habit.
It runs where a Profile is written -- `storage add` and `storage set`, which replaces the old answer
because it described the endpoint the old configuration reached -- and once, lazily, on the request that
first needs it, for a Profile that reached service through neither: restored from a dump, written by a
migration. A failure is recorded like any other answer and not
retried per request, because an endpoint that is down would otherwise be dialled again by every upload
into it; `phis storage probe` is what tries it again.

### What the digest is worth, and where it stops being one

`checksum_value` never travels without `checksum_algorithm`, and that is the whole design. One column
holding "a checksum" is how an MD5 ends up in a field named for SHA-256: an `ETag` is an HTTP cache
validator that each Provider fills as it likes -- a real SHA-256 for Core's own storage, an MD5 for a
single-request S3 PUT, and a digest of part digests above that, which hashes no bytes anyone uploaded.

A digest reaches the column three ways, and the algorithm is recorded with it every time:

- **The endpoint verified it.** The client stated a digest, the plan signed it into the request, and the
  Provider refused anything that did not match. Trustworthy without Core having seen a byte, because
  what makes it true is the refusal.
- **Core hashed it in flight.** The body came through the proxy plan and Core computed a SHA-256 over
  exactly the bytes it stored.
- **The Provider attested it.** `PhisMediaObjectHead.checksum` -- deliberately not `etag`. A Provider
  that cannot say answers `null`, and null is recorded. A missing digest is a fact; a wrong one invites
  a comparison.

**Not every digest may answer every question.** Two grades exist, and only one of them identifies:

- **Identity-grade**: SHA-256, SHA-512, and the composite of SHA-256 part digests that an object
  assembled from parts carries. Duplicate detection compares these.
- **Integrity-grade**: CRC32/CRC32C/CRC64NVME, MD5, XXHASH. These prove a transfer intact and are
  recorded as such, and are never compared.

The distinction is not fussiness. CRC is linear, so a second file colliding with a stored one is algebra
rather than computation, and MD5 collisions are a download. What rides on it is duplicate detection, and
a collision there is a *refused* upload rather than a substituted file -- so the cost of trusting a weak
digest is that someone who may already write to a Space can keep one particular file out of it. Small,
but free to avoid, so the index is restricted to the two that cannot be gamed.

Which algorithm a Profile records is settled **once, when it is probed**, and read from the Profile
afterwards rather than derived again. Deriving it every time works only until the rule changes, and then
it moves every already-probed Profile onto a new algorithm at once -- splitting each Space's objects
into cohorts that can never be told to match. The consequence to accept is that duplicate detection is
cohort-wise: two identical files recorded under different algorithms are not recognisably the same.

### Objects too large for one request

A checksum signed into a PUT covers that PUT. Above one part an object arrives in pieces, and each piece
carries its own digest -- signed into its own request, so a part whose bytes do not match is refused there
and never joins the object. What the assembled object then carries is `sha256-composite`: SHA-256 over the
concatenated part digests, with the division named in the value.

That is an identity-grade digest rather than a missing one, and the reason is worth stating because the
opposite was believed here for a while. A whole-object SHA-256 over an assembled object cannot be had at
all: the S3 API accepts `ChecksumType: FULL_OBJECT` only for the CRC algorithms, and `SHA256` takes
`COMPOSITE` alone. Measured, not read. So there is nothing to trade away -- the choice is between the
composite and no digest, and the composite answers "are these the same bytes" as hard as SHA-256 does,
within one division.

The division is therefore part of the contract rather than a Provider's private arithmetic
(`resolvePhiMediaUploadPartSizeBytes`), and **frozen once objects exist under it**. Both sides compute it:
the Client has to know the boundaries to hash them before a plan exists, and the Provider has to address
the same ones. A changed rule yields a different value for the same file, which is a non-match and never
a false match -- but it splits the corpus, so changing it is a decision about every stored object.

The Client hashes per part for a reason of its own: Web Crypto has no incremental digest, so a whole-object
SHA-256 of a two-gigabyte file means holding two gigabytes in memory. Per part, one part is resident. This
is why the composite is not a lesser answer for large objects; it is the only answer a browser can give.

Pulling the body back through Core to hash it whole was considered and rejected: duplicate detection is a
saving, not a guarantee, and buying it for the largest objects with a full extra read of every byte inverts
the cost it exists to avoid.

Whether a body arrives in parts is Core's decision and follows from its size alone. It used to follow from
the probe, which is what the impossible question above was for.

Finalizing is always Core's: only the Server turns a delivered body into an Asset. It settles the staged
object with the Provider first, carrying through whatever the plan asked the Client to report back,
opaque to Core. Everything after delivery is therefore judged once, for every plan alike: what actually
landed, whether it matches the declared size, whether that object is already an Asset in this Space, and
what the Asset becomes. One request finalizes a session: it sets `Finalizing` before it touches storage,
and a second request for the same token is answered `409` without deleting anything. The Asset row and
the committed reservation are written in one transaction, so a row exists exactly when its bytes count
as used.

Assets and active upload sessions remain the reconstructable source of truth. Counters are maintained
transactionally, and every read of a Space discounts what expired sessions still hold, over the same
predicate the release uses -- so the capacity a Client is shown is the capacity the next request gets.
Physical deduplication must not change logical quota accounting. Observable duplicate detection is
scoped to one Space so it cannot disclose another user's or group's Asset.

New uploads enter a non-deliverable pending or quarantine state until size, content type, checksum,
sanitization, and any configured malware policy succeed.

## 8. Storage Providers and Profiles

Local filesystem Storage is the mandatory Core Provider. S3-compatible Storage is implemented by an
operator-installed Add-on and contributes no browser code.

A Provider is executable code registered under one package-qualified provider key. A Storage Profile
is Site-scoped configuration selecting that Provider:

```text
media_storage_profiles
├── id
├── site_id
├── key                  unique per Site
├── provider_id
├── config               JSONB object
├── secret_reference     nullable
├── flags
├── probe                nullable, the recorded probe result
├── probed_at            nullable
├── checksum_algorithm   nullable, settled by the probe
├── created_at
└── updated_at
```

`config` contains only schema-validated non-secret settings. Credentials and encryption keys remain in
the server secret facility under the Add-on, Site, and profile namespace; the Secrets section of
[SERVER_ADDONS.md](./SERVER_ADDONS.md) states what that facility is and why `secret_reference` does not
name a storage location. A Site admin may
select an operator-allowed profile but cannot install provider code, choose package versions, or read
secrets.

A Provider whose upload plan addresses its own origin needs a cross-origin rule on the bucket, and
setting one is part of provisioning a profile rather than an afterthought. A browser sends a preflight
before a presigned PUT, and a bucket without a matching rule refuses it -- with the body never leaving
the browser and the Site's own logs showing nothing at all. Two details are worth recording because
they cost a debugging session each: a rule must name one origin per entry, since at least one
S3-compatible server answers a multi-origin rule by echoing the whole list in a single
`Access-Control-Allow-Origin` header, which every browser rejects; and a server-side test proves
nothing here, because a server-side HTTP client has no same-origin policy to fail.

The Storage Provider interface is `PhisMediaStorageAdapter` in `@phis/contracts/media-storage` and exposes
only approved object operations:

- put (buffer or stream) and get;
- read an object's leading bytes, head, delete, and copy;
- create an upload plan and complete it;
- apply a CORS policy;
- apply a lifecycle policy -- which unfinished uploads the storage may abort, and how long a staged body may
  sit under the staging prefixes, because neither is visible to anything that could sweep them;
- probe capabilities and report a storage identity;
- optionally, create its storage (`provisionStorage`): the bucket and, where asked for, its website, through
  the storage's own API, for `phis storage add --create-bucket [--website]`.

`listPrefix` is a maintenance and reconciliation operation, never the normal Asset catalog. Database
records remain the authoritative catalog.

Provider unavailability never falls back to Local. Existing profile and Asset rows remain intact, new
writes are blocked, reads fail closed with a typed diagnostic, and reactivation restores the same
binding. A profile change does not reinterpret existing Assets.

### A Site's CDN

A CDN here is one bucket of files that are published once and never change, served from a host of their own
(`cdn.phis.dev`) and never through a serving process: model weights, installers, archives. It is not media.
There is no Asset and no audience: a file is public from the moment it is published, unless it is published
Private (below, "Private files"). A Site has at most one CDN, and two Sites never share a bucket.

**The bucket is a Storage Profile** flagged `PhiMediaStorageProfileFlags.Cdn`, set once by
`phis storage add --cdn`. No Space may write to such a Profile (`storage use` refuses it), Site
administration neither lists nor offers it as a Media storage, and Core writes no CORS or lifecycle rule into
it. Its `publicEndpoint` is the address this host reaches the storage at, which on one host may equal
`endpoint`: with it set the Provider issues presigned and multipart plans, and those are how every file is
uploaded -- by the CLI, and by the Server for the CDN page and for an import. A browser never sends bytes to
the bucket itself. Its secret is the one key for the bucket, and only Core holds it.

```text
site_cdns                      site_cdn_files                              site_cdn_file_origins
├── site_id  (PK)              ├── id                                      ├── file_id (PK) → site_cdn_files
├── storage_profile_id         ├── site_id → site_cdns                     ├── origin    1 cli, 2 upload, 3 addon
├── public_base_url            ├── object_key   unique per Site            ├── addon_id
├── flags                      ├── name, version, file_name                ├── actor_user_id
├── created_at                 ├── size_bytes, sha256, content_type        └── source_url
└── updated_at                 ├── flags        state, os, arch (below)
                               └── published_at                            site_cdn_uploads (open uploads)
```

**The catalogue holds every file offered under the Site's name**, so Core knows all of them and can
withdraw any of them. A file is a copy (`storage: "cdn"`), whose bytes Core put into the bucket, or a link
(`storage: "link"`, `PhisCdnFileFlags.Linked`), whose bytes stay where an Add-on's source keeps them: Core
records the entry with the size and SHA-256 the source states and the address in `source_url`, and whoever
offers the file sends a visitor there. A link is never recorded without a SHA-256.

**`flags` is one word in three parts**, so nothing about a file needs a column of its own: bits 0-7 the state
(`Withdrawn` 1, `Deleted` 2, `Linked` 4), bits 8-15 the operating systems and bits 16-23 the architectures
the file is for -- the contracts' `PhisCdnFileOs` and `PhisCdnFileArch`, shifted by 8 and 16
(`src/lib/cdn-core.ts`). Zero in a part is "not stated". Bits 24-30 are reserved and bit 31 stays free. On
the wire the three are separate fields, `flags`, `os` and `arch`, each from bit 0; the shift is Core's.

**A key is written once.** It is `<name>/<version>/<file>`: name and file name match
`PHIS_CDN_KEY_SEGMENT_PATTERN`, the version `PHIS_CDN_KEY_VERSION_PATTERN`, both from `@phis/contracts`.
A tilde is taken anywhere after the first character (`1.0.0~beta.1-1`), a colon only in the version, for a
Debian epoch (`1:2.0-1`), and a slash nowhere. The first segment `api` is reserved, because the host may
share its name with a translation mirror whose doors are under `/api/v1/`. A key that has been used stays
taken -- withdrawn, deleted, copy or link -- so a URL that delivered a file once never delivers other bytes
and the host may cache every file it delivers as `immutable`. What it does not deliver -- a 404, an error
-- is `no-store`, because the key may be published after it was asked for.

**One pipeline, three roads** (`src/lib/cdn-publish.mts`). Each moves the bytes its own way, and all of them
share the checks -- key, content type, the Site's limits, the catalogue, an object already in the bucket,
an upload of the key open elsewhere -- the Provider's upload plans, and the write of the catalogue row, its
origin row and the Site Space's bytes in one transaction:

- `phis cdn publish` (origin `cli`) reads the file once for its size, its SHA-256 and, above one part
  (16 MiB, `resolvePhiMediaUploadPartSizeBytes`), each part's SHA-256, and sends the body or its parts to the
  presigned addresses itself, each digest signed into its request where the Profile's probe found the
  storage verifies SHA-256. An interrupted multipart upload is carried on by the next run through
  `resumeUploadPlan`; the storage's name for the assembly is kept in `<phis root>/cdn-uploads/`. While it sends
  it holds the key's open upload row and the reservation, without a quota check.
- **The CDN page** (origin `upload`, `/api/site/admin/cdn/uploads`, for the Site's Maintainers and Admins).
  The page hashes each part as the Media upload divides a file and opens an upload with the digests. The
  Server relays each part from the request to the presigned part address, streamed and never buffered,
  with its digest signed in where the storage verifies one. The same key, size and digests by the same
  person carry the open upload on, so a reload sends only what is missing. Once every part is in, the
  Server completes the assembly, compares the size, and computes the whole file's SHA-256 from the bucket
  -- each part against the digest the page sent, which catches bytes a storage that verifies nothing took
  -- and only then records it. Web Crypto cannot hash incrementally, so the whole digest is the Server's.
  The page beats every 20 s; each beat or part pushes the upload's expiry a day ahead.
- **An Add-on's import** (origin `addon`, `cdn-publish:v1.import`, [SERVER_ADDONS.md](./SERVER_ADDONS.md#cdn-publishv1)).
  The Add-on hands Core an address, a size and a SHA-256, and Core fetches the bytes itself through
  `src/lib/outbound-fetch.ts`: https on port 443 only, no credentials in the address, at most five
  redirects followed by hand, every hop's host on the Site's import hosts (`phis cdn import-hosts`), every address the host
  resolves to public (no private, loopback, link-local, ULA, multicast or reserved network), and the
  connection pinned to the address that was checked, so a second DNS answer -- rebinding -- never decides
  where the bytes come from. An HTML answer is refused. The body is read once in 16 MiB parts, two in
  flight, hashed as it is read and compared before the upload is completed; a different length or hash
  aborts the assembly and leaves nothing behind. A part address the storage no longer takes -- the Provider
  signs them for a while only -- is signed again through `resumeUploadPlan`, 16 parts at a time.
  **Resuming.** An import with a stated SHA-256 and more than one part is parked, not ended, where it stops
  for a temporary cause (the caller's signal, network, DNS, timeout, source 408/429/5xx, storage or database
  unreachable, busy or failing, a lapsed address or assembly): status `uploading`, no heartbeat, the reason in `error_code`/`error_message`, parts and
  reservation kept for 36 h. A working import renews its heartbeat every 20 s; one silent for 60 s is
  abandoned. The next import of the key claims a parked or abandoned row in one statement that replaces its
  token, so a worker that wakes up can change nothing. It carries on where size, SHA-256, content type and
  file flags are the same (the address may differ): the source is asked with `Range` from the first missing
  part, and since a SHA-256 cannot be saved half way, the assembled object is read back from the bucket and
  compared before it is recorded. While that runs the unchecked bytes lie at the file's key, as with an
  upload from the CDN page; a mismatch deletes them, and so does a run that is parked before the hash is
  verified (the next one then starts from zero). They stay until the next call or the row's expiry only where
  Core dies during the read-back or the storage does not delete. A refusal the storage would repeat (another
  4xx), a certificate error, a programming error or any unrecognised one ends the row. Anything else starts
  again. A link (`cdn-publish:v1.link`) takes
  the same checks without fetching anything. A put (`cdn-publish:v1.put`) takes bytes the Add-on generated
  -- at most 16 MiB, one body -- with the same checks but the host list, Core hashing them; its origin row
  has no `source_url`.

An Add-on publishes only under a name that is new or holds nothing but its own files, so what the operator
or a Maintainer publishes under a name is never mixed with an Add-on's versions.

**Limits come from the Site's Media settings**, not from a CDN setting of their own. One file of an upload,
an import or a link may be at most `site_media_config.max_object_bytes` (`too-large`). Copies count in the
Site Space's `used_bytes`: an upload and an import reserve their size against the Space's quota and the
operator's limit on the Site when they start (`quota-exceeded` where it does not fit, the message naming
which; no refusal where neither is set), the reservation moves to used
when the file is recorded and is given back when it is not. Links count nothing. The operator's
`phis cdn publish` and an adopted object are counted without a quota check -- the bytes are stored either
way -- and are not bound by `max_object_bytes`. A delete gives a copy's bytes back; a detach gives back
what the catalogue's copies still hold.

**Open uploads** live in `site_cdn_uploads`, one open row per key (`status < 4` is the lock), for the CDN
page, imports, puts and `phis cdn publish` alike; row and reservation are opened and ended together. An object
whose upload is open is not adopted. The Core job `cdn-uploads.prune` (hourly, and `phis maintain --task cdn-uploads`)
aborts the open ones whose expiry passed, giving the reservation back and the assembly up (a resumable import
expires 36 h after its last sign of life, any other import or put 15 minutes), takes over a
`hashing` one whose instance died and finishes it, and forgets ended rows after 30 days.

**Content types.** The type is the one stated, else the extension's, else `application/octet-stream`.
Nothing looks at the bytes. What sniffing guards against in media, a file that turns out to be a page, is
refused outright: HTML, SVG, XML and JavaScript are not published under any extension or stated type, and an
import whose source answers `text/html` is refused too. The host is usually a subdomain of the Site's own,
close enough to set cookies the Site reads. For the same reason `phis cdn nginx` serves every file with
`Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`; an embedded `<video>` or `<img>`
still plays.

**Withdrawing** marks a file `Withdrawn`. It is no longer listed and reads as null through `cdn:v1`, and its
key stays taken. A link already handed out keeps working until the file is deleted: for a copy that removes
the bytes and sets `Deleted`, for a link it sets `Deleted` and moves no bytes. A cache in front of the host
may serve a copy until it expires.

**Bucket and catalogue can drift** only by hand: an object written with another tool, bytes deleted in the
storage. `phis cdn check` (and the CDN page's check) lists the bucket and names both; links are not checked.
`--adopt` (and `check/adopt`) catalogues objects that are valid CDN keys with origin `cli`, hashing each once.

**What reaches an Add-on** is `@phis/server/cdn:v1` ([SERVER_ADDONS.md](./SERVER_ADDONS.md#cdnv1)), the
catalogue read-only with copies and links alike (`storage`, `os`, `arch`), and, separately,
`@phis/server/cdn-publish:v1` for an Add-on that imports, links or puts.

Creating the keys is outside phis. No common storage API makes one, and Garage, MinIO and AWS each have
their own admin interface for it. The operator creates one key per CDN bucket with read and write rights on
it, and stores it with `phis secret set`.

### Private files

A file may be Private (`PhisCdnFileFlag.Private`, state bit `PhisCdnFileFlags.Private` = 8): a download only
people who hold one of its products get -- a beta build, a paid installer, a model pack. Core decides who that
is; the bytes never pass Core.

- **A bucket of its own.** `phis cdn attach --private-profile <key>` binds a second Cdn Profile as the private
  bucket (`site_cdns.private_storage_profile_id`) and stores a signing secret (32 random bytes, hex) as the Core
  secret `site:<site>:core:cdn.signing.<id>` (`signing_secret_reference`). The public `location /` asks the
  storage with the CDN's own host as `Host`, never the visitor's: Garage picks the bucket by `Host`, so a
  visitor naming the private bucket's alias (in `Host` or in an absolute URI) would otherwise be served from it
  wherever the vhost answers unknown names. So `GET /<key>` of a Private file is a 404 by absence. The private
  bucket is still a website bucket on Garage's web port, readable by name to anything that reaches that port
  another way: keep the port on loopback and give the private bucket an alias nobody guesses (random, not
  `private.<cdn host>`). A key is unique across both buckets; the row's Private bit says which one holds the bytes.
- **Publishing.** `phis cdn publish --private --requires a,b` and `cdn-publish:v1` `import`/`put` with
  `flags: Private, requires` (a link cannot be Private, `link-not-private`). `requires` is 1 to 20 products of
  the Site, any-of, kept in `site_cdn_file_requirements`; Core refuses an unknown one (`requires-invalid`) and a
  CDN without a private bucket (`private-not-configured`). The CDN page publishes public files only. The bytes
  never change and a Private file never becomes public; what it requires is the one thing that can change
  (`phis cdn access`).
- **Reading.** `cdn:v1` hides a Private file -- `file` reads null, `files`/`filesPage` leave it out -- unless the
  read carries `PhisCdnQueryFlag.IncludePrivate`, which needs the manifest's `cdn.private` (`forbidden`
  otherwise). Read with it, the file answers `url: ""` and its `requires`.
- **Handing out.** `cdn-deliver:v1.mint({ key, subject?, ttlSeconds?, flags? })` (`src/lib/cdn-deliver.mts`):
  for the acting user's subject, or another one where the manifest declares `cdn.deliver.onBehalf`, Core checks
  `requires` against `entitlements:v1` (`Entitled`, grace included) and answers
  `https://<cdn host>/.p/<key>?e=<unix>&n=<nonce>&s=<signature>`, `s` the base64url MD5 of
  `"<e>|<uri>|<n> <secret>"` (`phisCdnSignedPayload`), `uri` the decoded path, `|` a character no key and no
  nonce holds, so a longer path cannot borrow the nonce's first characters. TTL 60 to 3600 s, 300 by default;
  the CDN host checks the expiry when a request starts, so a running transfer is not cut. An unverified hook
  is `forbidden`; refusals are `not-configured`, `not-found`, `not-private`, `subject-required`,
  `not-entitled` (with `requires`) and `on-behalf-refused`. A `fileName` other than the file's own is not built:
  the host serves the key's name.
- **Counting.** Every mint is one `site_cdn_grants` row (subject, Add-on, nonce, `Resume`); `cdn:v1.grantCounts`
  counts those without `Resume`. No address and no signature is stored. `phis cdn grants` lists them; they are
  forgotten after 13 months (`queues.prune`).
- **The CDN host.** `phis cdn nginx` adds `location ^~ /.p/` with `secure_link` (403 for a nonce that is not
  exactly 16 base64url characters, before the signature is computed; 403 wrong, 410 expired), the
  private bucket by `Host`, `private, no-store`, `no-referrer`, the query not passed on, and a private log with
  the nonce. The secret sits in a file of its own the vhost includes. `--format apache` checks the same scheme
  with a few lines of Lua (mod_lua), because Apache's expressions hash to hex only. Caddy cannot compute it
  without a plugin and is refused for a CDN with a private bucket.
- **Rotating** (`phis cdn rotate-secret`) writes a new secret under a new reference and deletes the old one;
  `--write` needs `--secret-file`, the path the vhost includes.
  Addresses minted before stop verifying once the host reads the new one, and clients mint again.
- **Removing a Site** deletes its files' requirements first, in the same transaction: the key to the product is
  immediate (a product a gated file requires is never removed from under it), and the Site's cascade reaches
  the products before the catalogue.

`phis storage add --create-bucket [--website]` creates the bucket through the S3 API, which is the step for
endpoints where `CreateBucket` makes a bucket that is known by its name: AWS, MinIO, Ceph. Garage does not.
It names a bucket created that way only for the key that created it (a local alias), and its website
endpoint looks buckets up by their global names, so the CDN host would not find it (measured on Garage
2.3.0). On Garage the bucket is therefore created with Garage's own tool:

```text
garage bucket create cdn.phis.dev
garage bucket website --allow cdn.phis.dev
garage key create cdn-phis
garage bucket allow --read --write cdn.phis.dev --key cdn-phis
phis secret set --site phis --addon @phis/storage-s3 --name cdn-secret     # the key's secret, from stdin
phis storage add --site phis --key cdn --provider @phis/storage-s3/s3 --cdn \
  --config '{"endpoint":"http://127.0.0.1:3910","publicEndpoint":"http://127.0.0.1:3910","bucket":"cdn.phis.dev","region":"garage","accessKeyId":"GK..."}' \
  --secret-name cdn-secret
phis cdn attach --site phis --profile cdn --public-base-url https://cdn.phis.dev
phis cdn tls --site phis --upstream http://127.0.0.1:3912        # Garage's website port
```

Garage serves a website bucket under the host name it is asked for, so a bucket named after the CDN's host
needs nothing else. Publishing from another machine is not part of this: the CLI publishes from a host that
reaches the database, and a file built elsewhere is copied there first.

## 9. Add-on service-provider boundary

Storage uses the installed Add-on desired state and Site activation state from
[SERVER_ADDONS.md](./SERVER_ADDONS.md). It does not call an Add-on through a private HTTP loopback route.

The Add-on ABI therefore has one central internal service-provider extension point. A manifest declares
a provider key, one Core-owned service kind, interface digest, and factory export. The runtime exposes
the matching factory. Core validates `(service kind, provider key)`, interface digest, installed entry,
global activation, Site activation, configuration, and instance readiness before constructing the
service.

Service Providers are distinct from Module server bindings: the Core-bound Asset Module consumes the
Core Media service, while Core selects a configured Local or Add-on Storage implementation internally.
The Asset Module must not bind directly to S3 and must not import an S3 package.

All serving instances in one release must contain the same enabled provider code and secret access.
Local Storage is suitable only for a single instance or a deliberately shared filesystem. Independent
multi-host or round-robin instances require a shared object store such as S3.

## 10. Upload and delivery

The upload service returns a Provider-neutral upload plan:

- Local returns an authenticated same-origin proxy stream (`proxy-stream`);
- S3 may return a presigned PUT (`presigned-put`);
- the Client follows the plan without branching on a Provider package id;
- finalize always returns to `@phis/server` for authorization, verification, persistence, and quota commit.

Finalize must not require buffering an arbitrary object in memory. Metadata extraction, SVG
sanitization, image processing, variant creation, and scanning use bounded streams, temporary files, or
asynchronous jobs as appropriate.

Canonical delivery resolves by stable Asset id and optional variant key, not by a browser-supplied
Storage key. Public Site Assets may resolve to an immutable proxy or CDN URL. User, Group,
authenticated, and internal Assets use private proxy responses; signed delivery URLs are planned, not
implemented. Protected responses never use shared public immutable caching.

### Who may see an Asset

Ownership and visibility are separate axes. The Space says who owns and administers an Asset; the
delivery policy says who may read its bytes, and it is enforced per Asset regardless of which Space it
sits in:

```text
Internal        nobody by id: only a route that decides for itself reads the bytes (a message attachment)
Public          anyone, no session
Authenticated   any signed-in user of this Site
User            the owner of that User Space
Group           effective members of that group, and Maintainer or Admin
```

That is what makes an avatar and a payment receipt the same mechanism with different values. An avatar
lives in its owner's User Space and is `Public`, so everyone sees it while its owner administers it; a
receipt sits in the accounting group and is `Group`, so only that group reads it. Only `Public` is ever
cached publicly and immutably -- everything else answers `private, no-store`.

**A Module sets the classification, never the uploader.** It follows from the purpose an Asset was
accepted for: an avatar surface writes `Public` because an avatar is visible by definition, a receipt
submission writes `Group`. Nobody picks a level from a list, because "who may see this" is a publishing
decision and publishing decisions belong to whoever owns the purpose. The default for an Asset created
in a User Space is `User`, and a Module deliberately widens it.

There are two delivery paths and they answer different questions. A `phis:asset/...` reference inside CMS
content resolves through the Core resolver, which admits Site Space Assets only -- that keeps a Page
from embedding someone else's file. A Module rendering its own collection resolves through its own data
source and is bound by the delivery policy alone. Neither needs to be relaxed for the other.

`delivery_revision` invalidates previously delivered URLs without changing Asset identity: every Asset
update increments it. Physical provider encryption-key rotation is a separate operator Storage migration
and must not be conflated with delivery revision rotation.

## 11. Storage migration and failure behavior

An Asset keeps the Storage Profile it was stored under; nothing moves an existing Asset to another
profile. Folder moves, title edits, and delivery policy changes do not touch storage. The migration job
is designed in [GROUPS_AND_STORAGE_PLANNED.md](./design/GROUPS_AND_STORAGE_PLANNED.md).

Normal queries resolve accessible Space ids once per request and filter indexed Asset and Folder rows.
They must not issue one membership query per Asset or list a Storage prefix. Group membership changes
invalidate authorization-sensitive caches through `authorization_revision`.

## 12. Shared UI boundary

`PhiCollectionViewWidget`, its Binding, and its Provider remain the only Asset collection path. The
Asset Provider owns resource queries, authorization-aware actions, Folder options, upload plans, and
domain item rendering. The Widget persists presentation and selected capabilities only.

The trusted Provider context determines the active Space, and which Area a surface runs in decides
whether it may name one at all:

```text
app                    the actor's own User Space and their groups
builder, editor        the Site Space only
public                 no picker and no upload
admin, accounting      no Space selector in the shared picker
```

The rule is the Area, not the surface, because the Media Widgets -- picker, preview grid, area upload --
can be placed anywhere by an author, including in Widgets that do not exist yet. The Area alone is not
enough to read it off, though: a Builder canvas renders the Area it edits, so its Area really is `app`
while it previews the App. The signal partition settles it -- a live Area partition is someone working
in that Area, a `canvas` partition is always authoring -- and both have to agree before a selector
appears (`canPhiSurfaceSelectMediaSpace` in `@phis/ui`). Builder and Editor stay on the Site Space because
that is where publishable content comes from: an Asset from a group cannot be rendered by a `phis:asset`
reference, so offering it there would only produce images that vanish on the published page. It also
keeps ordinary authoring independent of the Groups Module. Anyone who needs their groups switches to
`/app`, where the same memberships apply.

Administration does not get a Space selector in the shared picker either. Another user's User Space is
never listed; administration reaches it only by naming it as `user:<id>`, which only the Space route
`PATCH /api/site/media/spaces/<address>` (quota and Storage Profile) accepts, and only from Maintainer or
Admin.

A selector offers only Spaces the server returned as accessible. The Folder filter is scoped to the
active Space. Upload inherits only the trusted active Space and explicitly selected Folder;
presentation filters do not grant ownership or authorization. Inherited means exactly that: the Space
an upload names is the one the control plane last said it served, so it follows the eye rather than a
second choice, and a surface that may not select names none at all.

Third-party Modules may bind the generic Collection View to their own resource Providers. They do not
gain access to Core Media tables, Storage adapters, or arbitrary Space ids.

## 13. Contract governance

Changing, extending, replacing, reinterpreting, or bypassing this contract requires explicit prior
operator approval. Group-like domain tables, Asset-owner flags, raw bucket access, Module-local signed
URLs, direct Ant Design collection paths, Client-only access checks, global Storage fallbacks, and
Storage-key identity are forbidden parallel contracts.
