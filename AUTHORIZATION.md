# Phi Viewer Authorization Contract

This document is the v1 contract for Site-scoped viewer roles, provider-qualified group claims, levels and
duties on ladders, Teams, access evaluation, persistence, and API enforcement in `@phis/server`. Site rendering and
responsive visibility consume this contract through `@phis/ui`; they must not define a second
authorization model. General group persistence, membership semantics, and Media Space authorization
are governed by [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md). Local and external user/group Directory
provider bindings and assertion provenance are designed in
[DIRECTORY_PROVIDERS.md](./design/DIRECTORY_PROVIDERS.md).

Authentication, global user identity, Site membership admission, and session creation are governed by
[AUTHENTICATION.md](./AUTHENTICATION.md). This document begins after a valid Site session exists; role
claims never serve as credentials or identity-linking evidence.

The claim shapes, policy shapes, and the evaluator live in `@phis/contracts/access`
(`phis-contracts/src/access.ts`). `@phis/server` re-exports them from `src/lib/authorization.ts` and adds
only the named Core policies.

## 1. Roles, groups, and claims

There are three kinds of claim.

**Core role claim.** Core's roles are bit flags in the namespace of the Core role provider
`@phis/server/core`:

```ts
type PhiRoleProviderId = `@${string}/${string}`;

type PhiViewerRoleClaim = {
  providerId: PhiRoleProviderId;
  flags: number;
};
```

Every authenticated Site viewer has one effective Core claim, even when its flags are zero. A role is not
an individual permission. A flag value that is not a non-negative integer is read as no flags.

**Group claim.** A group is a stable provider-qualified Site audience, not a role or permission:

```ts
type PhiGroupProviderId = `@${string}/${string}`;

type PhiViewerGroupClaim = {
  providerId: PhiGroupProviderId;
  key: string;
  flags: number; // membership level bits: Member, Author, Editor, Manager
};
```

Group keys are provider-local and immutable after publication. Membership levels govern domain
operations server-side; the shared access policy tests only effective membership in one of the declared
groups.

