# Phi Authentication Contract

This document is the server-side contract for Site authentication, global Phi user identity,
authentication-method policy, account linking, Site sessions, and bootstrap recovery. Authorization starts
only after this contract has established a Site session and follows [AUTHORIZATION.md](./AUTHORIZATION.md).
The presentation side -- the `@phis/ui/auth` Module, its Areas, the Auth UI provider, and the Account
Widget -- is specified in [phis-ui AUTHENTICATION.md](https://github.com/phis-dev/phis-ui/blob/main/AUTHENTICATION.md).

Email-address upserts, a browser session owned by an external commerce system, and UI-owned
authentication decisions are not identity or session paths. The schema is defined by `scripts/sql/001_create_phis.pgsql`; table columns are
described in [DB.md](./DB.md).

Platform-operator authentication under `/api/operator/*` is a separate infrastructure boundary and is
not covered by this Site-viewer contract. An operator session is a signed cookie that lives 30 minutes, can be
refreshed, and ends eight hours after the sign-in at the latest.

## 1. Ownership and trust boundaries

`@phis/server` Core is the authentication authority. It owns:

- global Phi users, verified email addresses, credentials, external identities, and Site memberships;
- Site authentication policy and provider-installation validation;
- password verification, OAuth 2.0/OpenID Connect callbacks, TOTP, passkeys (WebAuthn), recovery codes,
  account linking, and session creation or revocation;
- CSRF protection, OAuth state, nonce, PKCE, redirect validation, rate limiting, and audit events;
- the common first-party adapters for password, passkeys, Google, Apple, GitHub, Microsoft identity
  platform, TOTP, e-mail codes, and recovery codes. SMS OTP is a reserved method key with policy fields
  but no adapter; the design of what is missing is in [AUTHENTICATION_PLANNED.md](./design/AUTHENTICATION_PLANNED.md).

The first-party Site/client Auth Module is `@phis/ui/auth`. It owns presentation and browser
orchestration only. It may render login, registration, challenge, enrollment, recovery, and Site Auth
settings surfaces, but it never validates provider tokens, verifies credentials, decides account
identity, or creates sessions.

The first-party Auth Module binds to Core. A third-party replacement using only the standard Auth API also
binds to Core; only a replacement requiring a new server authentication capability binds to its one
audited Add-on.

Authentication is not a required Site Module. A Site may disable or replace every authentication UI
contribution. Doing so never disables Core session validation or authorization for an already issued
session, and it never installs a hidden fallback UI.

A third-party Site Module may replace the first-party Auth Module UI while continuing to use Core Auth.
A new server-side authentication protocol or identity authority requires an audited Server Add-on bound
to that Module. A Module alone must never receive credentials, load secret material, or become a second
session authority. Every successful Add-on authentication still resolves to one Core-owned Phi user,
Site membership, and Site session.

## 2. Global user identity and Site membership

`phis.user_accounts.id` is the single global Phi user id. One logical Phi account keeps the same user id
across every Site.

Site access is represented only by `phis.user_site_memberships(user_id, site_id)`. The membership owns
Site-local account state such as enabled or disabled access, consent, last login, authorization revision,
and role claims. A user without a membership for the current Site is not an authenticated member of that
Site.

The target model therefore has these hard rules:

- `user_accounts` stores no Site list and has no home-Site identity rule;
- a global user row does not itself permit login on any Site;
- adding a Site never creates a second global user merely because the Site is new;
- one Site may admit an existing global user according to its registration or invitation policy;
- sessions are always Site-scoped and never imply automatic cross-Site SSO;
- Site role claims remain separate from identity and follow `AUTHORIZATION.md`.

Commerce and other external customer records are Site-scoped relations. A value such as a Medusa
customer id belongs in a `(user_id, site_id, provider)` relation, not on the global `user_accounts` row.
Core keeps no such relation itself since the built-in Medusa integration was removed (2026-11-24): an Add-on
that binds external customers keeps the binding in its own tables, learns of a new account from
`user.registered` and reads the person through `users:v1`. Registration never hands a password to anything
but Core.

## 3. Durable identifiers and email addresses

An external identity is keyed by the provider's stable `(issuer, subject)` pair. For OpenID Connect,
these are the validated `iss` and `sub` claims. A non-OIDC adapter must define an equivalent stable
issuer and durable provider user id; the GitHub adapter, for example, uses GitHub's durable numeric user
id as `subject`, never the mutable login name.

Display name, username, access token, provider installation, client id, and email address are not
external identity keys. One global user may own several external identities and several verified email
addresses. One external identity may belong to exactly one global user.

`phis.user_emails` is the durable email relation. Normalized email addresses are globally unique across
Phi users; registration workflow snapshots remain outside that table until the address is accepted as a
durable account address. Verification state, primary-address state, and source are explicit. Email is a
contact and account-discovery attribute, not proof of identity by itself.

`phis.user_auth_identities` maps a unique `(issuer, subject)` to one `user_id`. The provider installation
used for a login is validated for the current Site before this global mapping is resolved. This permits
several Site-specific provider clients to resolve to the same Phi user while preventing a client or
audience accepted for Site A from being replayed as a login for Site B.

## 4. Persistence model

Authentication uses these relations:

- `user_accounts`: global identity, global flags, locale preference, and timestamps;
- `user_emails`: global user, normalized address, verification time, primary flag, source, and timestamps;
- `user_password_credentials`: one current password hash and credential-change metadata per user;
- `user_auth_identities`: global user plus stable issuer and subject;
- `user_site_memberships`: the unique global-user/Site relation and Site-local state;
- `user_site_role_claims`: Site- and provider-scoped authorization claims;
- `site_auth_config`: one versioned Site JSON document containing policy, enabled method/stage
  combinations, order, presentation, and non-secret provider installation configuration;
- `user_auth_factors`: Site-scoped passkey, TOTP, recovery-code and e-mail-code enrollments with a compact
  numeric factor type;
- `auth_email_codes`: the one live e-mail code of a session and purpose, encrypted;
- `user_sessions`: Site membership, hashed session secret, authentication time, assurance level,
  workflow state (`auth_state`), the accepted Site policy revision, method keys, preserved `next` path,
  expiry, revocation, and request metadata;
- `auth_transactions`: short-lived, one-use provider, link and passkey-challenge transactions with hashed
  state and nonce and an encrypted payload;
- `user_password_reset_tokens`: hashed, expiring, one-use reset tokens per Site membership;
- `registration_intents`: pending registrations awaiting email verification.

Provider secrets, TOTP seeds, recovery codes, reset tokens, session secrets, and one-time codes are never
stored in plaintext. A provider installation stores only an opaque secret reference where the deployment
secret system is authoritative.

## 5. Site authentication policy

Every authentication decision resolves a trusted Site before reading method policy. The Site comes from
the server-owned host/request context or a server-to-server Site binding; a browser query parameter,
posted Site id, OAuth callback parameter, or provider claim must never select it.

The methods array in `site_auth_config.config` configures each `(methodKey, stage)` independently. It
controls whether the combination is enabled, its order, its public label/icon metadata, and its provider
installation key where applicable. The supported stages are:

- `primary`: establishes the initial authenticated user;
- `second-factor`: completes a configured multi-factor login;
- `step-up`: raises assurance for a sensitive action or privileged session;
- `recovery`: restores access after the normal method is unavailable.

Method and stage are separate. The allowed stages per method key are fixed by `PHI_CORE_AUTH_METHODS`
(`src/lib/site-auth/contracts.ts`): password and Google/Apple/GitHub/Microsoft login are `primary` or
`step-up`; a passkey is `primary` (passwordless sign-in), `second-factor` or `step-up`; TOTP is
`second-factor` or `step-up`; recovery codes are `recovery` only. `email-otp` is implemented at
`second-factor` ("Email codes"); its other stages and the reserved key `sms-otp` carry stage definitions but no
adapter. A new Site has `totp`, `passkey` and `email-otp` on at `second-factor`.

The public Auth manifest exposes the Site's `passwordMinLength` and only currently usable method keys, stages, order, presentation metadata,
and same-origin start actions. It exposes no client secret, secret reference, raw provider-installation id,
TOTP seed, policy-internal trust decision, or account-existence signal.

Site policy also owns:

- registration mode: `disabled`, `invite-only`, or `automatic`;
- existing-account linking mode: `disabled`, `verified-email-confirm`, or `verified-email-auto`;
- whether privileged-account automatic linking is explicitly allowed, defaulting to `false`;
- the shortest password the Site takes (`passwordPolicy.minLength`, 10 to 64, default 10), how long a
  sign-in lasts (`sessionPolicy.lifetimeDays`, 1 to 90, default 14) and whether recovery codes are issued and
  accepted (`recoveryPolicy.recoveryCodes`, default on). A stored value of the wrong type or out of range is
  an error. There is no passkey policy: user verification is always required;
- the factor rules: per audience (staff, customers) a level and an optional grace deadline ("Factor levels");
- provider restrictions such as Google hosted domains or GitHub organizations;
- approved callback origins and relative post-authentication destinations.

Global identity existence never enables that identity's method on another Site. Site A may offer Apple
and Google while Site B offers password only.

## 6. Provider installation and callback flow

In v1, each Site operator registers the Site with Google, Apple, GitHub, Microsoft identity platform, or
another provider and records the exact callback URI required by that provider. The Site Auth settings
flow stores the public client metadata and writes or rotates the secret through a server-only secret path.
Provider registration is a deployment/configuration step; an OAuth callback is not a webhook.

Provider installations and enabled login methods are separate Site configuration. A stable installation
contains its provider kind, public client id, opaque write-only secret reference, provider-specific
restrictions, enabled state, exact callback URI, and validation/test status. More than one installation of
a provider kind is permitted. Core derives the fixed issuer/discovery rules for built-in providers;
arbitrary browser-supplied issuer URLs are not trusted configuration. Microsoft configuration uses the
Microsoft name and an explicit `common`, `organizations`, `consumers`, or concrete-tenant policy.

Microsoft sends no `email_verified`, so Core decides itself whether its email is verified
(`isMicrosoftEmailVerified`, `src/lib/site-auth/provider-flow.ts`): a personal account (consumer tenant
`9188040d-6c67-4c5b-b112-36a304b66dad`) is, because Microsoft confirms that address when the account is
made; a work account only with the claim `xms_edov` true, Microsoft's statement that the tenant owns the
email's domain. A tenant admin can set any address on a user, so a work account's email is never trusted
on its own (the "nOAuth" takeover). `xms_edov` is an optional claim: add it to the ID token under the app
registration's Token configuration, or work accounts can neither register nor link by email and sign in
only where their identity is linked already.

An installation's provider settings are written in one place, `buildAuthInstallationConfig`
(`src/lib/site-auth/installation-catalog.ts`), which both the create and the update route go through
and which the Admin Form reaches through those routes. The settings are the requested `scopes`, the
login `restrictions`, the OAuth `prompt` (Google and Microsoft), the Microsoft `tenant`, Apple's
`teamId` and `keyId`, and `trustedEmailLink`, the per-installation half of verified-email auto-linking. A restriction is stored under the name its
provider is narrowed by, declared as `restrictionKey` in the provider catalog: Google is narrowed by
hosted domain against the `hd` claim, GitHub by active membership of an organization. Apple and
Microsoft declare none, and a setting a provider has no use for is refused rather than stored. Empty
clears a setting, and the provider flow then asks for its own default scope -- `read:user user:email`
at GitHub, `openid email name` at Apple, `openid email profile User.Read` at Microsoft (a delegated Graph permission that needs no admin consent, there for the profile import), `openid email profile` at Google. A GitHub
organization restriction also needs `read:org` among the scopes, because the membership is read with the
login's own token.

Apple issues no client secret. An Apple installation stores the `.p8` signing key from the Apple
Developer account as its secret, normalized to a PKCS #8 PEM on write (a password field drops the line
breaks, and a paste that is no P-256 key is refused), and its Team ID and Key ID as settings. Every
token request signs a client secret from the three: an ES256 JWT with the Key ID as `kid`, the Team ID
as issuer, the Services ID (the installation's client id) as subject, `https://appleid.apple.com` as
audience, valid five minutes (`src/lib/site-auth/apple-client-secret.ts`). The provider catalog marks
this as `signingKeyMode`, and the Test reports a key or id that cannot sign.

Apple returns a login that asks for the email scope only as a form post (`response_mode=form_post`) from
its own page. The flow cookie is SameSite=Lax and is not sent on that cross-site POST, so
`POST providers/apple/callback` redeems nothing: it answers `303` to the same callback path with `code`,
`state` and `error` in the query, and the browser's top-level GET carries the cookie and is checked like
every other callback. The ID token is not carried on. The name Apple posts on a first login travels
only in a sealed, ten-minute `HttpOnly` cookie that the GET reads and clears (see the profile paragraph
below), never in the redirect's address.
`scripts/validate-auth-installation-config-keys.mjs` holds both halves of that: every setting the
provider flow reads is written there, and nothing is written that nothing reads.

When an account is created through a provider sign-in, Core reads what the provider supplies once and
stores it (`src/lib/site-auth/external-profile.ts`, `external-profile-apply.ts`). It does so only at that
creation: never at a later sign-in and never when an existing account is linked, so a field the person
clears does not come back. Only empty fields are written. Google and Microsoft give `given_name` and
`family_name` as first and last name; GitHub gives one `name`, which becomes the display name and is never
split; Apple gives a name only on the first callback. A Microsoft ID token carries the two names only as
optional claims, so when they are absent and the installation's own scopes include `User.Read` (the default scopes include it), the name is read from Graph `/me` during that sign-in. The picture (Google `picture`,
GitHub `avatar_url`, Microsoft Graph `/me/photo/$value` with `User.Read`) is taken only where the Site's
User Space is available and the person has no avatar on the Site: Core downloads it server-side from a
fixed host per provider within a size and time limit, checks the bytes like any upload, stores it as an
Asset of the person's own User Space (quota applies), and binds it as the avatar; it is never linked to.
All of this runs after the session exists; a failure is logged and never affects the login. The Graph
token lives only in memory for that step and is not kept in a link confirmation.

