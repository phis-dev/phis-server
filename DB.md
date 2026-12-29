# Database Model

This document contains the database-facing contract for `phis`.
It covers the target PostgreSQL schema, table-level contracts, and the site/global translation model.

Before v1, `scripts/sql/001_create_phis.pgsql` is the only Core schema source of truth. ABI-breaking
changes are integrated there directly and the development database is recreated or adjusted in place;
there are no incremental Core migration scripts.

**A column added here does not reach a database that already exists, and nothing reports it.** The
script creates with `CREATE TABLE IF NOT EXISTS`, so an existing table is skipped whole, and
`phis schema check` reads `CREATE TABLE` lines against `pg_tables` -- table names only, blind to every
column, constraint and index. An installation missing a column a change added is told that all declared
tables are present, which is true and useless. Recreating or altering the development database by hand
is therefore part of making the change, not a step somebody may discover later.

The script declares every column and every check inside its `CREATE TABLE`, and nothing is added to a
table afterwards. It used to carry `ADD COLUMN IF NOT EXISTS` for a dozen columns, which read like the way
to make a change and was not one: it upgraded whoever reapplied the script and left every other
installation exactly as blind as the paragraph above describes. The only `ALTER TABLE` left is a pair of
circular foreign keys -- `threads.last_message_id` and `media_spaces.addon_id` -- which cannot be declared
until both tables exist, and each is dropped before it is added so the script stays runnable twice. Those
two are structure, not migration, and both say so where they stand.

That is a pre-v1 arrangement and ends with v1: the CLI has to learn to compare columns and to carry an
alter path before an installation exists that cannot be recreated. See
[TODOS.md](./TODOS.md), "Post-v1: Core schema evolution".

**Expand only while a rollout runs.** Instances of two releases serve at once during a rollout (SERVER_ADDONS.md,
section 17), and every one of them must keep working against the schema as it stands. A release therefore only
adds: new tables, new nullable columns or columns with a default, new indexes, new flag bits, wider checks. It
never removes, renames, narrows or retypes what the release before reads or writes -- that contraction belongs to a
later release, once `phis instance list` shows no instance of the old one. `phis schema apply` runs before the
first instance restarts. Before v1 the release script holds only `CREATE` (no `ALTER`), which keeps to this by
construction; the hand steps a release names for existing databases follow the same rule. An Add-on's schema is
held to it the same way (`phis addon migrate` only extends).

**Hashes and sealed secrets are `BYTEA`, not hex text.** A SHA-256 is 32 bytes, an AES-256-GCM
initialization vector 12 and its tag 16, a notification link salt 16; each column carries an
`octet_length` CHECK, and the code passes `Buffer` values to and from the driver. This covers
`user_sessions.session_secret_hash`, `auth_transactions` (`state_hash`, `nonce_hash`, `payload_*`),
`user_password_reset_tokens.token_hash`, `registration_intents` (`verification_token_hash`, `password_*`),
`user_auth_factors.secret_*`, `auth_email_codes.payload_*`, `email_proofs` (`code_*` and the three digests),
`notification_link_salts.link_salt` and `server_secrets`
(`ciphertext`, `iv`, `auth_tag`). Cryptography is unchanged: a value stored before the conversion means
exactly the bytes `decode(hex, 'hex')` gives. Added 2026-11-17 in place, with no schema version raised; an
existing database converts each column with
`ALTER TABLE ... ALTER COLUMN ... TYPE BYTEA USING decode(rtrim(column), 'hex')` and receives the CHECKs
(the development database `phi_server_dev` received it so). Left as text on purpose, because they are
compared as text with manifests, files or API values or carry no hex guarantee: `sites.form_guard_secret`,
`site_module_media.source_checksum`, `server_addons.manifest_digest`,
`server_capabilities.interface_digest`, `server_instances.addon_manifest_digest`,
`server_addon_migrations.checksum`, the media `checksum_value` columns and `user_password_credentials.password_hash`.

## Target phis schema

The target PostgreSQL schema for `phis` is:

### Smallint / flag contracts

- `phis.site_module_media.flags INT`, `phis.site_module_media_folders.flags INT`
  - `1 << 0 = bound` (`PhisSiteModuleMediaFlag.Bound`)
- `phis.site_module_products.flags INT`
  - `1 << 0 = found` (`PhisSiteModuleProductFlag.Found`)
- `phis.entitlements.flags INT`
  - `1 << 0 = revoked`
  - `1 << 1 = suspended`
- `phis.products.flags INT` (`PHIS_PRODUCT_FLAG`)
  - `1 << 0 = counted`
  - `1 << 1 = free`
  - `1 << 2 = released`
  - `1 << 3 = withdrawn because the supplier was switched off`
  - `1 << 4 = declared by the supplier's manifest`
  - `1 << 5 = can only be acquired with an account`
- `phis.entitlement_sources.flags INT`
  - `1 << 0 = allowed for every product`
- `phis.registration_intents.status SMALLINT`
  - `0 = pending`
  - `1 = verified`
  - `2 = superseded`
  - `3 = expired`
  - `4 = consumed`
- `phis.registration_intents.flags INT`
  - no bit is assigned; `1 << 0` was the newsletter opt-in until 2026-11-24 and is free
- `phis.site_content.type SMALLINT`
  - `0 = news`
  - `1 = page`
  - `2 = legal`
  - `3 = snippet`
  - `4 = asset`
  - `5 = text`
  - `6 = html`
  - `7 = markdown`
  - `8 = blog`
- `phis.site_content_versions.asset_id INT`
  - each version of a site-owned asset content row references the canonical `media_assets.id`
  - versions of type `asset` rows must set this column
- `phis.site_content.status SMALLINT`
  - `0 = draft`
  - `1 = published`
  - `2 = archived`
- `phis` CMS page revision payload `page.pageType`
  - `0 = standard`
  - `1 = landing`
  - `2 = legal`
  - `3 = system`
  - `4 = redirect`
- `phis` CMS page revision payload `page.layoutConfig.redirect`
  - `target.area` and `target.path` define the redirect destination
  - `status` is optional and defaults to a permanent redirect when omitted
- `phis` CMS page / area revision payload `status`
  - `0 = draft`
  - `1 = published`
  - `2 = archived`
  - `3 = deleted` for page delete drafts; publishing such a page revision makes the live page resolve as not found while preserving revision history
- `phis` CMS revision payload `regionType`
  - `10 = header_top`
  - `11 = header_main`
  - `12 = header_bottom`
  - `25 = hero`
  - `20 = sider_left`
  - `21 = sider_right`
  - `30 = content`
  - `39 = footer_top`
  - `40 = footer`
  - `41 = footer_bottom`
  - `50 = drawer`
- `phis` CMS revision payload `layoutNodes[].widgetType`
  - namespaced layout type identity, for example `@phis/ui/layouts/content/layout`
- `phis` CMS revision payload `contentWidgets[].widgetType`
  - namespaced widget type identity, for example `@phis/ui/widgets/simple-text`
- `phis` CMS revision payload `slotIndex`
  - canonical slot position inside a layout-owned `slots[]` contract
- `phis` CMS revision payload `contentWidgets[]` carries no content id and no version pin: a Widget's
  content is the `site_content` row whose `instance_id` is the Widget's id ([CONTENT.md](./CONTENT.md)).
  The bound field (`contentBinding.sourceField`) is removed from the stored config once the Widget has
  content.
- `phis` CMS write payload `contentWidgets[].contentVersionId`
  - the content version the writer read; a write's base, compared and never stored
- `phis.sites.flags INT`
  - `1 << 0 = active`
- `phis` CMS revision payload `flags` (`PhiCmsFlags` in `@phis/contracts/cms`; not every flag applies to every row kind)
  - `1 << 0 = site_custom`
  - `1 << 1 = hidden`
  - `1 << 2 = mobile_only`
  - `1 << 3 = desktop_only`
  - `1 << 4 = collapsed` (Regions)
  - `1 << 5 = no_translate`
  - `1 << 6 = no_index` (Pages)
- `phis` CMS revision payload `viewportFlags SMALLINT`
  - `0 = unrestricted`
  - `1 << 0 = compact`
  - `1 << 1 = medium`
  - `1 << 2 = wide`
  - canonical persisted values are `0..6`; `7` normalizes to `0`
- `phis` CMS revision payload `visibilityMask`, and the `area_id` / `target_area_id` columns
  (`PhiCmsVisibilityContext` in `@phis/contracts/cms`)
  - `1 << 0 = public_area`
  - `1 << 1 = app_area`
  - `1 << 3 = admin_area`
  - `1 << 4 = editor_area`
  - `1 << 6 = accounting_area`
  - `1 << 8 = builder_area`
  - bits `2`, `5`, and `7` are unassigned
- `phis` CMS revision flags
  - `1 << 0 = draft`
  - `1 << 1 = published`
  - `1 << 2 = deleted` for page revisions whose payload marks the page as deleted
- `phis.site_nav_scopes.flags INT`
  - no bit is assigned
- `phis.user_accounts.flags INT` (`PhiUserAccountFlag`)
  - `1 << 0 = disabled`
  - `1 << 1 = must change password`
  - `1 << 2 = Theme light`, `1 << 3 = Theme dark`; neither = follow the browser
- `phis.user_emails.flags INT` (`PhiUserEmailFlag` in `@phis/contracts/access`)
  - `1 << 0 = primary`; the partial unique index `user_emails_primary_user_idx` is defined on this bit
- `phis.user_emails.source SMALLINT` (`PhiUserEmailSource` in `@phis/contracts/access`)
  - `1 = operator`, `2 = admin`, `3 = registration`, `4 = self`, `5 = directory`, `9 = provider`
  - `20 = Google`, `21 = Apple`, `22 = Microsoft`, `23 = GitHub`
- `phis.user_site_role_claims.role_flags INT`
  - Core role matrix (`PhiBaseRole`) governed by `AUTHORIZATION.md`
- `phis.user_site_memberships.user_site_flags INT`
  - `1 << 0 = disabled`
  - `1 << 1 = free`: the newsletter opt-in until 2026-11-24, cleared on every row (see `user_site_memberships`)
- `phis.user_sessions.auth_state SMALLINT` (`PHI_AUTH_SESSION_STATES`)
  - `1 = factor enrollment required`
  - `2 = factor challenge required`
  - `3 = complete`
- `phis.site_media_config.flags INT` (`PhiSiteMediaFlags`)
  - `1 << 0 = User Spaces available`
  - `1 << 1 = Group Spaces available`
- `phis.media_spaces.kind SMALLINT`
  - `1 = site`, `2 = user`, `3 = group`, `4 = addon`
- `phis.media_upload_sessions.purpose SMALLINT` (`PhiMediaUploadPurpose`)
  - `1 = Media Asset`
  - `2 = Add-on Asset`
- `phis.server_addons.flags INT`
  - `1 << 0 = globally enabled`
- `phis.site_server_addons.flags INT`
  - `1 << 0 = enable requested for the Site`
- `phis.server_instances.flags INT`
  - `1 << 0 = ready`
- `phis.tax_profiles.flags SMALLINT` (`PHIS_TAX_PROFILE_FLAG`)
  - `1 << 0 = enabled`, `1 << 1 = retired`
- `phis.tax_profile_grants.operations SMALLINT` (`PHIS_TAX_GRANT_OPERATION_BITS`)
  - `1 << 0 = calculate`, `1 << 1 = record`, `1 << 2 = reverse`, `1 << 3 = read`
- `phis.tax_rates.flags SMALLINT` (`PhisTaxRateFlag` in `@phis/contracts/taxes`)
  - `1 << 0 = ReverseChargeEligible`, `1 << 1 = Sourced`
- `phis.tax_transactions.flags SMALLINT` (`PhisTaxCalculationFlag`)
  - `1 << 0 = ReverseCharge`, `1 << 1 = NotRegistered`

### `phis.sites`

- `id SMALLSERIAL PRIMARY KEY`
- `key VARCHAR(64) NOT NULL UNIQUE`
- `name VARCHAR(128) NOT NULL` (one line without control characters, `readPhiSiteName`, in every writer)
- `hostname VARCHAR(255) NOT NULL UNIQUE`
- `default_locale VARCHAR(8) NOT NULL DEFAULT 'en'`
- `available_locales VARCHAR(8)[] NOT NULL DEFAULT ARRAY['en']::VARCHAR(8)[]`
- `entitlement_grace_days` is gone (phis-contracts 0.9, owner 2026-11-27): every subscription carries its own `graceDays` (`payment_subscriptions`). An existing database copies the Site's value onto each subscription and then drops the column, by hand, as the serving role and after the Shop's sweep part 1 (`ALTER TABLE phis.sites DROP COLUMN IF EXISTS entitlement_grace_days`; prepared as `/var/tmp/phis-0.9-prod/40-sites-drop-grace.sql`, the development database `phi_server_dev` keeps it until the Shop's sweep has run there).
- `users_access_log_days SMALLINT NOT NULL DEFAULT 90` (`CHECK BETWEEN 1 AND 3650`) -- whole days the Site keeps its `users:v1` access log (`phis.users_access_log`); the Core job `users-access-log.prune` drops older rows. A per-Site setting like the grace days, so a column of the row, set with `phis site set --users-access-log-days` and shown by `phis site list`. Added 2026-11-24; existing databases receive `ALTER TABLE phis.sites ADD COLUMN IF NOT EXISTS users_access_log_days SMALLINT NOT NULL DEFAULT 90 CHECK (users_access_log_days BETWEEN 1 AND 3650)` by hand.
- `time_zone VARCHAR(64) NOT NULL DEFAULT 'UTC'` -- the IANA zone the Site's dates and times are shown in, server render and browser alike (`phis site set --time-zone`). Added 2026-11-09; existing databases received `ALTER TABLE phis.sites ADD COLUMN IF NOT EXISTS time_zone VARCHAR(64) NOT NULL DEFAULT 'UTC'` by hand.
- `flags INT NOT NULL DEFAULT 0`
- `theme JSONB NOT NULL DEFAULT '{}'::jsonb`
- `public_base_url VARCHAR(512) NOT NULL`
- `mail_from VARCHAR(320) NOT NULL`
- `mail_from_name VARCHAR(160) NOT NULL`
- `support_email VARCHAR(320) NOT NULL`
- `contact_recipient VARCHAR(320) NOT NULL`
- `form_guard_secret CHAR(64) NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- `sites` stores the Site-wide runtime and business configuration: canonical hostname, locales, public URL, mail identity, and the form guard secret. It holds no customer number prefix since 2026-12-16: the Site's
  customer number series (`billing_number_series`, key `customer`) holds the template, and `phis site add`
  starts it from the key (an existing database drops `customer_number_prefix` by hand).
- Core carries no Medusa connection: `medusa_base_url` and `medusa_publishable_key` went with the built-in Medusa integration (owner, 2026-11-24; a Medusa Add-on is to bind its customers through `user.registered` and `users:v1`), and so did `phis.user_site_external_accounts`, whose Medusa customer mappings were its only rows (sign-in identities are `phis.user_auth_identities`). An existing database drops them by hand, as the serving role (the development database `phi_server_dev` received it so):

  ```sql
  ALTER TABLE phis.sites DROP COLUMN IF EXISTS medusa_base_url, DROP COLUMN IF EXISTS medusa_publishable_key;
  DROP TABLE IF EXISTS phis.user_site_external_accounts;
  ```
- The immutable Site source locale is not a column. It is `sites.overrides.<siteKey>.sourceLocale` in the runtime configuration, with `translation.sourceLocale` as the installation fallback; see [TRANSLATIONS.md](./TRANSLATIONS.md).
- `theme` stores public-facing presentation configuration only. Its shape is the `theme` member of `PhiBlockRuntimeSite` in `phis-ui/types/widget-runtime.ts`: `mode`, `blocks`, `derivedFrom`, `preset`, `presetVersion`, `shape`, `fonts`, `rem`, `brand`, `contact`, `shell`, `root`, `palette`, `style.token`, `buttons`, `typography`, and `components`.
- `theme` must not become a raw dump of arbitrary `ConfigProvider` state; it is a Site-owned theme contract that the frontends map into Ant Design.
- `theme` must not hold widget-instance configuration. Widget config belongs to the CMS revision trees.

### Media Spaces, Folders, and Storage

The behavior of general Site groups, Media Spaces, folders, quotas, Storage Profiles, Assets, variants,
uploads, and delivery is defined in [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md). The sections below
describe the tables.

There is no global Storage switch, no per-Asset provider, bucket, or public URL column, and no
`flags`-based Asset visibility.

- `sites.theme.brand.logo.light` and `.dark` are the brand logos. A logo with `sourceKind: "asset"` references the Asset by `assetId`; its `url` is a delivery projection and never the source of truth. `sourceKind: "url"` carries an external `sourceUrl`. `sites.theme.brand.signet` has the same two shapes; the runtime configuration resolves an Asset-bound Signet like a Logo (`url` with the `?r=` revision) and adds the Asset's `contentType` and, where it records them, `width` and `height`.
- The binary payload lives in the object store selected by the Asset's concrete Storage Profile; the database stores metadata, ownership, quota accounting, and storage keys only.
- Ownership, lifecycle, delivery, and presentation are four separate closed contracts. No single `flags` column expresses access any more.

### `phis.media_storage_profiles`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `key VARCHAR(160) NOT NULL`
- `provider_id VARCHAR(255) NOT NULL`
- `config JSONB NOT NULL DEFAULT '{}'::jsonb`
- `secret_reference VARCHAR(512) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `probe JSONB NULL`
- `probed_at TIMESTAMPTZ NULL`
- `checksum_algorithm VARCHAR(16) NULL`
- `UNIQUE (site_id, key)` and `UNIQUE (id, site_id)`
- CHECK: `provider_id` is a namespaced id; `config` is a JSON object

Contract:
- One profile is one concrete, operator-configured Storage target for one Site.
- `provider_id` is a namespaced service-provider id such as `@phis/server/storage-local` and is validated against the manifest-declared provider registry; an unavailable provider fails closed.
- `secret_reference` names a secret in the server secret store (`phis.server_secrets`), for example `site:acme:addon:@phis/storage-s3:secret-access-key`. Credentials never live in this row, in Site administration, or in any browser payload.
- `flags`: `1` Disabled (delivered from, never written into), `2` Cdn (a Site's CDN bucket, set by `phis storage add --cdn`; no Space may use it, Site administration does not list it, no CORS or lifecycle rule is written into it).
- `probe` is what `phis storage probe` (or the first upload that needs it) found the endpoint can do, as `PhisMediaStorageProbe` from `@phis/contracts`: whether it is writable (`flags`, `PhisMediaStorageProbeFlag.Writable`), which digests it verifies against the bytes it stores, and whether a digest survives a multipart object. It is an observation, not configuration, and every probe replaces the previous one. `probed_at` is `NULL` when nothing was recorded; a Local Profile is answered without a recorded probe.
- Since phis-contracts 0.9 (owner, 2026-11-27) the probe carries `flags` instead of `writable: boolean`. An existing database rewrites the recorded probes by hand, as the serving role, rather than probing again (prod had 2 on 2026-11-27, the development database `phi_server_dev` received it so):

  ```sql
  UPDATE phis.media_storage_profiles
     SET probe = (probe - 'writable') || jsonb_build_object('flags', CASE WHEN (probe->>'writable')::boolean THEN 1 ELSE 0 END)
   WHERE probe ? 'writable';
  ```
- `checksum_algorithm` is the digest this Profile records, chosen once from the probe. Every Asset, variant, and font cut stored through the Profile records its digest under this algorithm, so digests within one Profile stay comparable.
- Every Asset and every generated variant binds to a concrete profile. There is no global Storage switch and no persisted canonical public URL.

### `phis.site_cdns`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `storage_profile_id INT NOT NULL`
- `public_base_url VARCHAR(512) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `private_storage_profile_id INT NULL`, `signing_secret_reference VARCHAR(512) NULL` -- paid downloads (release 0.14)
- FK `(storage_profile_id, site_id)` to `media_storage_profiles(id, site_id)`, NO ACTION: removing the Site removes both, removing the Profile alone is refused
- FK `site_cdns_private_profile_fk` `(private_storage_profile_id, site_id)` to `media_storage_profiles(id, site_id)`, NO ACTION, as above
- CHECK: `public_base_url` is `https://host[/path]` without a trailing slash, query or fragment
- CHECK `site_cdns_private_check`: both private columns or neither, and the private Profile is not the public one

Contract:
- A Site's CDN (GROUPS_AND_STORAGE.md, "A Site's CDN"): at most one per Site, written by `phis cdn attach`, removed by `phis cdn detach` (refused while a file is offered or an upload is open; the bytes its copies still hold leave the Site Space's `used_bytes` with it). The Profile carries the Cdn flag.
- `flags` has no assigned bit.
- Paid downloads (`PhisCdnFileFlag.Private`, `cdn-deliver:v1`): `private_storage_profile_id` is the second Cdn Profile whose bucket holds the Private files, which no public path reaches; `signing_secret_reference` names the `server_secrets` row the CDN host checks minted addresses with (never the value). `phis cdn attach --private-profile` sets both (the secret only where there is none), `phis cdn rotate-secret` moves the reference to a new secret; removing the CDN deletes the secret.

### `phis.site_cdn_files`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.site_cdns(site_id) ON DELETE CASCADE`
- `object_key VARCHAR(620) NOT NULL`, `UNIQUE (site_id, object_key)`
- `name`, `version`, `file_name VARCHAR(200) NOT NULL`
- `size_bytes BIGINT NOT NULL`, `sha256 CHAR(64) NOT NULL`, `content_type VARCHAR(255) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- CHECK: `object_key = name || '/' || version || '/' || file_name`; `size_bytes >= 0`; `sha256` is lowercase hex
- Index `(site_id, name, published_at DESC)`

Contract:
- The catalogue of the Site's CDN: every file offered under the Site's name, copied into the bucket or linked to its source. Written only by the pipeline (`src/lib/cdn-publish.mts`) -- `phis cdn publish`, `phis cdn check --adopt` and the CDN page's adopt after the object is in the bucket, a Maintainer's upload after it is hashed from the bucket, an Add-on's import (`cdn-publish:v1.import`) after its bytes matched, its link (`cdn-publish:v1.link`) and its put (`cdn-publish:v1.put`) after the bytes are in the bucket -- always together with its `site_cdn_file_origins` row. Read by `@phis/server/cdn:v1` and the CDN page.
- A key is written once: a row is never deleted while the CDN stays attached, so a withdrawn or deleted key stays taken.
- `flags`, three parts in one word (`src/lib/cdn-core.ts`):
  - bits 0-7, the state: `1` Withdrawn (not offered, read as null by `cdn:v1`), `2` Deleted (withdrawn and the bytes removed from the bucket; for a link, withdrawn and the entry kept; always with Withdrawn), `4` Linked (the bytes are not in the bucket and never were: `site_cdn_file_origins.source_url` is where they are), `8` Private (a gated file: the bytes are in the private bucket, `site_cdn_file_requirements` holds at least one product, only a minted address reaches it; never with Linked; the wire's `PhisCdnFileFlag.Private` is mapped to it at the edge; set by `phis cdn publish --private` and a Private `cdn-publish:v1` import or put, never changed after), `16` RemovalAsked (somebody asked for the bytes to go; set before the storage is asked, so Withdrawn with it and without Deleted is an unfinished removal, without it a file kept on purpose);
  - bits 8-15, the operating systems: `PhisCdnFileOs` of `@phis/contracts` shifted by 8 (Linux `1<<8`, Windows `1<<9`, macOS `1<<10`, Android `1<<11`, iOS `1<<12`, ChromeOS `1<<13`, Other `1<<15`);
  - bits 16-23, the architectures: `PhisCdnFileArch` shifted by 16 (x64 `1<<16`, arm64 `1<<17`, x86 `1<<18`, arm32 `1<<19`, riscv64 `1<<20`);
  - bits 24-30 reserved, bit 31 free. Zero in a part is "not stated". The wire carries `flags`, `os` and `arch` apart, each from bit 0.
- `sha256` is the whole file's: computed by Core for a copy (by the CLI from the file, by the Server from the bucket or from the import's stream), stated by the source for a link -- never empty.
- `size_bytes` of a copy that is not Deleted counts in the Site Space's `media_spaces.used_bytes`; a link's never does.

### `phis.site_cdn_file_origins`

- `file_id BIGINT PRIMARY KEY REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE`
- `origin SMALLINT NOT NULL` -- `PhisCdnFileOrigin`: `1` cli (`phis cdn publish`, an adopt), `2` upload (a Maintainer on the CDN page), `3` addon (`cdn-publish:v1`)
- `addon_id VARCHAR(255) NULL`, `actor_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`, `source_url TEXT NULL`
- CHECK: origin 1 and 2 have neither `addon_id` nor `source_url`; origin 3 has `addon_id` and no `actor_user_id`, and `source_url` except for a put (bytes the Add-on generated have no address)

Contract:
- Where a catalogued file came from, one row per file, written in the statement that writes the file. The name binding of `cdn-publish:v1` reads it: an Add-on publishes only under a name whose every file is `origin = 3` with its own `addon_id`.
- A file without a row is never read as the CLI's: the CDN page refuses to present it, which is what the sweep below prevents.

### `phis.site_cdn_file_requirements`

- `file_id BIGINT NOT NULL REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE`
- `product_id INT NOT NULL REFERENCES phis.products(id)` (NO ACTION)
- `PRIMARY KEY (file_id, product_id)`, index `site_cdn_file_requirements_product_idx` on `(product_id)`

Contract:
- What a Private file requires (`PhisCdnFileV1.requires`): the products one of which a person must hold, any-of, 1 to `PHIS_CDN_REQUIRES_MAX` (20) rows per Private file and none for a public one, products of the file's own Site. The publish pipeline and the access update (`PhisCdnAccessUpdateV1`) keep that; a CHECK cannot count rows. The only thing about a Private file that changes after publishing.
- NO ACTION towards the product: a product a gated file requires is not removed from under it. The key is immediate and the Site's cascade reaches `phis.products` in a statement of its own before it reaches these rows through the catalogue, so removing a Site deletes them first in the same transaction (`deletePhiSiteCdnFileRequirements`, `src/db/cli-sites.mts`; `phis site del` and the operator's Site removal both do). Created after `phis.products` in the creation script.

### `phis.site_cdn_grants`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.site_cdns(site_id) ON DELETE CASCADE`
- `file_id BIGINT NOT NULL REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE`
- `subject VARCHAR(64) NOT NULL` -- the entitlement subject the address was minted for
- `addon_id VARCHAR(255) NULL` -- the Add-on whose route asked
- `nonce CHAR(16) NOT NULL` (CHECK `^[A-Za-z0-9_-]{16}$`), `UNIQUE (site_id, nonce)`
- `flags SMALLINT NOT NULL DEFAULT 0` (CHECK `BETWEEN 0 AND 1`): `1` Resume (`PhisCdnMintFlag.Resume`)
- `minted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `expires_at TIMESTAMPTZ NOT NULL` (CHECK `expires_at > minted_at`)
- index `site_cdn_grants_file_idx` on `(site_id, file_id, minted_at DESC)`, index `site_cdn_grants_minted_idx` on `(minted_at)`

Contract:
- One row per address Core minted for a Private file (`cdn-deliver:v1`): Core's own count of who was handed which file. No address and no signature is stored; the nonce is what the address carries and the CDN host's private log records, so served bytes can be reconciled with grants.
- `cdn:v1.grantCounts` reads it: per Private file in a window, mints without Resume as `grants` and their distinct subjects as `subjects`; it needs the manifest's `cdn.private`. `cdn-deliver:v1.mint` writes one row per address; `queues.prune` forgets rows after 13 months (`PHI_CDN_GRANT_RETENTION_DAYS`, 396).
- No foreign key on the subject or the Add-on: the record outlives both. Pruned after 13 months by a `phis maintain` task that ships with the minting.

### `phis.site_cdn_uploads`

- `token VARCHAR(128) PRIMARY KEY`, `site_id SMALLINT NOT NULL REFERENCES phis.site_cdns(site_id) ON DELETE CASCADE`
- `object_key VARCHAR(620)`, `name`, `version`, `file_name VARCHAR(200)`, all `NOT NULL`; CHECK `object_key = name || '/' || version || '/' || file_name`
- `size_bytes BIGINT NOT NULL`, `content_type VARCHAR(255) NOT NULL`, `part_size_bytes BIGINT NOT NULL` (CHECK both positive)
- `part_sha256 JSONB NULL` (a browser upload's digest per part), `expected_sha256 CHAR(64) NULL` (an import's, as its source stated it)
- `file_flags INT NOT NULL DEFAULT 0` -- the platform bits the file is recorded with, laid out as in `site_cdn_files.flags`
- `origin SMALLINT NOT NULL`, `actor_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`, `addon_id VARCHAR(255) NULL`, `source_url TEXT NULL`; CHECK origin 2 with `part_sha256` and without `addon_id`/`source_url`, origin 3 with `addon_id` (and `source_url`, except for a put), without `actor_user_id` and `part_sha256`
- `status SMALLINT NOT NULL` (CHECK 1-6): `1` pending, `2` uploading, `3` hashing, `4` published, `5` failed, `6` aborted
- `provider_upload_id VARCHAR(512) NULL` (the Provider's name for a multipart assembly), `error_code VARCHAR(48) NULL`, `error_message VARCHAR(1000) NULL`
- `heartbeat_at TIMESTAMPTZ NULL`, `expires_at TIMESTAMPTZ NOT NULL`, `created_at`, `updated_at`
- Unique index `site_cdn_uploads_open_key_idx (site_id, object_key) WHERE status < 4`; index `(status, expires_at)`

Contract:
- An upload into the CDN that is not finished: a Maintainer's from the CDN page, an Add-on's import or put, and `phis cdn publish` alike. The CLI keeps the storage's name for its assembly beside the stage, not here.
- The partial unique index is the lock: one open upload per key, a second is `busy`.
- An open row (`status < 4`) holds a reservation of `size_bytes` in the Site Space's `reserved_bytes`. Whoever ends the row (`UPDATE ... WHERE status IN (open)`) gives it back, or -- for `published` -- moves it to `used_bytes` in the transaction that writes the catalogue row.
- `expires_at` slides: a page's heartbeat or part pushes it a day ahead; an import's heartbeat (every 20 s, and each part) 36 hours where it can be resumed (a stated SHA-256 and more than one part), 15 minutes otherwise.
- An import that can be resumed and stopped for a temporary cause is parked: `status` 2, `heartbeat_at` NULL, the reason in `error_code`/`error_message`, `expires_at` 36 hours ahead. A parked import, or one whose `heartbeat_at` is older than 60 seconds (abandoned), is claimed by one `UPDATE` that replaces `token`; renewing, parking and ending go by token. An import is never `hashing`.
- The Core job `cdn-uploads.prune` (hourly; by hand `phis maintain --task cdn-uploads`) aborts open rows past it, takes over `hashing` rows whose `heartbeat_at` is older than 10 minutes and finishes them, and deletes ended rows (`status >= 4`) 30 days after `updated_at`.

Added before v1 in place, without a schema version raised (2026-11-25). An existing database receives the two
tables by hand, as the serving role (`database.uri`), in one transaction -- the `CREATE TABLE IF NOT EXISTS
phis.site_cdn_file_origins (...)`, `CREATE TABLE IF NOT EXISTS phis.site_cdn_uploads (...)` and the two
`CREATE ... INDEX IF NOT EXISTS site_cdn_uploads_...` statements of `scripts/sql/001_create_phis.pgsql`, then
the sweeps below (the development database `phi_server_dev` received them so):

```sql
-- Every file catalogued before origins were recorded came from the CLI: publish or check --adopt.
INSERT INTO phis.site_cdn_file_origins (file_id, origin)
SELECT id, 1 FROM phis.site_cdn_files ON CONFLICT (file_id) DO NOTHING;

-- A file withdrawn with --delete before the Deleted bit existed: withdrawn, and its object gone from the
-- bucket. Take the keys from `phis cdn check` (none of them is listed as missing, since only an offered file
-- is) by listing the withdrawn ones with `phis cdn list --withdrawn` and the bucket's objects.
UPDATE phis.site_cdn_files SET flags = flags | 2
 WHERE site_id = (SELECT id FROM phis.sites WHERE key = '<site key>')
   AND (flags & 1) <> 0 AND object_key IN ('<name/version/file>', ...);

-- What the copies that still have their bytes hold now counts in the Site Space (after the step above).
UPDATE phis.media_spaces s SET used_bytes = s.used_bytes + c.bytes, updated_at = NOW()
  FROM (SELECT site_id, SUM(size_bytes) AS bytes FROM phis.site_cdn_files
         WHERE (flags & 6) = 0 GROUP BY site_id) c
 WHERE s.site_id = c.site_id AND s.kind = 1;
```

### `phis.media_spaces`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `kind SMALLINT NOT NULL`
- `user_id INT NULL` (composite FK to `user_site_memberships`, `ON DELETE CASCADE`)
- `group_id INT NULL` (composite FK to `site_groups`, deferred, no cascade)
- `addon_id VARCHAR(255) NULL` (FK to `server_addons`, `ON DELETE CASCADE`)
- `default_storage_profile_id INT NOT NULL` (composite FK to `media_storage_profiles`, deferred)
- `quota_bytes BIGINT NULL`
- `used_bytes BIGINT NOT NULL DEFAULT 0`
- `reserved_bytes BIGINT NOT NULL DEFAULT 0`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (id, site_id)`

Contract:
- `kind` is the closed owner contract: `1 = site`, `2 = user`, `3 = group`, `4 = addon`. A CHECK constraint enforces that exactly the matching owner column (`user_id`, `group_id`, `addon_id`, or none for the Site Space) is set.
- A Site has at most one Site Space, one Space per member, one Space per group, and one Space per Add-on; partial unique indexes enforce that.
- The Site Space owns Site presentation, CMS content, theme, and published download Assets. CMS, Builder, Editor, and `phis:asset` resolution are pinned to it.
- An Add-on Space holds the files of one Add-on on one Site, so its quota is the Add-on's quota. It is removed with the Add-on's `server_addons` row.
- A group Space is not removed with its group: the deferred foreign key fails, at commit, a transaction that deletes a group whose Space still exists, while a whole-Site delete still succeeds.
- `quota_bytes` is an explicit Space-level override. `NULL` inherits the Site default for the Space kind from `site_media_config` (User, Group, or Add-on); a `NULL` Site default means no limit. The Site Space has no Site default. `used_bytes` is committed usage and `reserved_bytes` is in-flight upload reservation; both are non-negative.
- Composite foreign keys on `(user_id, site_id)` and `(group_id, site_id)` make a cross-Site owner unrepresentable rather than merely rejected in code.

Index `media_spaces_site_idx` on `(site_id)`: the sum over a Site's Spaces.

### `phis.site_media_limits`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `quota_bytes BIGINT NOT NULL CHECK (quota_bytes >= 0)`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- The operator's limit on a Site's whole media library, over all its Spaces (`phis site add|set --media-quota-bytes`). No row is no limit; `none` deletes it. No route writes it.
- A reservation locks the row (`FOR NO KEY UPDATE`) before it sums the Site's `used_bytes` and live `reserved_bytes` and books its Space. Lock order: this row, then the Space's. See [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md) section 7.

### `phis.media_folders`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `space_id INT NOT NULL` (composite FK to `media_spaces`)
- `parent_id INT NULL REFERENCES phis.media_folders(id) ON DELETE CASCADE`
- `name VARCHAR(160) NOT NULL`
- `sort_order SMALLINT NOT NULL DEFAULT 0`
- `flags INT NOT NULL DEFAULT 0`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (id, space_id)`

Contract:
- A Folder is a presentation-level bucket inside exactly one Space. It never crosses Spaces and never carries authorization.
- Folder names are unique per Space and per parent, case-insensitively.
- `created_by_user_id` is who made the Folder, `NULL` for one Core made or whose maker's account is gone. In a
  Group Space, renaming, moving or deleting a Folder somebody else made (`NULL` included; a delete counts the
  whole branch) takes an Editor; Maintainer and Admin pass.
- `flags` follows `PhiMediaFolderFlags`. `collapsed` and `hidden` are display state. `locked` is a rule Core
  enforces: a locked Folder is not renamed, moved or deleted, nothing is created in it, uploaded into it,
  moved into or out of it or deleted from it, and the tidy-up after a deleted file leaves it and its
  children in place. The one change it takes is its flags, which is how it is unlocked. A refused request
  answers `409` with `media_folder_locked`. An upload already started when the lock is set still lands.
- The server vocabulary is Folder. `groupId` and `groupPath` are retired and must not reappear as aliases.

### `phis.site_media_config`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `default_user_quota_bytes BIGINT NULL`
- `default_group_quota_bytes BIGINT NULL`
- `max_group_quota_bytes BIGINT NULL`
- `default_addon_quota_bytes BIGINT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `max_object_bytes BIGINT NOT NULL DEFAULT 134217728`
- `user_space_content_kinds VARCHAR(32)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(32)[]`
- `group_space_content_kinds VARCHAR(32)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(32)[]`
- `allowed_storage_profile_ids INT[] NOT NULL DEFAULT ARRAY[]::INT[]`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- CHECK: every quota column is `NULL` or non-negative; `max_object_bytes > 0`

Contract:
- Site-level media policy applied when a Space is resolved and when an upload is initialized.
- `flags` carries Space availability per `PhiSiteMediaFlags`: `1 << 0` User Spaces, `1 << 1` Group Spaces. Availability is a capability and is separate from quota, so an unavailable Space kind is rejected as `space_kind_unavailable` rather than as an exhausted quota. The default `0` makes default-deny structural. The Site Space and Add-on Spaces are never governed by these flags.
- `flags`, `user_space_content_kinds`, and `group_space_content_kinds` are materialized, not administered. `materializeSiteMediaAvailabilityWithDb` (`src/db/media-spaces.ts`) recomputes them when an Area is published, from `tree_json #> '{preset,config,modules,mediaSpaces}'` of every published Area revision of the Site. A `user` or `group` entry in that object makes the kind available; its `kinds` array contributes content kinds. The result is the union across Areas, deduplicated and sorted. Neither the administration route nor the installation configuration writes these columns. See [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md) section 7.
- `user_space_content_kinds` and `group_space_content_kinds` list the `PhiMediaKind` values a User or Group Space accepts; upload init refuses any other kind with `415 content_type_not_allowed`. An empty list accepts nothing. The Site Space and Add-on Spaces are not restricted by these columns.
- `default_user_quota_bytes`, `default_group_quota_bytes`, and `default_addon_quota_bytes` are inherited live by every Space of that kind whose own `quota_bytes` is `NULL`, so changing a default moves all non-overridden Spaces. A Space-level `0` is an explicit revocation, and lowering a limit below current usage blocks new reservations without deleting or hiding an Asset.
- `max_group_quota_bytes` is the ceiling of a Group Space's override set by its Manager; a Maintainer or Admin is not bound by it, and `NULL` is no ceiling.
- `max_object_bytes` is the largest single object a Site accepts, in Media and in an Add-on's `storage:v1` store alike. The default is 128 MiB: what a conversation carries -- a log, a recording of a fault, an archive of both -- rather than what a transport imposes, since the proxied path carries 2 GB and a single S3 PUT 5 GB. It is not a per-path limit and does not know which Storage Profile will serve the object; `uploads/init` checks it before it resolves the Space. Nothing reads it from configuration, so it is the one column here a Site starts with rather than inherits.
- The row is materialized once, seeding `default_user_quota_bytes` and `default_group_quota_bytes` from `media.defaults.userQuotaBytes` and `media.defaults.groupQuotaBytes` in `config/phis-config.json`. After that the row is authoritative and there is no request-time fallback to configuration, so raising an installation default never widens an existing Site.
- `allowed_storage_profile_ids` is not evaluated by any read path.

### `phis.media_assets`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `space_id INT NOT NULL` (composite FK to `media_spaces`)
- `folder_id INT NULL` (composite FK to `media_folders`, `ON DELETE SET NULL (folder_id)`)
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `owner_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL` — authority, not history:
  who may act on the Asset now, seeded from the creator and moved by a handover. `created_by_user_id`
  never moves. See [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md), "Owner is not author".
- `storage_profile_id INT NOT NULL` (composite FK to `media_storage_profiles`)
- `storage_key VARCHAR(512) NOT NULL`
- `original_name VARCHAR(255) NOT NULL`
- `content_type VARCHAR(128) NOT NULL`
- `variant_version SMALLINT NULL`
- `bytes BIGINT NULL`
- `checksum_algorithm VARCHAR(16) NULL`, `checksum_value VARCHAR(128) NULL`, both set or both null
- `width SMALLINT NULL`
- `height SMALLINT NULL`
- `blur_data_url TEXT NULL`
- `meta JSONB NULL`
- `title VARCHAR(255) NULL`
- `alt_text VARCHAR(255) NULL`
- `lifecycle_status SMALLINT NOT NULL DEFAULT 1`
- `delivery_policy SMALLINT NOT NULL DEFAULT 1`
- `delivery_revision INT NOT NULL DEFAULT 1`
- `presentation_flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (id, site_id)` and `UNIQUE (storage_profile_id, storage_key)`

Contract:
- `site_id` plus `space_id` is the hard ownership boundary. Composite foreign keys pin the Space and the Folder to the same Site and Space, so a cross-Site or cross-Space Asset is unrepresentable.
- `storage_key` is the object key inside the bound Storage Profile. It is unique per profile, never globally, and is never a delivery address: browser delivery resolves by Asset id and variant key.
- No canonical public URL is persisted. The server returns a delivery projection per request.
- `lifecycle_status` is closed: `1 = pending`, `2 = ready`, `3 = archived`, `4 = quarantined`, `5 = failed`. Only `ready` is deliverable.
- `delivery_policy` is closed: `1 = public`, `2 = authenticated`, `3 = user`, `4 = group`, `5 = internal`. It is evaluated before any physical lookup:
  - `public` is unauthenticated and immutably cacheable
  - `authenticated` requires any valid Site session
  - `user` requires the requesting session to own the User Space
  - `group` requires effective membership in the owning group of a Group Space, or Maintainer or Admin
  - `internal` requires the internal API token and is never browser-reachable
- `delivery_revision` invalidates previously granted delivery. A request carrying the current revision receives an immutable cache header; any other revision receives `max-age=0, must-revalidate`. Non-public policies are always `private, no-store`. Content, variant and subset delivery answer `304` to an `If-None-Match` naming the current ETag, before the object is read.
- `presentation_flags` carries non-security display properties only, per `PhiMediaAssetFlags`: `1 << 0` background, `1 << 3` featured, `1 << 4` locked, `1 << 5` mask. It never influences delivery or authorization. Bits `1` and `2` are free; they carried `archived` and `restricted` before lifecycle and delivery became columns of their own.
- A flag names what an Asset is offered for, never where it came from. Provenance lives in `meta.source` (`preset` for an Asset a Preset installed, `iconify` for a mask fetched from the icon catalogue, absent for an ordinary upload), because the list filter is an OR over the bit field (`presentation_flags & mask <> 0`) and could not ask for a purpose and an origin at once.
- Image variants inherit the lifecycle and delivery policy of their original; `variant_key` selects the rendition shape and `variant_version` is only the technical cache-buster.
- `next/image` optimization is the canonical path for `public` Assets only; every other delivery policy is treated as `unoptimized` in the browser-facing contract. A `public` SVG original is `unoptimized` as well (`isPhiMediaAssetOriginalOptimizable`): the optimizer refuses `image/svg+xml`, and delivery URLs carry no `.svg` suffix by which `next/image` would notice on its own. Generated variants are raster and stay optimizable.
- `blur_data_url` is an optional preview placeholder that can be generated for image assets and reused by remote `next/image` renderers.
- `meta` is a generic JSONB extension point for asset-specific metadata. The image focus is `meta.focalRect` (`x`, `y`, `width`, `height`, each normalized to the `0..1` range). `meta` never leaves the server whole: every response projects the entries a client acts on as typed fields (`focalRect`, `font`; `PHI_MEDIA_ASSET_MANAGEMENT_FIELDS` in `src/lib/media-response.ts`, one line per field), and the Asset PATCH writes `focalRect` into it with every other entry kept.
- `meta.font` carries what a typeface states about its own proportions, read once at upload by `lib/font-metrics.ts`: `unitsPerEm`, `ascent`, `descent`, `lineGap`, `capHeight`, `xHeight`, `xWidthAvg` with its `xWidthAvgSource`, the container `format`, the `familyName`, and a `category` of `serif`, `sans-serif`, `monospace` or `null`. It exists so a Theme can write a fallback `@font-face` with `size-adjust` and the `*-override` descriptors, which is what keeps the substitute from reflowing the page when the real file lands -- a render must never open a font file to find them. `coverage` lists which `unicode-range` cuts the file can yield: `subsets`, the `PhiFontSubsetKey` values of the named ranges the font maps at least one codepoint in, and `restRanges`, the font's own codepoints outside every named range as at most 256 `[start, end]` pairs, which is what the `rest` cut (`15`) contains. It is `null` for fonts read before the reader knew it; those are delivered whole. `xWidthAvg` is the frequency-weighted advance of the characters running text is made of, which is a tenth narrower than a flat mean over the same glyphs and the difference between a substitute that fits and one that does not. `category` is `null` where the file classifies itself in neither PANOSE nor the `OS/2` family class, which is common; the substitute is then the Theme's decision rather than a guess recorded as fact.
- `content_type` is still stored as the exact MIME type, but the stable v1 media-kind filter contract should use these UX classes:
  - `image` for `image/*`
  - `video` for `video/*`
  - `audio` for `audio/*`
  - `pdf` for `application/pdf`
  - `markdown` for `text/markdown`
  - `document` for Office/text-document MIME families such as `application/msword`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `application/rtf`, `text/plain`, and `application/vnd.oasis.opendocument.text`
  - `archive` for archive MIME families such as `application/zip`, `application/x-7z-compressed`, `application/x-rar-compressed`, and `application/x-tar`
  - `font` for the registered `font/*` tree and the older `application/...` spellings of the same bytes (`application/font-woff`, `application/x-font-ttf`, `application/vnd.ms-fontobject`). A typeface is neither read nor downloaded but loaded by a stylesheet, and a Theme that owns its lettering must be able to find it again after the Module that brought it is gone -- which is a query on the kind, not a guess about content types. `media-content-sniffer.ts` recognizes `wOF2`, `wOFF`, `OTTO`, `ttcf` and the TrueType magic, so an uploaded font is stored as a font rather than falling through to `application/octet-stream`
  - `binary` for arbitrary bytes offered as a download
  - `other` for anything that does not fit the above classes
- List consumers must not read the media library unbounded. The public `GET /api/site/media` contract is paginated and requires `page` plus `pageSize`; detail reads belong on `GET /api/site/media/:id`.
- `pageSize` is capped at `100`.
- The list contract may additionally filter by `id` (repeatable), `since`, `until`, `folderId`, `kind` (repeatable), `presentationFlags`, and `q`, and accepts `sort`.
- `id` may repeat (`?id=1&id=2`, at most `100` of them; more are refused with `400`, as is an `id` that is not a positive integer, so a list of only broken ids never answers the unfiltered page): the list then answers exactly those Assets, in its usual shape and under the same Space and access rules, from one query (`id = ANY(...)`) rather than one read per Asset. This is how a field holding several pictures reads them back. A single `id` is the case of one; an Asset outside the Space being listed is left out, never refused.
- `sort` accepts only `created_at_desc`.
- The canonical "last 100 images" use-case is `page=1&pageSize=100` with `sort=created_at_desc`.
- `since` and `until` filter by `created_at` in the Space-scoped media library.
- The list query stays index-backed by `(space_id, folder_id, created_at DESC, id DESC)`; the accessible Space is resolved once per request, never once per Asset.
- `checksum_algorithm` names the digest in `checksum_value` (`PHIS_MEDIA_CHECKSUM_ALGORITHMS` in `@phis/contracts`: `sha256`, `sha512`, `sha256-composite`, `xxhash128`, `crc64nvme`, `crc32c`, `crc32`, `md5`). A value is never stored without the algorithm that produced it. The same pair, with the same CHECK, exists on `media_upload_sessions`, `image_asset_variants`, and `font_asset_subsets`.
- Duplicate detection uses the partial index `(space_id, checksum_algorithm, checksum_value)` `WHERE checksum_value IS NOT NULL AND checksum_algorithm IN ('sha256', 'sha512', 'sha256-composite')`. It is scoped to one Space and compares only identity-strength digests; weaker digests still verify transfer integrity but are never compared.
- An Asset stored before Core asked the Client for a digest carries an `md5` off its ETag, or nothing, and is outside duplicate detection until an operator runs `POST /api/v1/media/checksums/recompute`, which reads the object back and records the form a Provider would report for it.
- `sha256-composite` is what an object assembled from parts carries: SHA-256 over the concatenated part digests, recorded as `<digest>-<partCount>-<partSizeBytes>`. The division is in the value because two composites mean the same thing only under the same division, and the rule that produces it (`resolvePhiMediaUploadPartSizeBytes` in `@phis/contracts`) is frozen once objects exist under it. It is identity-grade: a whole-object SHA-256 cannot be had for such an object at all, since the S3 API accepts `ChecksumType: FULL_OBJECT` for the CRC algorithms alone.
- `(space_id, owner_user_id) WHERE owner_user_id IS NOT NULL` is indexed for owner-scoped listings.
- The list response should expose `pagination.total` so previewers and pagers can render accurate counts without loading the whole library.
- Deleting a media asset must remove its owned `site_content(type=asset)` wrapper rows, but must be rejected while any widget/layout/page/area/navigation tree or the Site Theme still references that content or asset.
- The delete guard reads the maintained `site_cms_references` index rather than scanning revision JSON. It therefore protects exactly what that index records, which is why the reference forms in [REFERENCES.md](./REFERENCES.md) are normative rather than conventional.

### `phis.site_module_media`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `package_name VARCHAR(255) NOT NULL`
- `key VARCHAR(64) NOT NULL`
- `asset_id INT NULL`
- `source_checksum CHAR(64) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, package_name, key)`
- `FOREIGN KEY (asset_id, site_id) REFERENCES phis.media_assets (id, site_id) ON DELETE SET NULL (asset_id)`
- `CHECK (package_name <> '')`, `CHECK (key ~ '^[a-z0-9][a-z0-9-]*$')`

### `phis.site_module_media_folders`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `package_name VARCHAR(255) NOT NULL`
- `key VARCHAR(64) NOT NULL`
- `folder_id INT NULL REFERENCES phis.media_folders(id) ON DELETE SET NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, package_name, key)`
- `CHECK (package_name <> '')`, `CHECK (key ~ '^[a-z0-9][a-z0-9-]*$')`

Contract (design/MODULE_MEDIA.md):
- Which Asset or Media Folder of a Site stands for a name a Module package declares in its `package.json` (`phis.media`). A relation, not a stamp on the Asset or Folder: `media_assets` and `media_folders` gain no column, and an operator may point a name at an Asset or Folder of their own. The row outlives its target: deleting the Asset or Folder sets `asset_id` / `folder_id` to `NULL`, which reads as "gone", and the next `phis-site module media sync` makes it again. Two tables because a Folder has no digest and its own reference column; a package's keys are one namespace across both, which the manifest parser and `bind` keep.
- `package_name` and `key` are the package's own names; no foreign key reaches them, the installed packages are the catalogue. A row whose key the package no longer declares is kept and listed as `no longer declared`. `key` is lowercase letters, digits and hyphens.
- `asset_id` is the Asset of the Site Space of the same Site (the composite foreign key keeps it on the Site; that it lies in the Site Space is checked when a binding is written). `folder_id` carries no Site column of its own; Core writes it only with a Folder of the Site Space.
- `source_checksum` is the SHA-256 (lowercase hex) of the package file the Asset was last written from, `NULL` while the name is bound by hand. A changed package file follows the package only while the Asset's `checksum_value` (algorithm `sha256`) still equals it, that is while nobody changed the Asset. Core cannot replace an Asset's content under its id, so following means a new Asset and the row moved to it; the old Asset stays in the library.
- `flags` are `PhisSiteModuleMediaFlag`: `1 = Bound`. A bound row is one an operator pointed at an Asset or Folder by hand (`phis-site module media bind`); the import leaves it alone, even when its target is gone. There is no "bound by" column: the CLI binds without an acting user. `--reset` deletes the row of a bound name.
- Written only by Core's Module media routes (`/api/v1/module-media`), under a per-Site advisory lock (`pg_advisory_xact_lock` on `phis.site_module_media:<site id>`), in the transaction that also writes the Asset and books its bytes against the Site Space. Read by the Site's runtime through `GET /api/v1/site/module-media` (ids only).
- Added before v1 in place, like the entitlement tables: no schema version is raised. An existing database receives the two tables by hand, the `CREATE TABLE IF NOT EXISTS phis.site_module_media (...)` and `CREATE TABLE IF NOT EXISTS phis.site_module_media_folders (...)` statements of `scripts/sql/001_create_phis.pgsql` and nothing else (added 2026-11-16; the development database `phi_server_dev` received them so).

### `phis.site_module_products`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `package_name VARCHAR(255) NOT NULL`
- `key VARCHAR(48) NOT NULL`
- `product_key VARCHAR(96) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, package_name, key)`
- `CHECK (package_name <> '')`, `CHECK (key ~ '^[a-z][a-z0-9-]*$')`, `CHECK (product_key ~ '^[a-z][a-z0-9.-]*$')`

Contract (SERVER_ADDONS.md, `products:v1`, "Products a Site package proposes"):
- Which product a Site package proposed (`phis.products` in its `package.json`) the Site took, and as which product: `product_key` is the key under `@phis/products` (`phisSitePackageProductKey`: the package name's parts and `key` joined by dots), the product `@phis/products:<product_key>`. A row is the record that the proposal was taken, and nothing undoes it: it is what keeps a product the Site changed, withdrew or removed from being made again. No foreign key reaches `products` for that reason, and none reaches the package, whose installed copy is the catalogue; a row whose proposal the package dropped is kept and listed as `no longer proposed`.
- `flags` are `PhisSiteModuleProductFlag`: `1 = Found`, the Site had a product of `@phis/products` under `product_key` when the proposal was first taken, so Core made nothing and left that product as it was. Without it, `@phis/products` made the product through `product.add`.
- Written only by `applyModuleProductProposal` -- from the Builder's activation (`POST /api/site/cms/area/modules/publish`, `takeModuleProductProposalsOnActivation`) -- under a per-Site advisory lock (`pg_advisory_xact_lock` on `phis.site_module_products:<site id>`) held across the command that makes the product, never updated or deleted by Core. A proposal that waits (the supplier off, a picture of it not imported) or is refused writes no row. Read by `GET /api/v1/module-products`.
- Added before v1 in place: no schema version is raised. An existing database receives the table by hand, the `CREATE TABLE IF NOT EXISTS phis.site_module_products (...)` statement of `scripts/sql/001_create_phis.pgsql` and nothing else, as the serving role (added 2026-11-24; the development database `phi_server_dev` received it so).

### `phis.site_module_product_proposals`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `package_name VARCHAR(255) NOT NULL`
- `key VARCHAR(48) NOT NULL`
- `proposal JSONB NOT NULL`
- `waiting_reason VARCHAR(32) NULL`
- `waiting_detail VARCHAR(1000) NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, package_name, key)`
- `CHECK (package_name <> '')`, `CHECK (key ~ '^[a-z][a-z0-9-]*$')`, `CHECK (jsonb_typeof(proposal) = 'object')`

Contract (SERVER_ADDONS.md, `products:v1`, "Products a Site package proposes"):
- What the Site's packages propose, as `phis-site` last handed it to Core (`update`, `module products sync`; `POST /api/v1/module-products` with `{ package, proposals }`): one package's whole list per hand-over, which replaces what was kept of that package -- a key it no longer names is deleted, a changed proposal rewritten. Core cannot read a Site's packages itself (the Site's files may be on another host), so this is the copy the Builder's activation works from.
- `proposal` is the proposal as `readPhisSitePackageProductProposal` read it; it is read again under today's rules before it is taken. It carries `sourceLocale`, the package's `phis.sourceLocale` (`en` where the package states none), which `product.add` is handed. A row kept before that field existed is refused as `invalid_proposal` until the package is handed over again (`phis-site module products sync`), or swept by hand where the package's language is `en`, as every workspace package's is (2026-11-24; `phi_server_dev` received it so):

  ```sql
  UPDATE phis.site_module_product_proposals
  SET proposal = proposal || '{"sourceLocale":"en"}'::jsonb
  WHERE NOT proposal ? 'sourceLocale';
  ```
- `waiting_reason` and `waiting_detail` are what the last attempt on the Builder's activation answered for a proposal it could not take: `supplier_unavailable` (`@phis/products` not on for the Site), `media_missing` (a picture not in the library yet), `supplier_refused` (the admin who activated it may not keep the Site's products). NULL before any attempt, after one that took it, and after a hand-over that changed the proposal. `phis-site module check` and `phis-site module products list` say them.
- A row stays after its proposal was taken; `site_module_products` is what says it was. Written under the same per-Site advisory lock.
- Added before v1 in place: no schema version is raised. An existing database receives the table by hand, the `CREATE TABLE IF NOT EXISTS phis.site_module_product_proposals (...)` statement of `scripts/sql/001_create_phis.pgsql`, as the serving role (added 2026-11-24; the development database `phi_server_dev` received it so).

### `phis.media_upload_sessions`

- `token VARCHAR(128) PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `actor_user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `space_id INT NOT NULL` (composite FK to `media_spaces`)
- `folder_id INT NULL` (composite FK to `media_folders`, `ON DELETE SET NULL (folder_id)`)
- `storage_profile_id INT NOT NULL` (composite FK to `media_storage_profiles`)
- `status SMALLINT NOT NULL`
- `filename VARCHAR(255) NOT NULL`
- `content_type VARCHAR(128) NOT NULL`
- `size_bytes BIGINT NOT NULL`
- `kind VARCHAR(16) NOT NULL`
- `checksum_algorithm VARCHAR(16) NULL`, `checksum_value VARCHAR(128) NULL`, both set or both null
- `meta JSONB NULL`
- `presentation_flags INT NOT NULL DEFAULT 0`
- `upload_plan_kind SMALLINT NOT NULL DEFAULT 1` (CHECK `IN (1, 2, 3)`)
- `purpose SMALLINT NOT NULL DEFAULT 1`
- `purpose_ref JSONB NULL`
- CHECK: `size_bytes > 0`; `(purpose = 1 AND purpose_ref IS NULL) OR (purpose = 2 AND purpose_ref IS NOT NULL)`
- `staging_storage_key VARCHAR(512) NOT NULL`
- `final_storage_key VARCHAR(512) NULL`
- `provider_upload_id VARCHAR(512) NULL`, CHECK `(upload_plan_kind = 3) = (provider_upload_id IS NOT NULL)`
- `expires_at TIMESTAMPTZ NOT NULL`
- `uploaded_at TIMESTAMPTZ NULL`
- `finalized_at TIMESTAMPTZ NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- The upload session is a transient workflow row, not a durable history record.
- `token` is the public lookup key and primary key.
- Initialization binds Site, actor, Space, Folder, and concrete Storage Profile, and reserves `size_bytes` against the Space quota atomically. The browser never supplies Space ownership or a Storage target.
- The session carries only transport/policy data from the upload init step.
- `folder_id`, `presentation_flags`, and `meta` may optionally be supplied at init time as a starting context for the eventual asset row.
- Upload-session `meta` is transient transport metadata and is copied to `media_assets.meta` during finalize. It is intended for durable source descriptors such as imported icon metadata, not for secrets or large payloads.
- Title and alt text are added later on the actual asset via the inspector PATCH flow.
- `kind` reuses the existing `PhiMediaKind` contract from `@phis/server` and `phis-ui`.
- `staging_storage_key` points to the staging object inside the bound profile; `final_storage_key` is the target key after finalize.
- `checksum_algorithm` / `checksum_value` carry the digest recorded for the upload, as on `media_assets`.
- `purpose` decides what the finished object becomes: `1` a Media Asset, `2` an Asset on an Add-on row. `purpose_ref` is required for `2` and names the Add-on, table, owner row, and slot (`{ addonId, table, ownerId, slot }`).
- Finalize verifies the stored object before the Asset reaches `ready` and commits the quota reservation.
- Successful finalize deletes the session row and, where the plan staged onto a different key, the staging object with it. A failure the Client reports to `POST /api/site/media/uploads/:token/report` deletes the row, releases the reservation, and removes that session's staging object -- the Profile, the key and the authority are all in hand there. Expiry deletes the row and releases the reservation, and hands back where the remains are: `releaseExpiredMediaUploadSessions` runs on whichever request next wants that Space's capacity and returns each expired session's `storage_profile_id`, `staging_storage_key` and `provider_upload_id` -- the row being the only record of them. That request removes the ones on the Profile it already opened, after its response rather than before its plan, and leaves any naming another Profile alone: those objects are in another storage, and opening it would mean reading a second secret for an upload unrelated to it. For S3 that object belongs to a bucket lifecycle rule, which **now exists**: the storage contract's `applyLifecyclePolicy` is written beside the CORS rule whenever a Profile is written, and it carries both an expiry for the staging prefixes and an abort for multipart uploads nobody completed -- the latter being the only way such an upload ever stops being billed, since it appears in no object listing. For Local it belongs to a deliberate operator command: `phis media check --prune-staging` ([CLI.md](./docs/CLI.md)). A retry requests a fresh token in every case except one: an assembly whose Client reported `interrupted` -- or whose `heartbeat_at`, renewed by the delivering page every 20 seconds, lapsed for 60 -- keeps its row and its parts, and the next init for the same file answers with that same token (see the plan-kind entry below).
- `(space_id, status, expires_at)` and `(site_id, actor_user_id, created_at DESC)` are indexed. The resumable lookup is served by the first of those: it is a transient table, and a Space's interrupted sessions are few.
- The browser-facing contract is `POST /api/site/media/uploads/init`, `POST /api/site/media/uploads/:token/finalize`, and whatever the issued plan names for the body itself; no multipart parser is involved in the large-file path.
- `upload_plan_kind` records which plan init issued: `1 = proxy-stream` (the body streams through `PUT /api/site/media/uploads/:token`), `2 = presigned-put` (the Provider takes the body directly), `3 = multipart-put` (the Provider assembles the body from parts, and `provider_upload_id` is its name for that assembly). It is a property of the session rather than of the Storage Profile, because a Provider may answer differently for different bodies. It decides two things no later request can work out on its own: whether Core may receive this body at all, and whether "the body arrived" is a status Core set itself or something only the stored object can attest.
- `status` is `PhiMediaUploadSessionStatus`: `0 Pending`, `1 Uploading`, `2 Uploaded`, `3 Finalizing`, `4 Completed`, `5 Failed`, `6 Expired`, `7 Aborted`, `8 Interrupted`. The last one is not a flavour of `Aborted` but its opposite: an abort is the teardown -- row gone, reservation released, remains discarded -- while `8` is the one ending where what arrived is worth keeping. It is reached only from `upload_plan_kind = 3`, when the Client reports `interrupted` to the report route because the page carrying the body went away, and it is the only status an upload may be carried on from. A session still at `0` or `1` may have a page sending into it right now.
- **A body sent in parts may be carried on rather than started again, and `uploads/init` is where that happens.** A Client that reports `interrupted` leaves the row, its reservation and the parts already at the Provider in place. The next init for the same file finds that session through `findResumableMediaUploadSession` -- same Site, Space, actor, filename, `size_bytes` and recorded digest, status `8`, not expired -- asks the Provider through `resumeUploadPlan` which parts it actually holds, and answers with signed addresses for the ones still missing plus the entity tags of the ones already there. Identity is the `sha256-composite` digest and nothing weaker: joining parts to a body that is not the same file would assemble an object out of two files and record a digest as true of the result. The reservation is not taken twice and `expires_at` is not moved, so continuing an upload can never be a way to hold a Space's capacity open. Where the Provider no longer holds the assembly the session is aborted there and then -- it was holding a reservation for parts that do not exist -- and the fresh upload proceeds. A session naming another Storage Profile is left to a fresh upload for the reason expiry gives: reaching it would mean opening a storage, and reading its secret, for an upload unrelated to it.
- Duplicate detection and the size check happen at finalize, where every plan passes, rather than at the transport that happened to carry the body.

### `phis.image_asset_variants`

- `PRIMARY KEY (asset_id, variant_key)`
- `asset_id INT NOT NULL REFERENCES phis.media_assets(id) ON DELETE CASCADE`
- `variant_key SMALLINT NOT NULL`
- `storage_profile_id INT NOT NULL REFERENCES phis.media_storage_profiles(id) DEFERRABLE INITIALLY DEFERRED`
- `storage_key VARCHAR(512) NOT NULL`
- `content_type VARCHAR(128) NOT NULL`
- `bytes BIGINT NULL`
- `checksum_algorithm VARCHAR(16) NULL`, `checksum_value VARCHAR(128) NULL`, both set or both null
- `width SMALLINT NOT NULL`
- `height SMALLINT NOT NULL`
- `blur_data_url TEXT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (storage_profile_id, storage_key)`

Contract:
- `image_asset_variants` stores image-only renditions for the canonical original row in `media_assets`.
- The original image row remains the source of truth for asset identity, ownership, and original metadata.
- `variant_key` is a compact semantic UI contract and follows the same enum-style approach as other smallint contracts in `phis`.
- The variant keys and their sizes are `PhiImageAssetVariantKey` and `resolvePhiImageAssetVariantSpec` of `@phis/contracts/media`; the delivery route serves a key only when the contract has a spec for it:
  - `0 = thumbnail` (256 x 256, cover)
  - `1 = preview` (640 x 360, cover)
  - `2 = banner` (1600 x 89, cover)
  - `3 = header` (1920 x 144, cover)
  - `4 = card` (960 x 640, cover)
  - `5 = hero` (1600 x 900, cover)
  - `6 = avatar` (100 x 100, cover)
  - `7 = logo` (512 x 256, contain on a transparent ground)
  - `8 = landscape` (640 x 396, cover)
  - `9 = portrait` (396 x 640, cover)
  - `10 = icon` (64 x 64, contain on a transparent ground: icons, logos and pictures in lists and tables, never cropped)
  - `11 = share` (1200 x 630, cover, a JPEG: the picture of a link preview, `og:image`)
- A variant is a WebP unless its spec says `jpeg`, and is never larger than its original unless its spec carries `PhiImageAssetVariantSpecFlags.ExactSize`: then it is exactly its box, a smaller original enlarged, because the document head states the size of a link preview's picture before anybody has fetched it. A JPEG has no transparency, so a transparent original is laid on white. The object key ends in the format's extension (`.webp`, `.jpg`).
- Shared helper code resolves these numeric keys to readable names (`resolvePhiImageAssetVariantKeyName`). An address of a variant is built in one place, `resolvePhiMediaVariantUrl` (`/api/site/media/<id>/variants/<key>?r=<delivery revision>&v=<variant version>`), and only for an image Asset.
- Next.js `Image` does not define or require specific variant keys; these keys are our own CMS/rendering contract.
- `width` and `height` on `media_assets` describe the original image dimensions.
- `width` and `height` on `image_asset_variants` describe the concrete rendition dimensions.
- `blur_data_url` is optional and may be generated for the original asset, for renditions, or both.
- A variant binds to its own concrete Storage Profile and object key. Renderers resolve it through the Asset-id/variant delivery route and still provide `width`, `height`, and optional `blurDataURL` to `next/image` when rendering remote images.
- The rendition table exists for images only; videos, PDFs, and other media types should not be squeezed into the same size-variant contract.
- `GET /api/site/media/[id]/variants/[variantKey]` answers `404` when no variant row exists after `ensureImageAssetVariant`, which is the case for every non-image Asset; such requests create no `phis.image_asset_variants` rows.

### `phis.font_asset_subsets`

- `PRIMARY KEY (asset_id, subset_key)`
- `asset_id INT NOT NULL REFERENCES phis.media_assets(id) ON DELETE CASCADE`
- `subset_key SMALLINT NOT NULL`
- `subset_version SMALLINT NOT NULL`
- `storage_profile_id INT NOT NULL REFERENCES phis.media_storage_profiles(id) DEFERRABLE INITIALLY DEFERRED`
- `storage_key VARCHAR(512) NOT NULL`
- `content_type VARCHAR(128) NOT NULL`
- `bytes BIGINT NULL`
- `checksum_algorithm VARCHAR(16) NULL`, `checksum_value VARCHAR(128) NULL`, both set or both null
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (storage_profile_id, storage_key)`

Contract:
- `font_asset_subsets` stores `unicode-range` cuts of a `font` Asset, one woff2 file per range; the original row and object in `media_assets` stay untouched and are what every cut is derived from.
- `subset_key` is `PhiFontSubsetKey` from `@phis/contracts/media`: `0 = latin`, `1 = latin-ext`, `2 = cyrillic`, `3 = cyrillic-ext`, `4 = greek`, `5 = greek-ext`, `6 = vietnamese`, `7 = math`, `8 = symbols`, `15 = rest`. The ranges behind each key live beside the vocabulary (`PHI_FONT_SUBSET_RANGES`, following Google's font CSS), not in the row; For `rest`, the `unicode-range` text a Theme writes comes from the Asset's `meta.font.coverage.restRanges`.
- Cuts are produced on first request to `/api/site/media/[id]/subsets/[key]` by `ensureFontAssetSubset` and stored beside the original under `<storage_key>.__subsets/<key>.woff2`. The cutter reads the codepoints from the original file itself, not from `meta`; a key the font maps no codepoint in answers 404 and creates no row.
- `subset_version` is compared against `PHI_FONT_SUBSET_VERSION`; a row with an older version is recut on its next request, so changing the ranges or the cutter means bumping that constant.
- It is not a row in `image_asset_variants`: that table is images-only, and a shared key column would make one number mean a thumbnail or a script depending on another table.
- Discarding an Asset removes its cuts' storage objects together with its variants.

### `phis.user_site_avatars`

- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `asset_id INT NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (user_id, site_id)`
- `FOREIGN KEY (user_id, site_id) REFERENCES phis.user_site_memberships(user_id, site_id) ON DELETE CASCADE`
- `FOREIGN KEY (asset_id, site_id) REFERENCES phis.media_assets(id, site_id) ON DELETE CASCADE`
- index on `asset_id`

Contract:
- One avatar per user per Site. It is Site-scoped because the Asset lives in that Site's User Space; both composite keys carry the Site, so a cross-Site avatar is unrepresentable.
- An avatar is a personal setting, not a published reference: it has no `site_cms_references` row, and deleting the Asset removes the binding instead of being blocked.

### `phis.media_discarded_objects`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `storage_profile_id INT NOT NULL`
- `storage_key VARCHAR(512) NOT NULL`
- `discarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (storage_profile_id, storage_key)`
- index on `(site_id, discarded_at, id)`

Contract:
- A retry list for storage objects whose rows are already gone. An object store cannot join a transaction, so the transaction that removes Asset rows (and their variants), or an Add-on's Media Spaces, writes each object's key here; the object removal that follows deletes the note.
- A note that survives is retried: later deletes drain the oldest notes of the Site in bounded batches (`drainPhiDiscardedMediaObjects` in `src/lib/media-asset-delete.ts`).
- Discarding the same object twice is one note.

### `phis.user_accounts`

- `id SERIAL PRIMARY KEY`
- `preferred_locale VARCHAR(8) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- `id` is the one global Phi user id and remains the same across Sites.
- `preferred_locale` stores the user's preferred UI locale when explicitly captured from registration or later settings updates.
- `flags` stores global non-role state: `1 << 0` disabled, `1 << 1` must change password, `1 << 2` Theme
  light, `1 << 3` Theme dark. Neither Theme bit means the account chose no half and the browser's
  `prefers-color-scheme` speaks for it, so a new account is already right at `flags = 0`; both set is a
  contradiction nothing writes and is read as neither.
- `user_accounts` contains no email, password, provider, commerce-account, or Site-membership shortcut.
- Global account existence resolves here; durable login identities and Site admission resolve through the
  normalized relations in [AUTHENTICATION.md](./AUTHENTICATION.md).
- The view `phis.user_account_directory` projects each account's primary address (or, without one, its
  most recently verified address) as `email_normalized`.

### `phis.user_emails`

- `id SERIAL PRIMARY KEY`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `email_normalized VARCHAR(320) NOT NULL UNIQUE`
- `verified_at TIMESTAMPTZ NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `source SMALLINT NOT NULL` (CHECK `IN (1, 2, 3, 4, 5, 9, 20, 21, 22, 23)`)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- An accepted durable email belongs to exactly one global user; registration-intent email snapshots are
  not durable account-email rows.
- `flags & 1` marks the primary address. The partial unique index `user_emails_primary_user_idx` on
  `(user_id) WHERE (flags & 1) <> 0` enforces at most one primary row per user, so the bit position is
  fixed.
- `source` records where the address came from (`PhiUserEmailSource`): values below `20` are Core
  origins (`1` operator, `2` admin, `3` registration, `4` self, `5` directory, `9` an unnamed provider);
  `20` and above are named providers (`20` Google, `21` Apple, `22` Microsoft, `23` GitHub). There is no
  unknown value.
- Email is a verified contact/discovery attribute, not an external identity key or unconditional linking
  proof.

### `phis.user_password_credentials`

- `user_id INT PRIMARY KEY REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `password_hash TEXT NOT NULL`
- `changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Password hashing, verification, rehashing, reset, and revocation policy are Core-owned.
- Site policy determines whether the global credential may be used on that Site.

### `phis.user_auth_identities`

- `id SERIAL PRIMARY KEY`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `issuer VARCHAR(512) NOT NULL`
- `subject VARCHAR(512) NOT NULL`
- `provider_key VARCHAR(64) NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `last_used_at TIMESTAMPTZ NULL`
- `UNIQUE (issuer, subject)`

Contract:
- `(issuer, subject)` is the sole durable external-login identity. Email, provider username, client id,
  access token, and display name never replace it.
- One global user may own several external identities; one external identity belongs to one user.
- A Site/provider installation is validated before this global identity mapping is resolved.

### `phis.user_site_memberships`

- `id SERIAL PRIMARY KEY`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `user_site_flags INT NOT NULL DEFAULT 0`
- `authorization_revision INT NOT NULL DEFAULT 0`
- `last_login_at TIMESTAMPTZ NULL`
- `module_state JSONB NOT NULL DEFAULT '{}'::jsonb`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (user_id, site_id)`

Contract:
- `user_site_flags` stores site-local state; today that is enabled/disabled access alone. Core keeps no
  newsletter consent (owner, 2026-11-24: newsletters become an Add-on, which keeps the consents it
  offers; see [design/ADDONS_PLANNED.md](./design/ADDONS_PLANNED.md) section 6). Bit `1 << 1` held it and
  is free. An existing database clears it by hand, as the serving role (the development database
  `phi_server_dev` received it so):

  ```sql
  UPDATE phis.user_site_memberships SET user_site_flags = user_site_flags & ~2 WHERE user_site_flags & 2 <> 0;
  UPDATE phis.registration_intents SET flags = flags & ~1 WHERE flags & 1 <> 0;
  ```
- `last_login_at` stores the last successful login for this user on this site.
- `authorization_revision` increments whenever the user's Core role claim, effective group membership, own
  ladder grant, or a grant or the state of a Team they stand in changes on the Site, and participates in
  authorization-sensitive cache identity.
- `user_site_memberships` is the Site membership and Site-state source. Core role authority is stored in
  `user_site_role_claims` (own) and the Team tables, levels in `site_ladder_grants` and the Team tables,
  and group membership in `site_group_members`. `user_accounts` carries no role authority.
- `module_state` holds what a person decided, under keys a Module owns: an object whose keys are
  `<package>/<key>` and whose values follow the shapes in `@phis/contracts/user-state` (`flag`, `marker`,
  `value`, `set`). It is deliberately not `meta`: Core writes its own columns, a Module writes only
  through the validating route, and separate names keep a stray write across that line out of the
  question. A key that was never written is absent rather than defaulted, and what absence means belongs
  to the Module that declared the key. Core's own account facts stay bit flags in `user_site_flags` and
  `user_accounts.flags`; this exists because bits cannot be allocated to an unknown number of Modules.
  Every write names one key and sets that path alone, so two Modules writing at the same moment do not
  overwrite each other. The column is not read while a session resolves -- `user_sessions` selects only
  `user_site_flags` from this row, and a value paid for on every request would be the wrong trade for
  something a minority of renders needs.
- If no `user_site_memberships` row exists for `user_id + site_id`, the viewer cannot receive a Site
  session or authenticated Site role authority.
- This relation is the only Site-admission source; `user_accounts` carries no parallel Site list.
- The Core roles, their meaning, and Area access are defined in [AUTHORIZATION.md](./AUTHORIZATION.md).

### `phis.user_site_role_claims`

- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `provider_id VARCHAR(255) NOT NULL` (CHECK: namespaced id)
- `role_flags INT NOT NULL` (CHECK `role_flags > 0`)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (user_id, site_id, provider_id)`
- `FOREIGN KEY (user_id, site_id) REFERENCES phis.user_site_memberships(user_id, site_id) ON DELETE CASCADE`

Contract:
- The row with `provider_id = '@phis/server/core'` stores the assigned Core role matrix (`PhiBaseRole`).
  Core writes only that provider.
- A row for another provider counts only while that provider is available in the Site capability
  snapshot (`resolveEffectivePhiViewerRoleClaims`).
- Zero assignments are represented by deleting the provider row.
- This is the person's own claim. Their effective Core flags OR in the roles of every Team they stand in
  (`phis.site_team_core_roles`); every SQL reader reads them through `phiEffectiveCoreRoleFlagsSql`
  (`src/db/ladder-grants.mts`).
- Levels on ladders are not bit flags here; see `phis.site_ladder_grants`.

### `phis.site_auth_config`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `config_version SMALLINT NOT NULL DEFAULT 1` (CHECK `= 1`)
- `policy_revision INT NOT NULL DEFAULT 1` (CHECK `> 0`)
- `config JSONB NOT NULL` (default: password sign-in only, automatic registration, `verified-email-confirm` linking)
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- One row is the only Site-level Auth configuration source of truth.
- Every configuration write increments `policy_revision`. A session established under an older revision is
  re-evaluated against the current policy on its next read (see `user_sessions.auth_policy_revision`).
- The closed version-1 document contains `policy`, `methods`, and `providers`.
- Policy contains registration, linking, password, passkey, factor, recovery, session, and callback-origin
  settings.
- Methods contain the enabled method/stage combinations, order, installation key, and public
  presentation metadata. The column default enables `password/primary`, `passkey/primary` and, at
  `second-factor`, `totp`, `passkey` and `email-otp`; its factor policy is `{ "rules": [] }`.
- Providers contain installation key, provider key, issuer, client id, opaque secret reference,
  non-secret adapter configuration, and enabled state.
- Provider secret values never enter the JSON. The deployment secret store is authoritative.
- Core parses and validates the complete document on every read and writes it atomically under a row lock.
- Site Auth settings may mutate only the current Site row through authorized Core operations.

### `phis.user_auth_factors`

- `id UUID PRIMARY KEY`
- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `factor_type SMALLINT NOT NULL` (CHECK `IN (1, 2, 3, 4)`)
- `factor_key BYTEA NULL`
- `factor_data JSONB NOT NULL DEFAULT '{}'::jsonb`
- `secret_ciphertext BYTEA NULL` -- the AES-256-GCM ciphertext of the TOTP seed (`transaction-crypto.ts`)
- `secret_iv BYTEA NULL` -- the 12-byte initialization vector (CHECK `octet_length = 12`)
- `secret_auth_tag BYTEA NULL` -- the 16-byte GCM tag (CHECK `octet_length = 16`)
- `label VARCHAR(128) NULL`
- `confirmed_at TIMESTAMPTZ NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `last_used_at TIMESTAMPTZ NULL`
- `consumed_at TIMESTAMPTZ NULL`
- `FOREIGN KEY (user_id, site_id) REFERENCES phis.user_site_memberships(user_id, site_id) ON DELETE CASCADE`
- `UNIQUE (user_id, site_id, factor_type, factor_key)`; partial unique index on `factor_key` where `factor_type = 1`;
  partial unique index on `(user_id, site_id, factor_data->'position')` where `factor_type = 3`; partial
  unique index on `(user_id, site_id)` where `factor_type = 4`

Contract:
- Factor types are closed and numeric: `1 = passkey`, `2 = TOTP`, `3 = recovery code`, `4 = e-mail code`
  (a confirmed switch: no key, no secret, never consumed).
- A CHECK enforces the storage shape per type: TOTP rows carry the encrypted secret triple, no
  `factor_key`, and are never consumed; passkey and recovery-code rows carry `factor_key` and no secret.
- `factor_key` is raw binary WebAuthn credential-id material for passkeys and the raw hash for recovery
  codes; it is not a UUID or a repeated textual method label. A passkey credential id is unique across
  all users.
- Passkeys store only public WebAuthn credential material and RP/origin scope; private keys remain on the
  authenticator. A CHECK (`user_auth_factors_passkey_data_check`) holds a passkey row's `factor_data` to
  `{ rpId, publicKey, userHandle, signCount, transports, flags[, aaguid] }`: the RP id it was registered
  for, the COSE public key and WebAuthn user handle (base64url), the signature counter, the transports,
  and the BE/BS bits as `flags` (`PHI_PASSKEY_FLAGS`). A passkey is confirmed when it is stored.
- TOTP seeds are encrypted, recovery codes are hashed, and successful enrollment requires a confirmed
  challenge (`confirmed_at`). A used recovery code sets `consumed_at`.
- A recovery code's `factor_data` is `{ position }`, its place in its set of ten, 1 to 10
  (`user_auth_factors_recovery_code_data_check`), unique per person and Site; codes are shown and reported
  in that order. Added 2026-12-09 in the CREATE statement, with no schema version raised; an existing
  database receives the CHECK and the index by hand, after its codes stored before then were given their
  positions in one statement (numbered by id per person and Site). The development database
  `phi_server_dev` received it so.

### `phis.auth_email_codes`

- `id UUID PRIMARY KEY` -- what the outbox row of its mail names; a new code has a new id
- `session_id UUID NOT NULL REFERENCES phis.user_sessions(id) ON DELETE CASCADE`
- `purpose SMALLINT NOT NULL` (CHECK `IN (1, 2, 3)`: 1 sign-in, 2 enrolment, 3 proof)
- `payload_ciphertext BYTEA NOT NULL`, `payload_iv BYTEA NOT NULL`, `payload_auth_tag BYTEA NOT NULL` --
  `{ code, address }`, AES-256-GCM (`transaction-crypto.ts`)
- `attempts SMALLINT NOT NULL DEFAULT 0` (CHECK `BETWEEN 0 AND 5`), counted before a comparison
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `sent_at TIMESTAMPTZ NULL`, `expires_at TIMESTAMPTZ NOT NULL`
- `UNIQUE (session_id, purpose)`; index on `expires_at`

Contract (AUTHENTICATION.md, "Email codes"): one live code per session and purpose, deleted in the statement
that accepts it; expired rows go with the hourly job `auth.prune`.

### `phis.auth_transactions`

- `id UUID PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `provider_installation_key VARCHAR(64) NULL`
- `user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `method_key VARCHAR(64) NOT NULL`
- `stage VARCHAR(32) NOT NULL` (CHECK `IN ('primary', 'second-factor', 'step-up', 'recovery')`)
- `state_hash BYTEA NOT NULL UNIQUE` -- the SHA-256 of the state, 32 bytes (CHECK `octet_length = 32`)
- `nonce_hash BYTEA NULL` -- the SHA-256 of the nonce, 32 bytes when present
- `payload_ciphertext BYTEA NOT NULL` -- the AES-256-GCM ciphertext of the payload
- `payload_iv BYTEA NOT NULL` -- the 12-byte initialization vector (CHECK `octet_length = 12`)
- `payload_auth_tag BYTEA NOT NULL` -- the 16-byte GCM tag (CHECK `octet_length = 16`)
- `next_path VARCHAR(1024) NOT NULL`
- `expires_at TIMESTAMPTZ NOT NULL`
- `consumed_at TIMESTAMPTZ NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- index on `expires_at`

Contract:
- An Auth transaction is opaque, expiring, and one-use. It binds the trusted Site, provider installation
  or method, stage, the user when known, OAuth/OIDC correlation data, and a safe relative return
  destination (`next_path`).
- Only hashes of the state and nonce are stored; the rest of the transaction payload is encrypted.
- Consumption is one conditional `UPDATE` on `(site_id, state_hash)` that requires `consumed_at IS NULL`
  and an unexpired row, so a replayed state finds nothing.
- Expired rows, and rows consumed more than a day ago, are deleted by `deleteExpiredAuthTransactions`.

### `phis.user_sessions`

- `id UUID PRIMARY KEY`
- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `session_secret_hash BYTEA NOT NULL` -- the SHA-256 of the secret half of the session cookie, 32 bytes (CHECK `octet_length = 32`); compared in constant time
- `authenticated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `assurance_level SMALLINT NOT NULL DEFAULT 1` (CHECK `>= 0`)
- `auth_state SMALLINT NOT NULL DEFAULT 3` (CHECK `IN (1, 2, 3)`)
- `auth_policy_revision INT NOT NULL DEFAULT 1` (CHECK `>= 0`)
- `auth_method_keys VARCHAR(64)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(64)[]`
- `next_path VARCHAR(1024) NOT NULL DEFAULT '/'`
- `expires_at TIMESTAMPTZ NOT NULL`
- `last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `revoked_at TIMESTAMPTZ NULL`
- `ip_address INET NULL`
- `user_agent VARCHAR(512) NULL`
- `device_id UUID NULL` -- the random id of the browser the session was signed in from (`phis_device` cookie)
- `FOREIGN KEY (user_id, site_id) REFERENCES phis.user_site_memberships(user_id, site_id) ON DELETE CASCADE`

Contract:
- Every session belongs to exactly one Site membership. A session for one Site is never accepted as a
  session for another Site.
- The browser receives only the opaque id/secret cookie transport; the stored secret is hashed.
- Authentication methods and assurance describe how this session was established and support server-side
  step-up checks; they are not role claims.
- `auth_state` is `3 = complete` only when the Site policy is satisfied. `1` (factor enrollment required)
  and `2` (factor challenge required) sessions are not accepted as authenticated Site sessions; they
  only carry the user through the factor workflow. Completing it sets `auth_state = 3` and assurance `2`.
- `auth_policy_revision` is the `site_auth_config.policy_revision` the state was evaluated under. When the
  Site policy revision is newer, the session is re-evaluated on read and rejected unless it is still
  complete. A Core role change sets the live sessions of that membership to `0`, because the policy's
  role scope may reach them now. A session under a grace deadline that has not passed keeps its old
  revision, so it is asked again on every read until the deadline has.
- `next_path` is the normalized relative destination requested at sign-in, recorded with the session.
- `device_id` is the browser's `phis_device` cookie at sign-in: a random UUID Core writes when the browser
  carries none, never derived from user or request data. When a session becomes complete (at sign-in, or
  when its factor workflow completes), every other live session of the same user on the same Site with
  the same `device_id` is revoked (`revoked_at`), so only the newest sign-in of a browser counts. IP
  address and User-Agent are deliberately not used to recognise a device. `NULL` never matches.
- Provider access tokens are not session fields. Tokens retained for provider API access belong to a
  separate encrypted integration/Add-on store.

### `phis.user_password_reset_tokens`

- `id SERIAL PRIMARY KEY`
- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `token_hash BYTEA NOT NULL UNIQUE` -- the SHA-256 of the token, 32 bytes (CHECK `octet_length = 32`)
- `expires_at TIMESTAMPTZ NOT NULL`
- `consumed_at TIMESTAMPTZ NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `FOREIGN KEY (user_id, site_id) REFERENCES phis.user_site_memberships(user_id, site_id) ON DELETE CASCADE`
- indexes on `(user_id, site_id, expires_at DESC)` and `(site_id, expires_at DESC)`

Contract:
- A reset token is Site-scoped through the membership it belongs to.
- Only the SHA-256 digest of the token is stored, as 32 bytes; the token itself is sent to the user once.
- The lifetime defaults to two hours and is never shorter than 60 seconds.
- Consuming a token sets `consumed_at` once; a consumed or expired token is not accepted.

### `phis.user_profiles`

- `user_id INT PRIMARY KEY REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `first_name VARCHAR(128) NOT NULL`
- `last_name VARCHAR(128) NOT NULL`
- `company_name VARCHAR(256) NULL`
- `phone VARCHAR(64) NULL`
- `mobile VARCHAR(64) NULL`
- `phone_digits VARCHAR(64) GENERATED ALWAYS AS (NULLIF(regexp_replace(phone, '[^0-9]', '', 'g'), '')) STORED`
- `mobile_digits VARCHAR(64) GENERATED ALWAYS AS (NULLIF(regexp_replace(mobile, '[^0-9]', '', 'g'), '')) STORED`
- `fax VARCHAR(64) NULL`
- `address_1 VARCHAR(255) NULL`
- `address_2 VARCHAR(255) NULL`
- `postal_code VARCHAR(32) NULL`
- `city VARCHAR(128) NULL`
- `province VARCHAR(128) NULL`
- `country_code CHAR(2) NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- `user_profiles` stores Phi-owned global profile data.
- `phone` (business telephone) and `mobile` are the person's numbers as they typed them, valid on every Site as the names are; `users:v1` answers them as `phone` (`setUserProfilePhones` writes them for `PATCH /api/v1/auth/profile/phone`, and `/api/v1/auth/me` reads them back). `phone_digits` and `mobile_digits` are derived by the table, never written: the member picker (`GET /api/site/members`, `searchSiteMembers`) matches a query that is a telephone number against them, as a substring of the digits with the query's leading zeros dropped. Added 2026-11-24; existing databases receive both by hand (`ALTER TABLE phis.user_profiles ADD COLUMN IF NOT EXISTS phone_digits ...` and `mobile_digits`, as above), which computes them for the rows already there.
- A change of the names (`upsertUserProfile`, which writes nothing when nothing changed), of the numbers, or of the primary e-mail address (`updateUserAccountProfileFields`) owes `user.changed` with `name`, `phone` or `email` on every Site the person is a member of (see `phis.addon_event_outbox`).
- The single address of the profile (`address_1` .. `country_code`) is left as it is and read by nothing in `users:v1`; a Site's addresses are `phis.site_addresses`.
- A Site-specific commerce profile kept by another system (a Medusa customer, through a future Add-on) is
  that system's record; it does not change global identity ownership.

### `phis.registration_intents`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `email VARCHAR(320) NULL`
- `first_name VARCHAR(128) NULL`
- `last_name VARCHAR(128) NULL`
- `company_name VARCHAR(256) NULL`
- `password_ciphertext BYTEA NULL` -- the AES-256-GCM ciphertext of the password (`registration-secret.ts`)
- `password_iv BYTEA NULL` -- the 12-byte initialization vector (CHECK `octet_length = 12`)
- `password_auth_tag BYTEA NULL` -- the 16-byte GCM tag (CHECK `octet_length = 16`)
- `locale VARCHAR(8) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `status SMALLINT NOT NULL DEFAULT 0`
- `verification_token_hash BYTEA NOT NULL` -- the SHA-256 of the link token, 32 bytes (CHECK `octet_length = 32`)
- `verification_token_expires_at TIMESTAMPTZ NOT NULL`
- `verified_at TIMESTAMPTZ NULL`
- `consumed_at TIMESTAMPTZ NULL`
- `meta JSONB NULL` -- `{ "nextPath": "/…" }` when the registration started with a `next` target (a Site-relative path, `normalizeAuthNextPath`); confirmation hands it back so the login after it returns there
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- Retention: the hourly Core job `auth.prune` deletes registrations that were never consumed a week after their
  link ran out (`verification_token_expires_at < NOW() - 7 days`, at most 1000 a run); deleting an account
  deletes every registration of its user or under one of its addresses (`deletePhisAccount`).

Contract:
- `registration_intents.flags` holds the intent's yes/no answers as bits rather than standalone boolean columns. No bit is assigned: the newsletter opt-in it carried into the membership is gone (owner, 2026-11-24).
- On successful confirmation, `registration_intents.user_id` should be linked to the final `user_accounts` row.
- `registration_intents.user_id = NULL` means a new account registration intent.
- `registration_intents.user_id IS NOT NULL` means a confirmed account update intent, such as an email change.
- A confirmed profile email change writes `phis.user_emails`; it never restores an email field on
  `user_accounts`. Site-scoped commerce synchronization is a separate external-account workflow.
- After an intent reaches `consumed`, redundant personal snapshot fields such as `email`, `first_name`, `last_name`, and `company_name` should be cleared to `NULL` for data minimization.
- Final account-existence checks should resolve against `phis.user_accounts`, not against the intent row itself. If an intent needs to be correlated after consumption, that should happen through `user_id`.
- Re-registering the same email on the same site should supersede older pending intents and create one fresh pending intent.

### `phis.form_definitions`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `owner_module_id VARCHAR(160) NOT NULL`
- `form_id VARCHAR(255) NOT NULL`
- `version INT NOT NULL DEFAULT 1`
- `status SMALLINT NOT NULL DEFAULT 1`
- `flags INT NOT NULL DEFAULT 0`
- `title VARCHAR(128) NOT NULL`
- `description TEXT NULL`
- `category VARCHAR(64) NULL`
- `tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`
- `descriptor JSONB NOT NULL`
- `submit_handler_key VARCHAR(128) NULL`
- `confirm_handler_key VARCHAR(128) NULL`
- `preview_handler_key VARCHAR(128) NULL`
- `default_config JSONB NOT NULL DEFAULT '{}'::jsonb`
- `variant VARCHAR(64) NULL`
- `config JSONB NOT NULL DEFAULT '{}'::jsonb`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, form_id, version)`

Contract:
- `form_id` is the complete lowercase namespaced identity `<npm-package>/forms/<form-key>`.
- `owner_module_id` records the Runtime Module that owns the preset or Site override lifecycle; it is
  metadata and never forms a second identity with `form_id`. Its package namespace must match the
  package namespace in `form_id`; SQL checks reject mismatches and malformed namespaced ids.
- `status = 0` is the reserved Working Draft state, `status = 1` is Published, and `status = 2` is an
  archived Published revision. Partial unique indexes allow at most one Working Draft and one Published
  revision per Site and Form.
- `descriptor` is one atomic versioned document with `schemaVersion = 1`, `fields`, and `actions`; a SQL
  CHECK enforces that shape.
- Split `fields` and `validation` columns are not part of v1.
- The descriptor owns visual layout, fields, validation-provider references, labels, and actions only.
- Execution targets, status, CSRF/guard policy, and server security stay in dedicated columns/config and
  flags. `flags & 1` means the published form may request a server-issued Form guard.
- `descriptor.key` must equal normalized `form_id`; persistence rejects mismatches before SQL execution.

### `phis.site_content`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `type SMALLINT NOT NULL`
- `slug VARCHAR(255) NOT NULL`
- `status SMALLINT NOT NULL DEFAULT 0`
- `current_version_id INT NULL`
- `published_version_id INT NULL`
- `submitted_version_id INT NULL`
- `instance_id VARCHAR(16) NULL`, unique per Site where set
- `published_at TIMESTAMPTZ NULL`
- `expires_at TIMESTAMPTZ NULL`
- `sort_order INT NOT NULL DEFAULT 0`
- `meta JSONB NOT NULL DEFAULT '{}'::jsonb`
- `flags INT NOT NULL DEFAULT 0`: `1` a Widget's content taken off the live Site
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, type, slug)`

Contract:
- `site_content*` remains the canonical redaction/publishing store for site-owned content.
- Content widgets are bound to `site_content` by their instance id (`instance_id`) instead of embedding copy in widget config.
- `asset` is the content type for a reusable image/media wrapper and must point at `media_assets.id` through `site_content_versions.asset_id`.
- Widget-owned content (`asset`, `text`, `html`, `markdown`) follows [CONTENT.md](./CONTENT.md): it is
  bound to its Widget by `instance_id`, every changed save appends a version and moves
  `current_version_id`, and only a publish moves `published_version_id`. The live Site reads the
  published version, editors and previews the current one; a structure publish never moves either.
- `submitted_version_id` is the version put forward for publication; a publish clears it.
- Withdrawing a published Widget content sets `flags` bit `1`: a Page publish or release leaves it offline,
  and publishing the content itself clears the bit.
- `meta.place` is where the Editor's lists say the content is shown: `{ scope: "page", area, pageScopeId,
  ownerModuleId, presetKey }` or `{ scope: "area", area }`. A Site Page is named by its scope, never by path.
- `news` states its terms in its own columns as well, and two authorities write them. A save is `PHI_ACCESS_CONTENT_EDITING`: it appends a version, writes `title`, `subtitle` and
  `content` as `site_content_version_text` rows and moves `current_version_id`. A publish is
  `PHI_ACCESS_PUBLISHING`: it sets `status`, points `published_version_id` at `current_version_id` and
  states `published_at` and `expires_at`. An edit after a publish is therefore kept back until it is
  published in turn.
- A `news` entry is answered publicly while `status = published`, `published_at <= NOW()` and
  `expires_at` is null or in the future. A schedule and an expiry are read filters, not states: nothing
  runs at the appointed minute, and an expired entry keeps its row and its publication.
- A `news` version's `meta` states how its words are to be read, and nothing else: `sourceLocale` is the
  language they are written in (`null` for the Site's own), `translate` whether a reader in another
  language may be served a translation. They sit on the version rather than the entry because a later
  version may be written in another language, and a save states both every time.
- `news` text is kept under a spoken translation context -- `news entry title`, `news entry subtitle`,
  `news entry body` -- which is part of a message's identity and is handed to the provider as a hint. The
  context is deliberately not per entry: one phrase for all titles keeps identical sentences on one row.
  The read path states the same values, so a cached translation lands on the row the entry points at.
- `news` translations are pulled, never pushed. A save translates nothing; the first read in a language
  that has no translation yet asks for one and caches it. An entry written in another language than the
  Site's own takes the external route: translated into the Site's language as its own message, the
  original kept as the answer for its own language, every further language derived from the canonical one.
  A corrected text is a new message row, so nothing is invalidated.
- A `news` entry's tags are plain strings in the content row's `meta`, trimmed and lower-cased: the string
  is the tag's identity, so two spellings would be two tags. They are translated on read like the other
  fields, under the context `news tag`, and become messages the first time they are read in another
  language -- the translator ensures a message for whatever it is handed, so nothing registers them first.
- A `news` body is Markdown and is translated where it is rendered, paragraph by paragraph, so its
  structure never reaches a provider. `GET /api/v1/entries/news` therefore answers `content` as it was written,
  with `sourceLocale` beside it.
- A published `news` entry must be withdrawn before it can be deleted. Withdrawal clears
  `published_version_id`, `published_at` and `expires_at` and leaves every version in place.
- `site_content(type=asset)` is created on demand when a widget binds to a media asset, not eagerly on media upload.
- `text` is the canonical content type for database-backed `simple-text` widget copy.
- Rich text should use its own dedicated `site_content(type=html)` path instead of overloading `type=text`.
- The CMS POST path is the authoritative HTML trust boundary. For `contentBinding.storage=html`, the
  backend sanitizes the declared source field before persisting the immutable `site_content(type=html)`
  version; the Widget config does not keep the field. Client-side authoring checks are advisory and cannot replace this
  write-time enforcement.
- `site_content(type=html)` and `site_content(type=markdown)` are the declared internal content channel
  from [REFERENCES.md](./REFERENCES.md). The write sanitizer accepts `phis:page/<reference>` and
  `phis:asset/<asset-id>` there, and `img` exists in that channel because an Asset reference is expressed
  as an image source. Every other sanitizer caller keeps the external-only scheme set.
- Only the canonical literal reference form survives. A value that reaches a `phis:` scheme through
  percent-encoding or other obfuscation loses its `href`/`src` attribute rather than being repaired,
  and a well-formed scheme with an invalid reference grammar is dropped the same way.
- Both channels index their surviving references into `site_cms_references` with `source_kind = content`
  in the same transaction as the content write, so path-change reporting and delete guards see content
  bodies and not only revision trees.
- Already persisted HTML is not re-sanitized by Public or App clients. Server-rendered presets, external
  documents, and translation-provider output remain separate trust boundaries and must be sanitized
  before they reach an HTML rendering sink.
- Inline markdown should use `site_content(type=markdown)` with `site_content_version_text.field_name = markdown`.
- URL-backed markdown remains external-source content and should not create a `site_content` row.
- The backend write path must not hardcode those persistence routes by concrete widget `typeKey`.
- The CMS widget write payload should instead carry explicit content-binding metadata, for example storage channel plus source config field, and persistence should follow that declarative contract.
- A preset node keeps its shipped value in config until a content write binds it; a structure save never
  creates a row for a preset node.
- A widget-owned row is deleted with the last revision that places its Widget; a preset node's row is not
  swept by revision deletion.
- Structure and placement are modeled through CMS revision trees, not through separate relational layout/widget tables.

### `phis.site_area_scopes`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `area_id SMALLINT NOT NULL DEFAULT 1`
- `published_revision_id INT NULL`
- `working_draft_revision_id INT NULL`
- `working_module_draft_revision_id INT NULL`
- `published_modules_revision_id INT NULL`
- `submitted_revision_id INT NULL`
- `submitted_module_revision_id INT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, area_id)`

Contract:
- One area scope exists per `site + area`.
- `area_id` is the Area's visibility-mask bit from `PhiCmsVisibilityContext` (public `1`, app `2`, admin `8`,
  editor `16`, accounting `64`, builder `256`), not an ordinal. The same holds for `site_page_scopes.area_id`
  and `site_cms_references.target_area_id`.
- An Area is two things stored and published apart, each with a published and a Working Draft pointer:
  - its **structure** -- Regions, Layouts, Widgets, Overlays, controller settings and `config.shell`,
    under a `sourcePreset` identity: `published_revision_id` and `working_draft_revision_id`;
  - its **Module selection** -- `config.modules` and nothing else: `published_modules_revision_id` and
    `working_module_draft_revision_id`.
- The two are apart because the shell an Area takes depends on the Modules it runs: the selection must be
  readable before the identity a structure is stored under is known. A structure publish moves only
  `published_revision_id` and merges nothing; a Modules publish moves only `published_modules_revision_id`
  and runs the materializers (Media availability, thread kinds, Module seeds) in its transaction. A
  structure publish runs none of them, because a structure decides nothing about Modules.
- The revision history lists the two apart: `GET /api/site/cms/revisions` takes `kind=area` for the structure
  revisions (rows without the Modules flag, marked against the structure pointers) and `kind=modules` for the
  Module selections (rows with the flag, marked against the Module pointers). Every row names its `kind`.
  Restore and delete take the same `kind` and refuse a row of the other half as not found; a restored
  Modules revision becomes the Module draft, a restored structure revision the structure draft.
- The history is read in pages, newest first: `limit` (default 50, at most 200) and `before`, a revision id
  below which the page starts.
- A Navigation or Theme save states `baseRevisionId`, the revision its state came from (`null` where nothing
  was stored), and is refused with `409` when the Working Draft, else the published revision, is another.
- A save or publish that names a picture or Page the Site no longer has answers `409` with
  `code: "cms_reference_missing"`; a Widget whose content the save cannot store answers `400` with
  `code: "cms_widget_content_missing"` and `field` (a Widget that never had content and states no value saves).
- The Page and Area saves answer `contentVersions` beside the draft state: the content version each bound
  Widget's next save builds on (CONTENT.md, Concurrent writers).
- The Page and Area draft reads answer only `revisionId`, `version`, `nextNodeSequence` and `sourcePreset`
  for `fields=head`, and `submission` beside them; the Page and Area publish routes answer `revisionId` and
  `contents`.
- Saving or publishing Modules never creates, changes or freezes a structure revision: an Area that never
  stored a structure keeps resolving to its code-owned shell however often its Modules are published.
- `submitted_revision_id` and `submitted_module_revision_id` are what each half has put forward for release
  (CONTENT.md, Submission). A save on the submitted draft writes a new revision. Page, Navigation and Theme
  scopes carry `submitted_revision_id` the same way. A submitted revision is live: history does not delete it,
  its reference rows count, and moving a submission does not move the Site read marker.
- The pointers carry no foreign key, like every other scope pointer: a revision row belongs to its scope
  through `area_scope_id`, and the scope's writers keep the pointers on rows of that scope.
- Published live reads resolve the structure through `published_revision_id`, only for the `sourcePreset`
  identity the caller names (`GET /api/v1/site/area?ownerModuleId&presetKey`), and the Module selection
  through `published_modules_revision_id` whatever identity is named, also when none is.
- Everything that asks which Modules a Site runs reads `published_modules_revision_id`
  (`materializeSiteMediaAvailabilityWithDb`, `materializeSiteThreadKindsWithDb`,
  `materializeSiteModuleSeedsWithDb`, `listPhiSiteActiveModuleIdsWithDb`, `phis auth restore-preset`).
- Clearing the structure (`DELETE /api/site/cms/area/override`) deletes the structure revisions and nulls
  both structure pointers and `submitted_revision_id`; it is refused when the named identity is not the one the structure stands on.
  The Modules revisions and the Module pointers stay, and the scope row is deleted only when all six
  pointers are null. The materializers do not run: nothing they read changed.
- No separate materialized live shell tables should sit between the published revision pointer and runtime rendering.

### `phis.site_page_scopes`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `area_id SMALLINT NOT NULL DEFAULT 1`
- `path VARCHAR(512) NULL`
- `draft_path VARCHAR(512) NULL`
- `owner_module_id VARCHAR(255) NULL`
- `preset_key VARCHAR(255) NULL`
- `tombstoned_at TIMESTAMPTZ NULL`
- `published_revision_id INT NULL`
- `working_draft_revision_id INT NULL`
- `submitted_revision_id INT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `CHECK ((path IS NOT NULL AND owner_module_id IS NULL AND preset_key IS NULL) OR (path IS NULL AND owner_module_id IS NOT NULL AND preset_key IS NOT NULL))`
- `CHECK (owner_module_id IS NULL OR owner_module_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$')`
- `CHECK (draft_path IS NULL OR path IS NOT NULL)`
- Partial unique index on `(site_id, area_id, path)` where `path IS NOT NULL`
- Partial unique index on `(site_id, area_id, draft_path)` where `draft_path IS NOT NULL`
- Partial unique index on `(site_id, area_id, owner_module_id, preset_key)` where `owner_module_id IS NOT NULL`
- Index on `(site_id, area_id, tombstoned_at, id)`

Contract:
- A Site-authored exact Page has one immutable Scope id, one mutable canonical `path`, and no
  module-preset identity. The unique `(site_id, area_id, path)` constraint protects route allocation but
  does not make the path the Page identity.
- A module route snapshot has one scope per `site + area + owner_module_id + preset_key`; its concrete request path is not part of the scope identity, including for dynamic `:id` routes.
- Exactly one address kind is populated. Path lookup is never used as a compatibility alias for a module-preset scope.
- `area_id` is the internal numeric area identifier for the concrete area. It is not a visibility mask.
- The scope stores the current published revision pointer and the current working draft pointer.
- Site Page path mutation follows [REFERENCES.md](./REFERENCES.md#explicit-path-change-command): it is an
  explicit Scope command, independent of revisions and Undo/Redo. Module Page paths remain
  descriptor-owned and immutable to the Site.
- `draft_path` is the pending path of a Site Page: the path change command writes it, publishing the Page
  moves it into `path` and clears it, and discarding the Page draft clears it. Pending paths contend for
  addresses exactly as live paths do, through their own partial unique index.
- Site Page deletion retains the Scope row and its canonical path. The deleted Page revision state is the
  logical tombstone; `tombstoned_at` is the published side of it and is written only by
  `publishSitePageRevision`: publishing a revision marked deleted sets it, keeping the time a first
  publish of that deletion wrote, and publishing a revision that is not marked deleted clears it, which is
  the restore. A draft that marks the Page deleted writes no Scope state at all, so the published Page
  keeps resolving until the deletion is published, and discarding or deleting that draft revision leaves
  the published row exactly as the last publish left it. The path stays reserved by the existing unique
  key. Creating or restoring a Site Page at that path reactivates this Scope and reuses its immutable id
  rather than inserting another Scope. Runtime reference resolution remains id-based and never falls back
  to path matching.
- Published Page listings, the sitemap, Navigation folder-address resolution, and Module usage ignore
  Scopes whose `tombstoned_at` is set. They therefore see a deletion when it is published and not before.
  The address rules are the exception and count a tombstoned Scope as holding its path, because deletion
  reserves it.
- `tree_json.page.path` is not an independently writable source of truth. A read/render projection may
  carry the currently resolved path, but persistence resolves Site paths from the Scope column and Module
  paths from the active route descriptor.
- Published live reads resolve directly through `site_page_scopes.published_revision_id` into the page revision payload.
- No separate materialized live page tables should sit between the published revision pointer and runtime rendering.

### Internal Page and Asset references

Stable Page references and `phis:page/...` / `phis:asset/...` document references follow
[REFERENCES.md](./REFERENCES.md). Structured internal targets persist a Page Scope id or a derived Module
Page id, never a copied path. Asset targets reuse `media_assets.id` and remain Site/access constrained.

`phis.site_cms_references` is the maintained projection, updated transactionally by the same writes that
persist the referencing data. Revision JSON is never scanned to answer a reference lookup.

### `phis.site_cms_references`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `source_kind SMALLINT NOT NULL`
- `source_scope_id INT NOT NULL`
- `source_revision_id INT NULL`
- `source_location VARCHAR(1024) NOT NULL`
- `target_kind SMALLINT NOT NULL`
- `target_area_id SMALLINT NULL`
- `target_page_scope_id INT NULL REFERENCES phis.site_page_scopes(id) ON DELETE RESTRICT`
- `target_asset_id INT NULL REFERENCES phis.media_assets(id) ON DELETE RESTRICT`
- `fragment VARCHAR(512) NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, source_kind, source_scope_id, source_revision_id, source_location)`

Contract:
- `source_kind` is closed: `1 = page` (revision `tree_json`), `2 = navigation` (revision `tree_json`), `3 = content` (a trusted `site_content` HTML or Markdown body), `4 = area` (revision `tree_json`), `5 = theme` (revision `tree_json`), `6 = product` (a product's button, `phis.product_links`; added 2026-11-25, by hand as noted there).
- `source_scope_id` is the owning Page Scope, Navigation Scope, Area Scope, Theme Scope, `site_content.id`, or `products.id` for the matching source kind. Writers replace the reference set of the revision they persist -- one `(site_id, source_kind, source_scope_id, source_revision_id)` -- in the same transaction; a Content source, which has versions rather than revisions, replaces its whole set.
- An Asset reference in persisted config is a positive id in a field named `assetId` or in one whose name ends in `AssetId`; `phis:asset/<id>` is the form for trusted Markdown and HTML bodies. The collector reads exactly these two, so an Asset stored under any other shape has no index row and is deletable while the Site renders it. Normative in [REFERENCES.md](./REFERENCES.md).
- `source_location` is a JSON-Pointer-style path into the source value, with `~0`/`~1` escaping and an appended `@<offset>` when several references are embedded in one string. Content sources use the persisted field name as the root, for example `/html@42`.
- `target_kind` is closed: `1 = Site Page Scope`, `3 = Asset`. A CHECK constraint enforces that exactly the matching target columns are set. `2` was the Module preset Page and is retired: a Module Page target is not indexed at all, because the Site owns neither the Page nor its path, switching the Module off is reversible and gives its routes back, and there is no row a foreign key could point at. The absence of a row therefore does not mean nothing points at a Module Page. The numbers of the two remaining kinds are unchanged, so a stored value keeps its meaning.
- Asset targets are validated against the Site Media Space on write; a reference to an Asset outside it aborts the transaction.
- `ON DELETE RESTRICT` on both target columns makes the index the enforcement point for Page and Asset deletion, not just a reporting aid.
- The projection is read for path-change affected-reference counts, Page and Asset deletion diagnostics, and delete guards. It never rewrites reference owners: a stable identity already resolves to the new path.
- The Product source is a product's button: one row at `source_location` `/link/target` where its target is a Site Page, none for a Module Page or an https address, `source_revision_id` null because the product directory writes a link whole. `registerProduct` replaces the product's set whenever the link changes and `removeProduct` deletes it, both in the product's transaction; nothing else names a product here, so no cascade would. The row is filed under the Area the Page lies in (`site_page_scopes.area_id`): a product belongs to no Area. It is counted in a path change's affected references as `bySource.product` and holds the Page Scope under `ON DELETE RESTRICT` like every other source.
- Because a Widget body is persisted both in the revision `tree_json` and in its `site_content` row, one authored reference legitimately produces one Page-source row and one Content-source row. The per-source breakdown keeps that visible; the sum is a location count, not a distinct-authored-reference count.
- The Area source is the `tree_json` counterpart to the Page source, written by the Area draft save inside the same transaction. Area-owned trusted bodies reach the index through the Content source; the Area source covers references in Area widget or Region config, which carry no content binding.
- The Theme source is the Site-wide carrier no CMS tree reaches. One Scope per Site, a key without an Area prefix, and it holds the Root background a Module's ground was taken over into plus the brand logo. A Theme row names no Area, and a Page reference in a Theme is invalid because a Site-wide Scope has no Area to resolve one in. Written by the Theme draft save and rewritten by the Theme publish, which may promote a revision other than the current draft.
- `source_revision_id` is what makes a row's own liveness readable. Page, Navigation, Area, and Theme sources index the revision that was just written, and a draft save leaves the published revision's rows standing. A row naming a revision its Scope points at from none of its pointers is dead, and every pointer change, restore and history delete drops such rows in its own transaction: under `ON DELETE RESTRICT` a dead row would otherwise refuse the delete of an Asset the guard reports as unreferenced. The readers that would act on a row -- the Asset delete guard and the affected-reference count behind a path change -- still disregard one over the same Scope joins. A Scope is reconciled against its published, Working Draft and submitted pointers, an Area Scope against its three structure pointers: its Module pointers name Modules revisions, which index nothing. The Area structure publish rewrites the set for the tree it published; the Page, Navigation and Theme publish routes do so when they publish a Draft, so a Draft that reached the Scope by a restore is refused there, as by a save, where it names a target that is gone. Publishing the published revision again and a Site transfer do not. Publishing promotes the draft revision rather than creating one, so a published reference keeps matching. Content sources are exempt: their revision is a content version, and the orphan collector already removes their rows when a discarded Draft leaves the content unreferenced.

### CMS node identity target contract

- Layout, Widget, Overlay, and resolved Navigation item instances use one canonical 96-bit `PhiCmsInstanceId`, serialized as exactly 16 Base64URL characters and stored exclusively in revision `tree_json`.
- Layout-parent and Page/Region root-Layout references use the target Layout `instanceId`. Signal receivers use `cms:<instanceId>` and `cms:<instanceId>:<subcontrolKey>`; Widget/Layout kind is registry metadata.
- Layout type keys are exactly `<plugin-key>/<layout-type>`. Padding, background, border, radius, shadow, and effect are normal Layout config; no presentation kind or type-key suffix is persisted.
- Region padding is stored flat as `padding`, `paddingTop`, `paddingRight`, `paddingBottom`, and `paddingLeft` inside the Region config in `tree_json`.
- Codec v1 uses one version/origin header byte and one explicit closed domain byte (`area`, `page`, or `navigation`). Draft-origin ids then use six bytes for a safe 48-bit owning Draft revision id and four bytes for the Draft-local sequence. The complete id is never represented as one JavaScript number, and the earlier pre-domain v1 byte layout is invalid.
- Every Area, Page, or Navigation Draft persists one monotonic `nextNodeSequence`: Area and Page Drafts in revision `meta_json.draft.nextNodeSequence`, Navigation Drafts in `site_nav_revisions.next_node_sequence`. Deleted sequence values are never reused, and concurrent writes require Draft revision/version conflict detection.
- Preset ids use a versioned Preset header, the domain byte, and an 80-bit deterministic hash of `(contractVersion, domain, ownerModuleId, presetKey, nodeKey)`. Preset version, Site, concrete Area key, route, browser/storage path, and node type do not participate.
- Identity is independent of revision state and remains unchanged through Draft, review, preview, publish, reset, move, and config edits. Duplication or portable import creates a new target-owned Draft id; inserting into an in-memory fallback creates its Draft first.
- Publish validates encoding/active-context uniqueness and every structural/signal reference, then updates the selected revision and its scope pointer in one transaction without identity materialization.
- Exact backup/restore preserves ids, revisions, pointers, and DB sequences. Portable CMS import creates a target Draft and centrally remaps every internal reference; module-owned domain data participates only through declared module export/import hooks.
- There is no numeric CMS node id, negative-id lifecycle, CMS-node `instanceKey`, UUID alias, or compatibility reader.

### `phis.site_area_revisions`

- `id SERIAL PRIMARY KEY`
- `area_scope_id INT NOT NULL REFERENCES phis.site_area_scopes(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `tree_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `message VARCHAR(256) NULL`
- `meta_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `source_revision_id INT NULL REFERENCES phis.site_area_revisions(id) ON DELETE SET NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Area revisions are the persisted authoring source of truth for area drafts and published area state.
- A Working Draft revision keeps its draft version and `nextNodeSequence` in `meta_json.draft`.
- A Working Draft is one row rewritten in place, so `created_at` stays the first save. Every rewrite stamps `meta_json.saved = { at, byUserId }` (`updateSiteDraftRevisionWithDb`); the revision history answers it as `savedAt` and `savedByLabel`. A row without `saved` was never rewritten.
- `tree_json` stores the concrete area as string field `area`.
- `tree_json.controllerSettings` is mandatory: what the tree tells its Controllers, an array of `{ type, instanceKey, mountScope, config }` keyed by `type` and `instanceKey`, `mountScope` being the tree's own scope (`area` here, `page` on a Page). It is the same contract on a Page and on an Area; `config.signalRoutes` is checked like a node's routes against the tree's own nodes, except that a receiver `cms:<id>` outside the tree is accepted when the id is of preset origin (an Overlay a Module's preset declares is laid over the stored tree when it is shown) and refused when it is of draft origin, and there is no `enabled` (`validateCmsPageWriteInput`, `validateCmsAreaPresetWriteInput`). A tree that configures nothing stores `[]`.
- `tree_json.sourcePreset` is mandatory on a structure revision and stores `ownerModuleId`, `presetKey`, and the positive `sourcePresetVersion` of the Area shell snapshot.
- There are two tree shapes, told apart by the `Modules` flag:
  - a **structure revision** (no `Modules` flag): `{ area, sourcePreset, preset, regions, overlays,
    layoutNodes, contentWidgets, controllerSettings }`; `preset.config` may hold `shell` and nothing else
    (`validateCmsAreaPresetWriteInput`, the same rule for the write and the stored reader);
  - a **Modules revision** (`Modules` flag): exactly `{ area, preset: { config: { modules } } }` -- no
    `sourcePreset`, no Regions, no nodes, nothing else in `preset` -- where `modules.runtimeModules` is an
    array of Module ids (`validateCmsAreaModulesRevisionTree`). It indexes no references in
    `site_cms_references`: it holds nothing a reference can sit in.
- Forking a Draft from a Published snapshot preserves that source version. A newer installed preset never rewrites an existing Draft or Published snapshot.
- `flags` are `PhiCmsAreaRevisionFlags` (`@phis/contracts/cms`): `Draft`, `Published`, `Deleted` as on every
  revision table, and `Modules` (`1 << 3`), which marks a Modules revision. A Modules revision is
  `Draft | Modules` while it is the Module Working Draft and `Published | Modules` once published.
- `revision=<id>` resolves exactly one draft revision for preview when the caller is authorized, and
  `reviewRevision=<id>` any revision for review. Either may be a structure or a Modules revision; it is
  shown in place of its own half, and the other half is what is live.
- Restoring a Modules revision writes a new `Draft | Modules` revision and points
  `working_module_draft_revision_id` at it; restoring a structure revision points `working_draft_revision_id`.
  Neither touches the other half.
- Publish updates the scope pointer to the selected revision instead of materializing into legacy live tables.

### `phis.site_page_revisions`

- `id SERIAL PRIMARY KEY`
- `page_scope_id INT NOT NULL REFERENCES phis.site_page_scopes(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `tree_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `message VARCHAR(256) NULL`
- `meta_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `source_revision_id INT NULL REFERENCES phis.site_page_revisions(id) ON DELETE SET NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Page revisions are the persisted authoring source of truth for page drafts and published page state.
- A Working Draft revision keeps its draft version and `nextNodeSequence` in `meta_json.draft`.
- A Working Draft is one row rewritten in place, so `created_at` stays the first save. Every rewrite stamps `meta_json.saved = { at, byUserId }` (`updateSiteDraftRevisionWithDb`); the revision history answers it as `savedAt` and `savedByLabel`. A row without `saved` was never rewritten.
- `tree_json` stores the concrete area as string field `area`.
- `tree_json.controllerSettings` is mandatory: what the tree tells its Controllers, an array of `{ type, instanceKey, mountScope, config }` keyed by `type` and `instanceKey`, `mountScope` being the tree's own scope (`page` here, `area` on an Area). It is the same contract on a Page and on an Area; `config.signalRoutes` is checked like a node's routes against the tree's own nodes, except that a receiver `cms:<id>` outside the tree is accepted when the id is of preset origin (an Overlay a Module's preset declares is laid over the stored tree when it is shown) and refused when it is of draft origin, and there is no `enabled` (`validateCmsPageWriteInput`, `validateCmsAreaPresetWriteInput`). A tree that configures nothing stores `[]`.
- `tree_json.sourcePreset` is either `null` for a Site-authored exact Page or stores `ownerModuleId`, `presetKey`, and positive `sourcePresetVersion` for a module route snapshot.
- Forking a Draft from a Published snapshot preserves that source version. A newer installed preset never rewrites an existing Draft or Published snapshot.
- `flags` currently distinguish at least:
  - `Draft`
  - `Published`
- `revision=<id>` resolves exactly one draft revision for preview when the caller is authorized.
- Publish updates the scope pointer to the selected revision instead of materializing into legacy live tables.

### `phis.site_content_versions`

- `id SERIAL PRIMARY KEY`
- `content_id INT NOT NULL REFERENCES phis.site_content(id) ON DELETE CASCADE`
- `version_no INT NOT NULL`
- `asset_id INT NULL REFERENCES phis.media_assets(id) ON DELETE RESTRICT`
- `meta JSONB NOT NULL DEFAULT '{}'::jsonb`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (content_id, version_no)`

Contract:
- `asset_id` lives on the version because the live Site shows the published version: an image swapped
  in a draft must not reach the published page before the content is published.
- A media asset stays referenced while any version still names it.

### `phis.site_content_version_text`

- `version_id INT NOT NULL REFERENCES phis.site_content_versions(id) ON DELETE CASCADE`
- `field_name VARCHAR(64) NOT NULL`
- `msg_id INT NOT NULL REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE`
- `PRIMARY KEY (version_id, field_name)`

### `phis.site_nav_scopes`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `key VARCHAR(64) NOT NULL`
- `label VARCHAR(128) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `published_revision_id INT NULL`
- `working_draft_revision_id INT NULL`
- `submitted_revision_id INT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, key)`

Contract:
- One navigation scope exists per `site + area:key`.
- `site_nav_scopes.key` is a canonical `area:key` identifier. Area base modules declare built-in surfaces and Sites
  may add additional keys inside the same Area namespace.
- Runtime widget contracts reference declared navigation surfaces by `key`, not by database `id`.
- Area definitions in `phis-ui/plugins/runtime-modules/area-definitions.ts` declare the built-in keys, for
  example `public:header`, `public:footer`, `public:quicklinks`, `app:header`, `app:sidebar`,
  `app:account`, `admin:sidebar`, and `builder:sidebar`.
- The scope stores the current published revision pointer and the current working draft pointer.
- Published live reads resolve directly through `site_nav_scopes.published_revision_id` into the navigation overlay payload.

### `phis.site_nav_revisions`

- `id SERIAL PRIMARY KEY`
- `nav_scope_id INT NOT NULL REFERENCES phis.site_nav_scopes(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `next_node_sequence BIGINT NOT NULL DEFAULT 1` (CHECK `BETWEEN 1 AND 4294967296`)
- `tree_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `message VARCHAR(256) NULL`
- `meta_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `source_revision_id INT NULL REFERENCES phis.site_nav_revisions(id) ON DELETE SET NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Navigation revisions persist site-authored overlays over the active module descriptor tree.
- Every Navigation Draft persists the monotonic `next_node_sequence` used by the central
  `PhiCmsInstanceId` codec for Site-owned navigation items. Deleted values are never reused.
- The navigation overlay is stored in `tree_json`; no resolved navigation tree or route href is persisted.
- `tree_json` stores:
  - the Area-owned `navKey`
  - an optional surface `label` override
  - `itemOverrides` keyed by resolved preset-origin Navigation `PhiCmsInstanceId`
  - optional per-item `label`, `icon`, and `placement` overrides
  - `customItems` keyed by centrally allocated Draft-origin Navigation `PhiCmsInstanceId`
  - `tombstones` containing hidden preset-origin Navigation `PhiCmsInstanceId` values
- A placement contains `parentId` plus the sibling `index`.
- Package descriptor `itemKey` values remain compile/injection anchors and are never persisted as resolved identity.
- Missing modules leave their overrides and tombstones dormant; reinstalling the module reactivates them.
- Route targets and hrefs are immutable descriptor data and are never accepted in the persistence ABI.
- Runtime resolution combines active Area/module descriptors with the published overlay and translates the resulting labels in Shared UI.
- `icon` overrides store a namespaced icon reference string resolved by `PhiIcon` in phis-ui:
  - `antd:<icon-key>` (or a bare key) for Ant Design icons
  - `iconify:<icon>` for Iconify icons
  - `asset:<path>` for static assets served from the Site `public/` tree
  - `<package>/layouts:<motif>` and `<package>/widgets:<motif>` for Builder icons
- Any other namespace requires a shared contract update in `PhiIcon` before it is stored.

### `phis.site_theme_scopes`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `key VARCHAR(64) NOT NULL DEFAULT 'default'`
- `label VARCHAR(128) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `published_revision_id INT NULL`
- `working_draft_revision_id INT NULL`
- `submitted_revision_id INT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, key)`

Contract:
- One default theme scope exists per site for site-wide branding and frontend theme tokens.
- The initial canonical key is `default`; additional keys require an explicit product contract update before frontends consume them.
- The scope stores the current published revision pointer and the current working draft pointer.
- Published runtime reads continue to resolve through `phis.sites.theme`.
- Theme scopes are not widget instances. Widget-owned branding settings belong to their own widget config or a later dedicated contract.

### `phis.site_theme_revisions`

- `id SERIAL PRIMARY KEY`
- `theme_scope_id INT NOT NULL REFERENCES phis.site_theme_scopes(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `tree_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `message VARCHAR(256) NULL`
- `meta_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `source_revision_id INT NULL REFERENCES phis.site_theme_revisions(id) ON DELETE SET NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Theme revisions are the persisted authoring source of truth for brand/theme drafts and published theme state.
- `tree_json` stores a full theme snapshot with:
  - `key`
  - optional `label`
  - `theme`, matching the JSON shape written to `phis.sites.theme`
- Publish updates `site_theme_scopes.published_revision_id`, clears the working draft pointer, and writes the selected `tree_json.theme` to `phis.sites.theme`.
- Both the draft save and the publish replace this Scope's set in `phis.site_cms_references` under source kind `5`, in their own transaction. A ground a Module shipped becomes an Asset of this Site the moment somebody edits it, and the brand logo names one too; without those rows the delete guard reads the Theme as referencing nothing.
- The published site runtime object remains the live rendering source for pages, shells, navigation, and brand builder preview consumers unless they explicitly request a draft.

### `phis.site_groups`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `provider_id VARCHAR(255) NOT NULL` (CHECK: namespaced id)
- `key VARCHAR(160) NOT NULL` (CHECK `~ '^[a-z0-9][a-z0-9._-]{0,159}$'`)
- `name VARCHAR(255) NOT NULL`
- `kind SMALLINT NOT NULL` (`PhiSiteGroupKind`: Team 1, Company 2, Project 3; no CHECK on the list)
- `flags INT NOT NULL DEFAULT 0`
- `retired_at TIMESTAMPTZ NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, provider_id, key)` and `UNIQUE (id, site_id)`
- index on `(site_id, LOWER(name), id)`

Contract:
- The group contract is defined in [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md).
- `flags` follows `PhiSiteGroupFlags`: `1 << 0` shows each member's company to the other members.
- `kind` is stated by whoever creates the group and never changed. Core checks it at creation; a value
  this build does not know carries no rights. Only a Team (1) carries rights (the Team tables below).
- `retired_at` carries group retirement, which replaces deletion: the row and its key stay, and a retired
  group grants nothing. It is its own column because `updated_at` moves on every later edit. See
  [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#retiring-a-group).
- The composite foreign key from `media_spaces` deliberately does not cascade: deleting a group that
  still has a Space fails at commit instead of taking the Space and its contents along.

### `phis.site_group_members`

- `group_id INT NOT NULL`
- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `source_provider_id VARCHAR(255) NOT NULL` (CHECK: namespaced id)
- `source_connection_key VARCHAR(160) NOT NULL DEFAULT 'local'`
- `source_binding_or_assertion_key VARCHAR(512) NOT NULL`
- `membership_flags SMALLINT NOT NULL`
- `valid_until TIMESTAMPTZ NULL`
- `provider_revision VARCHAR(255) NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (group_id, user_id, source_provider_id, source_connection_key, source_binding_or_assertion_key)`
- `FOREIGN KEY (group_id, site_id) REFERENCES phis.site_groups(id, site_id) ON DELETE CASCADE`
- `FOREIGN KEY (user_id, site_id) REFERENCES phis.user_site_memberships(user_id, site_id) ON DELETE CASCADE`
- indexes on `(site_id, user_id, group_id)` and `(site_id, group_id, user_id, valid_until)`

Contract:
- One row is one source's assertion of one user's membership in one group. The effective membership is the
  union of the user's active rows for that group, so removing one source never removes another source's
  contribution.
- `membership_flags` is one of the cumulative levels of `PhiGroupMembershipFlags`: Member `1`, Author `3`,
  Editor `7`, Manager `15`. A CHECK rejects any value that skips a lower bit.
- Both composite keys carry `site_id`, so a member without a matching Site membership, or a cross-Site
  membership, is unrepresentable.
- Changing a user's effective membership increments that user's `user_site_memberships.authorization_revision`.
- `source_connection_key` `'local'` is a write of the Site's group administration or of an Add-on's
  `groups:v1` writer; `'nested'` is reserved for Core: a row an edge in `site_group_edges` implies, with
  `source_binding_or_assertion_key` `group:<member group id>`, `source_provider_id` the provider of the row it
  was derived from, `membership_flags` the edge's level and `valid_until` the latest of the rows it was
  derived from (NULL when any is NULL). Core rewrites these rows whenever a membership, an edge or a
  retirement changes; nothing else writes them.

### `phis.site_group_edges`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL`
- `group_id INT NOT NULL` (A, the group that gains members)
- `member_group_id INT NOT NULL` (B, the member group)
- `provider_id VARCHAR(255) NOT NULL` (CHECK: namespaced id; Core or the Add-on owning both groups)
- `membership_flags SMALLINT NOT NULL` (CHECK `IN (1, 3, 7)`: Member, Author, Editor)
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `FOREIGN KEY (group_id, site_id)` and `FOREIGN KEY (member_group_id, site_id)` to `site_groups (id, site_id)`, both cascading
- `CHECK (group_id <> member_group_id)`, `UNIQUE (site_id, group_id, member_group_id)`
- index on `(site_id, member_group_id)`

Contract:
- One row reads "B is a member of A": every member of B holds the edge's level in A. The graph is directed,
  acyclic, at most three edges deep, a group a member of at most eight groups, and a group has at most
  10 000 member groups; Core checks all four at the write, under an advisory lock on the Site's nesting.
- Effective membership stays flat: the rows an edge implies are written into `site_group_members`
  (`'nested'`), and no read path walks this table. A retired group relays nothing, and its edges stay.
- The contract is [GROUPS_AND_STORAGE.md](./GROUPS_AND_STORAGE.md#nested-groups).

### `phis.directory_connections`, `phis.directory_user_bindings`, `phis.directory_group_bindings`

- `directory_connections`: `id SERIAL PRIMARY KEY`, `site_id`, `provider_id`, `connection_key`,
  `config JSONB` (object), `secret_reference`, `state SMALLINT DEFAULT 1`,
  `max_staleness_seconds INT DEFAULT 86400`, `provider_revision`, `cursor JSONB`, `last_completed_at`,
  `last_error_at`, `created_at`, `updated_at`; `UNIQUE (site_id, provider_id, connection_key)`
- `directory_user_bindings`: `site_id`, `user_id`, `provider_id`, `connection_key`, `external_subject`,
  `status SMALLINT DEFAULT 1`, `provider_revision`, `last_observed_at`, `created_at`, `updated_at`;
  primary key `(site_id, provider_id, connection_key, external_subject)`; foreign keys to
  `user_site_memberships (user_id, site_id)` and `directory_connections`, both cascading
- `directory_group_bindings`: the same shape with `group_id` instead of `user_id` and a foreign key to
  `site_groups (id, site_id)`

Contract:
- These tables are reserved for external Directory Providers and are neither read nor written by Core.
  Their contract is [design/DIRECTORY_PROVIDERS.md](./design/DIRECTORY_PROVIDERS.md).

### `phis.support_ticket_types`

- `id SMALLSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `key VARCHAR(64) NOT NULL`
- `name VARCHAR(128) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `close_policy SMALLINT NOT NULL DEFAULT 0`
- `requester_window_days SMALLINT NULL`
- `requester_allowance SMALLINT NULL`
- `requester_allowance_period SMALLINT NOT NULL DEFAULT 0`
- `forward_target VARCHAR(512) NULL`
- `retired_at TIMESTAMPTZ NULL`
- `sort_order SMALLINT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, key)`
- `UNIQUE (id, site_id)`
- `CHECK (requester_allowance_period IN (0, 1, 2) AND (requester_allowance IS NULL) = (requester_allowance_period = 0) AND (requester_allowance IS NULL OR requester_allowance >= 0))`

Contract:
- What kinds of Support work a Site handles is the Site's own catalogue, not a vocabulary compiled into the server.
- `flags` are `PhisSupportTicketTypeFlag` from `@phis/contracts/support`:
  - `1 = External`: the conversation of tickets of this type is mirrored to a linked external system.
  - `2 = CodeChange`: the work is a code change.
  - `4 = Requestable`: a requester may choose this type. Off by default, so a type a Site adds is Staff-only until the Site says otherwise.
- `External` is a flag rather than a type of its own because it cuts across every type; a bug may be handled internally or in the open.
- `close_policy` is `PhisSupportClosePolicy`:
  - `0 = Confirm`: a Supporter confirms.
  - `1 = CodeAccepted`: a merged pull request completes the task, and the ticket resolves when every engineering task is done.
- `CodeAccepted` requires the `CodeChange` flag: a type with no merge to wait for must not wait for one.
- Neither policy resolves a ticket because an external issue was closed as not planned; that is a decision about the external work.
- `requester_window_days` narrows or widens the Site default in `site_thread_config`; `NULL` takes it, and `0` means a Supporter closes the ticket.
- `(id, site_id)` is unique so a ticket's composite foreign key cannot point at another Site's type.
- `retired_at` replaces deleting a type, as `site_groups` does it: the row and its key stay, a retired type is offered to nobody, and the tickets already opened with it keep naming it.
- `requester_allowance` is how many of this type one person may open for themselves per period; `NULL` is no limit, which is what a type has until a Site says otherwise. The opposite default from `Requestable`, and not a contradiction: a flag that is off offers nothing, where a limit arriving by default would refuse people on a Site that never asked for one.
- `forward_target` is where a forward of this type's work goes unless the Supporter chooses otherwise, as `<providerKey>#<key>` of a `support-forwarding` target ("GitHub acme/app"). A preselection in the forward dialog and not a rule: a target that is no longer offered is simply not preselected.
- `requester_allowance_period` is `PhisSupportAllowancePeriod`: `0 = None`, `1 = Month`, `2 = Year`. A calendar period, unlike `requester_window_days` on the same row, which is a rolling window because it measures one ticket's silence.
- The pair is written as an equality of two `IS NULL` tests rather than as two cases OR'd together, because `NULL >= 0` is `NULL`, `false OR NULL` is `NULL`, and a CHECK that evaluates to `NULL` passes -- which would let through exactly the half-written pair it exists to refuse.
- Only tickets the person opened for themselves count against it: `channel = 0` and `requester_user_id` theirs. A Supporter opening one on somebody's behalf neither spends the budget nor can be refused for want of it.
- A Site's first type arrives from a Module's declared seed and is created by key, never rewritten afterwards. See `design/SUPPORT.md` section 4.

### `phis.support_queues`

- `id SMALLSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `group_id INT NOT NULL`
- `key VARCHAR(64) NOT NULL`
- `name VARCHAR(128) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `retired_at TIMESTAMPTZ NULL`
- `sort_order SMALLINT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, key)`
- `UNIQUE (id, site_id)`
- `FOREIGN KEY (group_id, site_id) REFERENCES phis.site_groups (id, site_id)`

Contract:
- A queue is where Support work is routed: `support_l1`, `dev`, `billing`. It replaces `support_teams`.
- Membership is not here. A queue names one Site group, and who its people are is `site_group_members`, as it is for every other group on the Site.
- Routing, queue order, and ticket assignment are Support-domain properties and are not generic membership properties, which is why the profile survives the move.
- The group reference deliberately does not cascade, as `media_spaces` does not: no surface deletes a group, so this fails against a stray statement instead of taking a Site's routing with it.
- New tickets default to the queue a Site marks as its entry queue when none is supplied.
- `flags` are `PhisSupportQueueFlag`: `1 = Entry`.

### `phis.support_allowance_grants`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `type_id SMALLINT NOT NULL`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `provider_id VARCHAR(128) NOT NULL`
- `reference VARCHAR(190) NOT NULL`
- `amount SMALLINT NOT NULL`
- `consumed SMALLINT NOT NULL DEFAULT 0`
- `expires_at TIMESTAMPTZ NULL`
- `revoked_at TIMESTAMPTZ NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, provider_id, reference)`
- `CHECK (amount > 0 AND consumed >= 0 AND consumed <= amount)`
- `CHECK (provider_id ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$')`
- `FOREIGN KEY (type_id, site_id) REFERENCES phis.support_ticket_types (id, site_id)`

Contract:
- Requests handed to one person on top of the periodic allowance their ticket type gives everybody.
- A stock, not a raised limit. The limit on the type renews and is lost at each calendar boundary; a grant does not renew and survives the boundary until it is spent or expires.
- A ticket spends the periodic allowance first and reaches a grant only when that is empty, so somebody handed ten does not find them eaten in a month the free ones would have covered.
- Grants are consumed oldest-expiry first, so a stock about to lapse is the one that gets used.
- `type_id` is always set. The allowance a grant adds to is the type's, so a grant naming no type would be a number with nothing to add it to.
- `reference` is the granting Add-on's own name for the occasion, and is what makes granting idempotent: a payment provider retries its webhook, and a second call answers with the first grant rather than a second stock. A retry carrying a different amount never rewrites one already partly spent.
- `consumed` is counted here rather than derived from the tickets: a ticket may be deleted, and a stock that refilled itself when one was would be a way to get more by throwing work away.
- `revoked_at` stops the unspent remainder on a refund or chargeback and leaves the tickets already opened against it standing.
- Who writes it is by design not Support: whether a customer paid for more lives in whatever sold it to them. `support:v1` carries `allowance`, `grant` and `revokeGrant`. See `design/SUPPORT.md` section 5.
- `retired_at` replaces deleting a queue, as `site_groups` does it: nothing routes to a retired queue, and the tickets standing in it are still in it.
- A Site's entry queue and its group arrive from a Module's declared seed, created by key on publish and never rewritten afterwards. See `design/SUPPORT.md` section 4.

### `phis.entitlement_subjects`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `reference VARCHAR(40) NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, user_id)`
- `UNIQUE (reference)`
- `CHECK (reference ~ '^sub_[a-z0-9]{24}$')`

Contract:
- The reference Core hands an Add-on in place of a user id (`entitlements:v1`, SERVER_ADDONS.md): one per person and Site, issued on first asking and the same ever after. A person on two Sites has two subjects.
- `reference` is random and unique across Sites; a reference is looked up with its `site_id`, so one of another Site is nobody.
- Staff acting on a person's behalf (`entitlements:v1` `subjectForUser`) is issued a member's subject the same way (`ensureMemberEntitlementSubject`); the insert and the read both require a `user_site_memberships` row of the person on the Site, so a non-member is issued none.
- Deleting the user deletes the subject and, through `entitlements.subject_id`, its entries.
- See `design/ENTITLEMENTS.md`.

### `phis.products`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `supplier_addon_id VARCHAR(255) NOT NULL`
- `key VARCHAR(96) NOT NULL`
- `publisher VARCHAR(255) NULL`
- `type VARCHAR(64) NOT NULL`
- `title VARCHAR(200) NOT NULL`
- `summary VARCHAR(1000) NOT NULL`
- `description TEXT NOT NULL DEFAULT ''`
- `source_locale VARCHAR(16) NULL`
- `image_asset_id INT NULL`
- `icon_asset_id INT NULL`
- `sale VARCHAR(8) NOT NULL DEFAULT 'own'`
- `referral_url VARCHAR(2000) NULL`
- `state VARCHAR(10) NOT NULL DEFAULT 'draft'`
- `flags INT NOT NULL DEFAULT 0`
- `parts TEXT[] NOT NULL DEFAULT '{}'`
- `pending_terms JSONB NULL`
- `deliverer_addon_id VARCHAR(255) NULL`
- `version INT NOT NULL DEFAULT 1`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, supplier_addon_id, key)` (`products_identity_unique`), `UNIQUE (id, site_id)`
- `CHECK (deliverer_addon_id IS NULL OR (deliverer_addon_id ~ '<add-on id>' AND deliverer_addon_id <> supplier_addon_id))` (`products_deliverer_check`)
- `CHECK (char_length(supplier_addon_id) + 1 + char_length(key) <= 255)` (`products_id_length_check`): the whole id within `PHIS_PRODUCT_ID_MAX`
- `FOREIGN KEY (image_asset_id, site_id) REFERENCES phis.media_assets (id, site_id) ON DELETE SET NULL (image_asset_id)`
- `FOREIGN KEY (icon_asset_id, site_id) REFERENCES phis.media_assets (id, site_id) ON DELETE SET NULL (icon_asset_id)` (`products_icon_asset_site_fk`)
- `CHECK (supplier_addon_id ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$')`, `CHECK (key ~ '^[a-z][a-z0-9.-]*$')`
- `CHECK (sale IN ('own', 'referral', 'payout'))`, `CHECK ((sale = 'referral') = (referral_url IS NOT NULL))`
- `CHECK (state IN ('draft', 'active', 'withdrawn', 'locked'))`, `CHECK (publisher IS NULL OR publisher <> '')`
- `CHECK (pending_terms IS NULL OR jsonb_typeof(pending_terms) = 'object')`
- `CHECK (char_length(description) <= 20000)` (`products_description_check`)
- `CHECK (source_locale IS NULL OR source_locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$')` (`products_source_locale_check`)
- partial index `products_publisher_idx` on `(site_id, publisher) WHERE publisher IS NOT NULL`

Contract:
- What a Site has that somebody can hold (`products:v1`, SERVER_ADDONS.md; `design/COMMERCE_COORDINATION.md` section 4). An identity and nothing about how it is sold or delivered. The id an Add-on sees is `supplier_addon_id || ':' || key`, at most 255 characters as a whole (`PHIS_PRODUCT_ID_MAX`, the length `entitlements.product` holds); the supplier is the Add-on that registered it and delivers it unless a deliverer claimed it, and no foreign key points at `server_addons`, because a product stays when its supplier is removed.
- `deliverer_addon_id` (`PhisProduct.deliverer`, phis-contracts 0.11, D13) is the Add-on that claimed the product's delivery by reporting it first (`entitlements:v1` `reportDelivery`) with a manifest that declares it delivers; NULL: nobody did, and the supplier reports. Set under the product's row lock in the report's transaction, only where it is NULL; cleared by staff alone (`releaseProductDeliverer`: `phis product deliverer release`, `POST /api/site/accounting/products/{id}/deliverer/release`). Both bump `version` and owe `product.changed`. Never the supplier itself. An existing database adds the column and both checks by hand, as the serving role (`/var/tmp/core-0.11-db/12_products_deliverer.sql`; the development database received it on 2026-12-06).
- `publisher` is the supplier's own reference for whose product it is, NULL for the Site's own, and does not change after the row was written. A product with a publisher is released by the operator (flag `released`); the Site's own is derived as released whatever the bit says (it is set at creation).
- `sale`, `referral_url`, the `free` and `account required` flags and `parts` are the terms in force. What a publisher asked to change of them on a released product waits in `pending_terms` until the operator releases it, which moves them into the columns and clears it. `pending_terms` is `PhisProductReleasedTerms` as `products:v1` answers it, `{ sale, referralUrl, flags, parts }`, its `flags` in `PhisProductFlag` bits and only those of `PHIS_PRODUCT_TERMS_FLAG_MASK` (`AccountRequired` 2, `Free` 4) -- the contract's bits, not the column's below. `parts` are product ids of the same Site; no cycle, counting `pending_terms.parts`; a bundle is not `counted`.
- `flags` are `PHIS_PRODUCT_FLAG`: `1 = counted` (fixed once an entitlement names the product), `2 = free`, `4 = released`, `8 = withdrawn because the supplier was switched off` (cleared by any explicit move; Core restores exactly the products that carry it when the supplier is on again), `16 = declared by the supplier's manifest` (what lets Core withdraw it when a later manifest stops declaring it), `32 = account required` (Core does not enforce it: an entitlement entry always has a subject with an account). These are the column's own bits, kept as they were; `products:v1` answers `PhisProductFlag` (`Counted` 1, `AccountRequired` 2, `Free` 4, `Supplied` 8, `Released` 16), translated in `src/db/products.mts` alone: `Supplied` is never stored but read from the supplier's installation with the row, `Released` is the column's `released` bit or `publisher` NULL, and the two Core-only bits (supplier off, declared) are never answered.
- Since phis-contracts 0.9 the answer's yes/no fields are `flags` (owner, 2026-11-27), so `pending_terms` changed its shape from `{ sale, referralUrl, free, accountRequired, parts }`. An existing database rewrites a pending row by hand, as the serving role (guarded: the count rewritten must be the count found; prod had none on 2026-11-27, the development database `phi_server_dev` none either):

  ```sql
  BEGIN;
  DO $$
  DECLARE expected INT; changed INT;
  BEGIN
    SELECT count(*) INTO expected FROM phis.products WHERE pending_terms ? 'free' OR pending_terms ? 'accountRequired';
    UPDATE phis.products
       SET pending_terms = (pending_terms - 'free' - 'accountRequired')
         || jsonb_build_object('flags', (CASE WHEN (pending_terms->>'accountRequired')::boolean THEN 2 ELSE 0 END)
                                      | (CASE WHEN (pending_terms->>'free')::boolean THEN 4 ELSE 0 END))
     WHERE pending_terms ? 'free' OR pending_terms ? 'accountRequired';
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> expected THEN RAISE EXCEPTION 'pending_terms: % rows rewritten, % expected', changed, expected; END IF;
  END $$;
  COMMIT;
  ```
- `state`: `draft`, `active`, `withdrawn`, `locked`. `locked` is the operator's; `phis product unlock` (or `POST /api/site/products/{id}/unlock`) takes the product to `withdrawn`, because the state before the lock is not kept.
- `version` rises with every change, attribute changes included, and not with a write that changes nothing.
- A product that was ever named by an `entitlements` row is never deleted; `entitlements.product` is no foreign key, so removal is decided by looking.
- `image_asset_id` is a picture of the Site's Media library; deleting the Asset sets it to NULL. `register` accepts only an Asset that is ready, delivered publicly, and in the Site's Space or the supplier's own Add-on Space; the Media delete route refuses an Asset a product wears (`media_asset_in_use`, scope `product`) before the foreign key would null it, and a manifest sync of the declared products never writes the column.
- `icon_asset_id` is the product's icon -- a small picture (a logo, an app icon) shown beside its title on its page -- under exactly the rules of `image_asset_id`: the same `register` check, the same delete guard (a product wearing the Asset as either is named), the same `SET NULL` when the Asset goes, and a manifest sync never writes it either.
- Every read of a product -- `products:v1`, the operator's directory (`listProductDirectory`, `GET /api/site/products`) and the answers of the writes -- joins both Assets in the statement that reads the product (`PRODUCT_COLUMNS`, `PRODUCT_FROM`), so `imagePath`, `iconPath` and the list paths `imageListPath` and `iconListPath` (the `icon` variant of the picture and of the icon) are built without a read per row; the galleries of every product read come in one further statement for all of them (`loadGalleries`).
- `description` is the long text, Markdown, in the Site's source language like `title` and `summary`; `''` for none. `register` states it whole (absent is `''`), a manifest-declared product's included, and a change of it raises the version and owes `product.changed`.
- `source_locale` is the language `title`, `summary` and `description` are written in, a locale key in the catalogue's spelling (`fr`, `pt-BR`), NULL for the Site's source language: Core writes NULL also where a supplier names the Site's own language (`phisProductSourceLocaleAtSite`), so a product read back -- `PhisProduct.sourceLocale` always states a language -- and written again stays the Site's. Which language a hand-over is in is the rule of `@phis/contracts/products` (SERVER_ADDONS.md, `products:v1`, **Language**). A change of it is a change of every text: the fields' messages are recorded anew and the old ones go with their translations, as do the external renderings (`[extern]product <id> <field>`) of the old reading.
  - Added before v1 in place: no schema version is raised. An existing database receives it by hand, as the serving role (added 2026-11-24; the development database `phi_server_dev` received it so); every existing product is then the Site's language, which is what NULL says:

    ```sql
    ALTER TABLE phis.products ADD COLUMN IF NOT EXISTS source_locale VARCHAR(16) NULL;
    ALTER TABLE phis.products ADD CONSTRAINT products_source_locale_check
      CHECK (source_locale IS NULL OR source_locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$');
    ```
- The gallery is `phis.product_gallery`, below; the words' messages are `phis.product_texts`.
- The operator's release may name the `version` it read (`releaseProduct`'s `expectedVersion`); a row that has moved on is refused under the row lock the release takes anyway.

### `phis.product_links`

- `product_id INT PRIMARY KEY REFERENCES phis.products(id) ON DELETE CASCADE`
- `target JSONB NOT NULL`, CHECK an object whose `kind` is `page` or `external` (`product_links_target_check`)
- `label VARCHAR(80) NOT NULL DEFAULT ''`, CHECK trimmed (`product_links_label_check`)

Contract:
- A product's button (`PhisProduct.link`): `target` is the `PhiLinkTarget` `readPhisProductLink` took -- a Page by its reference (`PhiPageReference`, resolved to an address wherever the button is drawn) or an `https` address -- never a resolved path; `label` is in the product's `source_locale` like `title`, `''` for the Widget's own wording. No row, no button.
- Written whole by `register`: a link the draft states replaces the row, none removes it. A change of target or label raises the product's `version` and owes `product.changed`; the same link again changes nothing.
- The label is also a source text of the Site's translation store, `phis.product_texts` field `link_label` under the context `product <id> link label`, translated like the title (`PhisProductText.LinkLabel`).
- A target that is a Site Page is also a row of `phis.site_cms_references` (source kind `6`, `source_scope_id` the product's id), written with this row and removed with it or with the product. `register` refuses a Site Page this Site does not have; a tombstoned one is accepted. Moving the Page counts the button among the affected references, and the Page's Scope is not deleted while the button leads there -- the same guard a link in a Page or a Navigation has. Deleting the Page (a tombstone) keeps the link, which then draws no button until the Page is published again. An existing database receives the wider `site_cms_references_source_kind_check` and the rows of the links it already holds by hand, as the serving role (the development database `phi_server_dev` received it so, with no links to index yet):

  ```sql
  BEGIN;
  ALTER TABLE phis.site_cms_references DROP CONSTRAINT IF EXISTS site_cms_references_source_kind_check;
  ALTER TABLE phis.site_cms_references ADD CONSTRAINT site_cms_references_source_kind_check
    CHECK (source_kind IN (1, 2, 3, 4, 5, 6));
  -- Every product button that leads to a Site Page of its own Site, into the index as register writes it.
  INSERT INTO phis.site_cms_references (
    site_id, source_kind, source_scope_id, source_revision_id, source_location,
    target_kind, target_area_id, target_page_scope_id, fragment
  )
  SELECT p.site_id, 6, p.id, NULL, '/link/target', 1, s.area_id, s.id,
         CASE WHEN char_length(btrim(l.target->>'fragment')) BETWEEN 1 AND 512 THEN btrim(l.target->>'fragment') END
  FROM phis.product_links l
  JOIN phis.products p ON p.id = l.product_id
  JOIN phis.site_page_scopes s
    ON s.site_id = p.site_id
   AND s.id::text = substring(l.target->>'reference' FROM '^v1s([1-9][0-9]{0,9})$')
  WHERE l.target->>'kind' = 'page'
    AND NOT EXISTS (
      SELECT 1 FROM phis.site_cms_references r
      WHERE r.site_id = p.site_id AND r.source_kind = 6 AND r.source_scope_id = p.id
    );
  COMMIT;
  ```
- A table of its own rather than columns of `phis.products`, so an existing database gains it without an ALTER of the product row. Added before v1 in place, without a schema version raised (2026-11-25). An existing database receives it by hand, as the serving role, together with the wider field check of `phis.product_texts` (the development database `phi_server_dev` received both so):

  ```sql
  BEGIN;
  -- The CREATE TABLE IF NOT EXISTS phis.product_links (...) statement of scripts/sql/001_create_phis.pgsql, then:
  ALTER TABLE phis.product_texts DROP CONSTRAINT IF EXISTS product_texts_field_check;
  ALTER TABLE phis.product_texts ADD CONSTRAINT product_texts_field_check
    CHECK (field IN ('title', 'summary', 'description', 'link_label'));
  COMMIT;
  ```

### `phis.product_gallery`

- `product_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `position SMALLINT NOT NULL`
- `asset_id INT NOT NULL`
- `PRIMARY KEY (product_id, position)`, `UNIQUE (product_id, asset_id)` (`product_gallery_asset_unique`)
- `CHECK (position >= 0 AND position < 20)` (`product_gallery_position_check`)
- `FOREIGN KEY (product_id, site_id) REFERENCES phis.products (id, site_id) ON DELETE CASCADE` (`product_gallery_product_fk`)
- `FOREIGN KEY (asset_id, site_id) REFERENCES phis.media_assets (id, site_id) ON DELETE CASCADE` (`product_gallery_asset_site_fk`)
- index `product_gallery_asset_idx` on `(site_id, asset_id)`

Contract (`products:v1` `gallery`, SERVER_ADDONS.md):
- A product's further pictures, first to last by `position`. One row per picture rather than an `INT[]` on `products`, so that each Asset is held by a foreign key exactly as `image_asset_id` and `icon_asset_id` are: the Media delete guard names a product that shows the Asset in its gallery (`listProductIdsWithImage`, scope `product`), `media-release:v1` keeps such an Asset, and an Asset deleted anyway takes its row along -- the gallery closes up around it, as the picture's column goes to NULL.
- Written only by `registerProduct`, whole, in the product's transaction under its row lock: compared with the draft in its order, and on any difference deleted and inserted again from position 0. Each Asset is checked as the picture is (ready, delivered publicly, in the Site's Space or the supplier's own Add-on Space), none twice, at most 20. A manifest sync never writes it. A change raises the product's version and owes `product.changed`, so a seller that copied the pictures' addresses elsewhere hears of it.
- Added before v1 in place, with `products.description`: no schema version is raised. An existing database receives them by hand, as the serving role: `ALTER TABLE phis.products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';`, `ALTER TABLE phis.products ADD CONSTRAINT products_description_check CHECK (char_length(description) <= 20000);`, and the `CREATE TABLE IF NOT EXISTS phis.product_gallery (...)` and `CREATE INDEX IF NOT EXISTS product_gallery_asset_idx ...` statements of `scripts/sql/001_create_phis.pgsql` (added 2026-11-24; the development database `phi_server_dev` received them so).

### `phis.product_texts`

- `product_id INT NOT NULL REFERENCES phis.products(id) ON DELETE CASCADE`
- `field VARCHAR(16) NOT NULL`
- `msg_id INT NOT NULL REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE`
- `PRIMARY KEY (product_id, field)`, `UNIQUE (msg_id)` (`product_texts_msg_unique`)
- `CHECK (field IN ('title', 'summary', 'description', 'link_label'))` (`product_texts_field_check`; `link_label` is the label of `phis.product_links`, added 2026-11-25 by hand as noted there)

Contract (`products:v1` "Words", SERVER_ADDONS.md; TRANSLATIONS.md, "Words Core records"):
- A product's title, summary and description as source texts of its Site's translation store: one row per field that has a text, naming the `tr_site_msg` row it is kept under, in the context `product <products.id> <field>` (`phisProductTextContext`).
- Written only by `registerProduct`, in the product's transaction, on every register -- an unchanged one included, so a product registered before this table records its words the next time its supplier writes it. A field whose text is unchanged keeps its message; a changed one gets a new message and the old message is deleted, its translations with it (they were of the old words), which takes this row along by the cascade; an emptied field loses its row and message. Before a new message is made, one of the same context and opening (hash) that no row names is deleted, so a description changed after its fiftieth character cannot meet its old wording.
- `removeProduct` deletes the product's messages before the product: the context is the product's alone, so no other row names them. A deleted message takes its row along.
- Read beside the product with a locale (`loadTextMessages`, one statement for every product read): the message id and what `tr_site_lang` holds for that locale, which `products:v1` answers, and the provider fills for title and summary.
- Added before v1 in place: no schema version is raised. An existing database receives it by hand, as the serving role: the `CREATE TABLE IF NOT EXISTS phis.product_texts (...)` statement of `scripts/sql/001_create_phis.pgsql`, then the words of every existing product are recorded by its supplier's next `register`, or at once by the hand sweep below (added 2026-11-24; the development database `phi_server_dev` received both so):

```sql
BEGIN;
WITH words AS (
  SELECT p.id AS product_id, p.site_id, w.field, w.text, 'product ' || p.id || ' ' || w.field AS ctx
  FROM phis.products p
  CROSS JOIN LATERAL (VALUES ('title', p.title), ('summary', p.summary), ('description', p.description)) AS w(field, text)
  WHERE w.text <> '' AND NOT EXISTS (SELECT 1 FROM phis.product_texts t WHERE t.product_id = p.id AND t.field = w.field)
), messages AS (
  -- left(.., 50) counts characters where the Server counts UTF-16 units; the two differ only for a text
  -- whose first 50 characters hold one outside the Basic Multilingual Plane (an emoji), which its next
  -- register records again correctly.
  INSERT INTO phis.tr_site_msg (site_id, msg, msg_hash, ctx)
  SELECT site_id, text, sha256(convert_to(left(text, 50), 'UTF8')), ctx FROM words
  ON CONFLICT (site_id, msg_hash, ctx) DO NOTHING
  RETURNING id, site_id, ctx
)
INSERT INTO phis.product_texts (product_id, field, msg_id)
SELECT w.product_id, w.field, m.id FROM words w JOIN messages m ON m.site_id = w.site_id AND m.ctx = w.ctx;
SELECT count(*) AS recorded FROM phis.product_texts;
COMMIT;
```

### `phis.product_attributes`

- `product_id INT NOT NULL REFERENCES phis.products(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL`
- `data JSONB NOT NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (product_id, addon_id)`
- `CHECK (jsonb_typeof(data) = 'object')`

Contract:
- What one other Add-on attached to a product: one JSON object per product and Add-on, written whole by that Add-on through `products.annotate` and read by all as `attributes[addonId]`. At most 8 KiB serialized, enforced by the capability. Display and filtering data, never authority.

### `phis.entitlements`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `subject_id INT NOT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE CASCADE`
- `product VARCHAR(255) NOT NULL`
- `source VARCHAR(255) NOT NULL`
- `reference VARCHAR(190) NOT NULL`
- `starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `ends_at TIMESTAMPTZ NULL`
- `quantity INT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `subscription_id UUID NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT`
- `ended_event_at TIMESTAMPTZ NULL`
- `grace_event_at TIMESTAMPTZ NULL`
- `replaces_product VARCHAR(255) NULL`, `replaces_reference VARCHAR(190) NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, source, product, reference)`
- `CHECK ((replaces_product IS NULL) = (replaces_reference IS NULL))` (`entitlements_replaces_check`)
- `CHECK (product ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*:[a-z][a-z0-9.-]*$')`
- `CHECK (source ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$')`
- `CHECK (reference <> '')`, `CHECK (ends_at IS NULL OR ends_at > starts_at)`, `CHECK (quantity IS NULL OR quantity > 0)`
- `CHECK (subscription_id IS NULL OR ends_at IS NULL)` (`entitlements_end_or_subscription_check`): a subscription or a written end, never both
- index `entitlements_subscription_idx` on `(subscription_id) WHERE subscription_id IS NOT NULL`
- index `entitlements_subject_product_idx` on `(subject_id, product)`, index `entitlements_product_idx` on `(site_id, product)`
- partial index `entitlements_ending_idx` on `(ends_at) WHERE ends_at IS NOT NULL AND ended_event_at IS NULL`

Contract:
- One source's statement that a subject holds a product. `source` is the writing Add-on's id, or `@phis/server` for an entry the operator wrote by hand (`phis entitlement grant|revoke`) or one a group rule gave (`entitlement_group_origins`, reference `group-rule:<rule>:<subject>`).
- `reference` is the source's own name for it (an order number) and makes writing idempotent: a second grant on `(site_id, source, product, reference)` answers the first entry and writes and emits nothing.
- `product` is a product id (`phis.products`) and no foreign key: an entry whose product does not exist (any more) is kept and does not count.
- `flags` are `PhisEntitlementFlag`: `1 = Revoked`, `2 = Suspended`.
- There is no status column. An entry is valid while `flags & 3 = 0 AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at > NOW())` and its product exists and is not `locked`, judged by the database's clock on every read, so an entry that ends needs no write to stop counting. The product row is found by splitting `product` at its last colon into `supplier_addon_id` and `key`.
- `subscription_id` binds the entry to a subscription of `payments:v1` (`payment_subscriptions`, whose `consumer_addon_id` is the entry's `source`; checked when the entry is written). A bound entry has no written `ends_at`; its validity is derived on every read from the subscription's `record`: no `record->'period'` (nothing paid yet) counts for nothing, otherwise it counts until `record->'period'->>'endsAt'` plus the subscription's own `record->>'graceDays'` days (phis-contracts 0.9), or plus 0 once the subscription has ended (`record->>'status' = 'canceled'` or `record->>'endedAt'` set). The `endsAt` shown is the period's end without the grace; the state's `until` (`readEntitlementState`) is the instant an entry stops counting -- the written `ends_at`, or for a bound entry that period end plus the grace, or plus 0 -- one SQL fragment with the entry's `standing` (`valid`, `not-started`, `ended`, `revoked`, `suspended`, `product-locked`, derived on every read), so the two cannot disagree. `entitlements:v1` `update` with `subscriptionId: null` sets `subscription_id` to NULL (and `ends_at` to what the same call states, else NULL): the entry no longer follows its subscription.
- `quantity` is set exactly where the product is `counted`; the answer for a counted product is the sum over the valid entries on the product itself. Core counts no use.
- A bundle is written as its one entry and resolved on every read (`readEntitlementState`, `readEntitlementStates` for several products in one statement, `checkMany`): the entries that count for a product are those on the product and on every bundle whose `products.parts` contain it, directly or through nested bundles, walked in the same query (a recursive CTE over the Site's `products`, stopping at a `locked` product; the product itself must exist and not be `locked`; each row of the walk keeps the product it started from, so one walk answers for every product asked). The answer's `via` names the products whose valid entries these are; `until` is taken over all of them; a bundle is never counted. `listEntitlements` with `resolveBundles` walks the same containment without the lock stop and lists those entries as they are; with `subjectReferences` it lists several subjects' entries in the same one statement. It reads one entry past `PHIS_ENTITLEMENT_LIST_MAX` (500), and its callers refuse a listing that long instead of cutting it. No row is derived for a part.
- A new row is written only for a product that exists and is `active`, under a share lock on the product row (so `products.remove` and a state move cannot slip in between).
- A revoked entry is over: an update does not change it.
- Under the collection mode `invoice` a bound entry also counts through the open period's grace: the instant it counts until is the later of the paid end plus `graceDays` and `payment_subscription_periods.record->>'graceEndsAt'` of the open period (`record->'period'->>'index'` + 1, or 0 before anything was paid) -- so the first period counts from the start, nothing paid yet (phis-contracts 0.11). `InGrace` (`PhisEntitlementStateFlag`) is derived in the same read: every counting entry is overdue (`OVERDUE_SINCE_SQL`: the paid end, or under `invoice` the due date of the open period's linked invoice, never before the paid end) and the instant they count until has not passed.
- `replaces_product`, `replaces_reference` (phis-contracts 0.11, `grant`'s `replaces`): the entry of the same source this one took the place of, written once with the entry and answered as `PhisEntitlement.replaces`; the old entry is not touched. Checked when written: the source has an entry by that product and reference on the Site.
- `grace_event_at` records that the beginning of a bound entry's grace was announced (`InGrace`): the job `entitlements.expire` sets it, with one event per subject and product, for an unblocked bound entry that is overdue while it still counts, where it is NULL or older than the instant it is overdue from -- so each paid period's grace is announced once, and again after a renewal that later runs out. An existing database adds the three columns and the check by hand, as the serving role (`/var/tmp/core-0.11-db/11_entitlements_grace_replaces_delivery.sql`; the development database received it on 2026-12-06).
- `ended_event_at` records that the entry's ending was announced as `entitlement.changed`. Core's job `entitlements.expire` sets it for each ended, unrevoked entry once and enqueues one event per subject and product -- the parts of a bundle among them -- in the same transaction. Moving `ends_at` clears it, so the new ending is announced again. For a bound entry the job announces when the instant it counts until has passed and `ended_event_at` is NULL or older than that instant, so a renewal that later runs out is announced again.

### `phis.entitlement_deliveries`

- `entitlement_id INT NOT NULL REFERENCES phis.entitlements(id) ON DELETE CASCADE`
- `product VARCHAR(255) NOT NULL` (the product id's spelling, as `entitlements.product`)
- `state VARCHAR(10) NOT NULL CHECK (state IN ('pending', 'delivered', 'failed'))`
- `link JSONB NULL`: `{ page, label }` (`PhisEntitlementDeliveryLink`), the page a Page reference
- `reporter VARCHAR(255) NOT NULL` (`entitlement_deliveries_reporter_check`: an Add-on id's spelling)
- `reported_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (entitlement_id, product)`

Contract:
- The report on how far one entry is delivered (`entitlements:v1` `reportDelivery`, phis-contracts
  0.10; deliverers 0.11): one row per entry and product delivered -- the entry's own, or a part of the bundle
  the entry is on -- by the product's deliverer (`products.deliverer_addon_id`), else its supplier, or by staff
  through Core. `reporter` is the Add-on that reported or `@phis/server` for staff, `reported_by_user_id` the
  person acting for staff (the signed-in Admin or Accountant of `POST /api/site/accounting/entitlements/{entryId}/delivery`;
  NULL: the operator at the shell, or an Add-on). A report replaces the row with who
  made it; one that changes neither `state` nor `link` writes nothing. An existing database adds the two columns
  by hand and sweeps `reporter` to the product id's supplier half, the only reporter before 0.11
  (`/var/tmp/core-0.11-db/11_entitlements_grace_replaces_delivery.sql`). Read with every entry (`PhisEntitlement.delivery`, in product id order) and never part of
  whether the entry counts. Added 2026-12-06; an existing database creates the table by hand, as the serving
  role.

### `phis.entitlement_sources`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `source VARCHAR(255) NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `suppliers TEXT[] NOT NULL DEFAULT '{}'`
- `granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, source)`
- `CHECK (((flags & 1) <> 0 AND cardinality(suppliers) = 0) OR ((flags & 1) = 0 AND cardinality(suppliers) > 0))`

Contract:
- The Site operator allowing a source to write entitlements: for every product (flag `1`) or for the products of exactly the suppliers named. One row per source and Site; allowing again replaces the row. A supplier needs no row for its own `free` product. Replaces `entitlement_kind_sources`.
- `grant` and `update` need the row to cover the product's supplier (or the free-own case); `revoke` needs none.
- `granted_by_user_id` is NULL where the operator allowed it from the CLI or the granting user is gone.
- Removing a row does not remove the entries the source wrote: they are statements about the past.

### `phis.entitlement_group_rules`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL`, `group_id INT NOT NULL`, `FOREIGN KEY (group_id, site_id) REFERENCES phis.site_groups (id, site_id) ON DELETE CASCADE`
- `product VARCHAR(255) NOT NULL` (the product id's spelling, as `entitlements.product`; no foreign key)
- `set_by VARCHAR(255) NOT NULL` (an Add-on id's spelling, or `@phis/server`)
- `set_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, group_id, product)` (`entitlement_group_rules_unique`)
- index `entitlement_group_rules_product_idx` on `(site_id, product)`

Contract:
- "Members of this group hold this product" (`entitlements:v1` `setGroupRule`, `PhisEntitlementGroupRule`; phis-contracts 0.15, owner 2026-12-15). `set_by` is the Add-on that set it (on one of its own groups, for a product it may `grant`), or `@phis/server` where staff set it (`phis entitlement group-rule set`); `set_by_user_id` the person acting for staff, NULL for an Add-on or the operator at the shell.
- Written and removed under the Site's nesting lock, exclusive (`lockPhiGroupNesting`), with the group and the product read under a share lock: a new rule needs the group in service and the product `active`, and gives every current member an entry in the same transaction (`syncPhisGroupRuleEntitlements`, one statement for all). Removing it revokes every entry it gave first, then deletes the row; the entries' origins keep their group.
- A group is retired rather than deleted, so its rules stay with it and give nothing while it is retired.
- Added for 0.15 by `CREATE` only; an existing database creates the table with `phis schema apply`.

### `phis.entitlement_group_origins`

- `entitlement_id INT PRIMARY KEY REFERENCES phis.entitlements(id) ON DELETE CASCADE`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `rule_id INT NULL REFERENCES phis.entitlement_group_rules(id) ON DELETE SET NULL`
- `group_id INT NOT NULL`
- `subject_id INT NOT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `UNIQUE (rule_id, subject_id)` (`entitlement_group_origins_rule_subject_unique`)
- index `entitlement_group_origins_subject_idx` on `(subject_id)`; partial index `entitlement_group_origins_owed_idx` on `(site_id, entitlement_id) WHERE (flags & 1) <> 0`

Contract:
- What a group rule gave: one row per entry Core wrote because its subject is a member of the rule's group, one per rule and subject however many ways the subject is in the group. The entry is an ordinary `entitlements` row -- source `@phis/server`, reference `group-rule:<rule>:<subject reference>`, no end, quantity 1 on a counted product and NULL otherwise -- and this row is its origin: `PhisEntitlement.origin` answers `{ kind: "group", groupId: group_id }` where a row exists, `{ kind: "source" }` otherwise. The entitlement tables are not altered for it.
- No source's write reaches such an entry: `updateEntitlement` (a source's `update`/`revoke`, staff's `phis entitlement revoke`) passes entries with a row here by, and a grant of the source `@phis/server` under a reference starting with `group-rule:` is refused.
- The entries follow the memberships on the write path (`recomputePhiNestedMemberships` ends in `syncPhisGroupRuleEntitlements` for its people): due -- a valid `site_group_members` row of the subject's user in the rule's group, its own or one an edge implies, the group in service, and both the group's provider and the row's source provider available on the Site as `projectPhiEffectiveGroupClaims` counts them (Core always; an Add-on by the capability snapshot's rule, its database half evaluated in the statement against the installed providers the caller hands over) -- and without an entry, one is written where the product is `active`, and a revoked one is set in force again (`starts_at` now); not due and in force, it is revoked. A product's move to `active` (a supplier's `setState`, its supplier back on, a declared product created) gives the members of the rules on it in the move's transaction, under the Site's nesting lock taken exclusive before the product rows. What no write settles -- a membership that runs out or goes with the Site membership, a provider that stops or starts being available, a member owed an entry a write could not give -- the job `entitlements.expire` settles (`reconcilePhisGroupRuleEntitlements`: revokes what is no longer due and gives what is due and missing, at most 500 people a run).
- `flags`: `1` = the entry changed and its `entitlement.changed` is owed. Set in the change's transaction; `announcePhisGroupRuleEntitlements` clears it in batches of 500, each one statement that writes the outbox rows of every subject of the batch with it (`FOR UPDATE SKIP LOCKED`), after the commit of a server write and in `entitlements.expire` for what is left (the CLI's changes among them).
- `rule_id` goes to NULL when the rule is removed (after its entries were revoked); `group_id` stays as the entry's origin.
- Added for 0.15 by `CREATE` only; an existing database creates the table with `phis schema apply`.

### `phis.site_addresses`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `flags INT NOT NULL DEFAULT 0`
- `company_name VARCHAR(256) NULL`, `name VARCHAR(256) NOT NULL`, `line1 VARCHAR(256) NOT NULL`, `line2 VARCHAR(256) NULL`
- `postal_code VARCHAR(32) NULL`, `city VARCHAR(128) NOT NULL`, `region VARCHAR(128) NULL`, `country CHAR(2) NOT NULL` (`CHECK (country ~ '^[A-Z]{2}$')`)
- `email VARCHAR(254) NULL`, `phone VARCHAR(64) NULL` -- the addressee's own contact where it differs from the account's (domain holder, delivery contact); `phone` as typed, as wide as the profile's. Part of the immutable version: a change is a new version. Added 2026-12-12 before v1 in place; existing databases receive `ALTER TABLE phis.site_addresses ADD COLUMN IF NOT EXISTS email VARCHAR(254) NULL, ADD COLUMN IF NOT EXISTS phone VARCHAR(64) NULL` by hand (prepared as `/var/tmp/core-0.14/sql/site-addresses-contact.sql`; the development database `phi_server_dev` received it so).
- `replaces_id INT NULL REFERENCES phis.site_addresses(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `CHECK ((flags & 3) <> 0)` (`site_addresses_purpose_check`): every address is for billing, shipping or both
- index `site_addresses_person_idx` on `(site_id, user_id) WHERE user_id IS NOT NULL`
- unique indexes `site_addresses_default_billing_unique` and `site_addresses_default_shipping_unique` on `(site_id, user_id)` where `user_id IS NOT NULL` and the flag `4` resp. `8` is set

Contract:
- The Site's address book of `users:v1` (SERVER_ADDONS.md): per Site, so a person who gives two Sites two addresses has each Site see its own. A guest's address (a checkout without an account) is a row with `user_id IS NULL`. Removing a person from the Site -- their account deleted or their membership ended (`deletePhisAccount`) -- deletes each of their addresses there unless a billing document within its retention (`buyer_address_id`) or an Add-on's share names it; such a row is kept `Removed`, without its defaults (and without `user_id` once the account is gone).
- `flags`: the low bits are the contract's `PhisSiteAddressFlags` -- `1 = Billing`, `2 = Shipping`, `4 = DefaultBilling`, `8 = DefaultShipping`, `16 = Superseded`, `32 = Removed`, `64 = PaperDocuments` (the person's wish for billing documents on paper; contracts 0.11.1) -- and the only ones ever answered. `65536 = handed out` is Core's own (`PHIS_SITE_ADDRESS_FLAG_HANDED_OUT`): set, in the statement that reads it, on every address answered to an Add-on (`createAddress`, `addresses`, `describe`).
- An entry's text never changes. A change is a new row with `replaces_id` naming the version it follows, which gets `Superseded` and gives up its defaults; a person's current addresses are those with neither `Superseded` nor `Removed`. The partial unique indexes make one default of each kind per person and Site; a default asked for moves from the row that held it.
- `createPhisSiteAddress` takes an advisory lock per person and Site: an address equal in every part (trimmed text, empty optional parts as `NULL`, and the `PaperDocuments` bit: an entry differing only in it is another version) to one of the person's current ones is that one, given the purposes and defaults asked for besides, rather than a second row. A guest's address is always a new row and replaces nothing.
- The person reads and writes their own through `/api/site/account/addresses`, which marks nothing handed out. Removing (`removePhisSiteAddress`, `DELETE /api/site/account/addresses/{id}`, answering `deleted` or `removed` for the address named) takes the address and the versions it followed: a row never handed out is deleted, a handed-out one is kept with `Removed` and without its defaults, because Core cannot see whether an Add-on's record points at it and the handed-out bit is the rule that stands in for that.
- Retention: the Core job `addresses.prune` (daily 03:35; by hand `phis maintain`, `addresses`) deletes every `Removed` row, and every guest's row older than 30 days, that no billing document within its retention and no `addon_address_shares` row names; one statement of at most 1000 rows a run, `SKIP LOCKED`. An Add-on keeps its own copy of an address a record needs.
- A replace or a removal of a person's current address owes their `user.changed` with `address` on the Site.

### `phis.addon_users_grants`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `fields SMALLINT NOT NULL` (`CHECK BETWEEN 1 AND 31`: the bits of `PHIS_USER_FIELDS`, `customerNumber` 16 since 2026-12-16; an existing database widens the check by hand)
- `granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, addon_id)`

Contract:
- The Site's admin letting an Add-on read people with nobody acting (`users:v1` background access): the row is the grant, deleting it withdraws it. `fields` are bits in the order of `PHIS_USER_FIELDS`: `1 = name`, `2 = email`, `4 = phone`, `8 = address` (`PHIS_USER_FIELD_BITS`).
- What a job or an event handler reads is `fields` intersected with the manifest's `users.background`: a manifest that asks for more keeps the old grant until the admin grants again, one that asks for less reads less.
- Granted, withdrawn and listed by the Site Admin (`/api/site/admin/users-access`, `granted_by_user_id` the Admin) and by the operator with `phis addon users` (`granted_by_user_id` NULL). Purging the Add-on deletes its grants.
- A grant that includes `name`, while the manifest asks `name` in the background, also opens the person's file to the Add-on with nobody acting: `threads:v1` `fileOf`, and `get` and `reply` on that file (the reader predicate joins this table, so withdrawing the grant ends the reach at once).

### `phis.addon_address_shares`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `address_id INT NOT NULL REFERENCES phis.site_addresses(id) ON DELETE CASCADE`
- `subject VARCHAR(40) NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, addon_id, address_id)`; index `addon_address_shares_address_idx` on `(address_id)`

Contract:
- An address a person shared with an Add-on (`users:v1` `shareAddress`, SERVER_ADDONS.md): the row is the whole state, there is no flag. While it stands, `addresses({ ids })` answers the id to staff holding the manifest's `users.shared.level` on the Add-on's ladder. `subject` is the person's entitlement subject on the Site.
- Written by the person's own call, deleted by the Add-on (`endAddressShare`), by the Site Admin (`DELETE /api/site/admin/users-access/{addonId}/shares`), and by cascade with the address, the Add-on's purge or the Site.
- Shown in the person's account (`sharedWith` of `GET /api/site/account/addresses`) and counted per Add-on on the admin's users-access page.

Existing databases take the table and the widened road check by hand (`/var/tmp/core-0.14/sql/addon-address-shares.sql`, one transaction, as the serving role):

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS phis.addon_address_shares (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  address_id INT NOT NULL REFERENCES phis.site_addresses(id) ON DELETE CASCADE,
  subject VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, addon_id, address_id)
);
CREATE INDEX IF NOT EXISTS addon_address_shares_address_idx ON phis.addon_address_shares (address_id);
ALTER TABLE phis.users_access_log DROP CONSTRAINT IF EXISTS users_access_log_road_check;
ALTER TABLE phis.users_access_log ADD CONSTRAINT users_access_log_road_check CHECK (road BETWEEN 1 AND 5);
COMMIT;
```

### `phis.users_access_log`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL`
- `actor_user_id INT NULL`
- `road SMALLINT NOT NULL` (`CHECK BETWEEN 1 AND 5`)
- `operation SMALLINT NOT NULL` (`CHECK BETWEEN 1 AND 5`)
- `subjects VARCHAR(40)[] NOT NULL DEFAULT '{}'`, `address_ids INT[] NOT NULL DEFAULT '{}'`
- `fields SMALLINT NOT NULL` (`CHECK BETWEEN 1 AND 31`: the bits of `PHIS_USER_FIELDS`, `customerNumber` 16 since 2026-12-16; an existing database widens the check by hand)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- index `users_access_log_site_idx` on `(site_id, created_at)`

Contract:
- One row per `users:v1` answer that carried personal data, written before it is handed over: who asked (`actor_user_id`, NULL with nobody acting), which Add-on, by which road (`PhisUsersAccessRoad`: `1 = staff`, `2 = self`, `3 = background`, `4 = checkout`, a guest's address written by a request with neither, `5 = shared`, staff of an Add-on's ladder reading an address shared with it), which call (`operation`: `1 = describe`, `2 = addresses`, `3 = createAddress`, `4 = fileOf` in the background, `5 = customerFile`, Core's own `GET /api/site/members/{userId}/file` with `addon_id = '@phis/server'`), about which subjects and addresses, and which fields (bits as in `addon_users_grants`). A `describe` that answered on two roads writes one row per road; an answer that carried nothing writes none.
- No foreign keys besides the Site: the log outlives the Add-on, the account and the address it names.
- Read by the Site Admin, newest first, through `GET /api/site/admin/users-access/log`; the retention is set with `PUT /api/site/admin/users-access/retention` or `phis site set --users-access-log-days`.
- Retention: the Core job `users-access-log.prune` (daily 03:10; by hand `phis maintain`, `users-access-log`) deletes rows older than the Site's `sites.users_access_log_days`, in batches of 1000 (at most 50 per run).
- A database that took the hand SQL below before `fileOf` and the customer file were logged widens the operation check by hand: `ALTER TABLE phis.users_access_log DROP CONSTRAINT IF EXISTS users_access_log_operation_check; ALTER TABLE phis.users_access_log ADD CONSTRAINT users_access_log_operation_check CHECK (operation BETWEEN 1 AND 5);`

Existing databases receive the three tables above as the creation script declares them (`phis schema apply` creates them), the two columns of `phis.sites` and `phis.user_profiles` named there, and the widened `addon_event_outbox_subject_check` by hand:

```sql
BEGIN;
ALTER TABLE phis.sites ADD COLUMN IF NOT EXISTS users_access_log_days SMALLINT NOT NULL DEFAULT 90 CHECK (users_access_log_days BETWEEN 1 AND 3650);
ALTER TABLE phis.user_profiles ADD COLUMN IF NOT EXISTS phone_digits VARCHAR(64) GENERATED ALWAYS AS (NULLIF(regexp_replace(phone, '[^0-9]', '', 'g'), '')) STORED;
ALTER TABLE phis.user_profiles ADD COLUMN IF NOT EXISTS mobile_digits VARCHAR(64) GENERATED ALWAYS AS (NULLIF(regexp_replace(mobile, '[^0-9]', '', 'g'), '')) STORED;
ALTER TABLE phis.addon_event_outbox DROP CONSTRAINT IF EXISTS addon_event_outbox_subject_check;
ALTER TABLE phis.addon_event_outbox ADD CONSTRAINT addon_event_outbox_subject_check CHECK (
    (subject_kind = 'thread' AND thread_id IS NOT NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event NOT IN ('payment.changed', 'entitlement.changed', 'product.changed', 'asset.changed', 'user.registered', 'user.changed') AND event NOT LIKE '@%') OR
    (subject_kind = 'user' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event IN ('user.registered', 'user.changed')) OR
    (subject_kind = 'entitlement' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'entitlement.changed') OR
    (subject_kind = 'asset' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'asset.changed') OR
    (subject_kind = 'product' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'product.changed') OR
    (subject_kind = 'payment' AND thread_id IS NULL AND payment_id IS NOT NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'subscription' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NOT NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'emitted' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NOT NULL AND event LIKE '@%/%:%')
  );
COMMIT;
```

### `phis.threads`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `kind SMALLINT NOT NULL`
- `status SMALLINT NOT NULL DEFAULT 0`
- `subject VARCHAR(255) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `owner_provider_id VARCHAR(255) NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `last_message_id INT NULL REFERENCES phis.thread_messages(id) ON DELETE SET NULL`
- `last_public_message_id INT NULL REFERENCES phis.thread_messages(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (id, site_id)`

Contract:
- A thread is a conversation between people on one Site, and no longer a Support-only container; see [design/THREADS.md](./design/THREADS.md).
- `subject` is the name of the whole chain: the inbox row, the heading over the messages, what a notification is called. It is **nullable for the integration path alone** -- a mail can arrive with an empty subject header and is still a conversation, and losing the message to protect a heading would be the wrong trade. A person opening one is asked for it, and `POST /api/site/threads` refuses without it, so `NULL` in practice means an integration had none. A thread with no subject is displayed under the names of whoever is in it.
- `kind` is `PhisThreadKind` from `@phis/contracts/threads`:
  - `0 = direct`, Staff to Staff between people who share a group
  - `1 = group`, inside one group
  - `2 = cross-group`, between groups, each participating as a whole
  - `3 = support`, a requester and a queue's group
  - `4 = file`, a person's file: Staff's record of one member, see `phis.thread_files`
  - `5 = notice`, something on the Site that needs a person, told to its staff by Core or an Add-on, see `phis.thread_notices`
- The kind is fixed when the thread is opened. A Site offers the first four only while one of its active Modules declares them in `site_thread_config`; a file and a notice are Core's own and always offered.
- There is no CHECK on `kind`; a new kind is a change to the code that reads it, not to the table.
- `status` is `0 = open`, `1 = archived`. One row carries it, so archiving closes the thread for everyone in it rather than hiding it from one reader.
- `flags` are `PhisThreadFlag`. `Locked` (`1 << 0`) refuses every new message, from people, Staff and integrations alike, while the thread stays open, listed and readable; whoever may change the status sets and clears it (`PATCH /api/site/threads/{id}` with `locked`), and the requester of a Support thread may not.
- `owner_provider_id` is the Add-on that opened the thread with no actor behind it, and is what lets it reach the thread again without one. `NULL` is Core's own, which is every thread a person opened.
- A ticket's conversation is an ordinary thread; the reference lives on `support_tickets.thread_id`.
- `last_message_id` is denormalized so an inbox orders and previews without a lateral join per row. The two tables reference each other, so the constraint is added after `thread_messages` exists.
- `last_public_message_id` is the same for messages without `Internal`. A reader who is not Staff is shown, previewed and counted unread against it, so a note written past a customer does not surface as a change they cannot open.
- `(id, site_id)` is unique so a ticket and its thread cannot end up on different Sites.

### `phis.thread_files`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `thread_id INT NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, user_id)`
- `UNIQUE (thread_id)` (`thread_files_thread_unique`)
- `FOREIGN KEY (thread_id, site_id) REFERENCES phis.threads (id, site_id) ON DELETE CASCADE` (`thread_files_thread_site_fk`)

Contract:
- Whose file a thread of kind `4 = file` is: one per person and Site, opened on first asking (`threads:v1` `fileOf`, `ensureThreadFile`), only for a member of the Site. The primary key keeps it one when two requests ask at once; they take turns under an advisory lock and the second reads what the first wrote.
- The thread is opened empty and as Core's own: no opening message, no `owner_provider_id`, no `created_by_user_id`, no `subject`, no participants. The person is never a participant.
- The reader predicate reads this row: a file is reachable by id for whoever holds the Site access `support` or `accounting` and is not `user_id`, so nobody reads their own file. It is listed in no inbox and is out of an actorless Add-on's reach, but for the `name` grant below.
- Every message in it carries `Internal`. It takes no participants and is neither archived nor locked.
- Deleting the user deletes the row and keeps the thread, which is Staff's record and not the person's (decided 2026-11-24); deleting the thread deletes the row.
- With nobody acting, an Add-on reaches a file for `get` and `reply` while the Site's `users:v1` grant to it includes `name` (`addon_users_grants`), and is handed it by `fileOf`; no link opens one.
- Staff's customer file (`GET /api/site/members/{userId}/file`) opens it on first asking, as `fileOf` does.

### `phis.thread_notices`

- `thread_id INT PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `provider_id VARCHAR(255) NOT NULL`
- `topic VARCHAR(64) NOT NULL`
- `topic_key VARCHAR(128) NOT NULL DEFAULT ''`
- `ladder_key VARCHAR(255) NULL`
- `min_level SMALLINT NOT NULL DEFAULT 0`
- `duties SMALLINT NOT NULL DEFAULT 0`
- `severity SMALLINT NOT NULL` (`CHECK (severity IN (0, 1, 2))`)
- `flags INT NOT NULL DEFAULT 0`
- `occurrences INT NOT NULL DEFAULT 1`
- `params JSONB NOT NULL DEFAULT '{}'`
- `first_raised_at`, `last_raised_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `resolved_at`, `last_mailed_at TIMESTAMPTZ NULL`
- `UNIQUE (site_id, provider_id, topic, topic_key)` (`thread_notices_cause_unique`)
- `CHECK` (`thread_notices_audience_check`): `ladder_key` NULL with `min_level = 0` and `duties = 0` (the Admins), or a ladder with exactly one of a level (`1, 3, 7, 15`) and a duty mask
- `FOREIGN KEY (thread_id, site_id) REFERENCES phis.threads (id, site_id) ON DELETE CASCADE` (`thread_notices_thread_site_fk`)
- Index `thread_notices_open_topic_idx` on `(provider_id, topic) WHERE (flags & 1) = 0`: the open notices of one sender and topic across Sites, which Core's jobs read to raise or resolve their own

Contract:
- The notice a thread of kind `5 = notice` carries: one per sender (`provider_id`, an Add-on's id or `@phis/server/core`), topic and key (`''` for none) on a Site; see design/THREADS.md, "Notices", and `@phis/contracts/notices`. Added 0.15 as a new table only; `phis schema apply` creates it on an existing installation.
- The thread has no participants and no `owner_provider_id`. Who is addressed is read from the audience here whenever the thread is read (`src/db/thread-notices.ts`): enabled Staff (with the Area role a Core ladder needs) whose standing on `ladder_key` -- own grant or Team grant -- reaches `min_level` or holds a bit of `duties` (a Manager holds every duty), while the ladder counts on the Site; where nobody does, or `ladder_key` is NULL, the Site's Admins. The Admin may always open one. The audience is copied from the sender's declaration on every raise, so reading never reads a manifest.
- `flags` are `PhisNoticeFlag`: `Resolved` (`1 << 0`). A repeat of an open notice is one statement (`occurrences + 1`, `last_raised_at`, `params` here, and the latest message of event `opened`, `reopened` or `escalated` brought to the same `params` and text) and writes no message. A raise whose topic now declares a higher severity is an escalation: a message of event `escalated` (with `severity`), `severity` here, mailed at once for a Warning or an Error; a lower one only changes `severity`. Resolving writes the closing message, sets `Resolved` and `resolved_at` and archives the thread; the next raise reopens it in the same thread with a new message, `occurrences = 1` and `first_raised_at` now (`resolved_at` keeps when it was last resolved).
- `params` are the values of the latest raise by declared parameter name; each message keeps the values it was written with (the current raise's message the latest values) in `thread_messages.meta.notice` (`{ topic, key, event, params, severity? }`), from which a reader in another language is shown the topic's lines in theirs; `event` is `opened | reopened | escalated | resolved`, an `escalated` one also names its `severity`. Notice messages are `author_kind = 2` (system) without a provider, as the author check requires; the sender is this row's `provider_id`.
- `last_mailed_at` is when the audience was last mailed (`staff_notice`): an opening or reopening of a Warning or an Error mails, a reopening at most once a day, an open one again once a day, a resolve only where its opening was mailed.
- At most 50 unresolved notices per sender and Site and 20 keys per topic: a raise beyond is refused (`notice.refused`), counted under an advisory lock per sender and Site.
- Retention: the Core job `queues.prune` (daily; by hand `phis maintain`, `queue-retention`) deletes the thread of a notice that is `Resolved` with `resolved_at` older than `notices.resolvedRetentionDays` (stage configuration, 7 to 3650, 180 by default), which takes this row, its messages, reads and participants with it (ON DELETE CASCADE), in batches of 1000 (at most 50 per run), `SKIP LOCKED`. An open notice is never deleted, however old. A raise after that opens a new thread.

### `phis.thread_participants`

- `id SERIAL PRIMARY KEY`
- `thread_id INT NOT NULL REFERENCES phis.threads(id) ON DELETE CASCADE`
- `participant_kind SMALLINT NOT NULL`
- `user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `group_id INT NULL REFERENCES phis.site_groups(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- `participant_kind` is `0 = user`, `1 = group`, and exactly one of `user_id` or `group_id` is populated.
- A group participates as a group. Its members are resolved when the thread is read, so somebody who joins afterwards is in the conversation and somebody who leaves is not; expanding a group into people here would freeze a membership that keeps moving.
- Membership is `site_group_members`. `support_team_members` is gone, and threads no longer carry a second group system.
- `flags` are `PhisThreadParticipantFlag`:
  - `1 = Requester`: the person a Support thread is about.
  - `2 = ExternalConsent`: this requester has acknowledged that the conversation is mirrored outside, without which their own messages are not exported.
  - `4 = Left`: no longer part of the conversation. A ticket's former requester is marked `Left` (without `Requester`) when the requester changes; the row keeps their `ExternalConsent` answer, which still decides whether what they wrote is exported, unless they still take part as the ticket's assignee or through a group in the thread.
  - `8 = Muted`: reserved. Core sends no notification for a thread message yet, so there is nothing for it to silence; it takes effect with thread notifications and has no setter until then.
- At most one participant per thread carries `Requester`: internal messages are written past that person, so a second one would make "hidden from them" a question with two answers.
- Recommended uniqueness: `(thread_id, user_id)` where `user_id IS NOT NULL`, `(thread_id, group_id)` where `group_id IS NOT NULL`.

### `phis.thread_messages`

- `id SERIAL PRIMARY KEY`
- `thread_id INT NOT NULL REFERENCES phis.threads(id) ON DELETE CASCADE`
- `author_kind SMALLINT NOT NULL`
- `author_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `author_provider_id VARCHAR(255) NULL`
- `body_text TEXT NOT NULL`
- `body_markdown TEXT NULL`
- `source_lang VARCHAR(8) NULL`
- `flags INT NOT NULL DEFAULT 0`
- `meta JSONB NOT NULL DEFAULT '{}'::jsonb`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- This is the only message table. `support_ticket_messages` is gone: a ticket's conversation is its thread, so an integration synchronizes one model rather than two.
- `author_kind` is `0 = user`, `1 = integration`, `2 = system`. An integration names the provider relaying it and carries the outside author in `meta`; it is not dressed up as a person.
- User deletion must not delete historical messages; `author_user_id` falls back to `NULL` while the kind stays `user`.
- `flags` are `PhisThreadMessageFlag`:
  - `1 = Internal`: only Staff participants may read it. It replaces the ticket message `visibility` column.
  - `2 = Confidential`: it may not leave Core -- not to an integration, not into a notification body, and not to an Add-on, which receives the message with its text withheld.
  - `4 = Edited`, `8 = Redacted`, `16 = Imported`.
  - `32 = LangDetected`: `source_lang` was recognised by a translator, not declared by whoever delivered the message. Core sets it with the value; no caller can ask for it.
- `Internal` and `Confidential` are independent because they answer different questions: who may read it, and where it may go. A customer may set the second on their own message.
- `source_lang` is the language the body is written in, as a locale of `PHI_LOCALE_CAPABILITIES`. It sits on the message and not on the thread because a conversation may hold more than one language, which is the case it exists for.
- **The writer declares it** (2026-11-26). A person picks it beside the message in every Site form that writes one -- it opens on their own language and offers the Site's -- and the Site write routes take it as an optional `sourceLang`; an integration declares it through the threads capability's `create` and `reply`, from something it actually has. Either is stored without `LangDetected`. It is what lets a surface offer a translation only for a message in another language than the reader's. See [design/THREADS.md](./design/THREADS.md) section 14.
- **Two kinds of value, and a flag says which.** Beside the declarations, translating a message that declared none stores the language the provider recognised -- that arrives as a field on a translation somebody paid for, and dropping it would leave the column empty for every message written before the picker. The second carries `LangDetected` and is only ever written where the column is `NULL`: a declaration beats a guess, and two translations of one message cannot race into different answers.
- **What earns it its place is filtering, not translating.** Routing Portuguese enquiries to people who speak Portuguese, or counting which languages enquiries arrive in, needs a stored column, because nothing that comes into being while somebody reads can appear in a `WHERE` clause.
- `NULL` means not declared. It is never to be read as the Site's default language, and it is not a claim that the message needs no translation.
- Core checks that the key is well-formed and not that it is true. An integration asserting `de` over Portuguese text misleads every reader of it, including a filter; no guard exists for that yet, and section 14 says why.
- The vocabulary is the platform capability table and never a translation provider's catalogue. A provider is swapped and a language leaves its list; what a provider can reach decides what is offered at translation time and never what may be stored. See [design/THREADS.md](./design/THREADS.md) section 14 and [TRANSLATIONS.md](./TRANSLATIONS.md).
- `meta` carries the outside author's name and URL, mentions, and equivalent lightweight additions.

### `phis.thread_message_refs`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `provider_id VARCHAR(255) NOT NULL`
- `external_id VARCHAR(256) NOT NULL`
- `message_id INT NOT NULL REFERENCES phis.thread_messages(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (site_id, provider_id, external_id)`

Contract:
- What an integration calls a message, so a delivery arriving twice writes one message and an outbound comment can be recognized when it comes back.
- The Site is part of the key: one repository may be linked from two Sites, and the external id would otherwise collide between them.
- `flags` are `1 = Imported`, `2 = Exported`. What came from outside is never sent back out, which is what stops a mirror from echoing.
- `0` is a reference an Add-on gave a message it wrote for a person (`threads:v1` `create` or `reply` with an actor, `referenceProviderId`): the message is the person's and the reference the Add-on's, so a delivery arriving twice finds the first message and writes nothing, and `amendImported` (which asks `Imported`) cannot change a person's message.
- It replaces `support_ticket_messages.external_message_ref`, which could hold one reference and could not be looked up by it.

### `phis.thread_message_assets`

- `message_id INT NOT NULL REFERENCES phis.thread_messages(id) ON DELETE CASCADE`
- `asset_id INT NOT NULL REFERENCES phis.media_assets(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`
- `flags INT NOT NULL DEFAULT 0`
- `sort_order SMALLINT NOT NULL DEFAULT 0`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (message_id, asset_id)`

Contract:
- What a message carries besides its text. See `design/THREADS.md` section 5.
- **The audience is the message's, never the Asset's Space.** An attachment is readable by whoever may read the message it hangs on, and that is the whole rule. Custody says who pays for the bytes and who administers them, which for one conversation would give a different answer depending on who happened to attach the file — and none of them expresses that an `Internal` note is invisible to the customer reading the thread around it.
- The asymmetry between the two arms is the point. A message that goes takes its links with it, because a link to nothing records nothing; an Asset a message still names does not go at all. That refusal is what stops a submitter pulling the evidence out from under a ticket, and no separate retention rule has to be remembered.
- A deferred `NO ACTION` rather than `RESTRICT`: the same refusal at a different moment, and the only one available. `RESTRICT` is checked the instant the referenced row goes and cannot be deferred, while deleting a Site reaches this table down two cascades in no fixed order. Checked at commit, a Site goes and a single attached Asset still does not.
- Attaching sets the Asset's `delivery_policy` to `5 = Internal`, so no address reaches it by its own id, whichever Space holds it. The only way to its bytes is `GET /api/site/threads/{threadId}/messages/{messageId}/assets/{assetId}`.
- Custody follows the uploader: a person attaches from their own User Space, an Add-on from its own Add-on Space. Attaching somebody else's file is refused.

### `phis.thread_reads`

- `thread_id INT NOT NULL REFERENCES phis.threads(id) ON DELETE CASCADE`
- `user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE`
- `last_read_message_id INT NULL REFERENCES phis.thread_messages(id) ON DELETE SET NULL`
- `read_at TIMESTAMPTZ NULL`
- `PRIMARY KEY (thread_id, user_id)`

Contract:
- Read state is per user and per thread.
- Unread counts are derived by comparing `threads.last_message_id` (Staff) or `threads.last_public_message_id` (everyone else) against `last_read_message_id`. A read mark names a message of the same thread or none.
- This is sufficient for dashboard badges without a separate notification system in v1.

### `phis.site_thread_config`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `flags INT NOT NULL DEFAULT 0`
- `requester_window_days SMALLINT NOT NULL DEFAULT 14`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- `flags` are `PhisSiteThreadKindFlag`: `1 = Direct`, `2 = Group`, `4 = CrossGroup`, `8 = Support`.
- It is not a switch an administrator flips. It is materialized from what the Site's active Modules declare, the way declared Media Space kinds are: a Site gains a kind by running a Module that needs it.
- A kind that stops being declared hides its threads and deletes nothing; they return with the Module.
- `requester_window_days` is how long a resolved ticket waits for its requester before closing itself, and a ticket type may narrow or widen it. `0` switches automatic closing off for the Site.

### `phis.resource_links`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `thread_id INT NULL REFERENCES phis.threads(id) ON DELETE CASCADE`
- `ticket_id INT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE`
- `ticket_task_id INT NULL REFERENCES phis.support_ticket_tasks(id) ON DELETE CASCADE`
- `provider_id VARCHAR(255) NOT NULL`
- `type SMALLINT NOT NULL`
- `external_id VARCHAR(256) NOT NULL`
- `url TEXT NULL`
- `state SMALLINT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `meta JSONB NOT NULL DEFAULT '{}'::jsonb`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, provider_id, type, external_id)`

Contract:
- This is what `resource-links:v1` stores, and it replaces `support_ticket_links`. A ticket is no longer the only thing that may carry a reference.
- Exactly one of `thread_id`, `ticket_id`, or `ticket_task_id` is populated. The subject is a real reference rather than a kind and a bare integer: a polymorphic id has no foreign key, and a link whose subject is gone is a row nothing cleans up.
- `provider_id` is the Add-on that wrote the link and is the whole of the ownership rule: an Add-on reads and writes its own links and sees no others.
- `type` and `state` are the provider's own vocabulary -- an issue, a pull request, open, merged. Core stores and indexes both and interprets neither, as it does not interpret a role name.
- `flags` carry `1 = Synced`, which is also what lets that Add-on reach the subject's thread with no actor. Unlinking ends that reach, so a link that is only a pointer grants nothing.
- Writing a link needs an acting user: it is a person saying these two things belong together, and it is that consent the actorless reach rests on.
- A GitHub issue is linked to a ticket task rather than to the ticket, because one ticket may need several issues and resolving one does not resolve the Support work.

### `phis.support_tickets`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `type_id SMALLINT NOT NULL`
- `status SMALLINT NOT NULL DEFAULT 0`
- `channel SMALLINT NOT NULL`
- `priority SMALLINT NOT NULL DEFAULT 1`
- `severity SMALLINT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `requester_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `requester_email VARCHAR(320) NULL`
- `assignee_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `queue_id SMALLINT NULL REFERENCES phis.support_queues(id) ON DELETE SET NULL`
- `allowance_grant_id INT NULL REFERENCES phis.support_allowance_grants(id) ON DELETE SET NULL`
- `thread_id INT NOT NULL`
- `subject VARCHAR(512) NOT NULL`
- `summary TEXT NULL`
- `meta JSONB NOT NULL DEFAULT '{}'::jsonb`
- `first_response_due_at TIMESTAMPTZ NULL`
- `resolution_due_at TIMESTAMPTZ NULL`
- `last_public_message_at TIMESTAMPTZ NULL`
- `last_internal_message_at TIMESTAMPTZ NULL`
- `resolved_at TIMESTAMPTZ NULL`
- `delivered_at TIMESTAMPTZ NULL`
- `closed_at TIMESTAMPTZ NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (thread_id)`
- `FOREIGN KEY (thread_id, site_id) REFERENCES phis.threads (id, site_id)`
- `FOREIGN KEY (type_id, site_id) REFERENCES phis.support_ticket_types (id, site_id)`

Contract:
- Support tickets are Phi-owned workflow records and remain independent from GitHub issues or Medusa records.
- `requester_user_id` is optional so external email-only tickets can exist without a local account.
- `requester_email` may remain populated after `requester_user_id` becomes `NULL`; it is the only allowed lightweight requester fallback in the core ticket row.
- User deletion must not delete the ticket; all user references use `ON DELETE SET NULL`.
- Ticket-level `flags` are reserved for internal workflow/system bits, not for external-system ownership. They are `PhisSupportTicketFlag`: `AwaitingDelivery` (1) holds a resolved ticket's requester window until an integration that tracks releases says the fix is out (`support:v1.awaitDelivery`, `markDelivered`); `delivered_at` is when it said so, and the window counts from there. Any status move clears both, since a delivery belongs to one resolution; nothing else clears `delivered_at`, so it records the delivery of the resolution the ticket stands at, and a hold is refused once it is set.
- A ticket is the workflow record -- status, priority, assignment, tasks -- and everything anybody says about it is `thread_id`, the same thread model every other conversation on the Site uses. The ticket has exactly one, and it is not shared.
- `type_id` is the Site's own type, which decides whether the conversation may leave the Site and what ends the ticket.
- Cross-system relationships such as GitHub issues, PRs, Medusa orders, or CMS references belong in `resource_links`, not in dedicated columns on the ticket row. An issue is linked to a ticket task rather than to the ticket.
- `meta` is the free-form extension field for lightweight origin or UI context such as locale, path, or browser hints.
- `allowance_grant_id` is which granted stock this ticket came out of, or `NULL` for the type's periodic allowance. Not a flag: the id is what lets whoever handed the stock over say which requests it was spent on, and "was this a paid one" falls out of the same column.
- `status` moves on the ladder of `PhisSupportTicketStatus`, and part of the ladder moves by itself (`src/db/support-ticket-ladder.ts`): taking a `New` or `Triaged` ticket makes it `Assigned`, putting an `Assigned` one down makes it `Triaged` again, a move to another queue sends an `Assigned` or `InProgress` ticket back to `Triaged`, the first answer to the requester makes an `Assigned` ticket `InProgress`, and the requester answering a `WaitingCustomer` or `Resolved` ticket makes it `InProgress` (from `Resolved` recorded as a reopening). A status somebody sets wins over all of these.
- `resolved_at` and `closed_at` are written by the status move and never by a caller. Arriving at `Resolved` stamps `resolved_at` afresh, leaving it for anything short of `Closed` clears it, and `closed_at` is set only while the ticket is `Closed`.
- `last_public_message_at` and `last_internal_message_at` are set by the message write in the ticket's thread: a person's message the requester can read, and an `Internal` note, respectively. An integration's message sets neither.
- A `Resolved` ticket with a requester closes after the requester window passes in silence: the type's `requester_window_days`, else the Site's (`site_thread_config`), counted from `resolved_at`. A Site at `0` switches this off for every type, a type at `0` waits for a Supporter, and a ticket without a requester always does. The close needs nobody to run anything: every read derives it from one expression (`src/db/support-requester-window.mts`) and shows the ticket `Closed` as of the window's end, and every write that locks the ticket records it first -- so an answer after the window answers a closed ticket. The Core job `support-tickets.close` (daily; `phis maintain`, `support-requester-window`, runs the same step by hand) writes it down for tickets nobody touches again, at most 500 a run.

### `phis.support_ticket_resolutions`

- `ticket_id INT PRIMARY KEY REFERENCES phis.support_tickets(id) ON DELETE CASCADE`
- `token VARCHAR(32) NOT NULL`
- `resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `CHECK (token ~ '^[A-Za-z0-9_-]{24}$')`

Contract:
- The resolution a ticket stands at: `PhisSupportTicket.resolutionToken`, what `support:v1` `announceDelivery` is asked against. One row per ticket; the status move that arrives at `Resolved` (`moveSupportTicketStatusWithDb`) replaces its token with a new one (18 random bytes, base64url), and nothing else writes it -- unlike `updated_at`, which any activity moves -- so a ticket reopened and resolved again carries another token.
- Answered only while the ticket stands at `Resolved` (after the requester window is settled); at every other status the token is `null`, and a row a ticket left behind when it moved on is never read as its token. A ticket resolved before this table existed has no row and answers `null` until it is resolved again.
- `announceDelivery` locks the ticket, compares the token, and writes the Add-on's reply (deduplicated by its `externalRef` in `thread_message_refs`), `delivered_at` and the cleared `AwaitingDelivery` in one transaction: `resolutionChanged` where the ticket stands at another resolution or none, `alreadyDelivered` where this resolution's `delivered_at` is set or the reference was written before in the ticket's thread. A reference that names a message in another thread is refused; two calls on different tickets with one reference meet at the primary key of `thread_message_refs`, and the one refused there is asked again and refused the same way. A locked or archived thread refuses the call and the window does not start.

### `phis.support_ticket_tasks`

- `id SERIAL PRIMARY KEY`
- `ticket_id INT NOT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE`
- `type SMALLINT NOT NULL DEFAULT 0`
- `status SMALLINT NOT NULL DEFAULT 0`
- `flags INT NOT NULL DEFAULT 0`
- `sort_order SMALLINT NOT NULL DEFAULT 0`
- `assignee_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `title VARCHAR(255) NOT NULL`
- `description TEXT NULL`
- `meta JSONB NOT NULL DEFAULT '{}'::jsonb`
- `due_at TIMESTAMPTZ NULL`
- `completed_at TIMESTAMPTZ NULL`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Tasks are internal work items attached to a support ticket and are distinct from the ticket's customer-facing lifecycle.
- One ticket may carry multiple tasks, and resolving a GitHub issue does not by itself resolve the support ticket. An external issue is linked to the task rather than to the ticket, which is what keeps that true.
- Tasks may be assigned independently from the ticket assignee.
- User deletion must not delete the task; user references become `NULL`.

### `phis.support_ticket_assignments`

- `id SERIAL PRIMARY KEY`
- `ticket_id INT NOT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE`
- `from_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `to_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `from_queue_id SMALLINT NULL REFERENCES phis.support_queues(id) ON DELETE SET NULL`
- `to_queue_id SMALLINT NULL REFERENCES phis.support_queues(id) ON DELETE SET NULL`
- `reason TEXT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Assignment rows are the audit trail for handoffs between users or queues.
- The current assignee lives on `support_tickets`; assignment rows preserve the history of changes.
- Queue or user deletion must not delete assignment history; nullable references fall back to `NULL`.

### `phis.support_ticket_events`

- `id SERIAL PRIMARY KEY`
- `ticket_id INT NOT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE`
- `event_type SMALLINT NOT NULL`
- `flags INT NOT NULL DEFAULT 0`
- `payload JSONB NOT NULL DEFAULT '{}'::jsonb`
- `created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- Events are the structured audit stream for state changes such as `triaged`, `resolved`, `reopened`, `linked`, or task transitions.
- Messages and events are intentionally separate: not every event is a message, and not every message changes workflow state.
- User deletion must not delete the event row.

### `phis.tr_msg`

- `id SERIAL PRIMARY KEY`
- `msg TEXT NOT NULL`
- `msg_hash BYTEA NOT NULL` -- SHA-256 over the first 50 characters of `msg`. The length is fixed: a
  hash over a prefix is cheap for a long text, 50 characters tell nearly every message apart, and two
  that share an opening are reported as a conflict for the second one. The key is `(msg_hash, ctx)`, so
  the author resolves it by changing the wording or by giving the second message a context of its own;
  the conflict is the intended signal and no reason to widen the hash. Releases 0.2.11 and 0.2.12 hashed the whole text; a database they ran on is keyed back by
  hand when a later release is installed (and not before, or the running version keeps adding rows
  under the other keys). Where several rows of one key remain, the first stored is kept, as it would
  have been:

  ```sql
  BEGIN;
  DELETE FROM phis.tr_site_msg m USING (
    SELECT id, row_number() OVER (PARTITION BY site_id, ctx, sha256(convert_to(left(msg, 50), 'UTF8')) ORDER BY id) AS n
      FROM phis.tr_site_msg) k
   WHERE k.id = m.id AND k.n > 1;
  UPDATE phis.tr_site_msg SET msg_hash = sha256(convert_to(left(msg, 50), 'UTF8'))
   WHERE msg_hash <> sha256(convert_to(left(msg, 50), 'UTF8'));
  DELETE FROM phis.tr_msg m USING (
    SELECT id, row_number() OVER (PARTITION BY ctx, sha256(convert_to(left(msg, 50), 'UTF8')) ORDER BY id) AS n
      FROM phis.tr_msg) k
   WHERE k.id = m.id AND k.n > 1;
  UPDATE phis.tr_msg SET msg_hash = sha256(convert_to(left(msg, 50), 'UTF8'))
   WHERE msg_hash <> sha256(convert_to(left(msg, 50), 'UTF8'));
  COMMIT;
  ```

  A deleted row takes its translations and any `site_content_version_text` row pointing at it along
  (`ON DELETE CASCADE`), so count those first; and `left()` counts characters where the server counts
  UTF-16 units, so a message with a character outside the Basic Multilingual Plane among its first 50
  is keyed by hand.
- `ctx VARCHAR(128) NOT NULL DEFAULT ''`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (msg_hash, ctx)`

### `phis.tr_lang`

- `msg_id INT NOT NULL REFERENCES phis.tr_msg(id) ON DELETE CASCADE`
- `locale VARCHAR(8) NOT NULL`
- `translation TEXT NOT NULL`
- `source_hash BYTEA NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (msg_id, locale)`
- partial index `(locale, source_hash) WHERE source_hash IS NOT NULL`

### `phis.tr_site_msg`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `msg TEXT NOT NULL`
- `msg_hash BYTEA NOT NULL` -- SHA-256 over the first 50 characters of `msg`, as in `tr_msg` (above)
- `msg` of a message in this table or in `tr_msg` changes in one place only: `phis translations import
  --replace-source`, for a text rewritten after its first 50 characters. The row keeps its id and key and
  loses its answers in the other locales (TRANSLATIONS.md, "A source that changed past its key").
- `ctx VARCHAR(128) NOT NULL DEFAULT ''`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `UNIQUE (site_id, msg_hash, ctx)`

### `phis.tr_site_lang`

- `msg_id INT NOT NULL REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE`
- `locale VARCHAR(8) NOT NULL`
- `translation TEXT NOT NULL`
- `source_hash BYTEA NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (msg_id, locale)`
- partial index `(locale, source_hash) WHERE source_hash IS NOT NULL`

### `phis.tr_msg_usage` and `phis.tr_site_msg_usage`

- `msg_id INT PRIMARY KEY` -- `REFERENCES phis.tr_msg(id)` resp. `phis.tr_site_msg(id)`, `ON DELETE CASCADE`
- `last_used_on DATE NOT NULL` -- the last day Core answered a request for the message from a translation
- One row per message that has been read since the table was created; a message without one has not.
  Written at most once per message and day by `src/db/translation-usage.ts`, moved forward only. Apart
  from the stores on purpose: the change-marker triggers watch the stores alone, so writing here empties
  no Site cache, and the table can be emptied without touching a translation. No index but the key.
  Read by `phis translations usage`; nothing deletes by it (TRANSLATIONS.md, "When a message was last
  read").

### `phis.tr_marker` and `phis.tr_site_marker`

- `tr_marker`: `scope VARCHAR(16) PRIMARY KEY CHECK (scope = 'global')`, `marker BIGINT NOT NULL`
- `tr_site_marker`: `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`,
  `marker BIGINT NOT NULL`
- values from `phis.tr_marker_seq`; a store nothing has changed yet has no row

Contract:
- Maintained only by statement-level triggers on `tr_lang` (global) and on `tr_site_lang` and
  `tr_site_msg` (per Site); application code never writes them. See [TRANSLATIONS.md](./TRANSLATIONS.md#change-markers).
- A transaction that ran `set_config('phis.translation_fill', 'on', true)` is skipped. Only the request
  path filling a missing translation may set it.
- Only equality of a marker means anything; it is not a count and not ordered.

### `phis.site_read_marker`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`, `marker BIGINT NOT NULL`
- values from `phis.site_read_marker_seq`; a Site nothing was published for yet has no row

Contract:
- Maintained only by statement-level triggers (`phis.site_read_touch_markers()`): any update of the
  `sites` row; an inserted or deleted row of `site_page_scopes`, `site_area_scopes`, `site_nav_scopes` or
  `site_theme_scopes`; an update there only when `published_revision_id` changed, for Areas also
  `published_modules_revision_id`, and for Pages also `path` or `tombstoned_at` -- all of which only a
  publish or a reset writes. Draft pointers do not move it,
  and neither does a draft that marks a Page deleted. An inserted or deleted `site_auth_config` row moves
  it too, and an update there when `config` changed: the auth manifest a Site keeps is read from it.
  Application code never writes it.
- `GET /api/v1/site` carries it as `readMarker` (`"0"` without a row). A Site process refreshes its config
  at most every few seconds and empties its other read caches, Navigation among them, when it moved.
- Only equality of a marker means anything; it is not a count and not ordered.

### `phis.site_search_sets`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`, `area_id SMALLINT NOT NULL`
  (`1` Public or `2` App, checked), `locale VARCHAR(8) NOT NULL`
- `fingerprint VARCHAR(128) NOT NULL`: what the Site built the set from, as the Site names it; only
  equality means anything
- `document_count INT NOT NULL DEFAULT 0`, `indexed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- primary key `(site_id, area_id, locale)`

### `phis.site_search_documents`

- `site_id`, `area_id`, `locale`: the set, `FOREIGN KEY ... REFERENCES phis.site_search_sets ON DELETE
  CASCADE`
- `path VARCHAR(512) NOT NULL`: the Page's address within its Area; `PRIMARY KEY (site_id, area_id, locale, path)`, so unique per set
- `title VARCHAR(512)`, `description VARCHAR(2048)`, `body TEXT`, each `NOT NULL DEFAULT ''`
- `search_vector TSVECTOR GENERATED ALWAYS AS (...) STORED`: `simple` configuration, title weighted `A`,
  description `B`, body `C`; GIN index `site_search_documents_vector_idx`

Contract (SEARCH.md):
- Written only by `PUT /api/v1/site/search/index` (the Site's key), one set per Area and language,
  replaced whole in one transaction. A set offered with the fingerprint already held is not written and
  the answer says so. A Site never reads these rows; it asks `GET /api/v1/site/search`.
- The documents are the Site's reading of its published Pages, not derived from the CMS tables: the
  Site resolves each Page as a request would and writes what a visitor could read. Which text a Widget
  contributes is the Widget's declaration in `@phis/ui`.
- The query is the words of `readPhiSearchQuery` (`@phis/contracts/search`), each matched as a prefix,
  all required; ranked with `ts_rank_cd`; the snippet is `ts_headline` over `body`.
- Deleting a Site drops its sets and documents. Nothing else here is maintenance: a set is replaced by
  the next publish the Site notices.

### `phis.server_addons`

- `addon_id VARCHAR(255) PRIMARY KEY`
- `package_name VARCHAR(255) NOT NULL` (unique)
- `package_version VARCHAR(64) NOT NULL`
- `server_abi VARCHAR(64) NOT NULL`
- `migration_version SMALLINT NOT NULL DEFAULT 0` (CHECK `>= 0`)
- `manifest_digest CHAR(64) NOT NULL`
- `release_build_id VARCHAR(255) NOT NULL` (indexed)
- `schema_name VARCHAR(63) NULL` (CHECK `~ '^phis_addon_[a-z0-9_]+$'`, unique where not null)
- `flags INT NOT NULL DEFAULT 0`
- `installed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `upgraded_at TIMESTAMPTZ NULL`
- `activated_at TIMESTAMPTZ NULL`
- `disabled_at TIMESTAMPTZ NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- One row per Add-on registered with the deployment. `phis addon reconcile` writes it from the desired
  state and the installed manifest; `flags & 1` is the deployment-wide enable switch.
- `schema_name` is the PostgreSQL schema holding the Add-on's tables, derived from the Add-on id once and
  recorded. The unique index makes the database refuse a second Add-on whose id derives to the same
  name. `NULL` means the Add-on owns no tables.
- `phis addon purge` removes the row together with the Add-on's Site rows, role grants, migration
  records, capabilities, secrets, schema, and Media Spaces; the Add-on's groups are retired, not deleted.
  The Add-on lifecycle is defined in [SERVER_ADDONS.md](./SERVER_ADDONS.md).

### `phis.server_capabilities`

- `provider_id VARCHAR(255) NOT NULL`
- `capability_id VARCHAR(255) NOT NULL` (unique)
- `interface_digest CHAR(64) NOT NULL`
- `release_build_id VARCHAR(255) NOT NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (provider_id, capability_id)`

Contract:
- The registry of provided capabilities and their interface digests. `phis addon reconcile` rewrites the
  Core rows (`provider_id = '@phis/server/core'`) from `PHIS_CORE_CAPABILITIES` and each Add-on's rows from
  its manifest in the desired state. A capability id has exactly one provider.

### `phis.site_server_addons`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT`
- `flags INT NOT NULL DEFAULT 0`
- `configuration_status VARCHAR(32) NOT NULL DEFAULT 'missing'` (`missing`, `ready`, `invalid`)
- `configuration_version SMALLINT NOT NULL DEFAULT 0`
- `provider_account_reference VARCHAR(512) NULL`
- `effective_status VARCHAR(32) NOT NULL DEFAULT 'disabled'` (`available`, `missing`, `disabled`,
  `incompatible`, `misconfigured`, `unavailable`)
- `diagnostic_code VARCHAR(128) NULL`
- `configuration_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `enabled_at TIMESTAMPTZ NULL`
- `disabled_at TIMESTAMPTZ NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `storage_quota_bytes BIGINT NULL`
- `storage_quota_objects INT NULL`
- `storage_used_bytes BIGINT NOT NULL DEFAULT 0`
- `storage_used_objects INT NOT NULL DEFAULT 0` (CHECK: both used counters non-negative)
- `PRIMARY KEY (site_id, addon_id)`; index on `addon_id`

Contract:
- One row per Site that has asked for an Add-on. `flags & 1` is the Site's enable request, written by
  `phis addon site`.
- `configuration_json` holds the Add-on's Site settings, written by `phis addon config`;
  `configuration_status` says whether they satisfy the manifest.
- An Add-on runs on a Site only when it is installed on the instance, enabled deployment-wide, requested
  by the Site, and configured. The capability snapshot derives that from its sources and does not read
  `effective_status`; `effective_status` and `diagnostic_code` are the diagnosis recorded by
  `phis addon reconcile` for operators.
- `storage_quota_bytes` and `storage_quota_objects` are the Core-enforced ceilings of the Add-on's object
  store on this Site (`NULL` is no ceiling), set with `phis addon storage`. The used columns are running
  totals maintained by the writes, not counted on demand.

### `phis.site_ladder_grants`

- `site_id SMALLINT NOT NULL`, `user_id INT NOT NULL`
- `ladder_key VARCHAR(255) NOT NULL` (CHECK: ladder key, `@scope/name` with an optional `:qualifier`)
- `level SMALLINT NOT NULL` (CHECK `IN (1, 3, 7, 15)`)
- `duties SMALLINT NOT NULL DEFAULT 0` (CHECK `BETWEEN 0 AND 31`)
- `granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`, `granted_at TIMESTAMPTZ`
- `PRIMARY KEY (site_id, user_id, ladder_key)`; FK `(user_id, site_id)` to `user_site_memberships` ON DELETE
  CASCADE; index on `(site_id, ladder_key)`

Contract:
- One person's own level and duty bits on one ladder (`PhiLadderGrant`, AUTHORIZATION.md section 5).
- `ladder_key` has no foreign key on purpose: an Add-on's ladder is keyed by its id, a later Core ladder by
  `@phis/server/core:<qualifier>`, and neither is a catalog row. Which ladders count is decided where the
  grant is read; `phis addon purge` deletes an Add-on's grants (personal and Team).

### `phis.site_team_core_roles`, `phis.site_team_ladder_grants`, `phis.site_team_ladder_duties`

- `site_team_core_roles`: `group_id INT PRIMARY KEY`, `site_id`, `role_flags INT` (CHECK `> 0`, `<= 255`,
  `role_flags & 17 = 0`: never Admin or Maintainer; Staff (128) is refused by `PHI_TEAM_GRANTABLE_ROLE_MASK`
  on write and masked away on read, every member being Staff already), `granted_by_user_id`, `granted_at`; FK `(group_id,
  site_id)` to `site_groups` ON DELETE CASCADE.
- `site_team_ladder_grants`: `group_id`, `site_id`, `ladder_key`, `max_level SMALLINT` (CHECK `IN (1, 3, 7)`),
  `granted_by_user_id`, `granted_at`; `PRIMARY KEY (group_id, ladder_key)`; FK to `site_groups` ON DELETE
  CASCADE; index on `(site_id, ladder_key)`.
- `site_team_ladder_duties`: `group_id`, `ladder_key`, `duty SMALLINT` (0..4), `min_team_level SMALLINT`
  (1, 3, 7, 15); `PRIMARY KEY (group_id, ladder_key, duty)`; FK to `site_team_ladder_grants` ON DELETE CASCADE.

Contract:
- What a Team carries (`PhiTeamGrants`). Counted only while the group is of kind Team and not retired, and
  only for memberships that are valid and were written by the group's own provider. A member holds the
  Core roles, `LEAST(max_level, team_level)` on the ladder, and each duty whose `min_team_level` their Team
  level reaches (`phiLadderStandingRowsSql`). A change moves every member's `authorization_revision`.

### `phis.site_group_invitations`

- `id SERIAL PRIMARY KEY`, `site_id`, `group_id` (FK `(group_id, site_id)` to `site_groups` ON DELETE CASCADE)
- `token_hash CHAR(64) NOT NULL UNIQUE` (SHA-256 hex of the token, which only the mail carries)
- `email_normalized VARCHAR(254) NOT NULL`, `level SMALLINT NOT NULL` (CHECK `IN (1, 3, 7)`)
- `invited_by_user_id`, `accepted_user_id`, `decided_by_user_id` (each `REFERENCES user_accounts ON DELETE SET NULL`)
- `state SMALLINT NOT NULL DEFAULT 1` (CHECK `BETWEEN 1 AND 6`), `requested_at`, `decided_at`,
  `expires_at TIMESTAMPTZ NOT NULL`, `created_at`, `updated_at`
- indexes on `(site_id, state, requested_at)` and `(site_id, group_id, created_at)`

Contract:
- An invitation into a group by address (`PhiGroupInvitationInput`). `state`: 1 sent, 2 joined, 3 requested
  (Team only: an existing account that is not Staff accepted; the Site's Maintainer or Admin decides,
  `PhiTeamJoinRequest`), 4 approved, 5 declined, 6 revoked. Expiry is `expires_at`, not a state. The inviter
  is always answered "sent": accounts are the installation's.
- Finished rows are deleted 30 days after they ended (`group-invitations.prune`): states 2, 4, 5 and 6 by
  `updated_at`, state 1 by `expires_at`. State 3 waits for its decision.

### `phis.server_addon_migrations`

- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT`
- `migration_version SMALLINT NOT NULL` (CHECK `> 0`)
- `migration_id VARCHAR(255) NOT NULL`
- `checksum CHAR(64) NOT NULL`
- `release_build_id VARCHAR(255) NOT NULL`
- `applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (addon_id, migration_version)`

Contract:
- One row per applied Add-on schema version (`migration_id` is `schema-v<version>`), written by
  `phis addon migrate`. Reapplying the same version with the same checksum is a no-op; the same version
  with a different checksum, or a different version, is refused, and the remedy is a purge.

### `phis.addon_hook_deliveries`

- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `delivery_id VARCHAR(255) NOT NULL` (CHECK `<> ''`)
- `received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (addon_id, delivery_id)`
- index on `received_at`

Contract:
- One row per signed hook delivery Core has accepted, written by the dispatcher **after** the signature
  verified and **before** the handler runs. A sender retrying a delivery it is unsure about carries the
  first attempt's id; recognising it here is what keeps one webhook from becoming two messages in a
  thread, and it is done once for every Add-on rather than in each handler.
- The insert is the claim. Two instances handed the same retry both reach the statement and exactly one
  inserts, which is the primary key's answer and not a read followed by a write.
- Only hooks **without** `deliveryRetry`. A 2xx handler response keeps the row. Dispatch failures before
  the handler, handler exceptions, invalid responses and non-2xx handler responses release only that
  reservation, matched on its original `received_at` without losing timestamp precision. The same signed
  delivery can then retry. A timed-out handler retains its reservation until it actually settles; a late
  success remains deduplicated and a late failure releases it. Crashes, unsettled handlers and database
  release failures remain claimed.
- The insert skips a delivery id that `addon_hook_delivery_attempts` already holds for the Add-on: one key
  for both kinds of claim.
- Forgotten 30 days after `received_at` by `hook-deliveries.prune`.

### `phis.addon_hook_delivery_attempts`

- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `delivery_id VARCHAR(255) NOT NULL` (CHECK `<> ''`)
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `hook_id VARCHAR(255) NOT NULL` (the hook descriptor's `id`)
- `body_sha256 BYTEA NOT NULL` (CHECK 32 bytes: SHA-256 of the raw body)
- `state SMALLINT NOT NULL`: 1 Running, 2 Failed, 3 Completed (`PhisAddonHookAttemptState`)
- `token UUID`, `lease_until TIMESTAMPTZ`: set exactly while Running
- `attempts INTEGER NOT NULL DEFAULT 1` (CHECK `>= 1`)
- `received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` (the first claim)
- `completed_at TIMESTAMPTZ`: set exactly when Completed
- `PRIMARY KEY (addon_id, delivery_id)`; indexes on `received_at` and `site_id`
- CHECK `addon_hook_delivery_attempts_state_check` ties `token`/`lease_until`/`completed_at` to `state`

Contract:
- The claims of verified hooks with `deliveryRetry: "onFailure"` (phis-contracts 0.15), written by
  `claimPhisAddonHookDeliveryAttempt` after the signature verified. The first claim binds the id to Site,
  hook and body digest; a later delivery with another binding is refused (`mismatch`, HTTP 422).
- A claim is taken over only from Failed, or from Running whose `lease_until` passed, in one transaction
  under the row lock, with a new token and `attempts + 1`. Concurrent claimers: one inserts, the others
  see Running (HTTP 409 with `Retry-After`).
- Settling is `UPDATE ... WHERE token = <the attempt's> AND state = 1`, once the handler has really ended:
  2xx and permanent 4xx complete (3), throws, invalid answers and 408/429/5xx release (2). A timeout
  settles nothing: the attempt stays Running, and `renewPhisAddonHookDeliveryAttempt` moves `lease_until`
  to at least a minute ahead (same token and state, never shorter) every half minute until the handler
  settles. The lease only frees an attempt whose process died; one taken over settles nothing.
- A delivery id claimed in `addon_hook_deliveries` (before the opt-in) is a duplicate here; no claim
  without an outcome is replayed.
- Forgotten 30 days after `received_at` by `hook-deliveries.prune`, except a row whose lease still holds.

## Payment execution

The creation script declares all Payment/outbox columns and constraints directly. As with other v1
Core structural changes, reapplying `001_create_phis.pgsql` does not upgrade existing table columns:
it creates the Payment tables where they are missing, but a `phis.addon_event_outbox` created before
Payments keeps its old shape. Such an installation needs an explicit, transactional update of that table
to the shape listed below (notably `subject_kind`, `payment_id` and `addon_event_outbox_subject_check`), which
keeps the existing thread rows. Make that update before admitting Payment consumers. The same holds for
the columns emitted events added later -- `emitter`, `hop`, `dedupe_key`, the widened
`addon_event_outbox_subject_check` and the partial unique index `addon_event_outbox_dedupe_unique`: an
outbox created before them is brought to the shape below by hand (`ADD COLUMN IF NOT EXISTS`, drop and
re-add the check, create the index) before an Add-on that emits is enabled.

Runtime queries live in `src/db/payments.mts`; the same typed functions serve the Core engine and
operator CLI. `PAYMENTS.md` specifies ownership, grants, financial semantics and read-only recovery.
Every money value in a public record is a canonical minor-unit integer string. JSON records below
contain only their corresponding `PhisPayment*` type; Provider credentials, card data and raw webhook
bodies are never stored here. V1 admits redirect checkout; encrypted Provider UI parameters are not
implemented or accepted. Financial records restrict deletion of their Site, consumer and profile;
there is no product purge command. Fixture teardown in database tests is not an administrative API.

### `phis.payment_profiles`

- `(site_id SMALLINT REFERENCES phis.sites ON DELETE RESTRICT, key VARCHAR(64))` primary key;
  the key is lowercase alphanumeric with `.`, `_`, `-`, bounded to 64 characters.
- `provider_addon_id VARCHAR(255) REFERENCES phis.server_addons ON DELETE RESTRICT`.
- `draft JSONB`: `PhisPaymentProfileDraft`, containing the immutable provider key/mode, credential
  references, consumer grants/action policies and `observers` (phis-contracts 0.10, required, `[]` where
  nobody observes); no secret values.
- `merchant_identity VARCHAR(255) NULL`, `revision INT NOT NULL DEFAULT 1 CHECK (> 0)`.
- `enabled BOOLEAN NOT NULL DEFAULT FALSE`, `retired BOOLEAN NOT NULL DEFAULT FALSE`.
- `probed_at TIMESTAMPTZ NULL`: the last time Core asked the Provider about the profile, in any currency
  (a probe, or a refresh claiming its turn).
- `features JSONB NULL`: what the Provider declared when Core last asked, keyed by the uppercase currency
  code, each a `PhisPaymentProfileFeatures` (`{ currency, probedAt, policies: PhisPaymentPolicyRecording[] }`,
  one recording per pricing policy the methods declare). A probe in one currency replaces that currency's
  entry and keeps the others. `profileFeatures` and `chooseCollection` read it without a Provider call
  ([PAYMENTS.md](./PAYMENTS.md#14-profile-features-and-the-collection-mode)). It replaced `methods` (the
  probe per currency) in phis-contracts 0.9: an existing database adds `features`, drops `methods` by hand
  (`30-payments-0.9.sql`) and probes every profile again in its currencies.
- Enabling requires a pinned identity, successful probe and non-retired profile. CLI enabling also
  verifies the registered/enabled Provider and matching artifacts/capabilities on ready instances.
- Profile writes increment the revision, clear the probe and its recording and disable new creation. They cannot
  replace the provider/mode or reuse a retired key. A new identity discovered after credential rotation
  is refused; existing payment bindings are never migrated. Retirement preserves existing reads and
  remote reconciliation while the Provider remains enabled.

### `phis.payments`

- `id UUID PRIMARY KEY`, `site_id SMALLINT REFERENCES phis.sites ON DELETE RESTRICT`.
- `consumer_addon_id VARCHAR(255) REFERENCES phis.server_addons ON DELETE RESTRICT`.
- `profile_key VARCHAR(64)`, composite FK `(site_id, profile_key)` to `payment_profiles`, `ON DELETE RESTRICT`.
- `provider_key VARCHAR(255)`, `merchant_identity VARCHAR(255)`, `profile_revision INT CHECK (> 0)`:
  immutable payment execution binding; current credentials may rotate within that binding.
- `currency_exponent SMALLINT CHECK (BETWEEN 0 AND 4)`, `method_features JSONB NOT NULL`:
  validated ISO exponent and the selected method's agreed features.
- `binding JSONB NULL`: `PhisPaymentProviderBinding`, server-only remote references/correlation.
- `record JSONB NOT NULL`: `PhisPayment`; identity matches `id`, `record->>'consumerAddonId'` matches
  `consumer_addon_id` (`payments_record_consumer_check`), the base minor amount is positive and
  bounded, `pricing` is an object, captured amount cannot exceed the validated total when `totals` is
  present and the base amount otherwise, and successful refunds cannot exceed captured funds.
  `record.capturedAt` (phis-contracts 0.11) is when Core first observed the capture, set once, a string or
  null (`payments_captured_at_check`).
- phis-contracts 0.10 (2026-12-06) added to the stored JSON: `record.consumerAddonId`, `record.taxTransactionId`
  (`null` until Core records the stated tax at capture), `record.totals.instrumentCountry`, `product` and `payee` on every line item (also
  in `payment_operations`, `payment_subscriptions` and `payment_subscription_changes`), `statedTaxes` on create
  and charge commands, `reach` in `method_features` (here and in `payment_stored_methods`) and in every
  recorded policy of `payment_profiles.features`, and `taxTransactionId` on refunds. An existing database
  completes them by hand, as the serving role, and probes its profiles again once the Provider reports
  `reach`; no reader completes an older object.
- Index `payments_profile_listing_idx` on `(site_id, profile_key, created_at DESC, id DESC)`: `listPayments`.
- Unique index `payments_stated_calculation_idx` on `(site_id, record->'pricing'->'taxes'->>'calculationId')`
  where the pricing is `stated` and the payment has not ended (or needs reconciliation): one calculation is
  stated by one payment that may still be captured, and Core records it at that capture (TAXES.md section 8).
  `insertPhisPayment` refuses a second one first (`active_attempt_exists`) under an advisory lock per
  calculation. Added 2026-12-06 (taxes:v1, stage B; `50-taxes-payments.sql` for an existing database).
- Every customer object stored with a payment (`PhisPaymentCustomerDetails`: `record.pricing.customer`,
  `record.totals.customer`, and the same policy in `payment_operations`, `payment_subscriptions` and
  `payment_subscription_changes`) spells all nine keys. `name`, `line1`, `line2` and `city` were added on
  2026-12-01 (phis-contracts, payments:v1) and are `null` where the stating side does not know them; no
  reader completes an older object. An existing database completes them by hand, as the serving role, with
  one guarded transaction that adds each missing key as `null` in every JSONB column of schema `phis` that
  holds a customer object (`addressSource` and `country`), checks that the count rewritten is the count
  found, and finds nothing on a second run (prepared as `/var/tmp/payments-customer-fields-prod.sql`; the
  development database `phi_server_dev` received it so and held no payment then).
- `generation SMALLINT NOT NULL DEFAULT 0`, `lease_token UUID NULL`, `lease_until TIMESTAMPTZ NULL`:
  a bounded execution/observation claim. Token/time are either both present or both absent.
- `dispute VARCHAR(4) NULL` (0.18; `payments_dispute_check`: `open`, `won`, `lost`): the payment's disputes in
  one word as last observed; `NULL`: none ever reported. The record's `Disputed`/`DisputeLost` flags follow it
  (PAYMENTS.md section 5).
- `notified_generation SMALLINT NULL`: a verified Provider notification arrived while another call held the
  lease; the value is the generation it met. A notification is only a knock, so Core remembers it here and
  answers the Provider that it was taken. The holder looks at it under the row lock when it applies its
  result and observes once more (a bounded number of times) when it was told during its own claim; the
  reconciliation that claimed after the knock and observed the Provider clears it. While set, and the
  payment has a binding, the bounded maintenance reconciliation selects the payment.
- `document_subject VARCHAR(255) NULL`, `document_label VARCHAR(200) NULL`: whose documents the payment's are
  (the buyer's entitlement subject from `create`'s or `createSubscription`'s `documentSubject`) and their list
  line (`documentLabel`); NULL for a guest's and for the payment's description. Core's own, never in `record`.
- `created_at`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
- Unique `(site_id, consumer_addon_id, id)` supports scoped operation FKs. A partial unique index on
  `(site_id, profile_key, binding->>'reference')` prevents sharing one established remote binding.
- The unique active-reference index covers `(site_id, consumer_addon_id, record->>'reference')`
  while the payment is nonterminal or reconciliation is required (`(record->>'flags')::int & 1`,
  `PhisPaymentFlag.ReconciliationRequired`). Captured/refunded payments retain
  the reference; a confirmed failed/expired/canceled attempt permits a new explicit attempt.
- Reservations and claim changes lock this row. No transaction spans a PSP call. Applying a result
  checks generation/token under the same lock; a superseded response cannot overwrite newer facts.
  Public facts/operation/refund changes increment the record's version and enqueue one owner event.
  Updating `lastObservedAt` alone emits no event. Confirmed capture/refund facts cannot regress.

### `phis.payment_stored_methods`

A payment method a Provider holds for a payer. Core keeps the Provider's opaque binding and the record a
consumer reads; payment details never reach the database.

- `id UUID PRIMARY KEY`; `site_id`, `consumer_addon_id`, `profile_key` as on `payments`, with the profile
  FK `ON DELETE RESTRICT`.
- `payer_reference VARCHAR(255)`: the consumer's own, opaque to Core; checked equal to the record's.
- `method_features JSONB`: the method's `PhisPaymentFeatures` as they stood when it was stored. A later
  charge is judged by `stored.pricing` from here and needs no live probe.
- `binding JSONB NULL`: the Provider's reference a charge is sent with; never returned to a consumer.
- `setup_key VARCHAR(255) NULL`, unique per Site and consumer, and `setup_checkout JSONB NULL`: for a
  method stored without a payment (`setupMethod`). The key makes a repeated request find the same
  record, and the hosted page it was answered with is kept so it can be answered the same way again.
  While such a record is `pending` its binding is the Provider's set-up page; the method's own binding
  takes its place once the method exists.
- `record JSONB`: `PhisPaymentStoredMethod`; checked status `pending`, `active`, `invalid`, `revoked` or
  `expired`, and `active` only with a binding. The last three are final: a later report that the method
  is active does not bring it back.
- Index `(site_id, profile_key, binding->>'reference')` where bound, deliberately not unique: the same
  means stored twice may carry the same reference, and both records then follow a notification.
  Index `(site_id, consumer_addon_id, profile_key, payer_reference, created_at DESC)` for the payer's list.
- A payment names its method in `record.storedMethodId`: the method it created (`initiator` `customer`)
  or was charged to (`merchant`, `schedule`). Payments written before stored methods read as
  `customer` and `null`.

The creation script creates this table where it is missing. An existing installation additionally needs
the wider action list of `payment_operations`, by hand, before a stored method is charged:

```sql
BEGIN;
ALTER TABLE phis.payment_operations DROP CONSTRAINT IF EXISTS payment_operations_action_check;
ALTER TABLE phis.payment_operations ADD CONSTRAINT payment_operations_action_check
  CHECK (action IN ('create','complete','capture','cancel','refund','charge'));
COMMIT;
```

### `phis.payment_subscriptions`

An agreement whose schedule Core keeps. Every period is settled by an ordinary payment -- under
`automatic` against the payer's stored method, under `payment-request` on a checkout the customer is asked
to -- or, under `invoice`, by its paid invoice of `billing:v1`; the schedule, the retries, the requests and the
end belong to Core.

- `id UUID PRIMARY KEY`; `site_id`, `consumer_addon_id`, `profile_key` as on `payments`.
- `idempotency_key VARCHAR(255)`, unique per Site and consumer, and `request JSONB`: the canonical
  arguments it was created from. The same key with other arguments conflicts.
- `record JSONB`: `PhisPaymentSubscription`; checked status `pending`, `active`, `past_due` or `canceled`
  (`payment_subscriptions_record_check`; `unpaid` is gone), `collection.mode` `automatic`,
  `payment-request` or `invoice` (`payment_subscriptions_collection_check`; `provider-managed` is refused until
  built), `collection.dueDays` 0 to 90 under `invoice` (`payment_subscriptions_due_days_check`) and `graceDays`
  0 to 30 (`payment_subscriptions_grace_check`). Yes/no states are `flags`
  (`CustomerActionRequired` 1, `CancelAtPeriodEnd` 2). A consumer's reference is unique among its
  subscriptions that are not `canceled`.
- `anchor_at TIMESTAMPTZ NULL`, `term_first_index INT NOT NULL DEFAULT 0`: the start of the current term
  and the index of its first period (the record's `term`), set when the first payment is captured (under
  `invoice` when the subscription is created) and by an applied change. Every later boundary is computed from them and the period index, never from the
  previous boundary or from the day a charge succeeded, so a late charge and a short month do not move the
  schedule.
- `next_charge_at TIMESTAMPTZ NULL`: mirrors `record.nextChargeAt` for the scheduler's partial index. It
  is when Core next acts by itself: a renewal, a retry or the grace's end under `automatic`; a request, a
  reminder, the due moment or the grace's end under `payment-request`; the day the next period is opened, the
  linked invoice's due date or the grace's end under `invoice`.
- An existing database widens the collection check and adds the dueDays check by hand, as the serving role
  (`/var/tmp/core-0.11-db/10_payment_subscriptions_invoice.sql`; the development database received it on 2026-12-06).
- `lease_token`, `lease_until`: the scheduler's claim, so that two runs do not work on one subscription.
  A payment's outcome arriving during a run writes the record and leaves the lease alone.

### `phis.payment_subscription_periods`

- Primary key `(subscription_id, period_index)`, which is what makes a period exist once however often
  the schedule tries. `record JSONB` is `PhisPaymentSubscriptionPeriod`: `open`, `paid`, `failed`, `void`.
- `attempts SMALLINT`: how many charges the schedule made for the period. The dunning policy counts
  these; a payment the customer makes on a checkout to settle the period is listed and not counted, and a
  charge refused for a reason that is not the payer's is taken off again.
- `unavailable_days SMALLINT`, `unavailable_on DATE NULL`, `unavailable_attempts INTEGER` (all from 0.18):
  under `automatic`, the charges that could not be made at all -- on how many different days (UTC) since the
  last real attempt, the last of them, and how many in all for the period. Above 0 in all, `graceEndsAt` was
  moved on once. The idempotency key of a scheduled charge ends in `attempts + unavailable_attempts + 1`.
  The stored document also keeps `attemptedAt`, when the latest scheduled charge was made (not part of the
  record a consumer reads).
- `moments SMALLINT NOT NULL DEFAULT 0` (0 to 15): under `payment-request`, the moments of the requested
  period already said, each once (1 `requested`, 2 `reminder`, 4 `due`, 8 `grace-ending`); under `invoice` 1
  and 4 mark the period opened and its invoice overdue, and nothing is said for them.
- `settlement_key VARCHAR(255) NULL`: under `invoice`, the consumer's idempotency key of the
  `settlePeriodByDocument` that settled the period; unique per subscription where set
  (`payment_subscription_periods_settlement_key_idx`).
- The record carries `requestedAt` (under `payment-request`), `graceEndsAt` (its start plus the
  subscription's grace: when it fails unpaid; under `invoice` its linked invoice's due date plus the grace),
  `documentId` (under `invoice` the invoice that asks for the period -- the newest `available` one naming it
  that is not fully credited, re-linked by `syncPhisPaymentSubscriptionPeriodDocument` in the transaction of
  billing that changes such an invoice -- and once settled the one that paid it; `null` otherwise; checked a
  string or null, `payment_subscription_periods_document_check`), `changeId` (the change that opened it, the
  first of its term), `endedEarlyAt` (where a change cut it short; `endsAt` stays as planned) and `paidAt`
  (when it became paid: the paying payment's `capturedAt`, the settlement of its invoice, or the moment a
  change's term began; set exactly on a paid period, `payment_subscription_periods_paid_at_check`).
- An existing database adds `paidAt`/`capturedAt` and their checks with a sweep, and renames the settlement
  method `card` to `payment` (`/var/tmp/core-0.11-db/92-settlement-payment-paid-at-captured-at.sql`).
- An existing database adds `settlement_key`, its index and the document check, and sweeps `documentId: null`
  into every period record and `dueDays: null` into every change record (and a pending change mirrored on its
  subscription) by hand, as the serving role (`/var/tmp/core-0.11-db/10_payment_subscriptions_invoice.sql`).
- The first period has no row until its payment is captured -- under `invoice` it is opened `open` with the
  subscription. A later one is created when the paid
  period is over, and its payment is referenced `<subscription reference>#<index>`; the rule that one
  reference has one active payment is what keeps a second charge from being made beside an unresolved
  one.

A payment of a subscription carries `record.subscriptionId` and `record.periodIndex`, and the period is
settled in the payment's own transaction. `phis.addon_event_outbox` gains `subscription_id` and the
subject kind `subscription` for `payment.changed`. An existing installation needs, by hand, the two
tables above (as the creation script declares them) and:

```sql
BEGIN;
ALTER TABLE phis.addon_event_outbox ADD COLUMN IF NOT EXISTS subscription_id UUID NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT;
ALTER TABLE phis.addon_event_outbox DROP CONSTRAINT addon_event_outbox_subject_check;
ALTER TABLE phis.addon_event_outbox ADD CONSTRAINT addon_event_outbox_subject_check CHECK (
    (subject_kind = 'thread' AND thread_id IS NOT NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event <> 'payment.changed' AND event NOT LIKE '@%') OR
    (subject_kind = 'payment' AND thread_id IS NULL AND payment_id IS NOT NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'subscription' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NOT NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'emitted' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NOT NULL AND event LIKE '@%/%:%')
  );;
COMMIT;
```

### `phis.payment_subscription_changes`

A change of a subscription's terms ([PAYMENTS.md](./PAYMENTS.md#133-changes-of-terms)).

- `id UUID PRIMARY KEY`; `site_id`, `consumer_addon_id`; `subscription_id` `ON DELETE RESTRICT`.
- `reference VARCHAR(40)`, unique per subscription; `idempotency_key VARCHAR(255)`, unique per Site and
  consumer, with `request JSONB` (the canonical arguments; the same key with others conflicts).
- `payment_id UUID NULL UNIQUE`: the payment of `due`, linked in that payment's reservation transaction.
- `record JSONB`: `PhisPaymentSubscriptionChange` (with `dueDays`, the invoice term from the change on under
  `invoice`, `null` otherwise); checked status `scheduled`, `awaiting_payment`, `applied`,
  `void` and timing `now` or `period-end`. A partial unique index on `subscription_id` where the status is
  `scheduled` or `awaiting_payment`: at most one pending change. The subscription's record mirrors it as
  `pendingChange` while it is pending.

### `phis.payment_record_tasks`

What Core still does after a capture or a succeeded refund (PAYMENTS.md, sections 12, 15 and 16).

- `id BIGSERIAL`; `site_id`; `payment_id` and `refund_id NULL` (NULL: the capture), both `ON DELETE CASCADE`;
  `kind` `documents`, `settlements` or `tax` (`payment_record_tasks_kind_check`; `tax`: under `stated` the
  sale recorded at the capture or a refund's reversal, through `taxes:v1`); unique `NULLS NOT DISTINCT
  (payment_id, refund_id, kind)`, so the same fact observed twice owes nothing more. A fact's tasks are written
  `tax` first, and a run works them in that order.
- `state` `pending`, `done` or `failed`; `attempts` (counted only where the Provider answered; a `tax` task
  never counts one, and fails at once on the engine's refusal), `next_attempt_at` (after 5 and 15 minutes, 1
  and 6 hours, then daily), `last_error`, the job's lease (`lease_token`/`lease_until`, both or neither),
  `fact_at` (when Core observed the capture or refund: the instant a tax is posted at; a retry never moves it),
  `created_at` (from which the 14 days are counted; a retry resets it).
- Partial index on `next_attempt_at` where `pending`: what the Core job `payments.records.collect` claims.
  Index `payment_record_tasks_site_kind_idx` on `(site_id, kind, fact_at DESC)`: `phis tax recordings`.
- `tax` and `fact_at` added 2026-12-06 (taxes:v1, stage B): an existing database widens the check, adds the
  column (existing rows take their `created_at`) and the index by hand with `50-taxes-payments.sql`.

### `phis.payment_settlements`

What one balance movement of a payment did to the merchant's balance at the Provider (`listSettlements`):
the capture, a refund (also a refund that failed and came back), a dispute.

- `kind VARCHAR(20) NOT NULL` (0.18): `capture`, `refund`, `refund-returned`, `dispute`, `dispute-returned`
  or `adjustment` (`payment_settlements_kind_check`); `refund_id` is set exactly for `refund` and
  `refund-returned` (`payment_settlements_refund_kind_check`).
- `id UUID PRIMARY KEY`; `site_id`, `profile_key` (FK to the profile); `payment_id`, `refund_id NULL`
  (`ON DELETE RESTRICT`; NULL for every other kind); `provider_reference`, unique per Site and
  profile. No `direction` (phis-contracts faa7330, owner 2026-11-27): the sign says it.
- `gross_currency`, `gross_minor BIGINT >= 0` (the payment's or refund's magnitude in its own currency);
  `settled_currency` with `settled_minor`, `fee_minor`, `withheld_tax_minor NULL` and `net_minor`, signed
  `BIGINT` from the merchant's side (in positive, out negative; a fee charged positive, given back negative;
  tax withheld positive, given back negative), checked `payment_settlements_balanced_check`:
  `net_minor = settled_minor − fee_minor − COALESCE(withheld_tax_minor, 0)`; `exchange_rate NUMERIC(20,10) NULL`
  (the Provider's string, never used in arithmetic); `available_at NULL`, `booked_at`, `recorded_at`.
- Never rewritten: a record seen again is not written, a correction is a further record. The table is new
  in 0.9; `30-payments-0.9.sql` creates it in this shape (the development database's was recreated so while
  it held no row).

### `phis.payment_operations`

- `id UUID PRIMARY KEY`, `payment_id UUID REFERENCES phis.payments ON DELETE RESTRICT`.
- `site_id SMALLINT`, `consumer_addon_id VARCHAR(255)`; composite ownership FK to `payments`, `ON DELETE RESTRICT`.
- `action VARCHAR(16) CHECK IN (create, complete, capture, cancel, refund, charge)`, `idempotency_key VARCHAR(255)`.
  `charge` is a stored method charged without the customer; like `create` it brings the payment into being.
- `request JSONB`: canonical consumer arguments; `command JSONB`: exact Provider command, including
  stable provider idempotency key and canonical callback URLs, excluding the transient AbortSignal.
  A `create`'s `customerEmail` is kept in both, and only where the consumer stated one: a retry sends the
  Provider what the first attempt did, and a different address under the same key conflicts. It is kept
  nowhere else and never answered.
- `record JSONB`: `PhisPaymentOperation`; checked state `reserved`, `pending`, `succeeded`, `failed`,
  or `indeterminate`. `first_possible_submission_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` precedes HTTP.
- Unique `(site_id, consumer_addon_id, action, idempotency_key)`; a changed canonical request conflicts.
  Unresolved operations have a partial index on `payment_id`.
- A live claim returns the existing reservation; an expired/resumed claim uses Provider `recover`,
  never a new financial execution. Unknown outcomes retain amount reservations and block conflicting
  commands. Time passing never proves an operation failed.

### `phis.payment_refunds`

- `id UUID PRIMARY KEY`, `payment_id UUID REFERENCES phis.payments ON DELETE RESTRICT`.
- `operation_id UUID NULL UNIQUE REFERENCES phis.payment_operations ON DELETE RESTRICT`.
- `remote_reference VARCHAR(255) NULL`, `binding JSONB NULL`, `record JSONB NOT NULL` (`PhisPaymentRefund`
  without `idempotencyKey`, which is read from the refund's operation).
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` (0.18): when Core first recorded the refund; `listRefunds`
  orders by it.
- `recorded_paid_at TIMESTAMPTZ NULL`, `recorded_note VARCHAR(500) NULL`,
  `recorded_by_subject_id INT NULL REFERENCES phis.entitlement_subjects ON DELETE SET NULL` (0.18): a refund the
  merchant paid outside the Provider and recorded (`recordRefund`), NULL for every other; written once. The check
  `payment_refunds_recorded_check` holds the day and the note together, a person only beside them, and such a
  row to an operation, no `remote_reference` and the status `succeeded`.
- Unique `(payment_id, remote_reference)` preserves one identity for each remote refund.
- Amount is positive and bounded; status is `pending`, `succeeded`, `failed` or `canceled`. `succeeded`
  may become `failed`; the record's `succeededAt` keeps that it had succeeded, `replacesId` names the failed
  refund this one makes good.
- A local reservation has its operation id and no remote binding until confirmed. An observed external
  refund has no local operation and receives a stable Core identity. Pending/indeterminate local
  refunds reserve their amount; only confirmed success increments `refundedMinor`. Failure/cancellation
  releases a reservation. Observation must include every previously bound refund, not a partial list.

### `phis.payment_notification_receipts`

- Primary key `(site_id SMALLINT, profile_key VARCHAR(64), delivery_id VARCHAR(255))`.
- `payment_id UUID REFERENCES phis.payments ON DELETE RESTRICT`; composite profile FK `ON DELETE RESTRICT`.
- `processed BOOLEAN NOT NULL DEFAULT FALSE`, `claim_token UUID NOT NULL`, `claim_until TIMESTAMPTZ NOT NULL`.
- `processed_at TIMESTAMPTZ NULL`.
- Retention: the Core job `queues.prune` (daily; by hand `phis maintain`, `queue-retention`) deletes rows with `processed AND processed_at IS NOT NULL AND processed_at < NOW() - 90 days`, in batches of 1000 (at most 50 per run). Unprocessed and claimed rows stay however old. A Provider's repeat of a delivery id is recognised as a duplicate for 90 days after it was processed, far past any Provider's retry window. No extra index: the table holds one row per Provider notification.
- Only authenticated Provider delivery ids enter this inbox. A live competing claim is unavailable,
  never a completed duplicate; an expired claim can be reacquired. Final commit requires the receipt
  token and atomically writes payment/refunds/operations, owner outbox and processed receipt. Failure
  leaves the receipt retryable. Raw payloads/signatures are not retained. Lookup-only providers use
  authenticated current-state reconciliation without inventing a signed delivery id.

### `phis.addon_event_outbox`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `event VARCHAR(120) NOT NULL` (CHECK `<> ''`)
- `thread_id INT NULL REFERENCES phis.threads(id) ON DELETE CASCADE`
- `subject_kind VARCHAR(16) NOT NULL DEFAULT 'thread'` (`thread`, `payment`, `subscription`, `emitted`, `entitlement`, `product`, `asset`, `user`, `secret-instance` or `billing-document`; the last for `billing-document.changed`, payload `{ documentId, reference, version }`; `secret-instance` for `secret-instance.changed`, payload `{ id, secretKind, action, version }`)
- A `payment.changed` row of the subject `subscription` carries `changeId` and `moment` in its payload (phis-contracts 0.9).
- `payment_id UUID NULL REFERENCES phis.payments(id) ON DELETE RESTRICT`
- `payload JSONB NOT NULL DEFAULT '{}'::jsonb`
- `emitter VARCHAR(255) NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `hop SMALLINT NOT NULL DEFAULT 0` (CHECK `>= 0`)
- `dedupe_key VARCHAR(200) NULL`
- `attempts SMALLINT NOT NULL DEFAULT 0`
- `last_error TEXT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `delivered_at TIMESTAMPTZ NULL`
- partial index `(addon_id, site_id, id) WHERE delivered_at IS NULL`
- partial index `addon_event_outbox_delivered_idx` on `(delivered_at) WHERE delivered_at IS NOT NULL`, for the retention delete
- Retention: the Core job `queues.prune` (daily; by hand `phis maintain`, `queue-retention`) deletes rows with `delivered_at IS NOT NULL AND delivered_at < NOW() - 30 days`, in batches of 1000 (at most 50 per run). Undelivered rows stay however old, failing ones included. An emitter's `dedupe_key` is therefore only recognised for 30 days after delivery.
- partial unique index `addon_event_outbox_dedupe_unique` on `(site_id, addon_id, event, dedupe_key)
  WHERE dedupe_key IS NOT NULL`
- `addon_event_outbox_subject_check`: a thread subject has exactly `thread_id`, a bare thread event and
  no emitter and is none of `payment.changed`, `entitlement.changed`, `product.changed`, `asset.changed`, `user.registered`, `user.changed` and `user.removed`; a payment subject has exactly `payment_id`, `payment.changed` and no emitter; an emitted
  subject has an `emitter`, an event of the shape `@scope/name:event`, and neither thread nor payment;
  an entitlement subject has no thread, payment, subscription or emitter, the event `entitlement.changed`, and
  `payload = { subject, product }` (a redelivery adds `redelivery`, below); a product subject has the same absences, the event `product.changed`, and
  `payload = { productId }`; an asset subject has the same absences, the event `asset.changed`, and
  `payload = { table, ownerId, slot }`; a user subject has the same absences, the event `user.registered`
  with `payload = { subject }`, `user.changed` with `payload = { subject, fields }`, or `user.removed` with
  `payload = { subject, scope }` and `dedupe_key = 'user.removed:' || subject`; a secret-instance
  subject has the same absences and the event `secret-instance.changed`, which no thread subject carries.

Secret instance events (SERVER_ADDONS.md, `secrets:v1`; `enqueuePhisSecretInstanceEvent`,
`src/db/server-secret-instances.mts`): one row for the owner Add-on and, for `granted` and `revoked`, one for the
grantee, each where it is requested-enabled and `ready` on the Site, requires `secrets:v1` and declares a handler,
with `subject_kind = 'secret-instance'`, in the transaction of the write or the purge. Facts only, never a value.

User events (SERVER_ADDONS.md, `users:v1`; `enqueuePhisUserEvent`, `src/db/user-events.mts`): one row per Add-on of
the Site that is requested-enabled, `ready`, requires `users:v1` and declares a handler for the event, with
`subject_kind = 'user'`, in the transaction of the change. `user.registered` is written when a membership row is
inserted (registration, a sign-in on a new Site, an admin adding the person, `phis site admin`) for that Site;
`user.changed` for a change of the names, the telephone numbers or the primary e-mail address on every Site the
person is a member of, and for a replaced or removed current address on its Site, with `fields` the groups that
changed and never a value. The person is named by their subject on that Site, issued in the same transaction
where they had none (`entitlement_subjects`).

Entitlement events (SERVER_ADDONS.md, `entitlements:v1`): Core writes one row per Add-on of the Site that is
requested-enabled, `ready` and declares an `entitlement.changed` handler, with `subject_kind = 'entitlement'`
and `payload = { subject, product }`, in the transaction of the change or of the `entitlements.expire`
job -- for the product whose entry changed and, in the same statement, for every part it reaches through
`products.parts` (a recursive CTE, nested bundles included, whatever their state), each product once per
subject and Add-on, the changed product first. The same ordered drain delivers it. A redelivery
(`entitlements:v1` `redeliver`) writes the same rows for one Add-on only, one per subject holding the product
now (the walk of `readEntitlementStates`, valid entries only), with `payload = { subject, product,
redelivery }` where `redelivery` is the id of the call that wrote it; a call that finds an undelivered row
with `redelivery` for the same Add-on, Site and product writes nothing, under an advisory lock per Add-on,
Site and product. The handler is handed `{ subject, product }` as for any other row.

Asset events (SERVER_ADDONS.md, `assets:v1`): one row for the Add-on that owns the slot -- and for nobody else --
when it is requested-enabled, `ready` and declares an `asset.changed` handler, with `subject_kind = 'asset'` and
`payload = { table, ownerId, slot }`, in the transaction that links or unlinks the file.

Product events (SERVER_ADDONS.md, `products:v1`): the same listeners, with `subject_kind = 'product'` and
`payload = { productId }`, in the transaction of the change -- a registration, a change, a release, a move,
a supplier lost or regained, an attribute written.

Emitted events (SERVER_ADDONS.md, Events): an Add-on emits through the `events:v1` capability, and Core
writes one row per listener -- every Add-on of the Site that is requested-enabled, `ready`, and
declares an `eventHandlers` entry for the id -- with `subject_kind = 'emitted'`, the emitter, the hop
the chain has reached, the emitter's `dedupe_key` where it gave one, and `payload = { facts }`. The
partial unique index is what makes a repeated emit with the same key write nothing new. Delivery is the
same ordered drain as for Core's events; the handler's context carries `subject.kind = 'emitted'` with
emitter, `occurredAt = created_at`, `hop`, `dedupeKey` and `facts`, and emits from inside that handler
carry `hop + 1`, refused at `PHIS_ADDON_EVENT_MAX_HOPS`.

Payment recipients are the stored consuming Add-on, including while it is inactive; there is no
thread link or broadcast. Payload contains payment/reference/version and nullable operation/refund
ids. Delivery checks the owning Add-on's current declaration and activation. The consumer's handler
runs with its declared event identity; merchant actions additionally require its profile policy.
The payment version/state/refunds and this event are committed atomically, independently of consumer
fulfilment. The existing ordered request/operator-driven drain delivers both subject kinds.

Thread contract:
- What Core owes an Add-on about a thread, written in the transaction that caused it
  (`src/db/addon-events.ts`) and dispatched after the commit (`src/lib/addons/event-delivery.ts`).
  Telling an integration from inside the request would tie a person's reply to a third party being
  reachable; telling it before the commit would announce something that may still roll back.
- **Recipients are the synced links and nothing else.** The insert selects the Add-ons holding a
  `resource_links` row with `Synced` on that thread, its ticket, or its ticket task -- the same
  predicate that decides whether an actorless Add-on may read the thread, asked in the other direction.
  Delivering to every Add-on that merely declares the event would be the Site-wide listing `threads:v1`
  refuses, arriving by push instead of by pull.
- The insert joins `site_server_addons` and requires the Add-on to be requested-enabled and `ready`.
  That also keeps the foreign key satisfiable: a link's `provider_id` is free text with a shape, and a
  violation here would roll back the message that caused it.
- **No echo.** The author is excluded, so a message an integration imported is never handed back to it.
- `thread.link.removed` is the exception and is enqueued by name, before the delete, because a moment
  later the link that would have selected it is gone.
- Ordering is by `id`, not by `created_at`: two events in one transaction share a timestamp, and an
  integration applying them out of order would leave the older state as the current one. Delivery stops
  at the first failure for that Add-on and Site.
- There is no attempt ceiling. A row nobody can deliver is a row an operator should see; what removes it
  is the link or the thread going away, which takes it by cascade. Core's job `addon-events.deliver`
  drains what is owed every five minutes, and an Add-on's job run drains what its Add-on is owed before
  the job it was asked for.

### `phis.job_runs`

- `id BIGSERIAL PRIMARY KEY`
- `owner VARCHAR(255) NOT NULL` (CHECK: an Add-on id; `@phis/server` for Core's own jobs)
- `job_id VARCHAR(120) NOT NULL` (CHECK `<> ''`)
- `site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE` (NULL: a job of the stage)
- `slot_at TIMESTAMPTZ NOT NULL`
- `instance_id VARCHAR(255) NOT NULL`
- `started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `locked_until TIMESTAMPTZ NOT NULL`
- `finished_at TIMESTAMPTZ NULL`
- `flags INT NOT NULL DEFAULT 0`
- `takeovers SMALLINT NOT NULL DEFAULT 0`
- `error TEXT NULL`
- unique index `job_runs_slot_unique` on `(owner, job_id, COALESCE(site_id, 0), slot_at)`
- partial index `(locked_until) WHERE finished_at IS NULL`; partial index `(finished_at) WHERE finished_at IS NOT NULL`
- unique index `job_runs_one_unfinished` on `(owner, job_id, COALESCE(site_id, 0)) WHERE finished_at IS NULL`:
  two claims made at the same instant cannot both start the job

Contract (SERVER_ADDONS.md, Jobs; `src/db/job-runs.mts`, `src/lib/jobs/scheduler.ts`):
- One row per moment a schedule named. A moment is claimed by inserting its row; the unique index on
  the moment admits exactly one instance and tells the others it is taken. No leader is elected: every
  instance computes the same moment from its clock (`src/lib/jobs/slots.ts`) and asks the database.
- `locked_until` is the runner's lease, renewed every 30 seconds while the job runs. A row unfinished
  past its lease belonged to an instance that died mid-run; the next tick of any instance takes it over
  (`flags & 2`) under a fresh lease and runs the job again, which is why a job must be repeatable. An
  instance never takes over a run it is executing itself. `takeovers` counts these; a run taken over
  three times that loses its lease again is closed as failed (`finished_at` and `error` set, the job's
  state updated), so a job that kills its process is not started for ever.
- A moment whose predecessor's run still holds a live lease is inserted finished with `flags & 4`
  (skipped) and an `error` saying so: a slow job never runs beside itself, and the ledger shows the
  moment it missed.
- `flags & 1` is success; `flags & 8` marks a run an operator started with `phis addon job`, which
  claims a moment of its own (`slot_at` = now).
- Retention is Core's job `job-runs.prune`, daily: successful runs of a step shorter than an hour go
  after a day, every finished run after thirty days. `phis.job_states` keeps the last outcome.

### `phis.job_states`

- `id BIGSERIAL PRIMARY KEY`
- `owner VARCHAR(255) NOT NULL`, `job_id VARCHAR(120) NOT NULL`, `site_id SMALLINT NULL REFERENCES
  phis.sites(id) ON DELETE CASCADE` (as in `job_runs`)
- `flags INT NOT NULL DEFAULT 0` (`1` = paused by the operator)
- `last_slot_at TIMESTAMPTZ NULL`, `last_success_at TIMESTAMPTZ NULL`, `last_error TEXT NULL`
- `cursor JSONB NULL`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- unique index `job_states_job_unique` on `(owner, job_id, COALESCE(site_id, 0))`

Contract:
- One row per job and Site (or stage), written when a run finishes and by `phis addon job --pause |
  --resume`. A paused job is passed by on every instance from its next tick on; the claim statement
  reads the bit, so nothing else has to.
- `last_success_at` moves only on a success; `last_error` is the latest run's, null after a success.
- `cursor` is where a job that walks a list in bounded runs goes on next time, written by the job itself
  (`writePhiJobCursor`) and read only by it, in its own shape; null starts at the beginning. `billing.dunning`
  keeps the last invoice it looked at (`{ siteId, dueAt, id }`), so a run cut short by its limit does not
  start over at the first Site, and goes round to the beginning after the last. Existing installations add the
  column by hand.

### `phis.server_secrets`

- `reference VARCHAR(512) PRIMARY KEY`
- `site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `key_version SMALLINT NOT NULL DEFAULT 1` (CHECK `> 0`)
- `ciphertext BYTEA NOT NULL` (CHECK `octet_length > 0`)
- `iv BYTEA NOT NULL` -- the 12-byte AES-256-GCM initialization vector (CHECK `octet_length = 12`)
- `auth_tag BYTEA NOT NULL` -- the 16-byte GCM tag (CHECK `octet_length = 16`)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- partial indexes on `site_id` and on `addon_id`

Contract:
- Every secret the server holds, encrypted, so every instance reads the same store. The decryption key is
  not in the database: it is `secrets.encryptionKey` in each instance's runtime configuration, and
  `key_version` records which key version encrypted the row -- the current one, or one of
  `secrets.previousKeys` until `phis secret reencrypt` has moved the row.
- Every row is sealed with its `reference` as additional authenticated data: a ciphertext copied into another
  row does not decrypt there. Key version 1 is the format before release 0.14, sealed without it; such a row
  is read without AAD while its key is held, and nothing is sealed under version 1 any more. `phis secret
  rotate-key` + `reencrypt` move every row to the bound format; `phis secret check` reports the rows below
  the current version.
- A name starting with `i.` is a field of a secret instance (`i.<uuid32>.<field>`, below): written and deleted
  only with its instance, never through `phis secret set` or `del`.
- `reference` is the secret's readable name, for example `core:smtp-password`,
  `site:acme:core:smtp-password`, or `site:acme:addon:@phis/storage-s3:secret-access-key`
  (`src/lib/secrets/reference.ts`). `site_id` and `addon_id` are derived from the reference on write,
  so deleting a Site or an Add-on removes its secrets.
- Secrets are managed with `phis secret`.

### `phis.server_secret_instances`

- `id UUID PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `kind VARCHAR(48) NOT NULL` (CHECK `^[a-z][a-z0-9.-]{0,47}$`)
- `label VARCHAR(120) NOT NULL` (CHECK `<> ''`)
- `public_fields JSONB NOT NULL DEFAULT '{}'` (CHECK an object)
- `version INTEGER NOT NULL DEFAULT 1` (CHECK `> 0`)
- `flags SMALLINT NOT NULL DEFAULT 0` (CHECK `BETWEEN 0 AND 1`): `1` Withdrawn; CHECK `server_secret_instances_withdrawn_check`: Withdrawn exactly when `withdrawn_at` is set
- `bound_label VARCHAR(160) NULL`, `bound_at TIMESTAMPTZ NULL`
- `created_by INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `rotated_at`, `withdrawn_at`, `last_read_at TIMESTAMPTZ NULL`
- index `server_secret_instances_site_idx` on `(site_id, addon_id, kind)`; partial index `server_secret_instances_unused_idx` on `(created_at) WHERE bound_at IS NULL AND last_read_at IS NULL`

Contract:
- A secret instance (SERVER_ADDONS.md, `secrets:v1`, Secret instances): one set of values of a kind the owner
  Add-on's manifest declares (`secretKinds`), made per Site by its Admin -- or a Manager of the Add-on for a
  `ManagerMayManage` kind -- through `/api/site/admin/secrets/...` or `phis secret instance`
  (`src/db/server-secret-instances.mts`). `kind` is checked against the installed manifest by Core, not by SQL.
- The secret fields are `server_secrets` rows named `i.<uuid32>.<field lowercased>` under the owner and the Site,
  written and replaced in the transaction of the instance; `public_fields` holds the fields the kind marks
  `Public`, in plain text, by declared name. A replace writes the whole set and raises `version`; a withdraw
  deletes the rows and the public fields and keeps this row.
- `bound_label` is what the Add-on said uses it (`bindInstance`), NULL is unused; `bound_at` is when it was last
  bound and stays when it is released. `last_read_at` is written by a decrypting read at most once a minute.
  The Core job `secret-instances.purge` (daily 03:50; `phis maintain`, `secret-instances`) deletes an instance
  with neither `bound_at` nor `last_read_at` once it is older than 7 days, with its rows, audited.
- Not part of a Site package or a Site export; a cloned Site's ids read `missing`.

### `phis.server_secret_instance_grants`

- `instance_id UUID NOT NULL REFERENCES phis.server_secret_instances(id) ON DELETE CASCADE`
- `grantee_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE`
- `granted_by INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL` -- NULL: the host operator
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `PRIMARY KEY (instance_id, grantee_addon_id)`, index on `(grantee_addon_id)`

Contract:
- One instance granted by the Site's Admin to one other Add-on: the owner's kind is `Shareable` and the grantee
  declares the use (`secretUses`), both checked by Core when granting. The grantee reads exactly the granted
  instances of a kind it declared; a revoked grant reads `missing`. No wildcard, no Site-wide grant.

### `phis.server_secret_audit`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `instance_id UUID NOT NULL`, `addon_id VARCHAR(255) NOT NULL`, `kind VARCHAR(48) NOT NULL` -- no foreign keys
- `action SMALLINT NOT NULL` (CHECK `BETWEEN 1 AND 7`): `1` create, `2` replace, `3` withdraw, `4` delete, `5` grant, `6` revoke, `7` purge of an unused instance
- `actor_user_id INT NULL` -- NULL: the host operator (CLI) or, for `7`, the scheduler
- `version INTEGER NOT NULL` -- the instance's version after the action
- `grantee_addon_id VARCHAR(255) NULL` -- CHECK `server_secret_audit_grantee_check`: set exactly for `5` and `6`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- index on `(site_id, created_at)`, index on `(instance_id)`

Contract:
- Every write to an instance, in its transaction: no value and no field name, only the kind, the actor and the
  version. The trail outlives the instance and the actor and is kept as long as the Site (no retention job).
  `bindInstance` and `releaseInstance` change a label and are not audited.

Existing databases (before release 0.14) receive the three tables above, the two CDN tables before them, the two
`site_cdns` columns with their constraints, and the widened `addon_event_outbox_subject_check`, by hand and in one
transaction (`psql -X -v ON_ERROR_STOP=1 -1 -f`); the statements are those of the creation script:

```sql
-- 1. CDN: the private bucket and the signing secret reference of a Site's CDN.
ALTER TABLE phis.site_cdns ADD COLUMN private_storage_profile_id INT NULL;
ALTER TABLE phis.site_cdns ADD COLUMN signing_secret_reference VARCHAR(512) NULL;
ALTER TABLE phis.site_cdns ADD CONSTRAINT site_cdns_private_profile_fk FOREIGN KEY (private_storage_profile_id, site_id)
    REFERENCES phis.media_storage_profiles(id, site_id);
ALTER TABLE phis.site_cdns ADD CONSTRAINT site_cdns_private_check CHECK (
    (private_storage_profile_id IS NULL AND signing_secret_reference IS NULL) OR
    (private_storage_profile_id IS NOT NULL AND signing_secret_reference IS NOT NULL
      AND private_storage_profile_id <> storage_profile_id)
  );

-- 2. CDN: what a Private file requires, and Core's mint records. (site_cdn_files.flags gains the
--    Private state bit 8, documented only: no constraint changes.)
CREATE TABLE IF NOT EXISTS phis.site_cdn_file_requirements (
  file_id BIGINT NOT NULL REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE,
  product_id INT NOT NULL REFERENCES phis.products(id),
  PRIMARY KEY (file_id, product_id)
);

CREATE INDEX IF NOT EXISTS site_cdn_file_requirements_product_idx ON phis.site_cdn_file_requirements (product_id);

CREATE TABLE IF NOT EXISTS phis.site_cdn_grants (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.site_cdns(site_id) ON DELETE CASCADE,
  file_id BIGINT NOT NULL REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE,
  subject VARCHAR(64) NOT NULL,
  addon_id VARCHAR(255) NULL,
  nonce CHAR(16) NOT NULL,
  flags SMALLINT NOT NULL DEFAULT 0,
  minted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT site_cdn_grants_nonce_unique UNIQUE (site_id, nonce),
  CONSTRAINT site_cdn_grants_nonce_check CHECK (nonce ~ '^[A-Za-z0-9_-]{16}$'),
  CONSTRAINT site_cdn_grants_flags_check CHECK (flags BETWEEN 0 AND 1),
  CONSTRAINT site_cdn_grants_expiry_check CHECK (expires_at > minted_at)
);

CREATE INDEX IF NOT EXISTS site_cdn_grants_file_idx ON phis.site_cdn_grants (site_id, file_id, minted_at DESC);
CREATE INDEX IF NOT EXISTS site_cdn_grants_minted_idx ON phis.site_cdn_grants (minted_at);

-- 3. Secret instances, their grants and their audit trail.
CREATE TABLE IF NOT EXISTS phis.server_secret_instances (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  kind VARCHAR(48) NOT NULL,
  label VARCHAR(120) NOT NULL,
  public_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  flags SMALLINT NOT NULL DEFAULT 0,
  bound_label VARCHAR(160) NULL,
  bound_at TIMESTAMPTZ NULL,
  created_by INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rotated_at TIMESTAMPTZ NULL,
  withdrawn_at TIMESTAMPTZ NULL,
  last_read_at TIMESTAMPTZ NULL,
  CONSTRAINT server_secret_instances_kind_check CHECK (kind ~ '^[a-z][a-z0-9.-]{0,47}$'),
  CONSTRAINT server_secret_instances_label_check CHECK (label <> ''),
  CONSTRAINT server_secret_instances_public_fields_check CHECK (jsonb_typeof(public_fields) = 'object'),
  CONSTRAINT server_secret_instances_version_check CHECK (version > 0),
  CONSTRAINT server_secret_instances_flags_check CHECK (flags BETWEEN 0 AND 1),
  CONSTRAINT server_secret_instances_withdrawn_check CHECK (((flags & 1) <> 0) = (withdrawn_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS server_secret_instances_site_idx
  ON phis.server_secret_instances (site_id, addon_id, kind);
CREATE INDEX IF NOT EXISTS server_secret_instances_unused_idx
  ON phis.server_secret_instances (created_at)
  WHERE bound_at IS NULL AND last_read_at IS NULL;

CREATE TABLE IF NOT EXISTS phis.server_secret_instance_grants (
  instance_id UUID NOT NULL REFERENCES phis.server_secret_instances(id) ON DELETE CASCADE,
  grantee_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  granted_by INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (instance_id, grantee_addon_id)
);

CREATE INDEX IF NOT EXISTS server_secret_instance_grants_grantee_idx
  ON phis.server_secret_instance_grants (grantee_addon_id);

CREATE TABLE IF NOT EXISTS phis.server_secret_audit (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  instance_id UUID NOT NULL,
  addon_id VARCHAR(255) NOT NULL,
  kind VARCHAR(48) NOT NULL,
  action SMALLINT NOT NULL,
  actor_user_id INT NULL,
  version INTEGER NOT NULL,
  grantee_addon_id VARCHAR(255) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT server_secret_audit_action_check CHECK (action BETWEEN 1 AND 7),
  CONSTRAINT server_secret_audit_grantee_check CHECK ((action IN (5, 6)) = (grantee_addon_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS server_secret_audit_site_idx ON phis.server_secret_audit (site_id, created_at);
CREATE INDEX IF NOT EXISTS server_secret_audit_instance_idx ON phis.server_secret_audit (instance_id);

-- 4. The event outbox admits Core's secret-instance.changed.
ALTER TABLE phis.addon_event_outbox DROP CONSTRAINT addon_event_outbox_subject_check;
ALTER TABLE phis.addon_event_outbox ADD CONSTRAINT addon_event_outbox_subject_check CHECK (
    (subject_kind = 'thread' AND thread_id IS NOT NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event NOT IN ('payment.changed', 'entitlement.changed', 'product.changed', 'asset.changed', 'user.registered', 'user.changed', 'secret-instance.changed', 'billing-document.changed') AND event NOT LIKE '@%') OR
    (subject_kind = 'billing-document' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'billing-document.changed') OR
    (subject_kind = 'user' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event IN ('user.registered', 'user.changed')) OR
    (subject_kind = 'secret-instance' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'secret-instance.changed') OR
    (subject_kind = 'entitlement' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'entitlement.changed') OR
    (subject_kind = 'asset' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'asset.changed') OR
    (subject_kind = 'product' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'product.changed') OR
    (subject_kind = 'payment' AND thread_id IS NULL AND payment_id IS NOT NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'subscription' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NOT NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'emitted' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NOT NULL AND event LIKE '@%/%:%')
  );
```

The secret rows need no schema change for AAD: `phis secret rotate-key` and `reencrypt` convert them.

### `phis.site_credentials`

- `id UUID PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `secret_hash BYTEA NOT NULL` (CHECK 32 bytes; unique index `site_credentials_secret_hash_unique`)
- `label VARCHAR(128) NOT NULL DEFAULT ''`
- `flags INTEGER NOT NULL DEFAULT 0` (CHECK only bit 1, `Revoked`)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `last_used_at TIMESTAMPTZ NULL`
- index on `site_id`

Contract:
- A Site's transport keys (T1, `src/db/site-credentials.mts`): what a Site runtime calls Core with. Core
  keeps the SHA-256 of the key, never the key; `phis site credential issue|rotate` (and `phis-site credential generate`) write
  the key once, into a new 0600 file the Site's unit loads as the systemd credential `phis-site-credential`.
- The guard (`src/lib/api-v1-guard.ts`) takes a key for a route of class `site` only where the Site
  `x-phis-site-key` names is the key's and `Revoked` is not set; a confirmed key is held 30 seconds per
  instance, so a revocation is refused everywhere within that. A key not found is refused without a lookup
  for 10 seconds when the same address brings it again for the same Site, and an address a trusted proxy
  names that brought 20 unknown keys within 10 seconds gets no lookup for an unconfirmed key until those
  10 seconds end (bounded maps; a caller without a vouched address is not counted). The operator's
  `api.internalToken` is not here and opens no route of class `site`; a key opens no route of class
  `operator`.
- Several keys of one Site may be active at once, so a rotation overlaps. `Revoked` is set by `phis site
  credential revoke` or `rotate --revoke-previous` and never cleared.
- `last_used_at` is written at most once an hour per key and instance, never per request.

### `phis.user_site_tokens`

- `id UUID PRIMARY KEY` (the id the token text carries)
- `user_id INT`, `site_id SMALLINT`, together referencing `phis.user_site_memberships` `ON DELETE CASCADE`
- `secret_hash BYTEA NOT NULL` (SHA-256 of the whole token text, 32 bytes)
- `label VARCHAR(128) NOT NULL`
- `scope_flags INT NOT NULL` (`PhiMemberTokenScope`: 1 Read, 2 Content, 4 Structure, 8 Publish, 16 Members,
  32 Settings, 64 Commands, 128 Media; at least one)
- `flags INT NOT NULL DEFAULT 0` (1 = issued by the operator)
- `created_at`, `expires_at TIMESTAMPTZ NOT NULL`, `last_used_at TIMESTAMPTZ`, `last_used_address INET`,
  `revoked_at TIMESTAMPTZ`
- indexes on `(site_id, user_id)` and `(user_id)`

A member's tokens (AUTHENTICATION.md, "Member tokens"). `last_used_at` is written at most once in five minutes
per token. The hourly `auth.prune` job deletes tokens that ended (revoked or expired) more than 30 days ago.

### `phis.site_addon_requests`

- `id UUID PRIMARY KEY`, `site_id` referencing `phis.sites` `ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL` (no reference: the Add-on need not be installed)
- `requested_by INT` referencing `phis.user_accounts` `ON DELETE SET NULL`
- `note VARCHAR(500) NOT NULL`, `answer VARCHAR(500)`
- `flags INT NOT NULL DEFAULT 0` (1 fulfilled, 2 declined, 4 withdrawn; 0 open)
- `created_at`, `closed_at TIMESTAMPTZ` (set exactly where the request is not open)
- unique on `(site_id, addon_id)` while open; index on `(site_id, created_at)`

### `phis.site_builds`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `host_id VARCHAR(128) NOT NULL`, `release_id VARCHAR(128) NOT NULL`, `build_id VARCHAR(255) NOT NULL`
- `ui_version VARCHAR(64) NOT NULL`, `site_cli_version VARCHAR(64) NOT NULL`
- `packages_json JSONB NOT NULL` (`[{ name, version }]`, the build's Module packages; CHECK an array)
- `instance_ids VARCHAR(16)[] NOT NULL` (`single` or numbers; empty: the release is kept and not running)
- `flags INT NOT NULL DEFAULT 0` (1 = a development server)
- `built_at TIMESTAMPTZ NOT NULL`, `reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- primary key `(site_id, host_id, release_id)`

Contract:
- What each host of a Site reported it holds (`POST /api/v1/site/build-report`, `src/db/site-builds.mts`).
  A report replaces its host's rows in one transaction; the Site is the transport key's, never the body's.
  At most 32 hosts per Site (`PHIS_SITE_BUILD_HOSTS_MAX`); a further host's report is refused.
- Read by the Module media delete guard (every release; no rows at all means every reference counts), by
  `phis addon site --enable` and the Site export and import (the releases that run; a development server's
  count as running), and by `phis site builds`.
- The Site says this about itself. It decides only what concerns that Site; **no right may ever hang on it.**

### `phis.site_well_known_files`

- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `name VARCHAR(128) NOT NULL` (the path below `/.well-known/`, subfolders with `/`)
- `content_type VARCHAR(64) NOT NULL`
- `content BYTEA NOT NULL` (CHECK 1 to 131072 bytes)
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- primary key `(site_id, name)`

Contract:
- The Site's `.well-known` files, written by `phis site well-known` and the Site's Maintainer or Admin
  (`/api/site/admin/well-known`), read by the Site with its own key (`GET /api/v1/site/well-known/{name}`).
- The name rule, the reserved names, the content types and the 20 files per Site are held by
  `src/db/site-well-known.mts`, the one writer.
- Not part of a Site export or import: the files belong to the domain.

### `phis.site_identities`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `site_uuid UUID NOT NULL UNIQUE`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

Contract:
- The Site's identity for `site-identity:v1` ([SERVER_ADDONS.md](./SERVER_ADDONS.md#site-identityv1)), one
  row per Site, made on the first `read`, `sign` or `phis site identity show` -- never with the Site, so a
  Site whose Add-ons never ask has none and older Sites need no sweep (`src/db/site-identity.mts`).
- `site_uuid` is what `read()` answers as `siteUuid`: made once (`randomUUID`), never replaced by a rotation,
  and carried along by a dump. A backup restored elsewhere is the same Site to a licence server, on purpose.
- The row is also the lock: making the first key and a rotation take it `FOR UPDATE`, so two first calls make
  one key.

### `phis.site_identity_keys`

- `id SERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.site_identities(site_id) ON DELETE CASCADE`
- `kid CHAR(16) NOT NULL` (CHECK lowercase hex) -- first 16 hex digits of SHA-256 over `public_key`
- `public_key BYTEA NOT NULL` (CHECK `octet_length = 32`) -- the raw Ed25519 public key
- `key_version SMALLINT NULL`, `ciphertext BYTEA NULL`, `iv BYTEA NULL`, `auth_tag BYTEA NULL` -- the private
  key (PKCS#8 DER, base64) sealed as a `server_secrets` row is: AES-256-GCM under `secrets.encryptionKey`, with
  `site-identity-key:<kid>` as additional authenticated data (version 1 without it, until `phis secret reencrypt`
  moves it)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `retired_at TIMESTAMPTZ NULL`
- CHECK `site_identity_keys_private_check`: the current key (`retired_at` NULL) carries all four sealed
  columns (`iv` 12, `auth_tag` 16 bytes), a retired one none
- unique partial index `site_identity_keys_current_unique` on `(site_id) WHERE retired_at IS NULL`

Contract:
- Exactly one current key per Site and at most one retired predecessor. `phis site identity rotate` drops a
  key retired earlier, retires the current one -- clearing its private columns, so it signs nothing more --
  and inserts a new one, in one transaction. `read()` shows the retired key as `previous` while `retired_at`
  is less than 30 days old.
- The private key is unreadable without the runtime's `secrets.encryptionKey`; a dump restored without it
  keeps the public identity and cannot sign.

### `phis.server_instances`

- `instance_id VARCHAR(255) PRIMARY KEY`
- `release_build_id VARCHAR(255) NOT NULL`
- `addon_manifest_digest CHAR(64) NOT NULL`
- `addon_packages_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `capability_digests_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `flags INT NOT NULL DEFAULT 0`
- `last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- index on `(release_build_id, (flags & 1) <> 0, last_seen_at DESC)`

Contract:
- Each serving instance reports what it holds: its release build, Add-on manifest digest, installed
  Add-on package versions, and capability interface digests. The row is a self-report, never a poll.
- `flags & 1` is readiness. A draining instance clears it and keeps its row; a reader treats an instance
  as ready only when the bit is set and `last_seen_at` is recent, because a killed instance keeps the bit.
- `flags & 2` is Drained: `phis instance drain` sets it with clearing readiness. The heartbeats of the
  running process keep it and leave readiness off, and the process answers `503` on `GET /api/v1/ready`;
  the first report of a new process under the id clears it.
- A report under an existing id refreshes the row; the first report of a new process moves `started_at`,
  later ones keep it. `phis instance list` reads the table.

### `phis.runtime_metric_samples`

Measurements taken on a clock, general on purpose: memory today, disk and database size when they come.

- `metric_key VARCHAR(64) NOT NULL` (CHECK `<> ''`): what is measured, `memory.rss` (resident set size, bytes).
- `subject SMALLINT NOT NULL` (CHECK 1 to 3): what it is of, a kind and not a set of flags: 1 Core (one serving
  instance), 2 a Site's process, 3 the host.
- `site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`: set exactly for subject 2 (CHECK).
- `instance_id VARCHAR(255) NOT NULL`: Core's `PHIS_INSTANCE_ID`, or the Site's `PHIS_SITE_INSTANCE` (`single` for a
  Site run as one unit).
- `sampled_at TIMESTAMPTZ NOT NULL`: on a five-minute boundary (UTC).
- `value BIGINT NOT NULL`
- unique on `(metric_key, subject, COALESCE(site_id, 0), instance_id, sampled_at)`; index on `(sampled_at)`.

Contract:
- Every serving Core instance writes its own `memory.rss` from its heartbeat loop at the first beat after a boundary;
  a Site process reports its own every five minutes (`POST /api/v1/site/runtime-metrics`, Site key) and Core stamps
  it with the boundary it arrives in. A second write for one key is ignored.
- `GET /api/site/admin/runtime` (maintainer) reads the last six hours of one Site instance and of the answering Core
  instance for the Admin Dashboard's runtime card.
- Retention: the Core job `runtime-metrics.prune` (daily 03:20) deletes rows older than `runtimeMetrics.retentionDays`
  (default 30, 1 to 365), in batches.

### `phis.access_sources`, `phis.access_records`, `phis.access_batches`, `phis.addon_access_log_grants`, `phis.access_visitor_salts`

Access records (`access-log:v1`, [SERVER_ADDONS.md](./SERVER_ADDONS.md#access-logv1)): one normalized row per page request.
Hand step for a database created before they existed (2026-12-17, release 0.16): `phis schema apply` as the serving
role, or `/var/tmp/core-next-handsteps/access-records.sql` -- only `CREATE ... IF NOT EXISTS`, no ALTER; the same
CREATE is in `001_create_phis.pgsql`.

`phis.access_sources`: where records come from.
- `id SMALLSERIAL PRIMARY KEY`, `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `kind SMALLINT NOT NULL` (`CHECK BETWEEN 1 AND 3`): 1 the Site's own process (built), 2 journal, 3 file (both later)
- `label VARCHAR(64) NOT NULL` (`site` for kind 1), `instance_id`, `provider_addon_id` (`REFERENCES server_addons ON DELETE RESTRICT`),
  `provider_key`, `format_key`, `probe JSONB`, `journal_match`, `path`, `cursor_text`, `file_dev`, `file_ino`, `file_offset`,
  `head_sha256`: for the later sources, all NULL for kind 1 (CHECK: kind 1 has no provider, path or journal match)
- `flags SMALLINT NOT NULL DEFAULT 0`: 1 `GpcUnknown`, 2 `IncludeAssets` (later sources)
- `retention_days SMALLINT NOT NULL DEFAULT 7` (`CHECK BETWEEN 1 AND 30`)
- `send_interval_seconds SMALLINT NOT NULL DEFAULT 10` (`CHECK BETWEEN 5 AND 300`): how long the Site buffers before it posts
- `burst_address_per_minute INT NOT NULL DEFAULT 120`, `burst_prefix_per_minute INT NOT NULL DEFAULT 600` (`CHECK >= 1`)
- `accepted`, `rejected`, `foreign_hosts`, `dropped BIGINT NOT NULL DEFAULT 0`, `last_at`, `last_error`, `created_at`, `updated_at`
- unique `(site_id) WHERE kind = 1`; index `(site_id)`

Contract:
- Whether the Site records is not stored: it is on while the access Module (`@phis/ui/modules/access`) is in the
  published Module selection of some Area and some Add-on holds a grant. The Site's source row is written on the first
  settings change or accepted batch; the settings (interval, retention, burst thresholds) are edited on the Module's page
  (`GET|PUT /api/site/admin/access-records`). `GET /api/v1/site` answers `accessRecording` and `accessSendIntervalSeconds`.
- `accepted` counts stored records; `rejected` malformed records and those outside the time window; `foreign_hosts` records
  of a host other than the Site's; `dropped` what the Site reported it dropped from a full buffer.

`phis.access_records`: one page request.
- `id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`
- `tx XID8 NOT NULL DEFAULT pg_current_xact_id()`: the writing transaction, for the gap-free cursor
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`, `source_id SMALLINT NOT NULL REFERENCES phis.access_sources(id) ON DELETE CASCADE`
- `origin VARCHAR(64)` (the Site instance), `ts TIMESTAMPTZ` (the request), `received_at TIMESTAMPTZ DEFAULT NOW()`
- `method VARCHAR(8)`, `path VARCHAR(1024)` (no query), `status SMALLINT NULL`, `bytes BIGINT NULL`, `duration_ms INT NULL`
- `locale`, `language`, `referrer_host` (all NULL-able), `agent_kind SMALLINT` (`PhisAccessAgentKind`), `browser VARCHAR(32)`,
  `browser_major SMALLINT NULL`, `platform VARCHAR(16) NULL`, `device SMALLINT` (`PhisAccessDevice`), `bot_name VARCHAR(64) NULL`
- `flags SMALLINT` (`PhisAccessRecordFlag`: 1 GPC, 2 GpcUnknown, 4 ClientNavigation, 8 Asset, 16 Api, 32 Mobile, 64 Burst)
- `ip_prefix CIDR NULL` (IPv4 /24, IPv6 /48), `visitor_key BYTEA NULL` (16 bytes), `user_agent VARCHAR(512) NULL`: filled only while
  some grant on the Site names the field and the request did not carry Global Privacy Control. **The address is never stored.**
- indexes `(site_id, tx, id)` (a consumer's read: `(tx, id) > cursor AND tx < pg_snapshot_xmin(pg_current_snapshot())`), `(received_at)` and `(source_id)` (the cascade from `access_sources` would otherwise scan the table)
- Partitioning by day waits for the volume.
- Retention: the Core job `access-records.prune` (hourly; by hand `phis maintain --task access-records`) deletes rows whose
  `received_at` is older than their source's `retention_days`, in batches of 1000, 50 per run, `SKIP LOCKED`.

`phis.access_batches`: `(source_id, batch_id UUID, received_at)`, primary key `(source_id, batch_id)`. A batch id seen again is answered
`duplicate` and stores nothing. Forgotten with the records (the same retention); index `(received_at)`.

`phis.addon_access_log_grants`: `(site_id, addon_id, fields SMALLINT, granted_by_user_id, granted_at)`, primary key `(site_id, addon_id)`,
`addon_id REFERENCES server_addons ON DELETE CASCADE`.
- The Site's admin letting an Add-on read the access records: the row is the grant, deleting it withdraws it. `fields` (`CHECK BETWEEN 0 AND 7`)
  are bits in the order of `PHIS_ACCESS_FIELDS`: `1 = ipPrefix`, `2 = visitorKey`, `4 = userAgent` (`PhisAccessFieldBit`); 0 grants the classes only.
- What counts is `fields` intersected with the manifest's `accessLog.fields`, and only for an Add-on that is installed, running on the Site and still
  states `accessLog` (the caller says which; the table does not know); the union over those grants decides which columns are filled at ingest.
- Granted, withdrawn and listed by the Site Admin (`/api/site/admin/access-log-grants`, `granted_by_user_id` the Admin) and by the operator with
  `phis addon access-log` (`granted_by_user_id` NULL). Purging the Add-on deletes its grants.

`phis.access_visitor_salts`: `(day DATE PRIMARY KEY, salt BYTEA NOT NULL)` (`CHECK octet_length(salt) = 32`). The random salt of one UTC day for
`visitor_key`, shared by every instance, never derived from a persistent secret, deleted by `access-records.prune` after the next day, so a key
cannot be linked across days.

### `phis.email_proofs`

One row per confirmation code `email-proof:v1` mailed (SERVER_ADDONS.md): the state of the code and its proof,
and the ledger its limits count. No account and no address in clear; the proof is derived from `id` and never
stored.

- `id UUID PRIMARY KEY`, `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `addon_id VARCHAR(255) NOT NULL`, `purpose VARCHAR(64) NOT NULL`
- `slot_digest BYTEA NOT NULL` (Site, Add-on, purpose, subject and address), `address_digest BYTEA NOT NULL`,
  `client_digest BYTEA NULL` (the visitor, or one value for all of the Site that cannot be told): HMAC-SHA256, 32 bytes, under a key derived
  from `auth.transactionEncryptionKey`
- `code_ciphertext BYTEA NOT NULL`, `code_iv BYTEA NOT NULL`, `code_auth_tag BYTEA NOT NULL` -- AES-256-GCM
- `attempts SMALLINT NOT NULL DEFAULT 0` (0 to 5)
- `flags SMALLINT NOT NULL DEFAULT 0` -- bit 0: the mail did not go out; such a row counts against the visitor
  and among the Site's failed mails only
- `created_at`, `code_expires_at`, `superseded_at` (a newer code of the slot took its place), `confirmed_at`,
  `proof_expires_at` (both set or neither)
- partial unique index `(slot_digest) WHERE superseded_at IS NULL`; indexes `(slot_digest)` and
  `(site_id, created_at)`
- The hourly Core job `auth.prune` deletes rows older than 24 hours.

### `phis.site_email_proof_limits`

- `site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE`
- `mails_per_day INT NOT NULL` (0 to 100000), `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- The operator's (`phis site set --email-proofs-per-day`); a Site without a row sends at most 500 such mails in
  24 hours.

### `phis.notification_outbox`

- `id BIGSERIAL PRIMARY KEY`
- `site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE`
- `provider_id VARCHAR(255) NOT NULL DEFAULT '@phis/server/core'`
- `occasion VARCHAR(120) NOT NULL` (CHECK `<> ''`)
- `flags SMALLINT NOT NULL DEFAULT 0`
- `recipient_user_id INT NULL`
- `recipient_address VARCHAR(320) NULL`
- `locale VARCHAR(35) NULL`
- `params JSONB NOT NULL DEFAULT '{}'::jsonb`
- `dedupe_key VARCHAR(200) NULL`
- `attempts SMALLINT NOT NULL DEFAULT 0`
- `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `last_error TEXT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `sent_at TIMESTAMPTZ NULL`
- `message_id VARCHAR(255) NULL`
- CHECK exactly one of `recipient_user_id` / `recipient_address`
- CHECK `locale` is present whenever `recipient_address` is
- composite foreign key `(recipient_user_id, site_id)` to `user_site_memberships (user_id, site_id)`
  `ON DELETE CASCADE`
- partial index `(site_id, next_attempt_at, id) WHERE sent_at IS NULL AND (flags & 2) = 0`
- partial unique index `(site_id, dedupe_key) WHERE dedupe_key IS NOT NULL`
- partial index `notification_outbox_sent_idx` on `(sent_at) WHERE sent_at IS NOT NULL`, for the retention delete
- Retention: the Core job `queues.prune` (daily; by hand `phis maintain`, `queue-retention`) deletes rows with `sent_at IS NOT NULL AND sent_at < NOW() - 90 days`, and rows given up after their attempts (`sent_at IS NULL AND (flags & 2) = 0 AND attempts >= 8`) whose `next_attempt_at` -- set by their last claim, half an hour after it at most -- is older than 90 days, and rows dropped without sending (`flags & 2`) whose `next_attempt_at` is older than 90 days, in batches of 1000 (at most 50 per run). Unsent rows still owed stay however old. A `dedupe_key` is therefore only recognised for 90 days after the send or the last attempt.

Contract:
- Every message Core sends is written here first, and nothing sends without a row. There is one path:
  a password reset goes through it exactly as a circular does, which is what gives the reset the retry
  it never had. The request that wrote the row attempts it once itself; the Core job `notifications.deliver` drains what that
  attempt left (every five minutes; `phis mail drain` by hand). The division is `addon_event_outbox`'s and so is the reason -- telling somebody from
  inside the request ties the answer to a transport being reachable.
- **The recipient is an id wherever one exists**, and the address is resolved at drain time. A corrected
  address is therefore used, and a membership that is gone sends nothing instead of writing to a stale
  copy. `recipient_address` is only for messages to a person without an account: a registration that
  precedes one, or an Add-on's contact recipient -- a guest who gave the Add-on their address for this
  very message (`notifications:v1`, SERVER_ADDONS.md section 13). Carrying both recipient forms at once
  is refused by CHECK.
- **The recipient's address is kept for 90 days**, so that it can be checked afterwards what was sent to whom;
  only `params` is cleared when a mail is settled (sent, dropped or given up).
- `flags & 1` means the message was **sent** rather than asked for: the sender had to hold consent for the
  row to be written at all, and the rendered mail owes an unsubscribe footer. No row carries it today:
  Core keeps no consent for circulars (owner, 2026-11-24), so `notifyPhiPerson` refuses the class until a
  sending Add-on can name the recipients it holds consent for ([design/NOTIFICATIONS.md](./design/NOTIFICATIONS.md) section 9). A message the person's own action
  asked for carries no such footer, because offering to withdraw what cannot be withdrawn is the
  misrepresentation `design/CONSENT.md` documents for banners.
- `flags & 2` means the row was **settled without being sent**: by the time it was due, nobody wanted it --
  its recipient had left its occasion (`phis.notification_opt_outs`) or the account, its code was used up,
  replaced or never went out, or its sender no longer declares it (`last_error` says which). Such an end is
  expected, not a delivery failure, and conflating the two would make an operator chase a broken address
  that never existed. A dropped row is never claimed again, which is why the flag is in the index
  predicate as well as in the claim.
- `locale` is the language the message is written in, and it outranks the profile. An address has no
  profile to ask and therefore must carry one, which CHECK enforces; beside an account it is optional,
  because there really are two answers -- what somebody chose once, and what language they are reading
  now. Somebody half-way through a reset on the German Site gets a German mail whatever their profile
  says. Empty falls to the profile, then to the Site's default.
- `provider_id` is who declared the occasion and therefore whose words render it -- `@phis/server/core`
  for Core's own templates, an Add-on id for an occasion its manifest declares; the words are read from
  the installed manifest when the row is drained, never copied onto it. Same convention as
  `server_capabilities.provider_id`.
- `dedupe_key` is what makes a repeated run safe: the second run's inserts are refused per row by the
  partial unique index rather than by a count somebody keeps. A caller that names no key gets no
  protection, which is right for a message a person just triggered.
- `attempts` and `next_attempt_at` are the retry; `parseSmtpTargets` failover inside one attempt is not
  one and must not grow into one.
- **`params` is emptied once the row is settled** -- on send, and on the attempt that reaches the ceiling.
  Some parameters are secrets: a reset link carries a token whose whole point is that only its `sha256` is
  kept, and leaving the plain value here would undo that for as long as the row lives. It is here while the
  message is owed, which is minutes, and gone afterwards; `registration_intents` blanks its personal
  fields on consume for the same reason. What stays is who, when, which occasion, and `message_id`.

### `phis.notification_link_salts`

- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `link_salt BYTEA NOT NULL` -- sixteen random bytes (CHECK `octet_length = 16`); the link signs their 32-character lowercase hex form, which is what the code reads the column as
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `last_used_at TIMESTAMPTZ NULL`
- PRIMARY KEY `(user_id, site_id)`
- composite foreign key `(user_id, site_id)` to `user_site_memberships (user_id, site_id)`
  `ON DELETE CASCADE`

Contract:
- The public half of the unsubscribe link carried in every circular. The link names the recipient and the
  occasion it leaves (`provider_id` and `occasion` of the outbox row) and is a signature over both and
  this salt; the key that signs it is `notifications.linkSecret` in the runtime config and
  stays out of the database. **Nothing here is secret** -- the salt alone proves nothing.
- **The link does not expire and is not consumed**, unlike `user_password_reset_tokens`. It sits in an
  archived mail, where a dead link is a dead link against an obligation (Art. 21 GDPR, § 7 UWG), and the
  act it authorises is idempotent. This is also why the other tokens' shape does not fit: a stored hash
  cannot be read back, so a durable link could never be rendered a second time.
- One row per membership rather than one per message -- the difference between growing with the audience
  and growing with every send. `last_used_at` moves on every use, because a second click is not an error.
- Acting on a link records an opt-out of its occasion in `phis.notification_opt_outs` and does nothing
  else: no session, no other Site, no profile. Core holds no consent for a circular to clear (owner,
  2026-11-24); the sending Add-on holds it. `GET` must not act -- mail clients and scanners fetch links before a
  person sees them -- so `GET` offers the button and `POST` performs it, which is what RFC 8058 one-click
  requires as well.
- Rotation for one person replaces the salt; rotation for everybody rotates the key and invalidates every
  link still in a mailbox. A link whose membership is gone finds no row and says so rather than reporting
  success.

### `phis.notification_opt_outs`

- `user_id INT NOT NULL`
- `site_id SMALLINT NOT NULL`
- `provider_id VARCHAR(255) NOT NULL` -- who declared the occasion, as `notification_outbox.provider_id`
- `occasion VARCHAR(120) NOT NULL` -- the occasion's name, as `notification_outbox.occasion`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- PRIMARY KEY `(user_id, site_id, provider_id, occasion)`
- CHECK `provider_id <> '' AND occasion <> ''`
- composite foreign key `(user_id, site_id)` to `user_site_memberships (user_id, site_id)`
  `ON DELETE CASCADE`

Contract:
- Who left which circulars, from the unsubscribe link in one of them. Core keeps no consent for a circular
  (owner, 2026-11-24): the Add-on that sends one holds it and names the recipients it holds it for. Core
  holds the way out, because the link is Core's, and this table is its record.
- Written only by the `POST` of `/api/v1/notifications/unsubscribe`, one row per membership and occasion.
  A second press writes nothing and answers `already`. A row is never updated or cleared here; coming
  back is a consent the sender takes again.
- The drain drops a sent-class row whose recipient has a row for that occasion. The sender is to learn of
  an opt-out from Core ([design/NOTIFICATIONS.md](./design/NOTIFICATIONS.md) section 9).
- Added 2026-11-24 in `001_create_phis.pgsql` with no schema version raised. An existing database
  creates it by hand, as the serving role (the development database `phi_server_dev` received it so):

  ```sql
  CREATE TABLE IF NOT EXISTS phis.notification_opt_outs (
    user_id INT NOT NULL,
    site_id SMALLINT NOT NULL,
    provider_id VARCHAR(255) NOT NULL,
    occasion VARCHAR(120) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT notification_opt_outs_pkey PRIMARY KEY (user_id, site_id, provider_id, occasion),
    CONSTRAINT notification_opt_outs_occasion_check CHECK (provider_id <> '' AND occasion <> ''),
    CONSTRAINT notification_opt_outs_membership_fk
      FOREIGN KEY (user_id, site_id)
      REFERENCES phis.user_site_memberships (user_id, site_id)
      ON DELETE CASCADE
  );
  ```

## Billing documents

`billing:v1` ([PAYMENTS.md](./PAYMENTS.md#16-billing-documents-billingv1)). Runtime queries live in
`src/db/billing.mts`; the number series' rules in `src/lib/billing/series.ts`, shared by the Accounting
routes and `phis billing`. Kinds are stored as bits wherever a set of them is: 1 `invoice`, 2 `credit-note`,
4 `reminder`, 8 `receipt`, 16 `confirmation`.

### `phis.billing_documents`

- `id UUID PRIMARY KEY`; `site_id` `ON DELETE CASCADE` (a Site purge removes them); `kind`; `number
  VARCHAR(40) NULL`; `label`; `issuer_kind`/`issuer_name`/`issuer_tax_id`; `source_kind` (`provider` or
  `addon`) and `source_addon_id`; `consumer_addon_id` and `reference` (the sale's: an order or subscription
  number).
- `subject_id INT NULL REFERENCES phis.entitlement_subjects ON DELETE SET NULL`: whose it is; NULL for a
  guest's and once detached. Removing a person (`deletePhisAccount`, `src/db/account-deletion.mts`) detaches
  their documents on each Site concerned in its own transaction (`flags | 4`, subject NULL, `version + 1`) and
  writes `billing-document.changed` for each to its source and seller where they listen, in one statement,
  before the membership or the account and its subjects go.
- `payment_id`, `refund_id`, `subscription_id`, `period_index` (the links), `corrects_id` (a credit note's or
  reminder's invoice; `ON DELETE RESTRICT`).
- `tax_transaction_id UUID NULL REFERENCES phis.tax_transactions ON DELETE RESTRICT`: the recorded tax the
  document prints (`taxes:v1`, a sale for an invoice, a reversal for a credit note); NULL where none. A
  merchant's document whose `content.totals.taxes` holds a non-zero tax must name one, and every `totals.taxes`
  entry names its `jurisdiction` (or `null`); Core compares them with the transaction when it is issued
  (PAYMENTS.md section 16). A Provider's document copies the payment's or refund's. Added 2026-12-06
  (phis-contracts 0.10); an existing database adds the column and completes the stored content and issue
  requests by hand (`31-billing-0.10.sql`), and the foreign key with `50-taxes-payments.sql` (taxes:v1, stage B).
- `provider_reference` (a Provider's document: its own id, unique per Site and source, and present exactly
  for `source_kind = 'provider'`); `series_id` and `series_year` (an issued number's series and counter
  period; unique `(site_id, series_id, number)`); an issuer's own number for a receipt or confirmation is
  unique per Site, source and kind.
- `customer_number VARCHAR(48) NULL`: the buyer's customer number as printed (`PhisBillingDocument.customerNumber`),
  set by Core at issue -- an invoice's from the subject's `site_customer_numbers` row (given then where it had
  none), a credit note's and a reminder's from their invoice -- and never changed; NULL for a guest's, a person
  given none (no open customer number series), a receipt, a confirmation and a Provider's document. Added 2026-12-16 before v1; an existing database adds
  the column by hand, documents issued before keep NULL (`phi_server_dev` received it so).
- `issued_at`; `currency`, `total_minor BIGINT`; `presentment_currency`/`presentment_minor` (both or neither).
- `status` `pending`, `available`, `voided` (only with the `Voided` bit), `failed`; `content JSONB NULL` (an
  issued document's `PhisBillingDocumentContent`); `payment_state JSONB NULL` (`paymentState`, derived from
  `total_minor`, `credited_minor`, the settlements and the write-off and stored so lists filter by it; an
  invoice's, and a reminder's that charges something of its own; NULL otherwise).
- `due_at TIMESTAMPTZ NULL`: `content.payment.dueAt`, so lists and the overdue filter need no content.
- `credited_minor BIGINT NOT NULL DEFAULT 0`: what the invoice's credit notes that are not voided take off it,
  rewritten with `Credited` when one is issued or voided; 0 for every other document.
- `issued_by_subject_id INT NULL` (`issuedBy`, the person who issued it by hand) and `written_off_at`,
  `written_off_reason VARCHAR(500)`, `written_off_by_subject_id`, `written_off_key` (the write-off; the first two
  together, the others only with them -- the key is Accounting's, so its repeat answers the document); the subjects `REFERENCES phis.entitlement_subjects ON DELETE SET NULL`.
- The file: `content_type` (`application/pdf` or `text/html`), `byte_size`, `sha256 CHAR(64)`, `storage_key`,
  all four or none; the key is `sites/<site>/billing/<year>/<name>[.rendered].<pdf|html>` in Core's private store (`<name>` the
  number, or the number with `_<id>`, or the id; PAYMENTS.md, billing documents).
- `idempotency_key` with `request JSONB` (an issued document's; unique per Site and source), `void_reason`,
  `retain_until` (the end of the issue year plus the Site's retention period, `billing_storage.retention_years`,
  fixed at issue), `flags` (1 `Voided`, 2 `Credited`, 4 `Detached`, 8 `IssuedByCore`, 16 `DunningEnded`),
  `created_at`, `updated_at`, `version`.
- `delivery_channel VARCHAR(8) NULL` (`email`, `paper`) and `delivered_at TIMESTAMPTZ NULL`
  (`PhisBillingDocument.delivery`; `delivered_at` only with a channel, `billing_documents_delivery_check`);
  `buyer_address_id INT NULL REFERENCES phis.site_addresses ON DELETE SET NULL` (the entry whose
  `PaperDocuments` wish decided the delivery; never answered). Added 2026-12-07 (contracts 0.11.1); an existing
  database adds them by hand (`01-billing-delivery-dunning-0.11.1.sql`), documents issued before keep `NULL`.
- partial index `billing_documents_buyer_address_idx` on `(buyer_address_id) WHERE buyer_address_id IS NOT NULL`:
  whether a document within its retention still names an address (a person's removal, `addresses.prune`).
  Added 2026-12-14 before v1; an existing database receives it, with the widened
  `addon_event_outbox_subject_check` (`user.removed`), by hand (prepared as
  `/var/tmp/core-privacy-deletion/schema-hand-step.sql`; `phi_server_dev` received it so).
- Immutable once issued (the customer number included): only the file (once), `status`, `payment_state`, `credited_minor`, the write-off,
  `flags`, `subject_id` (on detach), the delivery (until `delivered_at`) and `version` are written after the insert.
- Indexes: the person's list (`site_id, subject_id, issued_at DESC, id DESC` where a subject), the Site's
  list, the sale's references, the payment, the corrections, `pending` documents by age (the 24-hour void),
  `retain_until` (the daily `billing.documents.retain`), `(site_id, due_at)` where a due date (open and
  overdue), `(site_id, number)` (the exact number filter), and `(subscription_id, period_index, issued_at DESC)`
  for invoices (a subscription period's invoice, read by `syncPhisPaymentSubscriptionPeriodDocument`: the
  newest `available` one naming the period that is not `Credited`), `billing_documents_to_print_idx` (Accounting's
  list "to print": `delivery_channel = 'paper' AND delivered_at IS NULL`) and `billing_documents_dunning_idx`
  (the open merchant invoices `billing.dunning` looks at).

### `phis.billing_settlements`

- `(document_id, position)` primary key (`position` 1 to 100, the next one under the document's row lock),
  `document_id REFERENCES phis.billing_documents ON DELETE CASCADE`; `idempotency_key` unique per document;
  `at`, `minor BIGINT > 0`, `method` (`payment`, `transfer`, `cash`, `offset`, `other`; `payment` -- any payment through `payments:v1` -- exactly with
  `payment_id REFERENCES phis.payments`), `reference`, `recorded_by_subject_id` (`ON DELETE SET NULL`),
  `recorded_at`. Every receipt of money for a merchant document (`recordSettlement`), appended, never
  changed or removed; read back with the document as `settlements`, oldest first.

### `phis.billing_number_series`, `phis.billing_series_sources`, `phis.billing_number_counters`

- A series: `id UUID`, `site_id`, `key` (slug, at most one open series per key: partial unique index where
  `(flags & 1) = 0`), `label`, `template VARCHAR(80)`, `reset` (`none` or `yearly`), `kinds` (bits 1 to 4;
  `0` exactly for the key `customer`, the Site's customer number series, held by
  `billing_number_series_customer_kinds_check`), `flags` (1 `Closed`, set with `closed_at`; 2 `Used`, set by the
  first number), `created_at`, `closed_at`. Before 2026-12-16 `kinds` was checked `BETWEEN 1 AND 7`; an existing
  database replaces `billing_number_series_kinds_check` and adds the key check by hand.
- `billing_series_sources (series_id, addon_id)`: the Add-ons that may number from a series.
- `billing_number_counters (series_id, period_year, next_value)`: one row per series and counter period (the
  issue year for a yearly reset, 0 for none), created at 1 -- or, with the series, behind the highest number its
  template already gave on the Site (`continuePhisBillingTemplate`) -- and advanced by `UPDATE ... SET next_value =
  next_value + 1 RETURNING` in the issuing transaction -- gap-free, serialized on the row, never a sequence.

### `phis.site_customer_numbers`

- `site_id SMALLINT` (cascades with the Site), `user_id INT` (cascades with the account), primary key
  `(site_id, user_id)`: one number per person and Site.
- `number VARCHAR(48) NOT NULL`, unique per Site (`site_customer_numbers_number_idx`); `series_id UUID` (the
  `customer` series that gave it, never deleted but with the Site); `assigned_at`.
- `site_customer_numbers_search_idx` on `(site_id, upper(replace(number, '-', '')))`: what a search compares
  with, an equality, never a pattern.
- Contract (PAYMENTS.md, customer numbers): written once by `assignPhisCustomerNumber`, in the transaction that
  creates the membership or issues an invoice to a person without one, or by `phis site customer-numbers
  assign`; never changed and never written by a GET route. A new series template leaves every row as it is.
  Added 2026-12-16 before v1; an existing database creates the table by hand (`phi_server_dev` received it so).

### `phis.billing_settings`

- `site_id` primary key; `delivery_channel` (`email` or `paper`, default `email`): how a document reaches its
  buyer where neither the buyer nor the issuer says otherwise; `due_days SMALLINT NOT NULL DEFAULT 30` (0 to 90: the Site's payment term for invoices in days; issuers read it through `billing:v1` `terms()`); `dunning_series_key` (an open series of the key
  that numbers reminders; `NULL`: Core reminds of nothing yet), `dunning_interest_rate NUMERIC(7,4) NULL` (percent a
  year, more than 0 and at most 100), `dunning_flags SMALLINT` (1 `FeeTaxable`: a reminder fee carries VAT,
  calculated and recorded by Core through the invoice's recorded tax; 0 to 1), `dunning_levels JSONB` (exactly three `{ graceDays, fees, delivery, flags }`,
  flags 1 `Disabled` -- the first level only -- and 2 `Interest`; `fees` minor units per currency), `version`
  (optimistic, the PUT names it), `updated_by_user_id`, `updated_at`. Core's own, written by Admin and
  Accountant in Accounting; no row means the defaults (e-mail, no series, no interest, 14 days, nothing charged).
  Added 2026-12-07 by hand on an existing database (`01-billing-delivery-dunning-0.11.1.sql`); `due_days` 2026-12-09 (`01-billing-due-days.sql`).

### `phis.billing_document_sources`

- `(site_id, addon_id)` primary key, `kinds` (bits), `granted_at`: the operator's allow-list of issuing
  sources (`phis billing source allow|deny|list`). An Add-on issues only kinds listed here and declared in
  its manifest's `billing.issues`.

### `phis.billing_storage`

- `site_id` primary key, `bytes`, `objects` (what Core's billing store holds on the Site, booked before a
  file is written and given back when it is not), `quota_bytes NULL`, `quota_objects NULL` (its own ceiling,
  `phis site set --billing-quota-bytes/--billing-quota-objects`, `none` lifts it), `retention_years SMALLINT
  NOT NULL DEFAULT 10` (1 to 30; the Site's retention period of billing documents, `phis site set
  --billing-retention-years`; a Site without a row keeps ten years).

### `phis.billing_renderers`

- `site_id` primary key (`ON DELETE CASCADE`): the Site's billing renderer (`@phis/server/service/billing-renderer`,
  `phis billing renderer set|probe|clear`); no row, Core renders nothing and `issue` refuses `file: "render"`.
- `provider_addon_id REFERENCES phis.server_addons ON DELETE RESTRICT` and `provider_key`: the Add-on that
  declared the provider key when it was selected; the job resolves only to it.
- `probe JSONB`, `probed_at`: its last `PhisBillingRendererProbe` (formats, flags, its words by key); `issue`
  refuses a payment code it does not print. The words live in the Site's translation store as well
  (`tr_site_msg` under `<addonId>: billing document`), where they are translated.
- `logo_asset_id INT NULL REFERENCES phis.media_assets ON DELETE SET NULL`, `accent_color CHAR(7) NULL`
  (`#rrggbb`): the branding handed to the renderer; `updated_at`.

### `phis.billing_render_tasks`

- `document_id UUID PRIMARY KEY REFERENCES phis.billing_documents ON DELETE CASCADE`, `site_id`: Core's
  rendering of a document issued with `file: "render"`, written in the issuing transaction and read into
  `PhisBillingDocument.rendering` (left join).
- `state` (`pending`, `rendered`, `skipped`), `renderer_addon_id` (set exactly when `rendered`), `attempts`,
  `next_attempt_at`, `last_error VARCHAR(500)` (the reason shown while it waits), `lease_token`/`lease_until`
  (the run of `billing.documents.render` working it), `created_at`, `updated_at`. Retries after 5 and 15
  minutes, an hour, six hours, then daily, never given up; the issuer's `attachFile` or `void` sets `skipped`
  in its own transaction. Due index on `next_attempt_at` where `pending`. An existing database receives both
  tables by hand from `/var/tmp/core-0.11-db/93-billing-renderer.sql` (no sweep; applied to the development
  database on 2026-12-06).

### Existing databases (phis-contracts 0.11)

No `ALTER` ships before v1. A database of 0.10 receives the billing shape of 0.11 by hand, as the serving role,
from `/var/tmp/core-0.11-db/`: `50_billing_documents_columns.sql` (the columns, checks and indexes of
`billing_documents` above), `51_billing_settlements.sql` (the table, `OWNER TO CURRENT_USER`) and
`52_billing_retention_years.sql`, `53_billing_written_off_key.sql`. Existing content needs no sweep where no billing document exists (the
development database had none on 2026-12-06); a database that holds issued documents must complete their
stored content to the 0.11 shape first (each line's `reference`, `kind`, `taxability`, each tax entry's
`taxability`, `payment.swissQr` as `paymentCode`, `reminder: null`) and set `due_at` and `credited_minor`.

### Existing databases (phis-contracts 0.9, owner 2026-11-27)

No `ALTER` ships in a release before v1; an existing database receives the 0.9 shape by hand, as the
serving role, in this order (prepared, guarded and transactional, under `/var/tmp/phis-0.9-prod/`; each is
safe to run twice and the development database `phi_server_dev` received 10, 30 and 50 so):

1. `10-products-flags.sql` -- the products' `pending_terms` and the storage probe shapes (above).
2. `30-payments-0.9.sql` -- the new payment tables and columns, `payment_profiles.methods` -> `features`, and
   the JSONB sweep: every subscription's `dunning` becomes `collection: { mode: "automatic", dunning: {
   retryAfterDays } }` with `graceDays` its Site's `entitlement_grace_days`, `flags`, `term` and
   `pendingChange: null`; every period gains `requestedAt`, `graceEndsAt`, `changeId`, `endedEarlyAt`;
   payments, stored methods and refunds take `flags` for their booleans, totals `presentment: null`. Refused
   (`RAISE EXCEPTION`) where a subscription is `unpaid` or a retry lies past its Site's grace; every count
   checked. Then `phis payment profile probe` per profile and currency.
3. The Shop's sweep part 1 (phis-shop PLANS.md 2.1).
4. `40-sites-drop-grace.sql` -- drops `sites.entitlement_grace_days`.
5. `50-billing-0.9.sql` -- the billing tables and the outbox subject `billing-document`.
6. `20-addons-json-flags.mjs <config/phis-addons.json>` (`--dry-run` first) -- `enabled` -> `flags`.

## Taxes

`taxes:v1` ([TAXES.md](./TAXES.md)). Runtime queries live in `src/db/taxes.mts` (profiles, grants,
registrations, rate rows, the change log, rate sources and their schedule) and `src/db/tax-ledger.mts` (checks,
calculations, transactions, operations, journal, report, pruning); the same typed functions serve the engine,
the Core jobs and `phis tax`. Dates of rows and registrations are `DATE`s in the Site's time zone, read back as
`YYYY-MM-DD`. Money is minor units, rates thousandths of a percent (`rate_milli`, "8.1" = 8100). Financial
records restrict deletion of their Site, consumer and profile; nothing here cascades but the grants (when the
consumer Add-on goes), a Site's rate sources and its sync schedule.

### `phis.tax_profiles`

- `(site_id, key)` primary key (lowercase slug, 64); `provider_key`; `provider_addon_id NULL REFERENCES
  phis.server_addons ON DELETE RESTRICT` -- NULL exactly for Core's rates engine (`@phis/server/taxes/rates`,
  `tax_profiles_engine_check`), which is `live` and has no credentials (`tax_profiles_rates_check`).
- `mode` (`test`, `live`), `home_country CHAR(2)` (the seller as printed), `credential_references JSONB` (into the
  tax service Add-on's Site secret namespace; no values), `account_identity`, `revision`, `flags` (above),
  `probed_at`, `features JSONB NULL` (`PhisTaxProviderFeatures`), `created_at`, `updated_at`.
- Enabled only with a recording and not retired (`tax_profiles_enabled_check`). A write raises the revision and
  disables; a tax service's recording is cleared, a rates profile's kept (its table decides it).

### `phis.tax_profile_grants`

- `(site_id, profile_key, consumer_addon_id)` primary key; the consumer `REFERENCES phis.server_addons ON
  DELETE CASCADE`; `operations` bits (above, 1 to 15); `merchant_actions JSONB` (`{ profileRefresh?:
  { roles, jobs, events } }`); `granted_at`.

### `phis.tax_registrations`

- `id UUID`, `(site_id, profile_key)`, `jurisdiction` (`CC` or `CC-REGION`), `kind` (`domestic`, `oss-union`,
  `oss-non-union`, `ioss`, `state`, `other`), `tax_id NULL` (as printed), `active_from DATE`, `expires_at DATE
  NULL`, `created_at`. One row per jurisdiction; a rates profile's `features.registrations`.

### `phis.tax_rates`

- `id UUID`, `(site_id, profile_key)`, `country` (`CC` or `*`), `region NULL` (`CC-R`, only under its country and
  with a category: `tax_rates_region_scope_check`), `category` (a tax category or `*`), `taxability`
  (`taxable`, `zero-rated`, `exempt`, `outside-scope`), `rate_milli` (0 to 100000; 0 unless `taxable`:
  `tax_rates_zero_check`), `jurisdiction`, `label` (40), `valid_from DATE`, `valid_to DATE NULL`, `flags` (above),
  `checked_at` (a source last confirmed it), `silent_since` (no source answered since), `created_at`.
- Never deleted and never edited but `valid_to` (closing) and the two source columns; a transaction line names
  the row it took (`ON DELETE RESTRICT`). Rows of one country, region and category do not overlap; written under
  the profile's advisory lock. Index: the lookup (`site_id, profile_key, country, category, valid_from`).

### `phis.tax_rate_changes`

- `id UUID`, `(site_id, profile_key)`, `kind` (`open`, `replace`, `close`), `state` (`proposed`, `confirmed`,
  `rejected`, `superseded`), `rate_id NULL` (the row; NULL exactly for `open`), `proposal JSONB` (the new row,
  for `open` optionally with `validTo`; `{}` for `close`), `effective_on DATE` (the new row's first day or the
  closed row's last), `source_key` and `source_answer` (`{ date, report: PhisTaxRateReport }`; present exactly
  when `proposed_by = 'source'`), `proposed_by` (`operator`, `user`, `source`) and `proposed_by_user_id`,
  `proposed_at`, `decided_by` (`operator`, `user`; set exactly for confirmed and rejected) and
  `decided_by_user_id`, `decided_at` (set for every state but `proposed`), `reason`, `opened_rate_id` (the row a
  confirmed `open` or `replace` opened).
- At most one `proposed` change per row (partial unique index); kept as long as the rows they touched.

### `phis.tax_rate_sources`, `phis.tax_rate_sync`

- A source: `(site_id, key)`, `provider_addon_id REFERENCES phis.server_addons ON DELETE RESTRICT`,
  `provider_key`, `credential_references`, `position` (1 first; unique per Site, deferrable, so the order is
  rewritten in one transaction), `probe JSONB NULL` (`PhisTaxRateSourceProbe`), `probed_at`, `created_at`. The
  order is the administrator's (owner decision 11), a Core setting rather than a contract shape.
- The schedule: `site_id` primary key, `every_days` (1 to 366, default 7), `last_run_at`, `last_result JSONB`
  (`PhisTaxRateSyncResult`).

### `phis.tax_id_checks`

- `id UUID`, `site_id`, `type` (`eu_vat`, `ch_vat`), `value` (compact, upper case), `country`, `level`
  (`format`, `registry`), `result` (`valid`, `invalid`, `unavailable`), `registry JSONB NULL`, `checked_at`.
  Reused for 24 hours; kept while a calculation or transaction names it, else pruned after 30 days.

### `phis.tax_calculations`

- `id UUID`, `site_id`, `consumer_addon_id`, `(site_id, profile_key)`, `profile_revision`, `provider_key`,
  `fingerprint CHAR(64)` (SHA-256 of the canonical input with its tax date), `tax_date DATE`, `request JSONB`,
  `record JSONB` (`PhisTaxCalculation`), `binding JSONB NULL` (a tax service's), `engine JSONB NULL` (`{ rateIds }`,
  the rates engine's row per line), `evidence JSONB` (`{ ipCountry }`), `tax_id_check_id NULL`, `created_at`,
  `expires_at`. Indexes: reuse (`site_id, consumer_addon_id, profile_key, fingerprint, created_at DESC`) and
  `expires_at` (pruning of the unrecorded ones).

### `phis.tax_transactions`, `phis.tax_transaction_lines`

- A transaction: `id UUID`, `site_id`, `consumer_addon_id`, `(site_id, profile_key)`, `provider_key`, `kind`
  (`sale`, `reversal`, `reinstatement`), `mode`, `reference`, `calculation_id UNIQUE NULL` (a sale's),
  `reverses_id NULL` (a reversal's sale, or the reversal a reinstatement takes back; exactly where the kind is
  no sale) and `reversal_mode` (`full`, `partial`; exactly for a reversal: `tax_transactions_subject_check`), `posted_at`, `currency`, `basis`, `base_minor`, `tax_minor`, `total_minor`
  (`base + tax` under `net`, `base` under `final`: `tax_transactions_total_check`), `flags`, `tax_id_check_id`,
  `payment_id`/`refund_id` (NULL until payments under `stated` are built), `binding`, `record JSONB`
  (`PhisTaxTransaction`), `retain_until DATE` (end of the posted year plus ten), `created_at`. Indexes: by
  consumer and reference, by `reverses_id`, by `posted_at` (journal and report); a partial unique index on
  `reverses_id` where the kind is `reinstatement` (a reversal is taken back once).
- A line: `(transaction_id, position)`, `reference` (unique per transaction), `category`, `amount_minor`,
  `tax_minor`, `rate_milli NULL`, `jurisdiction NULL`, `taxability`, `rate_id NULL REFERENCES phis.tax_rates`.

### `phis.tax_operations`

- `id UUID`, `site_id`, `consumer_addon_id`, `(site_id, profile_key)`, `action` (`record`, `reverse`, `reinstate`),
  `idempotency_key` (unique per Site, consumer and action), `request JSONB`, `transaction_id UNIQUE` (reserved
  before the engine is asked), `calculation_id` (exactly for `record`) or `reverses_id` (exactly for `reverse` and `reinstate`),
  `command JSONB` (`{ provider, lines, reference, postedAt, mode, payment }`: the stored provider command
  without its signal, a reversal's split lines, and the payment Core records or reverses for -- `{ paymentId,
  refundId, mode, instrumentCountry }`, `null` for a consumer's own operation; Core's keys are
  `phis:payment:<id>:<attempt>` and `phis:refund:<id>:<attempt>`), `provider_idempotency_key`, `state` (`reserved`, `pending`,
  `succeeded`, `failed`, `indeterminate`), `error_code`, `binding`, `created_at`, `updated_at`.
- One calculation records once: a partial unique index on `calculation_id` where `action = 'record'` and the
  operation has not failed. Index of unresolved operations for `taxes.operations.recover`.

### Existing databases (taxes:v1, stage A)

No `ALTER` ships before v1. The tables above are new; an existing database receives them by hand, as the
serving role, with the prepared, transactional `40-taxes.sql` (only `CREATE ... IF NOT EXISTS`, ending with
`OWNER TO CURRENT_USER` for each table; safe to run twice). The development database received it on
2026-12-06.

### Existing databases (taxes:v1, stage B: payments under `stated`)

`50-taxes-payments.sql`, as the serving role, transactional and safe to run twice, after `30-`, `31-` and
`40-`: widens `payment_record_tasks_kind_check` by `tax`, adds `payment_record_tasks.fact_at` (existing rows
take their `created_at`) and `payment_record_tasks_site_kind_idx`, creates `payments_stated_calculation_idx`,
adds `billing_documents_tax_transaction_id_fkey`, and gives every stored tax operation's `command` its
`payment: null`. It creates no table. The development database received it on 2026-12-06.

## Content and Translation Model

- The global `tr_*` tables hold Core text, package and preset text, and global label sets that are not tied to any Site.
- Site-facing content uses `tr_site_*` and must be isolated per site.
- `tr_site_msg` is a translation anchor table, not a full content table.
- `tr_site_lang` stores translated variants for a site-specific source message. A non-null
  `source_hash` marks an exact, protected external-source variant; ordinary editable translations use
  `NULL`.
- `tr_site_*` carries `site_id` isolation at the message level so different Sites can safely reuse the
  same canonical source text and context values even when their immutable source locales differ.

Recommended structure:

- `sites`
  - technical site registry with integer `id` and stable `key`
- `site_content`
  - one row per content entity
  - includes fields such as `site_id`, `type`, `slug`, `status`, `current_version_id`, `published_version_id`, `published_at`, and `sort_order`
- `site_content_versions`
  - one row per content version
  - carries version-scoped metadata and authoring history
- `site_content_version_text`
  - one row per translated content field on a specific version
  - links `version_id` and `field_name` to a `msg_id` in `tr_site_msg`

Example usage:

- a `news` entry lives in `site_content`
- its concrete editorial state lives in `site_content_versions`
- its `title`, `subtitle`, and `content` live as separate rows in `site_content_version_text`
- each of those rows points to one `tr_site_msg` row containing the canonical Site-source text
- translated output is resolved through `tr_site_lang`
- an `asset` entry lives in `site_content`
- the `asset_id` of each of its versions points to `media_assets`
- its `title`, `alt`, and `caption` live as separate rows in `site_content_version_text`

Design decision:

- keep `tr_site_msg` small and focused on source text plus translation identity
- keep business fields such as `type`, `slug`, publish state, and ordering in dedicated content tables
- use `ctx` consistently per entity field
- for content entities, stable structural keys are acceptable, for example `news:42:title`, `news:42:subtitle`, `blog:17:body`
- for human-facing translated copy that benefits from better translation context, prefer short natural-language context phrases over machine-style keys
- examples for email/template translation context:
  - `registration verification email subject`
  - `registration verification email body`
  - `registration welcome email subject`
  - `registration welcome email body`
- prefer natural-language context phrases when DeepL translation quality is the priority; use machine-like keys only where storage/disambiguation is the main concern
- global canonical source remains English; each Site has one immutable configured source locale