A group claim is effective membership, and that includes membership through a nested group (0.14.x, owner
2026-12-13; [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#nested-groups)): an edge "B is a member of A"
gives every member of B a claim on A at the edge's level, at most Editor and never Manager. Core materializes
it as membership rows on the write path, so the claim is read exactly as before and no stored policy changes;
a `groups` policy on A reaches everybody nested into it. A retired group grants and relays nothing, and a
row relayed from an Add-on's group drops with that Add-on through the same provider filter. No Team gains
members through an edge, so no Core role, ladder grant or factor policy moves with nesting. A claim through
an edge is reach, not acquaintance: the readers of who may see whom count direct memberships only.

**Level claim.** What a person holds on one ladder (0.12). An Add-on has one ladder, keyed by its id; Core
keeps ladders of its own under `@phis/server/core:<qualifier>` -- so far `@phis/server/core:accounting`
(section 5):

```ts
type PhiViewerLevelClaim = {
  ladder: PhiLadderKey;   // "@phis/shop"
  level: number;          // Member 1, Author 3, Editor 7, Manager 15 (the group levels)
  duties: number;         // mask of duty bits 0..4
};
```

The claim is the effective answer -- the maximum over the person's own grant and every Team they stand in
(section 5) -- and carries neither the Admin nor the Manager rule: the evaluators apply those. Only ladders
that count on the Site (Core's own always; an Add-on's while it is enabled and available, section 7) are
claimed, and only duty bits the current manifest declares (a Core ladder declares none).

A Server Add-on never evaluates any of this itself. It declares `@phis/server/authorization:v1` and
`@phis/server/levels:v1` and receives bound objects on its request context: whether the acting user may act
on one of its rows, what level they hold in a group, whether they hold a Site access, and what level and
duties they hold on the Add-on's ladder. These answer and grant nothing. See
[SERVER_ADDONS.md](./SERVER_ADDONS.md), section 13.

## 2. Runtime authorization snapshot

The authenticated viewer response (`GET /api/v1/auth/me`, `user`; a Site's `/api/auth/me`) carries compact claims, not expanded
role names or permission lists:

```ts
{
  roleClaims: readonly PhiViewerRoleClaim[];
  groupClaims: readonly PhiViewerGroupClaim[];
  levelClaims: readonly PhiViewerLevelClaim[];
  authorizationRevision: number;
}
```

`roleClaims` carry the effective Core flags: the person's own claim OR the Core roles of every Team they
stand in (section 5). `authorizationRevision` is the Site membership's `authorization_revision`. It changes
whenever the Core role claim, a group membership, a personal level grant, or a grant or the state of a Team
the person stands in changes, and is part of authorization-sensitive cache identity. Runtime
snapshots carry only compact stable group keys; expanded group labels, descriptions, member lists, and
domain metadata remain in dedicated authorized endpoints.

The response's `area` is a separately derived landing preference (`src/lib/user-area.ts`): the first staff
Area of the registry whose `home` meets the effective Core roles (`resolvePhiCmsHomeAreaKey`), the App for a
customer and for an outstanding password change, Public for nobody signed in. It does not authorize or
prohibit Area access. Area access is evaluated through the same access policy as every other contribution.

The Areas are the registry `PHI_CMS_AREAS` in `@phis/contracts/cms` -- `public`, `app`, `admin`, `builder`,
`editor`, `accounting`, `intra` -- with each staff Area's `admits` (the Core roles that enter it) and `home`.
`src/lib/constants/cms-areas.ts` keeps no copy. `accounting` admits the Accountant and the Admin only, a
Maintainer only as an Accountant of their own or of a Team; `intra` admits every Core role, Staff included,
and is where staff work that is neither structure, content nor money. The `admin` Area is the shared Site control-plane host for Core Admin
and Maintainer viewers: Core Maintainer resolves to `admin`, while user, role and Site administration remain
protected by Core-Admin-only policies (a Maintainer reads the user list and login history, section 4, and
changes nothing). Observability and Site maintenance use the Core Maintainer policy
and are also reachable by Core Admin through the Site-superuser override.

## 3. Shared access policy

Server routes, CMS Pages, Areas, Navigation contributions, renderable artifacts, and API guards use one
policy shape:

```ts
type PhiViewerAccessPolicy =
  | { access: "anyone" }
  | { access: "anonymous" }
  | { access: "authenticated" }
  | { access: "roles"; providerId: PhiRoleProviderId; allowedRoleFlags: number }
  | { access: "groups"; providerId: PhiGroupProviderId; allowedGroupKeys: readonly string[] }
  | { access: "levels"; ladder: PhiLadderKey; minLevel?: 1 | 3 | 7 | 15; duties?: number };
```

Combined `allowedRoleFlags`, `allowedGroupKeys`, and `levels` (`minLevel` or any of `duties`) always mean OR: the viewer needs at
least one. The v1 policy does not define `allFlags`, deny flags, arbitrary boolean policy trees, or
implicit per-feature permission lists.

Evaluation (`canPhiAccessSubjectReach`) is:

1. A missing policy is `anyone`, and `anyone` always allows.
2. `anonymous` allows only an unauthenticated viewer.
3. Every other policy requires authentication; `authenticated` then allows.
4. For `roles`, `groups`, or `levels`, a viewer with the Core `Admin` role is allowed before
   provider-specific matching.
5. `groups` requires a matching group claim of that provider.
6. `levels` requires a level claim on that ladder at least `minLevel`, or holding one of `duties` (a Manager
   holds every duty). A viewer that carries no `levelClaims` is denied. The old kind `addon-roles` is
   unreadable since 0.12 (`readPhiViewerAccessPolicy` answers null): it fails closed and is refused at write.
7. `roles` requires `allowedRoleFlags > 0` and an overlapping flag in the claim of that provider.

The Core Admin override is a normative Site-superuser rule. It applies to every Site-scoped Core or
Add-on role or group policy, but it does not:

- satisfy `anonymous`;
- make an unavailable Server capability available;
- enable a disabled, missing, incompatible, or misconfigured Add-on;
- bypass an external provider's own authorization;
- grant global operator, infrastructure, or cross-Site authority.

A factual helper that asks whether a claim contains a role (`hasProviderRole`, `hasPhiBaseRole`,
`hasProviderGroup`) does not apply the Admin override. The level readers (`getPhiViewerLevel`,
`getPhiViewerDuties`, `hasPhiLevel`, `hasPhiDuty`) do: the Admin holds every level and duty of every ladder,
which is the one place that rule lives.

A Module may reference Core roles and groups, and additionally the roles and groups of its own
`serverBinding` provider. Referencing a different provider creates an undeclared second dependency and is
invalid (`isPhiAccessPolicyProviderOwned`). The Core provider is universal and does not count as a second
binding.

## 4. Core role matrix

Core keeps stable individual role flags (`PhiBaseRole`): Admin, Builder, Publisher, Author, Maintainer,
Supporter, Accountant and Staff. Every flag a person holds is their own claim OR a Team's (section 5); every
reader asks for the effective flags, in TypeScript through the snapshot and in SQL through
`phiEffectiveCoreRoleFlagsSql` (`src/db/ladder-grants.mts`): the session's factor policy, threads, user
administration, notices, the author picker. Reusable access policies are centrally declared masks in
`src/lib/authorization.ts`, not separate permissions:

A Site Admin holds no other Core role (owner, 2026-12-09): Admin passes every role check already, so a write of a
person's own Core roles that combines Admin with any other bit (Staff included) is refused -- `400 admin_exclusive` on
`/api/site/admin/users`, an error from `phis site admin` -- and never trimmed. A Team's roles are not a person's own
flags (a Team never carries Admin), so an Admin's effective access is unaffected by them.

```text
Site administration  = Admin only
Site maintenance     = Maintainer
Structure authoring  = Maintainer | Builder
Content editing      = Maintainer | Author | Publisher
Publishing           = Maintainer | Publisher
Site Media           = Maintainer | Builder | Author | Publisher
Support              = Maintainer | Supporter
Accounting           = Accountant
Accounting or support = Maintainer | Accountant | Supporter
Billing              = Accountant
Accounting settings  = Manager on @phis/server/core:accounting (asked beside Billing)
Product directory    = Maintainer | Accountant
```

Core Admin is omitted from the masks because the evaluator grants the Site-admin override centrally.
Who drafts, submits and publishes content -- Widget content apart from structure, and the content types
-- is set out in [CONTENT.md](./CONTENT.md#rights). Writing a Site translation is Publishing, because it
is live the moment it is written. Reading a Page list of an Area (`GET /api/site/cms/pages`) is open to
everybody who writes for the Site -- `Maintainer | Builder | Author | Publisher` -- because a link is picked
from it; changing a Page's path stays Structure authoring. The Site's product directory -- listing it,
releasing a publisher's terms, locking and unlocking (`/api/site/products`) -- is the Product directory
policy: the operator's catalogue, which no shop owns. Finding a member to act for -- the Site member picker,
`GET /api/site/members`, which answers a member's user id and name and never an address or a number,
however they were found -- is Accounting
or support (`PHI_ACCESS_ACCOUNTING_OR_SUPPORT`): the staff `entitlements:v1` `subjectForUser` names a
member to, so whoever may grant on a member's behalf can find them, without the Site's user list, which
stays the Site Admin's -- and anybody holding at least Editor or a duty on a ladder that counts on the Site,
who names members inside that Add-on's own staff routes (`subjectForUser` admits Editor on the calling
Add-on's own ladder too; a Marketplace Editor holding the duty "Admit vendors" names a vendor's contact). It
is not a Site access an Add-on names.
What an Add-on reads of a person through `users:v1` follows the same two accesses, field by field
(SERVER_ADDONS.md, `users:v1`): `support` reads name, e-mail and telephone, `accounting` (and a Site
Admin, through `site-admin` and the evaluator) those and the Site's addresses, the person reads all of their
own, and anybody else nothing. Without an acting person only a job, an event handler or a verified hook
reads, and only what the Site granted that Add-on (`phis.addon_users_grants`); a request nobody signed in
to reads nothing and may only write a guest's address. Writing a member's address is the person's own or
`accounting`'s. Every answer that carried personal data is in the Site's access log. A grant that includes
`name` also opens a person's file (`threads:v1` `fileOf`, then `get` and `reply` on it) to that Add-on with
nobody acting.
The routes over the same data:
- Staff's customer file, `GET /api/site/members/{userId}/file`, is Accounting or support
  (`PHI_ACCESS_ACCOUNTING_OR_SUPPORT`, the Site Admin through the evaluator). The person's fields follow the
  staff road above -- support without addresses -- and the read is written to the access log. Nobody reaches
  their own file this way (403), whatever they hold.
- The background grants and the access log, `/api/site/admin/users-access` (`GET`; `PUT` and `DELETE
  /{addonId}`; `PUT /retention`; `GET /log`), are Site Admin only (`requireSiteAdminOnlyApiContext`): granting
  an Add-on to read the Site's people with nobody acting is the Site's own decision, and a Maintainer or an
  Accountant takes no part in it.
- A member's linked sign-in providers, `GET` and `DELETE /api/site/admin/users/identities`, are Site
  maintenance: a Maintainer and the Site Admin unlink one for a member whose account belongs to this Site
  alone (`409 account_shared` otherwise), under the lockout check (AUTHENTICATION.md, "Unlinking a sign-in provider"). No member token opens them.
- The user list, `GET /api/site/admin/users` (no addresses in it), and a user's login history on the Site,
  `GET /api/site/admin/users?historyUserId=` (every session, revoked and expired ones too), are Site
  maintenance (`requireSiteMaintainerApiContext`, the Site Admin through the evaluator): a Maintainer reads
  them and changes nothing. This takes back part of the 2026-09-29 decision that kept the list to the Core
  Admin (owner, 2026-11-26). A user's record, `GET ?userId=`, which the edit Form loads, and every writing
  method of `/api/site/admin/users` stay Site Admin only; a Supporter reads neither list nor history. The
  account itself sees only its live sessions (`GET /api/v1/auth/account/security`).
- Billing documents and settlements (`billing:v1`, `payments:v1` `listSettlements`; PAYMENTS.md, sections 15
  and 16) follow the Site roles Admin and Accountant (`PHI_ACCESS_BILLING`, `requireSiteBillingApiContext`)
  and kept under their own guard rather than the Site access `accounting` (owner, 2026-11-27; since 0.12 that access no longer admits a Maintainer either):
  - one's own documents, `GET /api/site/account/billing-documents` and `POST .../{id}/open`, need a signed-in,
    enabled membership and no role, and reach only the person's own documents, never a detached one;
  - every document of the Site, `GET /api/site/accounting/billing-documents`, `.../{id}`, `POST .../{id}/open`
    and `.../{id}/retry`, and the dunning list, `GET /api/site/accounting/dunning`, are Admin and Accountant;
  - what defines billing -- the number series, `/api/site/accounting/billing-series` (`GET`, `POST`), `/{id}`
    (`PATCH`), `/{id}/close` and `/preview` (`POST`), and the billing settings with the dunning,
    `/api/site/accounting/billing-settings` (`GET`, `PUT`) -- is Accounting settings: an Accountant who stands
    at Manager on `@phis/server/core:accounting`, and the Admin (`PHI_ACCESS_ACCOUNTING_SETTINGS`,
    `requireSiteAccountingSettingsApiContext`; owner, 2026-12-09, replacing the Admin-only rule of 2026-12-08).
    Reading them is Settings as well; no daily page needs them;
  - a Supporter (and the Admin) who may work on a support ticket reads the list of its requester's documents
    while the ticket is open, `GET /api/site/support/tickets/{ticketId}/billing-documents`, without content
    and without opening a file; a Maintainer is refused there, though the Site access `support` admits one;
  - a Maintainer reaches none of it. An Add-on opens a file only for an acting person who may open it by
    these rules, and `listSettlements` answers only for an acting Admin or Accountant;
  - the file itself is served from `GET /api/site/billing-documents/{id}/file` by the signed, short-lived
    address `open` gave; nothing else opens it.
- One's own addresses on the Site, `/api/site/account/addresses` (`GET`, `POST`) and `/{id}` (`PUT`,
  `DELETE`), need a signed-in, enabled membership and no role (`requireSiteAuthenticatedApiContext`); each
  reaches only the actor's own current addresses. One's own telephone numbers are `PATCH
  /api/v1/auth/profile/phone`, guarded like the other profile writes under `/api/v1/auth/profile`.
These are also the Site accesses an Add-on asks with `hasSiteAccess`: `site-admin`, `site-maintenance`,
`structure-authoring`, `content-editing`, `publishing`, `site-media`, `support`, `accounting`. Since 0.12
`accounting` means Accountant (and Admin); there is no `intra` access word in `@phis/contracts` (a level on
the Add-on's ladder is what an Add-on asks for its staff).

Site groups follow their own split: creating a group, putting a retired group back in service, and
granting or revoking the Manager level are `Maintainer | Admin`; a group's Manager retires their group and
administers its Author, Editor and Member levels. There is no group deletion. Every group has a kind
(Team, Company, Project); only a Team carries rights (section 5). The full table is in
[GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md).

Only Core Admin may assign or remove Core role flags on a Site (the write methods of
`/api/site/admin/users`, or `phis site admin` for the operator), with one exception: Staff. A Maintainer and
the Admin make an existing account Staff (`PATCH /api/site/admin/users { userId, staff: true }`), taking it
away is the Admin's, and a save of `roles` that leaves Staff out keeps it (`staff: false` clears it). Levels
are granted separately (section 5) and grant authority only on their ladder; they never open an Area and
never grant Core user or role administration.

An account is global: one address, one password, one profile across every Site it belongs to. A Site
Admin changes those only while the account belongs to their Site alone. Once other Sites share it, the
Admin changes what is the Site's own -- membership, Core roles, enabled state -- and the write methods
refuse a new address, name or password reset with `409 account_shared`. Creating a user whose address
already has an account on another Site adds a membership and leaves the account untouched; deleting a
shared account removes only this Site's membership.

## 5. Levels, duties and Teams

Core roles say which Areas a person enters and are, inside Core, the right itself. Everything finer is a
**ladder** (0.12; `@phis/contracts/levels`). An Add-on that declares the levels it offers has one, keyed by its
id. A ladder has the group levels -- Member 1 < Author 3 < Editor 7 < Manager 15, cumulative -- and at most
five **duties**, fixed bits 0 to 4 in the manifest (`duties: [{ bit, label, description }]`, labels in the
Add-on's `sourceLocale`), for what does not fit on the ladder. Reading needs at least Member: a new Add-on is
seen by the Admin alone until somebody is granted a level.

**Offered levels** (owner, 2026-12-09). Every ladder states which of the four levels it offers, as
`PhisLadderLevels` flags -- each level by the bit it adds to the one below: Member 1, Author 2, Editor 4,
Manager 8 -- with Member always among them: an Add-on in its manifest's `levels` (exactly the levels it asks
for), a Core ladder in `PHI_CORE_LADDER_LEVELS` beside `PHI_CORE_LADDERS`. **No declaration is no ladder**: an
Add-on without `levels` asks for no level and declares no duties (its manifest is refused otherwise), does not
appear in `GET /api/site/grants`, and nothing is granted on it (`404 ladder_unknown`). A level the ladder does
not offer is not granted, to a person or to a Team (`409 level_not_offered`, `phis grant` the same), and a
manifest condition asking for one is refused. A grant of a level the ladder stopped offering stays and counts
as the highest offered level not above it (`phisEffectiveLadderLevel`; cumulative, so a Manager grant on a
ladder that now offers up to Editor counts as Editor): that is the level in `levelClaims`, `levels` policies,
`hasPhiLevel`, `levels:v1` and the Manager rule. `GET /api/site/grants/holders` marks such a holder
`inactiveReason: "level"`.

**Customers hold no level** (owner, 2026-12-09). A level or duty is granted only to somebody who is **Staff**
on the Site -- an enabled member holding any Core role, their own or a Team's (`isPhiSiteStaff`), as the
candidates list (`GET /api/site/grants/candidates`) already offered: `409 not_staff`, `phis grant set` the
same; taking a grant back is always allowed. A grant whose holder is not (or no longer) Staff stays and counts
for nothing: their `levelClaims` are empty, and the holders list marks them `inactiveReason: "staff"`. Before
this, the routes and the CLI asked only for a Site membership, and such a grant counted.

Three rules hold for every ladder and are the evaluators' (`@phis/contracts/access`), never a grant's:

- the Site's **Admin** holds every level and every duty of every ladder (a Maintainer does not);
- a **Manager** of a ladder holds all its duties;
- the effective standing is the **maximum** over the person's own grant and every Team they stand in; there
  are no prohibitions.

### Core ladders

Core keeps a ladder for one of its own functions where a Core role opens the Area and the ladder decides what
someone may do inside it. Its key is `@phis/server/core:<qualifier>` (`PHI_CORE_LADDERS` in
`src/lib/authorization.ts`); it counts on every Site, since Core's provider is always effective (section 7),
declares no duties, and is granted, listed and folded like an Add-on's ladder -- personal and Team grants,
`GET /api/site/grants`, `phis grant --ladder`. Grant surfaces name a ladder by its `label` (owner, 2026-12-09):
a Core ladder by a fixed English label (`PHI_CORE_LADDER_LABELS`, "Accounting"), translated through the
catalogue (context `Web UI label`) where a grants read is asked with `?locale=`; an Add-on's ladder by the
Add-on's manifest name (`name`, in its `sourceLocale`), else its id -- untranslated. `@phis/server/core:accounting`
offers **Member and Manager** (`PHI_CORE_LADDER_LEVELS`).
`PhiUserStanding` (`/standing`) is the contract's shape and names a ladder by its key only; a surface takes
the label from `GET /api/site/grants`. A level on it opens no Area, and it gives nobody the Site
member picker (`GET /api/site/members`), which an Add-on's ladder at Editor or with a duty does.

- **`@phis/server/core:accounting`** (owner, 2026-12-09). The Accountant enters Accounting and does the daily
  work: Taxes Journal, Report and Failed recordings; billing Documents, Dunning and To print with their acts
  (record a payment, write off, mark sent). What *defines* the accounting -- Accounting > Settings: the tax
  rates, their changes (propose, confirm, reject), the rate sources (Check now, presets, import), the tax
  registrations, the billing settings with the dunning, and the number series -- needs an Accountant at
  **Manager** on this ladder, or the Admin (`PHI_ACCESS_ACCOUNTING_SETTINGS`, `canPhiManageAccounting`,
  `requireSiteAccountingSettingsApiContext`). Below Manager it opens nothing yet. Reading those Settings is
  Settings too. Refused as an Add-on's ladder requirement is: `403 { error: "Not permitted." }`. The order and
  schedule of the rate sources (`/api/site/settings/taxes/sources/*`) are Accounting settings as well. The
  notice of a rate source's proposals (Core's notice `tax-rates-proposed`) is addressed to this ladder's
  Managers, not to every Accountant, and to the Admins only where nobody is one (TAXES.md section 3.1).

A Core ladder states the Area role it needs (`PHI_CORE_LADDER_ROLES`; `@phis/server/core:accounting`: the
Accountant), and a level on it is granted only where that role is held (owner, 2026-12-09): to a person
holding it effectively -- their own claim or a Team's, as `phiEffectiveCoreRoleFlagsSql` reads it, the Admin
counting as holding every role -- and as a Team entry only to a Team that carries it itself
(`site_team_core_roles`, the role and the entry may come in one change). Otherwise `409 { error:
"role_required" }` (a Team's answer adds `ladder`); `phis grant set|team` refuses the same. Taking a grant
back is always allowed. Nothing cascades when the role goes later: the grant stays and counts for nothing,
since every use asks for the role as well (`canPhiManageAccounting`); `GET /api/site/grants/holders` marks
such a row `inactive: true`, `inactiveReason: "role"`. The grant surfaces offer only who holds the role
(`GET /api/site/grants/candidates`, `GET /api/site/grants/teams?ladder=`). An Add-on's ladder needs no role.

### Teams

A group of kind **Team** (`site_groups.kind` 1) carries rights for its members; a Company (2) or a Project (3)
never does, and a kind this build does not know carries nothing. A Team carries:

- **Core roles** (`site_team_core_roles`), every member holds them whatever their Team level; never Admin,
  Maintainer or Staff (`PHI_TEAM_GRANTABLE_ROLE_MASK`; owner, 2026-12-09: every member of a Team is Staff
  already -- joining makes the account Staff -- so a Team carrying Staff said nothing, and a save with it is
  refused `400 invalid_team_grants`); granted by the Admin alone;
- per ladder a **highest level**, at most Editor (`site_team_ladder_grants`), a member holding
  `min(highest level, Team level)`;
- per ladder **duties**, each with the Team level a member must stand at (`site_team_ladder_duties`); the
  Team level is compared, not the capped ladder level.

A Team counts while it is in service; a retired Team carries nothing from that moment. A membership counts
toward a Team's rights while it is valid and was written by the group's own provider (`source_provider_id =
provider_id`): a Directory source's assertion puts nobody into a Team's rights. Granting to a Team, retiring
or reactivating it, and every membership change move every affected member's `authorization_revision`, and a
change of Core roles also makes their sessions look at the factor policy again.

Who administers a Team's members, name and service by kind is GROUPS_AND_STORAGE.md, "Who administers a
group": the Admin and the Team's Manager run its members (the Manager admits Staff accounts only, up to
Editor, never a Manager's row), a Maintainer creates, renames and retires it and nothing else, nobody adds or
changes themselves and everybody may leave, and putting a Team that carries grants back in service is the
Admin's.

### Group invitations

Somebody is invited into a group by e-mail address at a level up to Editor
(`POST /api/site/groups/invitations`, `PhiGroupInvitationInput`). Into a **Team** the Team's Manager and the
Admin invite; into a **Company** or a **Project** its Manager, Maintainer and Admin, and whoever meets the
`groupWriter.requires` of the Add-on the group belongs to. Only a group whose members the Site writes takes
invitations (`409 membership_refused` otherwise), a retired one none (`409 group_retired`).

The answer is always `{ status: "sent" }`: nothing about the address is looked up when inviting, so the inviter
learns nothing about accounts, which are the installation's and not the Site's. Core writes the invitation
(`site_group_invitations`, the token kept only as its SHA-256, valid seven days, used once; inviting the same
address into the same group again withdraws the open one) and sends the mail to the address -- `team_invitation`
for a Team, `group_invitation` otherwise, which also says that an account is needed -- whose link leads to the
site UI's page `/{locale}/team-invitation?token=` (its catch-all).

Limits: **20 invitations an hour** per inviter and Site, **3 a day** per group and address
(`429 too_many_invitations` with `Retry-After`).

Accepting (`POST /api/v1/auth/team-invitation/accept`, `{ token }`, CSRF-checked like the password reset; no
session needed or made) settles by the group's kind and the address.

**Company and Project:** the account that has the address (any of its addresses) and an enabled membership of
this Site is a member at once -> `{ outcome: "joined", groupId }`. Somebody already directly in the group keeps
their level; somebody who only reaches it through a member group gets a row of their own, under the group's
provider. Acceptance creates no account and no membership of the Site: without them (no account, an account
of another Site only, a disabled one) it answers `409 account_required` and the invitation **stays open** --
the person registers with that address, or adds it to their account, and opens the same link again.

**Team:**

- **no account**: an account is made for it (the address verified by the link, `MustChangePassword`), Staff on
  the Site and in the Team at the invited level -> `{ outcome: "joined", groupId }`. It sets its password
  through the existing reset flow: Core sends the `password_reset` mail at once where the Site's password
  method is on (otherwise the person signs in with a linked provider of the same address);
- **an account that is Staff on the Site** (enabled, holding a Core role of its own or a Team's) joins at the
  invited level; somebody already in the Team keeps their level -> `joined`;
- **any other account** (a customer, or not a member of the Site yet) -> `{ outcome: "requested" }`: the
  acceptance becomes a request (`PhiTeamJoinRequest`), the Site's Admins and Maintainers get the mail
  `team_join_requested`, and they decide it (`GET /api/site/groups/requests`,
  `POST /api/site/groups/requests?id=` with `{ decision: "approve" | "decline" }`). Approving makes the
  account Staff on the Site (a membership is made where it has none) and puts it into the Team at the invited
  level, in one transaction; nobody decides their own request.

States: 1 sent, 2 joined, 3 requested, 4 approved, 5 declined, 6 revoked (3 to 5 for a Team only); an
invitation past `expires_at` is refused (`410 invitation_expired`) and listed as `expired`. Whoever may invite
into a group lists its invitations (`GET /api/site/groups/invitations?groupId=`) and withdraws an open one
(`DELETE ...?groupId=&id=`). Joined, approved, declined, revoked and expired invitations are deleted 30 days
after they ended (job `group-invitations.prune`, `phis maintain --task group-invitations`); a waiting request
is kept. The holder of a link reads what it is about without an account
(`GET /api/v1/auth/team-invitation?token=`, in the form-preview shape: `{ ok: true, status: "open", preview }`,
`preview` being `{ team }`, `{ company }` or `{ project }` with the group's name, else `{ ok: false, code }`
with `invalid_token`, `invitation_unknown`, `expired`, `closed` or `account_required`). Acceptance refusals
answer `{ ok: false, code, error }`: `invalid_token`, `invitation_unknown`, `invitation_expired`,
`invitation_used`, `invitation_revoked`, `group_retired`, `account_required`.

### Support queues

A Support queue routes to a group of kind Team, and the reader's level in that group says what they do with
its tickets (`lib/support-reach.ts`): **Member** reads (the listing, the ticket, its events, tasks, billing
documents and forward targets), **Editor** works it (changing it, assigning or moving it, tasks, forwarding,
linking, opening a ticket in that queue, and answering in its conversation -- a queue member below Editor
reads the conversation and does not write in it), and the queue's **Manager** also renames the queue
(`PATCH /api/site/support/queues/{id}` with `{ name }` alone). A ticket in triage (no queue) is worked with
the Supporter role, as before; Admin and Maintainer hold every queue at Manager. The listing answers the level
per row (`queueLevel`), and a Supporter lists only the queues they stand in, each with `level`. Where a queue
routes, its order, its Entry flag and retiring it, and creating queues, stay Maintainer and Admin. Working
below Editor answers `403 queue_level_too_low`; a ticket out of reach still answers `404`.

### Granting

| What | Who |
|---|---|
| A personal level or duty (`PUT/DELETE /api/site/grants/personal`) | the Admin, anything; the ladder's Manager up to Editor and every duty, never Manager and never a Manager's grant |
| A Team's Core roles (`PUT /api/site/grants/teams`) | the Admin |
| A Team's ladder entry (same route) | the Admin; the ladder's Manager for that ladder, up to Editor |
| Anything to oneself, or to a Team one stands in | nobody (the operator's `phis grant` stands above the Admin) |
| A level on a Core ladder (`PHI_CORE_LADDER_ROLES`) | as above, and only to a person holding the ladder's Area role (own claim or a Team's) or to a Team carrying it -- the operator too; taking back always |
| Any level or duty | only a level the ladder offers (`levels`), and to a person only if they are Staff -- the operator too; taking back always |

The routes answer refusals as `403 { error }` (`self`, `not_permitted`, `level_too_high`,
`manager_is_admins`), `404 ladder_unknown`, or `409` -- `level_not_offered` (the ladder does not offer the
level; a Team's answer adds `ladder`), `not_staff` (the person is not Staff), `role_required` (the person lacks a
Core ladder's Area role; a Team's answer adds `ladder`) -- never with what would have been needed. These are
asked only once the caller may grant at all, in that order. Reads:
`GET /api/site/grants` (the counting ladders, each with its `label`, the levels it offers (`levels`), its `levelDescriptions` (a sentence per offered level), its duties
and what the caller may grant;
`?locale=` translates the level descriptions and the duties' label and description from the Add-on's `sourceLocale` through the catalogue,
and Core's ladder labels from English), `GET /api/site/grants/holders?ladder=` (the ladder with its `label`, the
same `?locale=` and its `levels`, and each row with `self` for the caller's own and `inactive` with
`inactiveReason` for a holder whose grants do not count as granted: `"staff"` not Staff, `"role"` without a
Core ladder's Area role -- both count for nothing -- and `"level"` granted a level the ladder no longer offers,
counted as the highest offered one below; `level` is the effective one), `GET /api/site/grants/teams`
without `groupId` (the Teams in service, `{ id, name, kind }`, for whoever may read Team grants -- a ladder's
Manager picks a Team from it without the Maintainer's group list; `?ladder=` a Core ladder: only the Teams
carrying its role), `GET /api/site/grants/candidates?ladder=&q=` (Staff of the Site, for a
ladder's Manager; on a Core ladder only those holding its role, or the Admin), `GET /api/site/grants/standing?userId=` and `GET /api/site/grants/teams?groupId=`. Where a
standing comes from is answered as `PhiUserStanding` ("Accountant through Team Accounting"); user
administration answers it with a user's record. The operator uses `phis grant show|set|remove|team`.

### What an Add-on declares

The levels its ladder offers (`levels`, see "Offered levels"; without it the Add-on has no ladder). A
`site-user` route and every command name an **Area** of the registry and, in a staff Area, a requirement
`requires` -- an any-of list of `{ ladder, minLevel }` and `{ ladder, duty }`. A route or command in Public or
the App states none: customers hold no level, and staff work never sits behind a customer's door. Core checks
both before the handler runs: the effective Core roles must enter the Area (`canPhiCoreRolesEnterArea`) and
one condition must hold (`meetsPhisLevelRequirement`). A level never opens an Area. Queries, slots and
`groupWriter` state only `requires` (queries also `alsoAllowedBy`, inserts `ownerParameter` with `ownerDuty`),
because they also run from jobs, events and hooks, where no person acts and the requirement is not asked.
Finer rules in a handler ask `levels:v1` (`level()`, `hasDuty()`, `duties()`). The full Add-on side is
SERVER_ADDONS.md, "Areas and levels".

## 6. Site-scoped persistence

Core role flags are stored in `phis.user_site_role_claims`:

```text
user_site_role_claims
├── user_id
├── site_id
├── provider_id
├── role_flags     INT, > 0
├── created_at
└── updated_at
```

The primary key is `(user_id, site_id, provider_id)`. The row references the Site membership
`(user_id, site_id)` and is deleted with it. The Core role assignment is the row whose provider is
`@phis/server/core`. A zero assignment is represented by deleting the row; runtime resolution still
materializes the authenticated viewer's effective Core claim with zero flags. Core writes only the Core
provider's row.

Levels and Team rights are stored in `phis.site_ladder_grants` (person, Site, `ladder_key`, level, duties),
`phis.site_team_core_roles`, `phis.site_team_ladder_grants` and `phis.site_team_ladder_duties` (section 5).
`ladder_key` has no foreign key on purpose: a ladder is not an Add-on row, and a Core ladder
(`@phis/server/core:accounting`) is stored the same way. Group invitations are `phis.site_group_invitations` (token hash, address, group, level, state).

Provider-qualified group claims use the one normalized `site_groups` and `site_group_members` path from
[GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md). Core role and group membership writers increment the
Site membership's `authorization_revision`; Modules and Add-ons never maintain an independent
effective-membership table.

Claims are written only through authorized `@phis/server` routes and CLI commands. Site Modules and
Add-ons never write authorization tables directly.

## 7. Provider lifecycle

Claim effectiveness requires the provider to be `available` in the Site's capability snapshot: installed,
registered, globally enabled, Site-enabled, compatible, and correctly configured. Core's own provider is
always effective.

- A role flag claim of an unavailable provider is omitted from the effective claims.
- A group claim is omitted when the group's provider or the membership's source provider is unavailable,
  when the group is retired, or when the membership has expired.
- A level claim on an Add-on's ladder is omitted when the Add-on is not enabled globally or available for the
  Site, and a duty bit the current manifest no longer declares is dropped from `levelClaims` and from
  `levels:v1`. A Core ladder's claim is always effective.

Disabling or removing an Add-on keeps its persisted rows; re-enabling a compatible provider restores
them. `phis addon purge` deletes every grant on the Add-on's ladder, personal and Team, and retires its
groups. Core-owned groups
remain effective when an optional Groups administration Module is disabled, because that Module is UI,
not the security authority.

## 8. Enforcement

One pure evaluator, `canPhiAccessSubjectReach` from `@phis/contracts/access`, implements this policy
contract. It is compiled once and used by `@phis/server` (as `canPhiViewerAccess`) and by `@phis/ui` for:

- Site **Area** access;
- Navigation projection;
- server-rendered artifact filtering;
- Site API guards;
- client display helpers.

**Not for route resolution, and not per Page.** An Area decides who may enter it; inside one, every
viewer it admitted reaches the same addresses. A route that resolved differently per reader made the
compiled route table, a stored Page reference and the Area's own front door three answers instead of
one, and it protected nothing: a script asks an API, never a Page. A Module that must not show a given
person what its Page holds returns a different tree, and refuses the matching operations here.
`@phis/ui` ACCESS.md section 5 states the same rule from the rendering side.

Client evaluation is presentation only. Every state-changing or protected read API must enforce this
policy server-side; that enforcement is the boundary, and it is the only one.

CMS write validation (`src/lib/cms/write-validation.ts`) checks the policy object in render-block config,
in Command Toolbar button config, and in a Page's `accessPolicy`. A stored Page policy is validated and
persisted but no longer decides whether the Page is routed -- see above; what it may still narrow is an
artifact inside it. An explicitly present malformed policy
makes the write invalid; it is never normalized to public access. The validator accepts every shape in
section 3 and refuses anything else, by reading the policy through `readPhiViewerAccessPolicy` from
`@phis/contracts/access` rather than restating the shapes: the provider id, the group keys, the ladder, the
level and duties, and `allowedRoleFlags > 0` are checked exactly as the evaluator's own reader checks them. A
Page's `accessPolicy` is stored as that reader returns it, with each group key once.

A stored policy states a requirement, not a fact about the Server. Whether the named provider is
installed, enabled for the Site, compatible, and correctly configured is decided on every read
(section 7), so a policy naming an Add-on that is absent is **accepted at write and matches nobody at
render**: its claims are simply not among the viewer's, so the surface is hidden until the Add-on is back,
apart from the Core Admin override. Refusing it at write would instead make the Page unsavable for as
long as the Add-on is off and lose what the author stated. Module artifact minima and provider ownership
are resolved by the compiled `@phis/ui` Module catalog, while `@phis/server` remains the authority for
claims and protected API operations.

Role-specific convenience guards may exist, but they must delegate to the shared evaluator and must not
reproduce independent `allowAdmin`, `allowMaintainer`, or similar decision logic.

## 9. Responsive visibility

Viewport visibility is not authorization. `@phis/server` may persist the shared viewport flag matrix, but
it must never use viewport or user-agent detection to grant API, Area, Page, or role access. The
normative display policy and inheritance rules live in `@phis/ui`.