The provider flow is:

1. The browser starts a method through the Site's same-origin Auth endpoint.
2. Core resolves the trusted Site, enabled method, and active provider installation.
3. Core creates an opaque, expiring, one-use transaction containing the Site id, installation id, hashed
   state and nonce, PKCE verifier where applicable, and a validated relative `next` destination. The
   state also goes to the starting browser in an `httpOnly` cookie, so the callback can tell the
   browser that began the flow from one that was merely handed its URL.
4. The browser is redirected to the provider, where the user authenticates and grants any requested
   consent.
5. The provider redirects to the registered callback with an authorization code and state.
6. Core refuses the callback unless the state in the URL is the one in that browser's cookie, then
   consumes the transaction, exchanges the code server-side, validates issuer, audience/client,
   signature, expiry, nonce, PKCE, and provider-specific requirements, then resolves `(issuer, subject)`.
7. Core resolves or links the global user, applies the current Site membership policy, completes any
   required challenge, and only then issues a Site session.

Login-only provider tokens are discarded after identity resolution. Persistent tokens used to access a
provider API belong to a separately authorized integration/Add-on contract and encrypted token store;
they must not be retained merely because the provider was used for login.

Standards-compliant protocol libraries such as `openid-client` may implement OAuth/OIDC mechanics inside
Core, but a library's user adapter, database model, session model, or framework middleware is not the Phi
identity contract.

## 7. Registration and account linking

Identity resolution is transactional and follows this order:

1. If `(issuer, subject)` already exists, Core uses its linked global user.
2. If that user has a current Site membership, Site policy and any required factor determine whether a
   session may be issued.
3. If the user has no current Site membership, the Site's registration/invitation policy decides whether
   that membership may be added. Core does not create a second user.
4. If the external identity is new and supplies no provider-verified email, Core requires an explicit
   verification or authenticated linking flow before creating or linking an account.
5. If it supplies a provider-verified email with no Phi match, Core may create the global user and Site
   membership only when registration policy permits it.
6. If exactly one existing verified Phi email matches, Core must not create a duplicate user. It either
   links safely under the configured policy or returns a non-enumerating `link_required` workflow.

`verified-email-confirm` requires the user to prove control of an already linked method, complete a
separate verified-email challenge, or use an authorized recovery/bootstrap flow. `verified-email-auto`
may link without that extra prompt only when all of these conditions hold:

- the provider response and token are fully validated for the current Site installation;
- the provider is explicitly trusted by Site policy for verified-email linking;
- the provider supplies an explicit verified-email assertion normalized to exactly one verified Phi
  email;
- the external identity is not linked to another Phi user;
- the target user and Site membership state permit login;
- the account is not privileged on any Site, unless privileged automatic linking was explicitly enabled.

After a validated provider callback resolves `link_required`, Core stores the validated external identity
only in an encrypted, expiring, one-use `step-up` transaction. The browser receives a host-bound HttpOnly
confirmation cookie, not the provider claims, candidate user id, or email. `POST
/api/auth/providers/link/confirm` proves an already linked method, consumes the transaction even when the
proof fails, revalidates the Site membership and identity collision, links the identity, and only then
starts the normal Site assurance/session flow. An expired or failed confirmation requires a fresh provider
login. The UI returns to the normal Login Widget with a non-enumerating failure message and preserves the
validated `next` destination; it must not leave the user in a consumed confirmation state. The first v1
confirmation mechanism is the existing password; passkey and other linked-method proofs extend the same
transaction without changing the account-linking decision.

Core Admin and other privileged accounts default to confirmation with an existing method, step-up, or
`phis` CLI recovery. Email equality alone never moves an existing external identity, merges two users,
or overrides a disabled account.

Concurrent registration/link attempts must serialize on the unique email and external-identity keys. A
conflict is re-resolved under the same rules; it must not create a second user.

## 8. Passwords, passkeys, factors, and recovery

Password credentials are global user credentials whose availability is controlled per Site. Password
hashing, verification, rehash policy, reset-token consumption, and session revocation are Core-only
operations. Login and recovery responses must not disclose whether an email or account exists. A password is
at least as long as the Site's `passwordPolicy.minLength` when it is set (registration, reset, profile change;
`400 password_too_short` otherwise; the operator's CLI is not bound by it); passwords already stored are not judged again. While the Site has the
password method off, the registration form is refused as well.

The password reset mail goes to any account of the Site, one without a password included: for an account
that only has sign-in providers it is how it sets its first password. Where the account holds a passkey on any
Site of this Core, the mailed link alone does not set a password on any Site: the password is the account's, so
a Site without the passkey would otherwise open the one that has it. `password/reset/confirm` on the Site of the
link then wants either `passkey`, the browser's response to the options of `POST password/reset/passkey-options`
(`{ token }` answers `{ options }` for a passkey of this Site's current host, `null` where it holds none), or a
session of the same account on this Site that signed in with a passkey or linked provider within the last ten
minutes. The age counts from the sign-in itself (`user_sessions.created_at`); a session that a changed policy
re-checks does not become recent again. Without a proof the answer is `403 proof_required`, or `403
proof_unavailable` where this Site can take none from the account (no passkey of it here, no linked provider the
Site offers); its text sends the person to the Site where the passkey is set up or to an administrator and names
no Site. The link stays good either way. The request step answers the same for every address.

Somebody who has lost the passkey and has no linked provider needs "Reset second factor" by an Admin of the
Site that holds it, or by the operator (`phis user reset-second-factor`). A reset of the second factor on a Site
that does not hold the passkey changes nothing about this.

**Accepted risk: registration password.** A later registration of the same, still unconfirmed address
replaces the pending one and its password. Somebody who registers an address after its owner, before the
owner confirms, therefore sets the password of the account the owner then activates with the newest link.
The owner notices at the next sign-in and recovers with a password reset; Core does not ask for the password
again at confirmation.

TOTP enrollment is Site-scoped. Core creates the secret and `otpauth` payload; the Auth UI may render its
QR code and manual setup key. The `otpauth` payload names the account by the person's normalized email address
(the address they sign in with, not the user id) and carries the Site name as issuer, so the authenticator app
lists it by a name the person recognises. Enrollment becomes active only after the user confirms a valid six-digit
code. Recovery codes are generated once, displayed once, stored only as hashes, and consumed atomically.
A set holds ten codes, each with its position 1 to 10 (`factor_data.position`); every answer that carries
codes lists them in that order, so the first is code 1, and a printed list and the status below name a
code alike. `GET account/security` reports the set as `recoveryCodes: { total, remaining, used: [{
position, usedAt }] }` -- the used ones by position, in that order -- or `null` where the person has none
or the Site has recovery codes off;
the codes themselves are never shown again. `POST account/recovery-codes/regenerate` answers `{
recoveryCodes: string[] }`, ten new codes, and every earlier code, used or not, stops working in the same
transaction. It takes a complete session of a person with a confirmed second factor (an authenticator app,
a passkey of the Site's current host or the e-mail code; `409 second_factor_required` otherwise), the proof
below ("Adding a
factor needs proof"), CSRF, and at most five a
minute per session and per account (`429 too_many_attempts` with `Retry-After`). With recovery codes off no
codes are issued, a recovery code answers no challenge (`403 recovery_codes_disabled`, regeneration alike)
and `GET workflow` says `recoveryCodes: false`; stored codes count again once the Site switches them back on.
Every replacement of a
set -- this one, a confirmed TOTP, a first passkey -- locks the person's Site membership first, so two of
them run one after the other.

An administrator who asks for a password change sets `PhiUserAccountFlag.MustChangePassword` and ends
the person's sessions on that Site. A session of an account carrying the flag authorizes nothing but the
change: `GET /api/v1/auth/me` answers it with `mustChangePassword: true`, and the password change, the
sign-in workflow and logout accept it; every other reader of the session sees none. The Site shows the
password change in front of whatever page was asked for. Changing the password, in the Profile or by a
reset link, clears the flag.

Passkeys are WebAuthn credentials scoped to the Site: the relying-party id is the host of the Site's
public URL and the expected origin its public origin, both read from the Site when a ceremony runs.
Each passkey stores the RP id it was registered for, so a Site that moves to another host keeps the rows
but they no longer sign in (`flags` bit 4 in the passkey list). Registration asks for a discoverable
credential with user verification, attestation `none` (synced passkeys are welcome; their backup-eligible
and backed-up bits are stored), and excludes the person's existing passkeys. Every challenge is an
`auth_transactions` row: only its SHA-256 is stored, it lives five minutes, it is bound to its ceremony
(`register`, `second-factor`, `sign-in`) and, where one exists, to the session that asked, and one
conditional update spends it before the response is checked. Assertions require user verification; the
signature counter may not go backwards (a counter that stays 0 is accepted, as synced authenticators
report), and the stored counter is advanced only where it is still the one the assertion was checked
against. A passwordless sign-in names no account up front (no `allowCredentials`, so Conditional UI
works); the authenticator's user handle has to match the credential's.

A second-factor challenge takes at most ten attempts a minute and thirty an hour per account (`429
too_many_attempts` with `Retry-After`); authenticator codes, passkeys and e-mail codes share that budget,
recovery codes have one of their own. An account that reaches the hourly limit is told by mail (occasion
`second_factor_limit`), at most once an hour.

A passkey verified with user verification is a second factor on its own: a passkey sign-in completes
under any factor policy, and a passkey after a password answers the second-factor challenge.

A new Site offers passkeys from the start: the default `site_auth_config` enables `passkey` at `primary`
(passwordless sign-in) and at `second-factor`; `PATCH admin/passkey-method` switches either off. A
person's first passkey on a Site brings ten recovery codes where they have no unused ones -- generated,
hashed and shown once exactly as with a confirmed TOTP, in the `recoveryCodes` field of
`account/passkeys/register/verify` -- so a person who signs in with a password and is challenged for a
passkey they have lost answers with a recovery code (`workflow/verify`, `methodKey: "recovery-code"`).
`passkey/login/options` and `passkey/login/verify` are limited per client address (30 and 10 a minute;
`429 too_many_attempts` with `Retry-After`), never per Site: nobody is known at that door yet.

A person removes their own TOTP, passkey or e-mail code with `DELETE account/factors/:factorId`. An
unfinished TOTP enrollment always goes. Where the Site requires a second factor of this person, the last
usable one that meets the level stays (`409 last_required_factor`; an e-mail code the Site has switched off
is not usable, and none meets `strong-second-factor`); the last passkey of an account that has neither a password of its own that
the Site accepts (one still to be changed is none) nor a linked identity of a provider the Site offers, with the
issuer its installation asks for, stays as well (`409 last_sign_in_method`).

### Email codes

The codes an Add-on has visitors confirm an address with (`email-proof:v1`, SERVER_ADDONS.md) are another
table and no way to sign in.

Method `email-otp` at `second-factor`: a member turns it on once per Site, and a code sent to the account's
primary address then answers the second step. A code is six digits, lives ten minutes (for a sign-in at most
until its challenge lapses), takes five tries, counted before the comparison, and works once. It belongs to
one session and purpose (sign-in, enrolment) and to the address it was sent to: another browser cannot use
it, and after an address change it is dead. The factor itself follows the new address. A new code replaces
the old one. `phis.auth_email_codes` holds it encrypted under the runtime key; the outbox row names that row
and never the code, no subject carries it, and a mail whose code expired, was used or replaced is dropped.

**The code rests** while the account has an authenticator app or a passkey the Site can check: it is neither
offered nor accepted, on every level. The mailbox can reset the password, so accepting it beside an app would
make the mailbox alone enough. Losing the app or passkey is answered by a recovery code or a reset, as before.

| Route (`POST`, under `/api/v1/auth`) | Body | Answer |
|---|---|---|
| `workflow/email/send` | `{ purpose: "sign-in" \| "enrolment" \| "proof", resend }` | `{ sentTo, expiresAt, resendAfter }` |
| `workflow/email/enroll` | the proof below | as `send` |
| `workflow/email/confirm` | `{ code }` | `{ complete: false, recoveryCodes? }` signed in; `{ complete: true, area, next, recoveryCodes? }` for a waiting sign-in |

`resend: false` answers a live code, one whose mail went out, without a second mail. While a mail is still
being sent, every request is answered `429` with the wait: nothing says it was sent before it was. `sentTo` is masked (first character and domain).
`sign-in` is for a challenge that asks for `email-otp`, `enrolment` for a session `enroll` started one for;
`proof` is not built and answers `409`. A sign-in is answered with `workflow/verify`, `methodKey: "email-otp"`.
Refusals: `400 invalid_email_code_request`, `400 email_code_refused`, `400 email_code_expired`, `403
method_disabled`, `409 email_code_not_available`, `429 too_many_attempts`, `503 email_code_not_sent` (the mail
did not go out; the next request may send at once). Limits: a new mail no sooner than 60 seconds after the
last, five mails an hour per account and Site (then also the `email_code_limit` notice), ten sends a
minute per client address, and the second-factor budget for the tries. The first confirmed code turns the
factor on and brings recovery codes where the account has no unused one. A new enrolment does not count as
proof for adding another factor. No member token reaches these routes, and issuing a token still takes an
authenticator app or a passkey.

### Adding a factor needs proof

A stolen session must not be able to add a way in of its own. `POST account/passkeys/register/options`,
`POST workflow/totp/enroll`, `POST workflow/email/enroll` and `POST account/recovery-codes/regenerate` (new
codes stand in for the second factor) take one proof in the body; the finishing steps need no second one, since a passkey challenge and an
authenticator secret exist only for who gave it:

- `{ "password": "..." }`: the account's own password, not one still to be changed (`MustChangePassword`, as an
  invitation or an Admin leaves it). Counted with the password and e-mail change.
- `{ "factor": { "method": "totp", "code": "..." } }` or `{ "factor": { "method": "passkey", "response": {...} } }`:
  a confirmed authenticator app or a passkey of the Site's current host, as `account/tokens` takes it. `POST
  account/proof/options` answers the passkey challenge. A recovery code does not count. The budget is the
  second-factor challenge's.

An account with neither (it signs in with a provider only) sends no proof; its session must have been signed in
by a provider within the last ten minutes (`PHI_ENROLLMENT_FRESH_SIGN_IN_SECONDS`, from
`user_sessions.created_at`). A sign-in that waits to enroll the second factor its Site requires is asked nothing
while it has never been complete, is at most as old, and the account has no factor to be challenged with -- or
only the e-mail code, and this session has answered it or a recovery code; after that, and for a finished session a changed policy sent back to enrollment, the proof above applies.

| Answer | When |
|---|---|
| `403 proof_required`, `methods: ["password","totp","passkey"]` (those that count) | no proof, or one of a kind the account does not have |
| `401 password_refused`, `401 factor_refused` | the proof was wrong |
| `403 fresh_sign_in_required` | an account without password and factor, and no provider sign-in of the last ten minutes |
| `403 password_change_required` | the only password has to be changed first |
| `400 invalid_proof` | a body that is not one of the two shapes |
| `429 too_many_attempts` | past the limit, with `Retry-After` |

Somebody who has lost the only factor of an account without a password removes it first (`DELETE
account/factors/:factorId`, where the Site does not require it) and signs in with the provider again; where it
is required, an Admin or the operator resets the second factor. The rule that a token needs a factor enrolled
before the session (`409 factor_too_new`, below) stays beside this one.

### Unlinking a sign-in provider

A person unlinks a provider from their account with `DELETE account/identities/:identityId` (ids as
`GET account/security` lists them), without giving a second factor again. A Site's Admin and Maintainer do it
for a member of their Site with `DELETE /api/site/admin/users/identities?userId=&identityId=` (never their own
account; `GET ?userId=` lists the member's providers). No member token opens either route.

An identity belongs to the account, not to a Site. So an Admin or Maintainer reads and unlinks only for an
account of their Site alone; for one that belongs to another Site too both methods answer `409 account_shared`,
and the person does it themselves. No Site the account has an enabled membership of may lose its way in by an
unlink: refused where a Site has one before and none after (a Site that offers the account none as it is does not
block). A way in is a password the account set itself (stored, and not one to be changed) where the Site takes
passwords; a passkey of the Site's current host where passkey sign-in is on; or another linked identity whose
provider the Site offers, with the issuer the Site's installation asks for. "Forgot password" does not count.
Where one would be lost `409 last_sign_in_method`, which names no Site. An identity that is not the account's is `404
identity_not_found`. Factor removal and unlinking take the account's row lock, so two removals at once cannot
both pass.

Unlinking ends the account's sessions, on every Site, that signed in with that provider (the asking session
stays), logs `auth.identity.unlinked` and mails the account's primary address (`identity_unlinked`); where
staff did it, the mail says that an administrator of that Site did. It does not block the provider: the next
sign-in with it links it again where the Site links verified addresses, else after the password. Member
tokens are not ended by it. Core keeps no provider token, so nothing is revoked at the provider.

For a person who has lost the device and the codes, the Site Admin (`DELETE
/api/site/admin/users/second-factor?userId=`, never their own account) or the operator (`phis user
reset-second-factor`) removes their authenticator apps, passkeys, e-mail code and recovery codes on the Site and ends
their sessions there. They sign in again and enrol anew where the Site requires a second factor.

SMS one-time codes are not implemented; see
[AUTHENTICATION_PLANNED.md](./design/AUTHENTICATION_PLANNED.md).

The server chooses the next step. `GET /api/v1/auth/workflow` returns the session's workflow state
(`factor-enrollment-required`, `factor-challenge-required`, or `complete`), the second-factor method keys
the state may use (`methodKeys`: `totp`, `passkey`, `email-otp`; empty once complete), whether a recovery code may stand in
(`recoveryCodes`), and the preserved `next` path. The client renders that state; it must not reconstruct the authentication state
machine from enabled buttons or decide that MFA can be skipped.

Without a session it answers `401 { authenticated: false }`. Where the request's cookie is that of a sign-in
whose second-factor challenge has lapsed it answers `401 { authenticated: false, code: "sign_in_lapsed" }`, so
the client can say that the sign-in took too long. Only the holder of that cookie is told so, for as long as
Core keeps the session row (30 days past the session's own expiry) and it is not revoked; afterwards the plain
`401`. The read sends no mail.

## 9. Assurance gate and mandatory factor enrollment

Core owns the authentication state machine. Its semantic progression is:

```text
anonymous
  -> primary-verified
  -> factor-enrollment-required or factor-challenge-required
  -> complete
```

Successful primary authentication does not by itself create a fully authorized Site session when the
current Site policy requires greater assurance, or when the person has a confirmed second factor of a method
the Site has enabled: a sign-in challenges it whether the policy asks for one or not. Core retains the intermediate state as a restricted session
whose `auth_state` is not complete. That state authorizes the current Auth workflow,
approved recovery/support escape paths, and Core logout only. It never authorizes App, Admin, Builder,
Editor, Accounting, their APIs, or another protected resource.

A second factor is a confirmed TOTP, a passkey of the Site's current host or the e-mail code, among the
second-factor methods the Site has enabled; app and passkey are the **strong** ones, and the e-mail code counts
only where the account has neither ("Email codes"). Confirming a factor revokes the account's other sessions on
the Site that still wait for a second factor.

### Factor levels

The factor policy is `{ rules: [{ audienceFlags, requirement, interim, graceUntil }] }`. The audience is
`PHI_AUTH_FACTOR_AUDIENCE`: staff (`1`), an account with at least one effective Core role, and customers (`2`),
an account with none; no bit is in two rules, and an audience without a rule is asked for nothing. A policy of
another shape is an error.

| Level | `requirement` | Met by |
|---|---|---|
| The member decides | no rule (`null` in routes) | -- |
| Required, an e-mail code is enough | `second-factor` | a session carrying `totp`, `passkey`, `email-otp` or `recovery-code` |
| Required, app or passkey only | `strong-second-factor` | `totp` or `passkey`, or `recovery-code` where the account has a strong factor |

Without `graceUntil` a requirement binds from each person's next sign-in, and a session that is already
complete stays so. With one ahead only `interim` binds, and only a sign-in: it is `second-factor` where a
level 3 rule with a date is saved over a rule in force, else `null`; Core sets it, nobody types it. For the
same reason a level 2 saved over a rule in force takes no date. Once the
date has passed -- or where it was set in the past -- every sign-in and every running session needs the factor.
A session that does not meet an announced requirement is complete for now and is asked again on each request.
None of this spares a person with a confirmed factor the challenge at sign-in.

**A switched-off factor.** It is not asked while nothing is required, a second step by it counts for no level,
and it still is not nothing: where a factor is required and the account holds only factors of switched-off
methods, the sign-in asks one of them (app or passkey first, else the e-mail code), and answering it, or a
recovery code, leads to setting up a method that is on -- the same path as under level 3 with an e-mail code
alone. It completes no sign-in, gives no token and no proof. So the password alone never sets up a factor for
an account that has a confirmed one. (A passkey of a host the Site has left can answer nothing and does not
count here.) A passkey sign-in is unaffected: it stands for itself.

When a sign-in or session is judged, in this order: a strong factor the account has is challenged unless the
session carries one or a recovery code; else the e-mail code unless it carries any second factor; else, where
what binds is not met, the person enrolls one of the enabled methods that meet it (`methodKeys`); else the
session is complete. Completing a factor asks again: under level 3 a sign-in answered by e-mail code is not
complete but waits to set up an app or a passkey (`{ complete: false, workflow }`), ends no other session and
records no sign-in. A TOTP is activated only after the six-digit confirmation, a passkey by its verified
registration, the e-mail code by a typed code. Only Core may mark enrollment, challenge, achieved assurance,
and the Site session complete.

`GET account/security` answers `policy.factor` as `{ requirement, graceUntil }` for that person (the announced
requirement while the date is ahead), `secondFactorMethods` as the methods the Site has on and
`signInFactorMethods` as those the next sign-in asks. The public manifest names no rule.

The Admin's section is `PATCH admin/factor-policy` with `{ staffRequirement, staffGraceUntil,
customersRequirement, customersGraceUntil, emailCode, recoveryCodes }`, all six and nothing else; the settings
read answers the same six. It writes rule, recovery switch and method switches at once, and switches the
authenticator app on.

Once complete, Core issues or upgrades the Site session and resolves the preserved, validated `next`
destination inside the server-selected Area. If that destination is not present in the access-filtered
Site route catalog, navigation falls back to that Area's root.

The same assurance result is mandatory at every protected Area route and API boundary. Client redirects,
navigation visibility, and UI state are not enforcement. Sessions record the Site Auth policy revision
under which they were accepted. A change of a person's Core roles makes their sessions look at the policy
again, since it may move them from one audience to the other. An insufficient session becomes restricted to the
required Auth workflow until policy is satisfied.

External-provider MFA may satisfy policy only when Core validates an explicit provider assurance signal,
such as configured OIDC `amr`/`acr` semantics, against a Site-owned trust mapping. Generic external MFA
never satisfies a policy that requires a second factor enrolled on the Site (TOTP, passkey or e-mail code).

A required-factor policy cannot become effective unless the active Auth UI provider set declares the
necessary enrollment and challenge presentation capabilities and at least one compliant recovery or
operator-recovery path remains available. Core fails closed if those capabilities later disappear.

## 10. Sessions, logout, and authorization handoff

A successful workflow issues a session bound to exactly one `(user_id, site_id)` membership. The session
records authentication time, authentication method references, achieved assurance, expiry, revocation,
and a hashed secret. It lasts the Site's `sessionPolicy.lifetimeDays` from the sign-in; a changed value holds
for sign-ins from then on. Role claims are resolved separately through `AUTHORIZATION.md`.

One browser holds one live session per user and Site. Core gives every browser that signs in a
`phis_device` cookie (a random UUID, HttpOnly, `SameSite=Lax`, `Secure` in production, host-bound like the
session cookie, 400 days, renewed at every sign-in) and records it on the session. When a session becomes
complete -- at sign-in, or when its factor workflow completes -- Core revokes every other live session of
that user on that Site carrying the same device id. A device is never recognised by IP address or
User-Agent: those are shared behind NAT and truncated, and would sign out somebody else's browser.

A global user logged into Site A is not implicitly logged into Site B. A future explicit federation/SSO
feature may streamline authentication between Sites, but it must still create a separate Site B session
after Site B policy and membership checks.

Logout is a Core session operation and is available even when the Auth Module is disabled. It is a
CSRF-protected `POST`; `GET /logout` may render an Auth-Module confirmation/transition page but must not
revoke a session merely by being fetched. Sites may revoke the current session, all sessions for the
current Site, or all user sessions only through explicitly distinct authorized actions.
`POST account/sessions/revoke-others` ends every other live session of the account on the Site and keeps
the one that asks. The account's session list (`GET account/security`) carries per session the method
keys it was signed in with (`authMethodKeys`, e.g. `["password", "totp"]`, `["passkey"]`, `["google"]`)
and a short `browser`/`os` read from the User-Agent beside the raw string.

A protected Area document rendered under a complete session may later observe Core's canonical
expired/invalid-session result. If the active Auth UI provider projection for that Area declares
`primary-login`, the Site may present the same login workflow in an Area-local modal while masking and
disabling the stale protected surface. Core continues to reject every protected request until a new
complete session exists. Successful reauthentication may revalidate or reload the preserved relative
path, but a state-changing request is never replayed implicitly.

This in-place flow does not weaken the server boundary. A direct navigation, reload, or server render
without a complete session is redirected to the active Public Auth Module's canonical localized
`/login?next=...` Page before the protected Area is rendered. Closing or escaping in-place
reauthentication uses the same Public route. When the current Area lacks a provider projection with
`primary-login`, client-observed session expiry redirects there immediately. Redirect destinations remain
server-validated relative Site paths.

## 11. HTTP boundary

The canonical `@phis/server` API lives under `/api/v1/auth/*` and requires the Site's own transport key
(route class `site`: a key of exactly the Site `x-phis-site-key` names; the operator's `api.internalToken`
is refused). A Site mounts the browser-facing same-origin facade `/api/auth/*` from
`@phis/ui/next/route-handlers`; it forwards `/api/auth/<path>` to `/api/v1/auth/<path>`, injects the Site key
header and the Site's transport key, and transports the host-bound session cookie. Browser code never receives the server API token or provider secret.

The `/api/v1/auth/*` operations are:

- `GET manifest`, `GET me`, `GET csrf`;
- `POST password/login`, `POST password/reset/request`, `POST password/reset/passkey-options`,
  `POST password/reset/confirm`;
- `POST providers/:provider/start`, `GET providers/:provider/callback`, `POST providers/:provider/callback`
  (form-post providers only, answered with a `303` to the GET), `POST providers/link/confirm`;
- `POST passkey/login/options`, `POST passkey/login/verify`;
- `GET workflow`, `POST workflow/verify`, `POST workflow/totp/enroll`, `POST workflow/totp/confirm`,
  `POST workflow/passkey/options`, `POST workflow/passkey/verify`, `POST workflow/email/send`,
  `POST workflow/email/enroll`, `POST workflow/email/confirm`;
- `POST logout`;
- `GET account/security`, `DELETE account/factors/:factorId`, `DELETE account/identities/:identityId`,
  `DELETE account/sessions/:sessionId`,
  `POST account/sessions/revoke-others`, `POST account/recovery-codes/regenerate`, `POST account/proof/options`;
- `GET account/passkeys`, `PATCH account/passkeys/:passkeyId`, `POST account/passkeys/register/options`,
  `POST account/passkeys/register/verify`;
- `PATCH profile/name`, `PATCH profile/locale`, `PATCH profile/theme`, `PATCH profile/password`,
  `POST profile/email/request`;
- Site Admin operations: `PATCH admin/policy`, `PATCH admin/password-method`, `PATCH admin/passkey-method`,
  `PATCH admin/factor-policy`, `PATCH admin/session-policy`,
  `GET|POST|PATCH admin/installations`, `PATCH|DELETE admin/installations/:installationKey`,
  `POST admin/installations/:installationKey/test`.

The request and response schemas are listed in the generated [API reference](./docs/API.md).

The implementations of `csrf`, `password/login`, `logout`, `me`, `password/reset/*` and `profile/*` live
in `src/lib/site-auth/handlers/` and are reachable only through the matching `/api/v1/auth/*` routes, which
require the Site's key. A Site's `/api/auth` door forwards to them. The operator console asks
`/api/operator/auth/csrf` for its own token.

Unknown method keys, stages, callback origins, and fields are rejected. Redirect destinations are
normalized relative Site paths; open redirects are forbidden.

### Member tokens

A member's token lets a program act on one Site under that person's own rights, narrowed by scope bits
(`PhiMemberTokenScope`): `Read`, `Content`, `Structure`, `Publish`, `Members`, `Settings`, `Commands`, `Media`.
Its text is `phismt_<id>_<secret>`; `phis.user_site_tokens` keeps the SHA-256 of the whole text. It is not a
session: no cookie reader accepts it, and a session cookie is no token.

- **Who gets one:** a member with at least one Core role on the Site. `POST /api/v1/auth/account/tokens` asks
  a second factor given for this token alone (TOTP or passkey; a recovery code does not count), with
  `POST .../tokens/options` for the passkey challenge. That factor must have been enrolled before the session
  it is given in began (`user_auth_factors.confirmed_at` before `user_sessions.created_at`); one enrolled
  since is `409 factor_too_new` until the next sign-in. Adding a factor needs proof of its own (above); this
  rule stays as a second line. The operator issues one with `phis site token issue`,
  without a factor; such a token is marked. 90 days by default, 365 at most, ten live ones per person and Site.
  `GET account/security` names the second-factor methods the Site has switched on (`secondFactorMethods`:
  `"totp"`, `"passkey"`); only those are accepted here, and the dialog offers no other.
- **Where it works:** only as `x-phis-member-token` on `/api/site/*`, beside the Site's own key, and only on
  the routes and methods of the table in `src/lib/member-token/routes.ts` (each with its scope). Everything
  else is `403 member_token_route`. A request with the header never reads its cookie.
- **What it may:** the scope first (`403 member_token_scope` with `neededScopeFlags`), then the route's own
  role and level check on the member's rights, as for a session. A member without a Core role is refused.
  `Structure` includes submitting a draft for release; taking a submission back is a session's act. With
  `Members`, `PUT /api/site/admin/users` refuses a changed e-mail address and `changePassword` (`403
  member_token_account_access`), whatever the scope.
- **Admins and Maintainers are not a token's to change:** through a token, nothing about a member who is Admin
  or Maintainer changes -- not their record, roles, `enabled` or Staff bit, nor a ladder grant of their own --
  and nobody is made one, whatever the scope or the holder (`403 member_token_role_reserved`); an Admin does it
  signed in, in the browser. Reads stay open. The token owner's own record follows the routes' own-account
  rules. Removing a person, their second factor, sign-in providers and tokens are closed to every token, as
  are the group routes. The rule covers the roles of a person, Admin and Maintainer: granting, revoking and
  disabling. It does not cover a Team's grants: a token with `Members` may still change them
  (`PUT /api/site/grants/teams`, under the route's own rules for the token's owner), and with them the Core
  roles and ladder levels every member of that Team holds through it, a Maintainer among them. A Team can never
  hold Admin, Maintainer or Staff. A transfer file carries no roles.
- **How it ends:** expiry (`401 member_token_expired`); revocation by its owner, a Site Admin
  (`/api/site/admin/member-tokens`), the operator, or itself (`DELETE /api/site/token`); the account's
  password changed or reset, its sessions ended by an administrator, its second factors reset; the last
  Core role taken away; the membership removed or disabled; the account disabled. An account told to change
  its password is refused while it is. "Sign out everywhere else" ends sessions, not tokens. A Page or Area
  publish, and an import that publishes, put texts live and so ask `Content` beside `Structure` and `Publish`.
  A label, an Add-on request's note and a person's name take no control characters.
- **Limits and trail:** 600 requests a minute per token. Every log record of a request carries `meta.via`
  (`session`, `member-token:<id>`, `operator`); issue, revocation and refusals are
  `auth.member_token.issued|revoked|refused`.

Whether a caller is local is the Site process's question (the Site's key beside a loopback address); Core
takes the absence of `X-Forwarded-For` for nothing. The Site's key is the proof. The loopback address holds
only behind a web server that sets or appends `X-Forwarded-For`, with the Site process listening on loopback:
a caller that reaches the Site's port directly can state the address itself.

### The transport host

There are three ways to Core, and what each takes differs:

| Way | Who uses it | Site key | Operator token, public token, no token |
|---|---|---|---|
| Core's own port, locally or over a tunnel | Sites on the same host, the `phis` CLI | yes | yes |
| Core's public name (`phis proxy`, the package's web server files) | the operator panel, hooks, mirror readers, public Media | no | yes |
| The transport host (`phis transport`) | Sites on other hosts | yes, and nothing else opens anything | no |

**The transport port.** `api.transportPort` (1024 to 65535, no default) makes each instance open a second
listener on `127.0.0.1`, whatever `HOSTNAME` is: the transport web server runs on the Core machine, and nobody
else may write the sender's address. A port that the instance, or another stage of the host, serves on is
refused. It forwards `/api/v1/*` and `/api/site/*` without the operator routes
to the instance's own port and marks each request with a secret of that process, so Core knows the door by the
port the request came in on. `phis transport nginx|apache|caddy` publishes a name of its own for it and writes
`x-phis-transport-address` over whatever arrived; a request on the transport port without that address is
refused, and on every other port the header means nothing. Several instances of one stage on a host share the
setting: one holds the port, another takes it over when that one stops.

What came in over the transport port is answered for a confirmed Site key alone: the operator's token, the
public token and no token are refused, on routes that ask no token too. A hook needs the key as
`x-phis-relay-token`, which says which Site forwards it and nothing about who sends it. Failed keys are
counted by the sender's address. A key seen from a new address is logged (`site.credential.new_address`).

**Core's public name takes no Site key.** Every web server file that forwards a public name to Core sets
`x-phis-public-proxy: 1` over whatever arrived, and a request that carries it with a Site key is refused `403`
with a text naming the transport host. It takes the operator's and the public read token only, and answers every
other one alike without looking it up, so it does not tell whether a key still works. A hand-written web server file in front of Core has to set it too
(Apache: with `RequestHeader unset Connection`, else a client can have the header dropped).

**The act limit.** Over the transport host, a stolen Site key could otherwise act without limit, so these are
counted when no session is signed in: writes to `/api/v1/auth/*` and `/api/v1/forms/*`,
`POST /api/v1/email/send`, and `GET /api/v1/admin/customers/registration-profile`. The count is per Site key
**and** sender address (an IPv6 address by its /64), so each of a Site's hosts has its own budget of `api.transportActsPerMinute` requests a
minute (300 where absent; 1 to 100000; a large Site raises it). A request that carries a live session of the
named Site is not counted. Reads are not counted otherwise: behind one key stands every visitor's traffic.

## 12. Auth UI Module, Areas, and Account Widget

The first-party Auth Module, its Public/Admin/App contributions, the replaceable Auth UI provider, and the
`PhiAccountWidget` boundary are specified in [phis-ui AUTHENTICATION.md](https://github.com/phis-dev/phis-ui/blob/main/AUTHENTICATION.md).
Core's obligations toward them are the ones in this document: Core owns every security decision, and a
provider submits responses to Core but cannot declare a factor, assurance result, or session complete.

## 13. Admin settings and secrets

The Auth Module's Admin settings surface is restricted by the Core Site-Admin policy and manages only the
current Site. It may configure method/stage
enablement and order, provider installation status, registration, account-linking, password/passkey,
MFA/step-up, recovery, session, callback-origin, hosted-domain, and organization policies.

The surface uses a provider catalog rather than treating provider buttons as configuration. It keeps
installation enablement separate from login-method presentation and exposes provider-specific non-secret
fields, exact callback URI, ordering, restrictions, and validation/test state. It also configures whether
a factor is allowed or required, for whom (staff, customers) and from when, and accepted recovery paths.

Secrets are write-only. Admin reads return only configured/missing/invalid/rotation-needed status and
non-secret identifiers. Secret creation, replacement, test, and rotation use an authorized server-side
flow and emit an audit event. Auth configuration is semantic Site state backed by normalized Auth tables
and the secret store; it is not theme data, generic Module Storage, or browser-owned config.

The store is `phis.server_secrets`, described in
[SERVER_ADDONS.md](./SERVER_ADDONS.md): one encrypted row per secret, under a root key that stays in each
instance's runtime configuration. A provider installation holds the reference
`site:<site key>:core:auth.<installation key>` and never a value.

Provider secrets are never read from `config/phis-runtime.json`; configuration validation rejects an
`auth.secrets` field. `phis auth import-secrets` moves the values of such a field into `phis.server_secrets`,
rewrites the stored installation references, and removes the field from the file.

The status an admin surface reports is an existence check, not a decryption, and so is the question the
public method manifest asks about whether a provider is offered at all. Only a flow that actually
authenticates resolves a value.

## 14. Bootstrap, disablement, and preset restore

The first Site Admin is created out of band through `phis site admin --site <site key> --email <email>`,
which creates the global user with a password when the address is new, and writes the Site membership and
the Core Admin role claim in one transaction. `--list` and `--revoke` read and remove the grant. Public
registration never grants an Admin role. A setup-token flow and further CLI recovery operations are
planned in [AUTHENTICATION_PLANNED.md](./design/AUTHENTICATION_PLANNED.md).

Disabling the Auth Module is permitted and has no hidden runtime fallback. Existing sessions and Core
logout continue to work; login/settings routes contributed by the disabled Module do not. The Builder may
warn when no Public Auth UI provider is active, but it must not auto-enable one.

The CLI operation `phis auth restore-preset --site <site-key>` is the semantic recovery contract. It
restores the first-party `@phis/ui/auth` activation and its code-owned route presets in Public,
Admin, and App. Because this is an explicit operator recovery command, it deactivates conflicting
Auth UI provider Modules in those three Areas and reports every activation change, but does not uninstall
or delete them. Auth-owned Page snapshot pointers are cleared so the installed code preset becomes
effective again, together with the deletion mark that travels with them -- a page an operator deleted is
restored, not merely unpointed; their historical revisions remain recoverable. Before committing, the
operation reads the Site back and refuses when Public still names no active first-party owner, so a
repair never reports success over a login that stays unreachable. An already identical effective preset
is idempotent and creates no new revision.

Navigation is deliberately not part of the operation. An Auth navigation item is contributed by the
Module and returns with it; what the control plane would have to know to restore one -- which items the
Module injects, under which keys -- is Module metadata it does not hold, and carrying that list as a copy
would make a repair silently incomplete the moment the Module gained an item. An override or tombstone an
operator placed on such an item is ordinary Site customization, it locks nobody out, and it survives the
repair. The command does not create users, enable authentication methods, overwrite provider policy,
replace secrets, relink identities, or mutate sessions.

## 15. Security and audit requirements

All credential, provider-start, callback, code-verification, linking, enrollment, recovery, and logout
operations use method-appropriate CSRF/replay protection and rate limits. Authentication transactions,
reset tokens, challenges, and bootstrap tokens are short-lived, single-use, and invalid after successful
consumption.

Security-relevant operations emit structured audit events with Site, global user when known, method,
outcome, reason category, transaction correlation, and request metadata. Logs and analytics must never
contain passwords, session secrets, provider tokens, authorization codes, TOTP seeds, OTP values, recovery
codes, or raw secret references.

User-facing failures are non-enumerating. Detailed causes remain server-side and access-controlled. Core
must fail closed for unknown providers, stale installations, issuer/audience mismatch, untrusted email
claims, disabled methods, invalid membership, missing factor policy, callback replay, or conflicting
identity ownership.
