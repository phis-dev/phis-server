CREATE SCHEMA IF NOT EXISTS phis;

-- Substring search for Add-on tables. An Add-on declares a text index and Core builds a trigram one
-- from it, which is what turns `contains` from a table scan into a lookup: measured on 200,000 rows,
-- 72 ms without and 0.5 ms with. The extension is database-wide rather than per schema, so it belongs
-- here rather than beside the index that needs it. An installation whose provider forbids it still
-- runs -- the index is what is missing, not the search, and `phis addon check` says which Add-ons pay
-- for that.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS phis.sites (
  id SMALLSERIAL PRIMARY KEY,
  key VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(128) NOT NULL,
  hostname VARCHAR(255) NOT NULL UNIQUE,
  default_locale VARCHAR(8) NOT NULL DEFAULT 'en',
  available_locales VARCHAR(8)[] NOT NULL DEFAULT ARRAY['en']::VARCHAR(8)[],
  -- The IANA zone every date and time of the Site is shown in, on the server and in the browser alike.
  time_zone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  -- How many whole days an entitlement bound to a subscription goes on counting after its paid period, as
  -- long as the subscription has not ended (entitlements:v1). 0 ends it with the period.
  -- How many whole days the Site keeps its users:v1 access log (`users_access_log`): every answer that
  -- carried a person's data to an Add-on. The Core job `users-access-log.prune` drops older rows.
  users_access_log_days SMALLINT NOT NULL DEFAULT 90 CHECK (users_access_log_days BETWEEN 1 AND 3650),
  flags INT NOT NULL DEFAULT 0,
  theme JSONB NOT NULL DEFAULT '{}'::jsonb,
  public_base_url VARCHAR(512) NOT NULL,
  mail_from VARCHAR(320) NOT NULL,
  mail_from_name VARCHAR(160) NOT NULL,
  support_email VARCHAR(320) NOT NULL,
  contact_recipient VARCHAR(320) NOT NULL,
  form_guard_secret CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phis.user_accounts (
  id SERIAL PRIMARY KEY,
  preferred_locale VARCHAR(8) NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phis.user_emails (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  email_normalized VARCHAR(320) NOT NULL UNIQUE,
  verified_at TIMESTAMPTZ NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  source SMALLINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_emails_source_check CHECK (source IN (1, 2, 3, 4, 5, 9, 20, 21, 22, 23))
);

-- One primary address per account, and the mark is bit 0 of `flags` (PhiUserEmailFlag.Primary).
-- The index is what enforces the rule rather than merely finding the row, so the bit position it names
-- is fixed for good: moved, the constraint would go on guarding something else without saying so.
CREATE UNIQUE INDEX IF NOT EXISTS user_emails_primary_user_idx
  ON phis.user_emails (user_id)
  WHERE (flags & 1) <> 0;

CREATE INDEX IF NOT EXISTS user_emails_user_id_idx
  ON phis.user_emails (user_id);

CREATE OR REPLACE VIEW phis.user_account_directory AS
SELECT
  account.id,
  email.email_normalized
FROM phis.user_accounts AS account
LEFT JOIN LATERAL (
  SELECT candidate.email_normalized
  FROM phis.user_emails AS candidate
  WHERE candidate.user_id = account.id
  ORDER BY (candidate.flags & 1) DESC, candidate.verified_at DESC, candidate.id ASC
  LIMIT 1
) AS email ON TRUE;

CREATE TABLE IF NOT EXISTS phis.user_password_credentials (
  user_id INT PRIMARY KEY REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  password_hash TEXT NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phis.user_auth_identities (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  issuer VARCHAR(512) NOT NULL,
  subject VARCHAR(512) NOT NULL,
  provider_key VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NULL,
  CONSTRAINT user_auth_identities_issuer_subject_unique UNIQUE (issuer, subject)
);

CREATE INDEX IF NOT EXISTS user_auth_identities_user_id_idx
  ON phis.user_auth_identities (user_id);

CREATE TABLE IF NOT EXISTS phis.user_profiles (
  user_id INT PRIMARY KEY REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  first_name VARCHAR(128) NOT NULL,
  last_name VARCHAR(128) NOT NULL,
  -- The name a person is shown under where others see them -- a byline, a conversation. Optional; the
  -- first and last name stand in for it, and an e-mail address never does.
  display_name VARCHAR(128) NULL,
  company_name VARCHAR(256) NULL,
  -- Business telephone and mobile number as the person typed them, valid on every Site as the names are
  -- (users:v1 `phone`). The digits-only forms are derived, never written, and are what a search matches.
  phone VARCHAR(64) NULL,
  mobile VARCHAR(64) NULL,
  phone_digits VARCHAR(64) GENERATED ALWAYS AS (NULLIF(regexp_replace(phone, '[^0-9]', '', 'g'), '')) STORED,
  mobile_digits VARCHAR(64) GENERATED ALWAYS AS (NULLIF(regexp_replace(mobile, '[^0-9]', '', 'g'), '')) STORED,
  fax VARCHAR(64) NULL,
  address_1 VARCHAR(255) NULL,
  address_2 VARCHAR(255) NULL,
  postal_code VARCHAR(32) NULL,
  city VARCHAR(128) NULL,
  province VARCHAR(128) NULL,
  country_code CHAR(2) NULL,
  -- What a profile says about a person beyond the fields above (a biography, later). Nothing reads it yet.
  meta JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phis.user_site_memberships (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  user_site_flags INT NOT NULL DEFAULT 0,
  authorization_revision INT NOT NULL DEFAULT 0,
  last_login_at TIMESTAMPTZ NULL,
  module_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_site_memberships_user_site_unique UNIQUE (user_id, site_id),
  CONSTRAINT user_site_memberships_authorization_revision_check
    CHECK (authorization_revision >= 0),
  CONSTRAINT user_site_memberships_module_state_check
    CHECK (jsonb_typeof(module_state) = 'object')
);

CREATE INDEX IF NOT EXISTS user_site_memberships_site_id_idx
  ON phis.user_site_memberships (site_id);

CREATE TABLE IF NOT EXISTS phis.user_site_role_claims (
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  provider_id VARCHAR(255) NOT NULL,
  role_flags INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, site_id, provider_id),
  CONSTRAINT user_site_role_claims_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT user_site_role_claims_provider_id_check
    CHECK (provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT user_site_role_claims_role_flags_check CHECK (role_flags > 0)
);

CREATE INDEX IF NOT EXISTS user_site_role_claims_site_id_idx
  ON phis.user_site_role_claims (site_id);

CREATE TABLE IF NOT EXISTS phis.site_groups (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  provider_id VARCHAR(255) NOT NULL,
  key VARCHAR(160) NOT NULL,
  name VARCHAR(255) NOT NULL,
  -- What the group is (`PhiSiteGroupKind`: Team 1, Company 2, Project 3), stated by whoever creates it and
  -- never changed afterwards. No CHECK on the list: Core checks the value where a group is created, and a
  -- value this build does not know carries no rights (only a Team carries any). See
  -- GROUPS_AND_STORAGE.md, "Group kinds".
  kind SMALLINT NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  -- Retirement, which replaces deleting a group: the row and its key stay, and a retired group grants
  -- nothing. `updated_at` cannot answer "since when", as every later edit overwrites it.
  -- See GROUPS_AND_STORAGE.md, "Retiring a group".
  retired_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_groups_provider_id_check
    CHECK (provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT site_groups_key_check CHECK (key ~ '^[a-z0-9][a-z0-9._-]{0,159}$'),
  CONSTRAINT site_groups_site_provider_key_unique UNIQUE (site_id, provider_id, key),
  CONSTRAINT site_groups_id_site_unique UNIQUE (id, site_id)
);

CREATE INDEX IF NOT EXISTS site_groups_site_name_idx
  ON phis.site_groups (site_id, LOWER(name), id);

CREATE TABLE IF NOT EXISTS phis.site_group_members (
  group_id INT NOT NULL,
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  source_provider_id VARCHAR(255) NOT NULL,
  source_connection_key VARCHAR(160) NOT NULL DEFAULT 'local',
  source_binding_or_assertion_key VARCHAR(512) NOT NULL,
  membership_flags SMALLINT NOT NULL,
  valid_until TIMESTAMPTZ NULL,
  provider_revision VARCHAR(255) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (
    group_id,
    user_id,
    source_provider_id,
    source_connection_key,
    source_binding_or_assertion_key
  ),
  CONSTRAINT site_group_members_group_site_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_group_members_user_site_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_group_members_source_provider_id_check
    CHECK (source_provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  -- The four cumulative levels: Member 1, Author 3, Editor 7, Manager 15. Each bit requires every bit
  -- below it, so a level that skips a rung cannot be stored at all.
  CONSTRAINT site_group_members_flags_check
    CHECK (membership_flags > 0 AND membership_flags <= 15 AND
      (membership_flags & 8 = 0 OR membership_flags & 7 = 7) AND
      (membership_flags & 4 = 0 OR membership_flags & 3 = 3) AND
      (membership_flags & 2 = 0 OR membership_flags & 1 = 1))
);

CREATE INDEX IF NOT EXISTS site_group_members_site_user_idx
  ON phis.site_group_members (site_id, user_id, group_id);

CREATE INDEX IF NOT EXISTS site_group_members_effective_idx
  ON phis.site_group_members (site_id, group_id, user_id, valid_until);

-- One group nested into another: every member of `member_group_id` (B) is a member of `group_id` (A) at
-- `membership_flags`, the edge's own level and never the member's level in B -- at most Editor, because an
-- edge hands out reach and never the Manager level that administers people. The relation is directed and
-- works upward; nothing here is called a parent. Effective membership stays flat: Core writes what an edge
-- implies into `site_group_members` as rows of its own (`source_connection_key` 'nested', binding
-- `group:<B>`) whenever a membership, an edge or a retirement changes, and the read path never walks this
-- table. `provider_id` is who wrote the edge: Core, or the Add-on that owns both groups. Edges outlive
-- retirement as memberships do, so a group put back in service brings its nesting back.
-- See GROUPS_AND_STORAGE.md, "Nested groups" (owner, 2026-12-13).
CREATE TABLE IF NOT EXISTS phis.site_group_edges (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  group_id INT NOT NULL,
  member_group_id INT NOT NULL,
  provider_id VARCHAR(255) NOT NULL,
  membership_flags SMALLINT NOT NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_group_edges_group_site_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_group_edges_member_group_site_fk
    FOREIGN KEY (member_group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_group_edges_provider_id_check
    CHECK (provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  -- Member, Author, Editor: never Manager.
  CONSTRAINT site_group_edges_flags_check CHECK (membership_flags IN (1, 3, 7)),
  CONSTRAINT site_group_edges_not_self_check CHECK (group_id <> member_group_id),
  CONSTRAINT site_group_edges_unique UNIQUE (site_id, group_id, member_group_id)
);

-- The upward walk: which groups a group is a member of.
CREATE INDEX IF NOT EXISTS site_group_edges_member_idx
  ON phis.site_group_edges (site_id, member_group_id);

-- What one person holds on one ladder of one Site: a level (Member 1, Author 3, Editor 7, Manager 15) and
-- duty bits beside it (`PhiLadderGrant`, AUTHORIZATION.md, "Levels and duties").
--
-- `ladder_key` is the ladder's key and deliberately no foreign key: an Add-on's ladder is keyed by its id
-- (`@phis/shop`), and a ladder Core may keep later by Core's provider with a qualifier
-- (`@phis/server/core:accounting`), which no catalog row stands for. Which ladders count is the manifest's
-- and the Site's question, answered where the grant is read; a grant of an Add-on the Site does not run
-- counts for nothing and is removed with the Add-on (`phis addon purge`).
CREATE TABLE IF NOT EXISTS phis.site_ladder_grants (
  site_id SMALLINT NOT NULL,
  user_id INT NOT NULL,
  ladder_key VARCHAR(255) NOT NULL,
  level SMALLINT NOT NULL,
  -- Duty bits (`1 << bit`, bits 0 to 4); 0 for none.
  duties SMALLINT NOT NULL DEFAULT 0,
  granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, user_id, ladder_key),
  CONSTRAINT site_ladder_grants_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_ladder_grants_ladder_key_check
    CHECK (ladder_key ~ '^@[^/:[:space:]]+/[^/:[:space:]]+(/[^/:[:space:]]+)*(:[a-z][a-z0-9-]{0,63})?$'),
  CONSTRAINT site_ladder_grants_level_check CHECK (level IN (1, 3, 7, 15)),
  CONSTRAINT site_ladder_grants_duties_check CHECK (duties BETWEEN 0 AND 31)
);

-- "Who stands on this ladder", for the Add-on's grant page and the user list's ladder filter.
CREATE INDEX IF NOT EXISTS site_ladder_grants_site_ladder_idx
  ON phis.site_ladder_grants (site_id, ladder_key);

-- The Core roles a Team carries for every member, whatever their level in it (`PhiTeamGrants.coreRoleFlags`).
-- Never Admin (1) or Maintainer (16): those are only ever an account's own. Granted by the Admin alone.
-- Counts only while the group is a Team (`kind` 1) and in service; see `phiEffectiveCoreRoleFlagsSql`.
CREATE TABLE IF NOT EXISTS phis.site_team_core_roles (
  group_id INT PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  role_flags INT NOT NULL,
  granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_team_core_roles_group_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_team_core_roles_flags_check
    CHECK (role_flags > 0 AND role_flags <= 255 AND (role_flags & 17) = 0)
);

CREATE INDEX IF NOT EXISTS site_team_core_roles_site_idx
  ON phis.site_team_core_roles (site_id);

-- What a Team carries on one ladder (`PhiTeamLadderGrant`): a highest level, at most Editor. A member holds
-- the lower of it and their own level in the Team. Same `ladder_key` rule as `site_ladder_grants`.
CREATE TABLE IF NOT EXISTS phis.site_team_ladder_grants (
  group_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  ladder_key VARCHAR(255) NOT NULL,
  max_level SMALLINT NOT NULL,
  granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, ladder_key),
  CONSTRAINT site_team_ladder_grants_group_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_team_ladder_grants_ladder_key_check
    CHECK (ladder_key ~ '^@[^/:[:space:]]+/[^/:[:space:]]+(/[^/:[:space:]]+)*(:[a-z][a-z0-9-]{0,63})?$'),
  CONSTRAINT site_team_ladder_grants_max_level_check CHECK (max_level IN (1, 3, 7))
);

CREATE INDEX IF NOT EXISTS site_team_ladder_grants_site_ladder_idx
  ON phis.site_team_ladder_grants (site_id, ladder_key);

-- One duty a Team carries on a ladder, held by members whose level in the Team is at least
-- `min_team_level` (`PhiTeamDutyGrant`). The Team level is what is compared, not the capped ladder level.
CREATE TABLE IF NOT EXISTS phis.site_team_ladder_duties (
  group_id INT NOT NULL,
  ladder_key VARCHAR(255) NOT NULL,
  duty SMALLINT NOT NULL,
  min_team_level SMALLINT NOT NULL,
  PRIMARY KEY (group_id, ladder_key, duty),
  CONSTRAINT site_team_ladder_duties_grant_fk
    FOREIGN KEY (group_id, ladder_key)
    REFERENCES phis.site_team_ladder_grants (group_id, ladder_key)
    ON DELETE CASCADE,
  CONSTRAINT site_team_ladder_duties_duty_check CHECK (duty BETWEEN 0 AND 4),
  CONSTRAINT site_team_ladder_duties_min_level_check CHECK (min_team_level IN (1, 3, 7, 15))
);

-- An invitation into a group of any kind, by e-mail address (`PhiGroupInvitationInput`). The token is handed
-- out once, in the mail, and kept only as its SHA-256 (hex). The inviter is always answered "sent", whether or
-- not an account has the address (no enumeration: accounts are the installation's, not the Site's).
--
-- `state`: 1 sent (waiting for the person), 2 joined (accepted and in the group), 3 requested (Team only: an
-- existing account that is not Staff accepted; the Site's Maintainer or Admin decides --
-- `PhiTeamJoinRequest`), 4 approved (that request granted), 5 declined (that request refused), 6 revoked
-- (withdrawn before it was accepted). Expiry is `expires_at`, not a state: an invitation past it is not
-- accepted any more. Finished rows are deleted after 30 days (`group-invitations.prune`).
CREATE TABLE IF NOT EXISTS phis.site_group_invitations (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  group_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  email_normalized VARCHAR(254) NOT NULL,
  -- The group level the person joins at: Member 1, Author 3 or Editor 7.
  level SMALLINT NOT NULL,
  invited_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  state SMALLINT NOT NULL DEFAULT 1,
  -- The account that accepted, set on acceptance (joined or requested).
  accepted_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  requested_at TIMESTAMPTZ NULL,
  decided_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_group_invitations_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT site_group_invitations_group_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT site_group_invitations_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT site_group_invitations_level_check CHECK (level IN (1, 3, 7)),
  CONSTRAINT site_group_invitations_state_check CHECK (state BETWEEN 1 AND 6)
);

-- The open requests of a Site, which its Maintainer and Admin decide.
CREATE INDEX IF NOT EXISTS site_group_invitations_site_state_idx
  ON phis.site_group_invitations (site_id, state, requested_at);

CREATE INDEX IF NOT EXISTS site_group_invitations_group_idx
  ON phis.site_group_invitations (site_id, group_id, created_at);

CREATE TABLE IF NOT EXISTS phis.directory_connections (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  provider_id VARCHAR(255) NOT NULL,
  connection_key VARCHAR(160) NOT NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_reference VARCHAR(512) NULL,
  state SMALLINT NOT NULL DEFAULT 1,
  max_staleness_seconds INT NOT NULL DEFAULT 86400,
  provider_revision VARCHAR(255) NULL,
  cursor JSONB NULL,
  last_completed_at TIMESTAMPTZ NULL,
  last_error_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT directory_connections_provider_id_check
    CHECK (provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT directory_connections_config_check CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT directory_connections_site_provider_key_unique
    UNIQUE (site_id, provider_id, connection_key)
);

CREATE TABLE IF NOT EXISTS phis.directory_user_bindings (
  site_id SMALLINT NOT NULL,
  user_id INT NOT NULL,
  provider_id VARCHAR(255) NOT NULL,
  connection_key VARCHAR(160) NOT NULL,
  external_subject VARCHAR(512) NOT NULL,
  status SMALLINT NOT NULL DEFAULT 1,
  provider_revision VARCHAR(255) NULL,
  last_observed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, provider_id, connection_key, external_subject),
  CONSTRAINT directory_user_bindings_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT directory_user_bindings_connection_fk
    FOREIGN KEY (site_id, provider_id, connection_key)
    REFERENCES phis.directory_connections (site_id, provider_id, connection_key)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS phis.directory_group_bindings (
  site_id SMALLINT NOT NULL,
  group_id INT NOT NULL,
  provider_id VARCHAR(255) NOT NULL,
  connection_key VARCHAR(160) NOT NULL,
  external_subject VARCHAR(512) NOT NULL,
  status SMALLINT NOT NULL DEFAULT 1,
  provider_revision VARCHAR(255) NULL,
  last_observed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, provider_id, connection_key, external_subject),
  CONSTRAINT directory_group_bindings_group_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT directory_group_bindings_connection_fk
    FOREIGN KEY (site_id, provider_id, connection_key)
    REFERENCES phis.directory_connections (site_id, provider_id, connection_key)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS phis.media_storage_profiles (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  key VARCHAR(160) NOT NULL,
  provider_id VARCHAR(255) NOT NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_reference VARCHAR(512) NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  probe JSONB NULL,
  probed_at TIMESTAMPTZ NULL,
  checksum_algorithm VARCHAR(24) NULL,
  CONSTRAINT media_storage_profiles_provider_id_check
    CHECK (provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT media_storage_profiles_config_check CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT media_storage_profiles_site_key_unique UNIQUE (site_id, key),
  CONSTRAINT media_storage_profiles_id_site_unique UNIQUE (id, site_id)
);

-- A Site's CDN: one bucket (a Storage Profile flagged Cdn) whose files are served from a host of their
-- own. Files reach the catalogue below by `phis cdn publish`, a Maintainer's upload on the CDN page or an
-- Add-on's `cdn-publish:v1`, all through one pipeline (src/lib/cdn-publish.mts); a key is
-- <name>/<version>/<file> and is never written twice. See GROUPS_AND_STORAGE.md, "A Site's CDN".
CREATE TABLE IF NOT EXISTS phis.site_cdns (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  storage_profile_id INT NOT NULL,
  public_base_url VARCHAR(512) NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Paid downloads: the Storage Profile of the private bucket that holds Private files (a second Cdn
  -- Profile, never the public one) and the reference of the secret the CDN host checks minted addresses
  -- with (a `phis.server_secrets` reference, never the value). Both or neither: `phis cdn attach
  -- --private-profile` sets the two together.
  private_storage_profile_id INT NULL,
  signing_secret_reference VARCHAR(512) NULL,
  -- The hosts an Add-on's `cdn-publish:v1` may import from or link to (lowercase, exact); every hop of an
  -- import is checked against it. Written only by `phis cdn import-hosts` on the Core host.
  import_hosts TEXT[] NOT NULL DEFAULT '{}',
  -- NO ACTION, not RESTRICT: removing the Site removes both in one statement, and only removing the
  -- Profile on its own is refused.
  CONSTRAINT site_cdns_profile_fk FOREIGN KEY (storage_profile_id, site_id)
    REFERENCES phis.media_storage_profiles(id, site_id),
  CONSTRAINT site_cdns_private_profile_fk FOREIGN KEY (private_storage_profile_id, site_id)
    REFERENCES phis.media_storage_profiles(id, site_id),
  CONSTRAINT site_cdns_public_base_url_check CHECK (public_base_url ~ '^https://[^/?#]+(/[^?#]*[^/?#])?$'),
  CONSTRAINT site_cdns_private_check CHECK (
    (private_storage_profile_id IS NULL AND signing_secret_reference IS NULL) OR
    (private_storage_profile_id IS NOT NULL AND signing_secret_reference IS NOT NULL
      AND private_storage_profile_id <> storage_profile_id)
  )
);

CREATE TABLE IF NOT EXISTS phis.site_cdn_files (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.site_cdns(site_id) ON DELETE CASCADE,
  object_key VARCHAR(620) NOT NULL,
  name VARCHAR(200) NOT NULL,
  version VARCHAR(200) NOT NULL,
  file_name VARCHAR(200) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  content_type VARCHAR(255) NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_cdn_files_key_unique UNIQUE (site_id, object_key),
  CONSTRAINT site_cdn_files_key_check CHECK (object_key = name || '/' || version || '/' || file_name),
  CONSTRAINT site_cdn_files_size_check CHECK (size_bytes >= 0),
  CONSTRAINT site_cdn_files_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS site_cdn_files_name_idx ON phis.site_cdn_files (site_id, name, published_at DESC);

-- `flags`: the state in bits 0-7 (Withdrawn 1, Deleted 2, Linked 4, Private 8), the operating systems in
-- bits 8-15 and the architectures in bits 16-23 (`PhisCdnFileOs`/`PhisCdnFileArch` shifted,
-- src/lib/cdn-core.ts). A Linked row's bytes are not in the bucket: Core records the entry, its source
-- keeps the file. A Private row's bytes are in the private bucket (`site_cdns.private_storage_profile_id`),
-- it has at least one row in `site_cdn_file_requirements`, and only a minted address reaches it; the
-- contract's `PhisCdnFileFlag.Private` is mapped to this bit at the edge. A Private row is never Linked.

-- Where a catalogued file came from. One row per file, written in the statement that writes the file.
-- origin: 1 the operator's CLI (publish, check --adopt), 2 a Maintainer's upload, 3 an Add-on.
CREATE TABLE IF NOT EXISTS phis.site_cdn_file_origins (
  file_id BIGINT PRIMARY KEY REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE,
  origin SMALLINT NOT NULL,
  addon_id VARCHAR(255) NULL,
  actor_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  -- What an Add-on's file was fetched from, or links to; null for bytes it put itself (`cdn-publish:v1` put).
  source_url TEXT NULL,
  CONSTRAINT site_cdn_file_origins_origin_check CHECK (
    (origin = 1 AND addon_id IS NULL AND source_url IS NULL) OR
    (origin = 2 AND addon_id IS NULL AND source_url IS NULL) OR
    (origin = 3 AND addon_id IS NOT NULL AND actor_user_id IS NULL)
  )
);

-- What a Private file requires is `phis.site_cdn_file_requirements`, created after `phis.products`.

-- One row per address Core minted for a Private file (`cdn-deliver:v1`): Core's own count of who was
-- handed which file. `subject` is the entitlement subject the address was minted for, `addon_id` the
-- Add-on whose route asked, `nonce` the value the address carries and the CDN host logs (no address and no
-- signature is stored). flags: 1 = Resume, a continuation of a transfer already started, logged and not
-- counted (`PhisCdnMintFlag.Resume`). No foreign key on the subject or the Add-on: the record outlives both.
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

-- `grantCounts` and `phis cdn grants` per file, newest first; the retention prune walks minted_at.
CREATE INDEX IF NOT EXISTS site_cdn_grants_file_idx ON phis.site_cdn_grants (site_id, file_id, minted_at DESC);
CREATE INDEX IF NOT EXISTS site_cdn_grants_minted_idx ON phis.site_cdn_grants (minted_at);

-- An upload into the CDN that is not finished: a Maintainer's from the CDN page (origin 2) and an
-- Add-on's import or put (origin 3, source_url null for a put) alike. The CLI keeps its own resume state beside the stage.
-- status: 1 pending, 2 uploading, 3 hashing, 4 published, 5 failed, 6 aborted; below 4 is open and holds
-- a reservation of size_bytes in the Site Space.
CREATE TABLE IF NOT EXISTS phis.site_cdn_uploads (
  token VARCHAR(128) PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.site_cdns(site_id) ON DELETE CASCADE,
  object_key VARCHAR(620) NOT NULL,
  name VARCHAR(200) NOT NULL,
  version VARCHAR(200) NOT NULL,
  file_name VARCHAR(200) NOT NULL,
  size_bytes BIGINT NOT NULL,
  content_type VARCHAR(255) NOT NULL,
  part_size_bytes BIGINT NOT NULL,
  -- A browser upload's SHA-256 per part, as lowercase hex in part order.
  part_sha256 JSONB NULL,
  -- An import's SHA-256 as its source stated it; null where the source states none.
  expected_sha256 CHAR(64) NULL,
  -- The platform bits the file is recorded with, laid out as in site_cdn_files.flags.
  file_flags INT NOT NULL DEFAULT 0,
  origin SMALLINT NOT NULL,
  actor_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  addon_id VARCHAR(255) NULL,
  source_url TEXT NULL,
  status SMALLINT NOT NULL,
  -- The Provider's name for a multipart assembly; null for a body of one part.
  provider_upload_id VARCHAR(512) NULL,
  error_code VARCHAR(48) NULL,
  error_message VARCHAR(1000) NULL,
  heartbeat_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_cdn_uploads_key_check CHECK (object_key = name || '/' || version || '/' || file_name),
  CONSTRAINT site_cdn_uploads_size_check CHECK (size_bytes > 0 AND part_size_bytes > 0),
  CONSTRAINT site_cdn_uploads_status_check CHECK (status BETWEEN 1 AND 6),
  CONSTRAINT site_cdn_uploads_sha256_check CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT site_cdn_uploads_origin_check CHECK (
    (origin = 2 AND addon_id IS NULL AND source_url IS NULL AND part_sha256 IS NOT NULL) OR
    (origin = 3 AND addon_id IS NOT NULL AND actor_user_id IS NULL AND part_sha256 IS NULL)
  )
);

-- At most one open upload per key, which is the lock: a second answers busy.
CREATE UNIQUE INDEX IF NOT EXISTS site_cdn_uploads_open_key_idx
  ON phis.site_cdn_uploads (site_id, object_key) WHERE status < 4;
CREATE INDEX IF NOT EXISTS site_cdn_uploads_status_idx ON phis.site_cdn_uploads (status, expires_at);

-- What this endpoint turned out to be able to do, established by `phis storage probe` rather than
-- declared by an operator. One adapter serves AWS, MinIO and Garage alike, and they do not agree on
-- everything -- so this is an observation with a date on it, not configuration, and it lives beside
-- `config` rather than inside it.
-- The digest this Profile records, chosen once from what the probe found the endpoint verifies.
-- Settled per Profile rather than per upload because duplicate detection compares digests, and two
-- objects are only comparable under the same algorithm: an adapter picking freshly on every plan would
-- split one Space's objects into cohorts that can never be told to be the same, and silently.
CREATE TABLE IF NOT EXISTS phis.site_media_config (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  default_user_quota_bytes BIGINT NULL,
  default_group_quota_bytes BIGINT NULL,
  -- The ceiling a group's Manager may not exceed for their own Group Space; NULL is no ceiling. Capacity
  -- delegated without one is not delegated capacity: an actor who can raise their own allowance has none.
  max_group_quota_bytes BIGINT NULL,
  -- The fourth kind. An Add-on's files live in a Space of their
  -- own precisely so that the Space's quota IS the Add-on's quota, which only works if that Space
  -- inherits a Site default like every other delegated Space rather than being born unlimited.
  default_addon_quota_bytes BIGINT NULL,
  flags INT NOT NULL DEFAULT 0,
  -- 128 MiB. Large enough for what a conversation carries -- a log, a recording of a fault, an
  -- archive of both -- and two orders of magnitude under what either delivery path can carry.
  max_object_bytes BIGINT NOT NULL DEFAULT 134217728,
  -- What a delegated Space accepts, derived from the active Modules on publish and never written by an
  -- administrator, exactly as `flags` is. Only a Module knows what its Space is for. The Site Space has
  -- no column here on purpose: its authority is PHI_ACCESS_SITE_MEDIA, a role rather than a list, and
  -- what a Site publishes includes binaries offered for download.
  user_space_content_kinds VARCHAR(32)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(32)[],
  group_space_content_kinds VARCHAR(32)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(32)[],
  -- The Storage Profiles a Site administrator may point Spaces at. Empty offers every Profile of the Site.
  allowed_storage_profile_ids INT[] NOT NULL DEFAULT ARRAY[]::INT[],
  -- Where a User or Group Space made from now on writes. NULL is the Site's Local Profile, which is what
  -- every Space was born on before this was administered. Existing Spaces keep theirs.
  default_user_storage_profile_id INT NULL REFERENCES phis.media_storage_profiles(id) ON DELETE SET NULL,
  default_group_storage_profile_id INT NULL REFERENCES phis.media_storage_profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_media_config_quota_check CHECK (
    (default_user_quota_bytes IS NULL OR default_user_quota_bytes >= 0) AND
    (default_group_quota_bytes IS NULL OR default_group_quota_bytes >= 0) AND
    (max_group_quota_bytes IS NULL OR max_group_quota_bytes >= 0) AND
    (default_addon_quota_bytes IS NULL OR default_addon_quota_bytes >= 0) AND
    max_object_bytes > 0
  )
);

CREATE TABLE IF NOT EXISTS phis.media_spaces (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  kind SMALLINT NOT NULL,
  user_id INT NULL,
  group_id INT NULL,
  -- The fourth kind's owner. An Add-on's files live in a Space of their own so that the Space's quota
  -- IS the Add-on's quota: one account over one set of bytes, rather than two that drift apart.
  addon_id VARCHAR(255) NULL,
  default_storage_profile_id INT NOT NULL,
  quota_bytes BIGINT NULL,
  used_bytes BIGINT NOT NULL DEFAULT 0,
  reserved_bytes BIGINT NOT NULL DEFAULT 0,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_spaces_storage_profile_fk
    FOREIGN KEY (default_storage_profile_id, site_id)
    REFERENCES phis.media_storage_profiles (id, site_id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT media_spaces_user_site_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  -- Deliberately NOT cascading: deleting a group would otherwise take its Space, folders and every
  -- Asset in it with no warning. What to do with the contents -- move, delete, keep -- is a decision
  -- for a person. Deferred rather than `RESTRICT` so a whole-Site delete still succeeds: the check runs
  -- at COMMIT, by which time every referrer is gone, while a lone group with content still fails.
  -- `NO ACTION` alone is not enough -- it is checked at the end of the sub-statement that deletes the
  -- referenced rows, so a cascade reaching the parent before its sibling branch still raises.
  CONSTRAINT media_spaces_group_site_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT media_spaces_owner_check CHECK (
    (kind = 1 AND user_id IS NULL AND group_id IS NULL AND addon_id IS NULL) OR
    (kind = 2 AND user_id IS NOT NULL AND group_id IS NULL AND addon_id IS NULL) OR
    (kind = 3 AND user_id IS NULL AND group_id IS NOT NULL AND addon_id IS NULL) OR
    (kind = 4 AND user_id IS NULL AND group_id IS NULL AND addon_id IS NOT NULL)
  ),
  CONSTRAINT media_spaces_quota_check CHECK (
    (quota_bytes IS NULL OR quota_bytes >= 0) AND used_bytes >= 0 AND reserved_bytes >= 0
  ),
  CONSTRAINT media_spaces_id_site_unique UNIQUE (id, site_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS media_spaces_site_unique_idx
  ON phis.media_spaces (site_id) WHERE kind = 1;
CREATE UNIQUE INDEX IF NOT EXISTS media_spaces_user_unique_idx
  ON phis.media_spaces (site_id, user_id) WHERE kind = 2;
CREATE UNIQUE INDEX IF NOT EXISTS media_spaces_group_unique_idx
  ON phis.media_spaces (site_id, group_id) WHERE kind = 3;

-- One Space per Add-on per Site, which is what makes "the Space's quota" and "the Add-on's quota" the
-- same sentence.
CREATE UNIQUE INDEX IF NOT EXISTS media_spaces_addon_unique_idx
  ON phis.media_spaces (site_id, addon_id) WHERE kind = 4;

-- The operator's limit on a Site's whole media library, over all its Spaces
-- (`phis site set --media-quota-bytes`). No row: no limit. No route writes it.
-- A reservation locks the row, so two uploads cannot both take the last room.
CREATE TABLE IF NOT EXISTS phis.site_media_limits (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  quota_bytes BIGINT NOT NULL CHECK (quota_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS media_spaces_site_idx ON phis.media_spaces (site_id);

CREATE TABLE IF NOT EXISTS phis.media_folders (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  space_id INT NOT NULL,
  parent_id INT NULL REFERENCES phis.media_folders(id) ON DELETE CASCADE,
  name VARCHAR(160) NOT NULL,
  sort_order SMALLINT NOT NULL DEFAULT 0,
  flags INT NOT NULL DEFAULT 0,
  -- Who made it; NULL for a Folder Core made, or whose maker's account is gone.
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_folders_space_site_fk
    FOREIGN KEY (space_id, site_id)
    REFERENCES phis.media_spaces (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT media_folders_id_space_unique UNIQUE (id, space_id)
);

CREATE INDEX IF NOT EXISTS media_folders_space_parent_idx
  ON phis.media_folders (space_id, parent_id, sort_order, id);
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_space_parent_name_unique_idx
  ON phis.media_folders (space_id, COALESCE(parent_id, 0), LOWER(name));

CREATE TABLE IF NOT EXISTS phis.media_assets (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  space_id INT NOT NULL,
  folder_id INT NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  -- Authority, and deliberately not the same column as `created_by_user_id`, which is history. An Asset
  -- handed over stays attributable to whoever brought it in while the person who may now delete it is
  -- someone else -- a receipt uploaded against an invoice must not remain the uploader's to remove.
  -- Both start equal and are free to diverge from the first handover onwards.
  owner_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  storage_profile_id INT NOT NULL,
  storage_key VARCHAR(512) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  content_type VARCHAR(128) NOT NULL,
  variant_version SMALLINT NULL,
  bytes BIGINT NULL,
  /*
   * The digest, and what produced it.
   *
   * Two columns rather than one named for an algorithm, because what lands here is not always the one
   * the name promises: an `ETag` is whatever the Provider chose to put in it, and Providers disagree --
   * MD5 for one, a digest of part digests for the same Provider above the single-request limit. A value
   * whose algorithm is unstated is a number the reader has to guess the meaning of, and guessing wrong
   * is how an MD5 gets compared against a SHA-256.
   */
  checksum_algorithm VARCHAR(24) NULL,
  checksum_value VARCHAR(128) NULL,
  CONSTRAINT media_assets_checksum_check CHECK (
    (checksum_algorithm IS NULL) = (checksum_value IS NULL)
  ),
  width SMALLINT NULL,
  height SMALLINT NULL,
  blur_data_url TEXT NULL,
  meta JSONB NULL,
  title VARCHAR(255) NULL,
  alt_text VARCHAR(255) NULL,
  lifecycle_status SMALLINT NOT NULL DEFAULT 1,
  delivery_policy SMALLINT NOT NULL DEFAULT 1,
  delivery_revision INT NOT NULL DEFAULT 1,
  presentation_flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_assets_space_site_fk
    FOREIGN KEY (space_id, site_id)
    REFERENCES phis.media_spaces (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT media_assets_folder_space_fk
    FOREIGN KEY (folder_id, space_id)
    REFERENCES phis.media_folders (id, space_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT media_assets_storage_profile_site_fk
    FOREIGN KEY (storage_profile_id, site_id)
    REFERENCES phis.media_storage_profiles (id, site_id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT media_assets_lifecycle_check CHECK (lifecycle_status IN (1, 2, 3, 4, 5)),
  CONSTRAINT media_assets_delivery_check CHECK (delivery_policy IN (1, 2, 3, 4, 5)),
  CONSTRAINT media_assets_delivery_revision_check CHECK (delivery_revision > 0),
  CONSTRAINT media_assets_id_site_unique UNIQUE (id, site_id),
  CONSTRAINT media_assets_storage_key_unique UNIQUE (storage_profile_id, storage_key)
);

CREATE INDEX IF NOT EXISTS media_assets_space_folder_created_idx
  ON phis.media_assets (space_id, folder_id, created_at DESC, id DESC);
/*
 * What duplicate detection compares, and the algorithms it is willing to believe.
 *
 * Restricted to the digests strong enough to answer "is this the same file". CRC is linear and MD5
 * collisions are a download, so either would let someone who may already write to a Space stop one
 * particular file from entering it -- a refused upload rather than a substituted one, but free to
 * avoid. Objects carrying a weaker digest are still fully verified; they are simply not compared.
 *
 * The algorithm is part of the key because two digests are only comparable under the same one. Without
 * it a Space whose Storage Profile changed would hold two sets of numbers answering different
 * questions, and the index would silently stop finding anything.
 *
 * `sha256-composite` belongs here for the same reason the other two do. It is SHA256 over the part
 * digests of a body divided by a fixed rule, which a browser can produce for a file too large to hash
 * whole -- Web Crypto has no incremental digest. Its value carries the division, so two of them are
 * comparable exactly when they describe the same division, and the algorithm list has to name it or the
 * query that reads these digests would run without an index on the very objects that are largest.
 */
CREATE INDEX IF NOT EXISTS media_assets_space_checksum_idx
  ON phis.media_assets (space_id, checksum_algorithm, checksum_value)
  WHERE checksum_value IS NOT NULL
    AND checksum_algorithm IN ('sha256', 'sha512', 'sha256-composite');
-- "what is mine in this Space", which is the question an Author's listing asks.
CREATE INDEX IF NOT EXISTS media_assets_space_owner_idx
  ON phis.media_assets (space_id, owner_user_id) WHERE owner_user_id IS NOT NULL;

-- Module media (design/MODULE_MEDIA.md): which Asset or Media Folder of a Site stands for a name a Module
-- package declares in its `package.json` (`phis.media`). A relation, not a stamp on the Asset: an
-- operator may point a name at an Asset of their own, and a row outlives what it pointed at and says
-- that it is gone (`asset_id` / `folder_id` NULL). `package_name` and `key` are the package's own names;
-- no foreign key reaches them, the installed packages are the catalogue.
-- flags: 1 = Bound (an operator pointed the name by hand; the import leaves the row alone).
-- `source_checksum` is the SHA-256 (lowercase hex) of the package file the Asset was last written
-- from, NULL while the name is bound by hand.
CREATE TABLE IF NOT EXISTS phis.site_module_media (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  package_name VARCHAR(255) NOT NULL,
  key VARCHAR(64) NOT NULL,
  asset_id INT NULL,
  source_checksum CHAR(64) NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, package_name, key),
  -- The composite reference keeps the Asset on the same Site, as `media_assets.folder_id` does for the
  -- Space; only the Asset column is cleared when the Asset is deleted, the Site column is the key's.
  CONSTRAINT site_module_media_asset_site_fk
    FOREIGN KEY (asset_id, site_id)
    REFERENCES phis.media_assets (id, site_id)
    ON DELETE SET NULL (asset_id),
  CONSTRAINT site_module_media_package_check CHECK (package_name <> ''),
  CONSTRAINT site_module_media_key_check CHECK (key ~ '^[a-z0-9][a-z0-9-]*$')
);

CREATE TABLE IF NOT EXISTS phis.site_module_media_folders (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  package_name VARCHAR(255) NOT NULL,
  key VARCHAR(64) NOT NULL,
  folder_id INT NULL REFERENCES phis.media_folders(id) ON DELETE SET NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, package_name, key),
  CONSTRAINT site_module_media_folders_package_check CHECK (package_name <> ''),
  CONSTRAINT site_module_media_folders_key_check CHECK (key ~ '^[a-z0-9][a-z0-9-]*$')
);

CREATE TABLE IF NOT EXISTS phis.site_module_products (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  package_name VARCHAR(255) NOT NULL,
  key VARCHAR(48) NOT NULL,
  -- The product the proposal became, under `@phis/products`; no foreign key, because the row outlives a
  -- product the Site removed, and that is exactly what keeps it from being made again.
  product_key VARCHAR(96) NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, package_name, key),
  CONSTRAINT site_module_products_package_check CHECK (package_name <> ''),
  CONSTRAINT site_module_products_key_check CHECK (key ~ '^[a-z][a-z0-9-]*$'),
  CONSTRAINT site_module_products_product_key_check CHECK (product_key ~ '^[a-z][a-z0-9.-]*$')
);

-- What the Site's packages propose, as `phis-site` last handed it to Core (`update`, `module products
-- sync`): the package's whole list, replaced on every hand-over, so a proposal the package dropped goes.
-- Core takes these when a Site Admin activates one of the package's Modules in the Builder (publishes an
-- Area's Module selection holding it), as that admin; a row stays after its proposal was taken, which
-- `site_module_products` records. `waiting_reason` and `waiting_detail` are what the last attempt there
-- answered for a proposal it could not take (`supplier_unavailable`, `media_missing`, `supplier_refused`),
-- NULL before any attempt and after a hand-over that changed the proposal; `phis-site module check` says them.
CREATE TABLE IF NOT EXISTS phis.site_module_product_proposals (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  package_name VARCHAR(255) NOT NULL,
  key VARCHAR(48) NOT NULL,
  proposal JSONB NOT NULL,
  waiting_reason VARCHAR(32) NULL,
  waiting_detail VARCHAR(1000) NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, package_name, key),
  CONSTRAINT site_module_product_proposals_package_check CHECK (package_name <> ''),
  CONSTRAINT site_module_product_proposals_key_check CHECK (key ~ '^[a-z][a-z0-9-]*$'),
  CONSTRAINT site_module_product_proposals_proposal_check CHECK (jsonb_typeof(proposal) = 'object')
);

CREATE TABLE IF NOT EXISTS phis.media_upload_sessions (
  token VARCHAR(128) PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  actor_user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  space_id INT NOT NULL,
  folder_id INT NULL,
  storage_profile_id INT NOT NULL,
  status SMALLINT NOT NULL,
  filename VARCHAR(255) NOT NULL,
  content_type VARCHAR(128) NOT NULL,
  size_bytes BIGINT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  /*
   * The digest, and what produced it.
   *
   * Two columns rather than one named for an algorithm, because what lands here is not always the one
   * the name promises: an `ETag` is whatever the Provider chose to put in it, and Providers disagree --
   * MD5 for one, a digest of part digests for the same Provider above the single-request limit. A value
   * whose algorithm is unstated is a number the reader has to guess the meaning of, and guessing wrong
   * is how an MD5 gets compared against a SHA-256.
   */
  checksum_algorithm VARCHAR(24) NULL,
  checksum_value VARCHAR(128) NULL,
  CONSTRAINT media_upload_sessions_checksum_check CHECK (
    (checksum_algorithm IS NULL) = (checksum_value IS NULL)
  ),
  meta JSONB NULL,
  presentation_flags INT NOT NULL DEFAULT 0,
  upload_plan_kind SMALLINT NOT NULL DEFAULT 1,
  /*
   * What this upload becomes once the bytes are there.
   *
   * One lifecycle, several endings. Core reserves, receives, measures and hashes without knowing who
   * asked; `purpose` is read at the last step to decide what row the finished object turns into -- a
   * Media Asset, or an Asset on an Add-on's row. A closed vocabulary and not a free label, so the
   * ending is a decision somebody made rather than a string that happened to be there.
   */
  purpose SMALLINT NOT NULL DEFAULT 1,
  /** What that ending needs to know. For an Add-on: which Add-on, which table, which row, which slot. */
  purpose_ref JSONB NULL,
  staging_storage_key VARCHAR(512) NOT NULL,
  final_storage_key VARCHAR(512) NULL,
  /*
   * The Provider's own handle on a body it is assembling from parts.
   *
   * Kept because the one thing a Client cannot be asked to do is report an upload it has stopped
   * existing to report. An abandoned multipart upload is billed until it is aborted and does not appear
   * in a listing, so whoever cleans up has to be able to name it without the browser that started it.
   */
  provider_upload_id VARCHAR(512) NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  /*
   * When the page delivering an assembly last said it still is.
   *
   * Renewed while parts are being sent, and only then. A session at `Pending` or `Uploading` whose page
   * fell silent -- a crashed tab, a killed browser, a power cut, none of which sends a beacon -- is told
   * apart by this from one with a page writing into it right now, and only the first may be continued.
   */
  heartbeat_at TIMESTAMPTZ NULL,
  uploaded_at TIMESTAMPTZ NULL,
  finalized_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_upload_sessions_space_site_fk
    FOREIGN KEY (space_id, site_id)
    REFERENCES phis.media_spaces (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT media_upload_sessions_folder_space_fk
    FOREIGN KEY (folder_id, space_id)
    REFERENCES phis.media_folders (id, space_id)
    ON DELETE SET NULL (folder_id),
  CONSTRAINT media_upload_sessions_profile_site_fk
    FOREIGN KEY (storage_profile_id, site_id)
    REFERENCES phis.media_storage_profiles (id, site_id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT media_upload_sessions_size_check CHECK (size_bytes > 0),
  CONSTRAINT media_upload_sessions_plan_kind_check CHECK (upload_plan_kind IN (1, 2, 3)),
  CONSTRAINT media_upload_sessions_provider_upload_id_check
    CHECK ((upload_plan_kind = 3) = (provider_upload_id IS NOT NULL)),
  CONSTRAINT media_upload_sessions_purpose_check CHECK (
    (purpose = 1 AND purpose_ref IS NULL) OR (purpose = 2 AND purpose_ref IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS media_upload_sessions_space_status_idx
  ON phis.media_upload_sessions (space_id, status, expires_at);
CREATE INDEX IF NOT EXISTS media_upload_sessions_actor_idx
  ON phis.media_upload_sessions (site_id, actor_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS phis.image_asset_variants (
  asset_id INT NOT NULL REFERENCES phis.media_assets(id) ON DELETE CASCADE,
  variant_key SMALLINT NOT NULL,
  storage_profile_id INT NOT NULL,
  storage_key VARCHAR(512) NOT NULL,
  content_type VARCHAR(128) NOT NULL,
  bytes BIGINT NULL,
  /*
   * The digest, and what produced it.
   *
   * Two columns rather than one named for an algorithm, because what lands here is not always the one
   * the name promises: an `ETag` is whatever the Provider chose to put in it, and Providers disagree --
   * MD5 for one, a digest of part digests for the same Provider above the single-request limit. A value
   * whose algorithm is unstated is a number the reader has to guess the meaning of, and guessing wrong
   * is how an MD5 gets compared against a SHA-256.
   */
  checksum_algorithm VARCHAR(24) NULL,
  checksum_value VARCHAR(128) NULL,
  CONSTRAINT image_asset_variants_checksum_check CHECK (
    (checksum_algorithm IS NULL) = (checksum_value IS NULL)
  ),
  width SMALLINT NOT NULL,
  height SMALLINT NOT NULL,
  blur_data_url TEXT NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (asset_id, variant_key),
  CONSTRAINT image_asset_variants_storage_profile_id_fkey
    FOREIGN KEY (storage_profile_id)
    REFERENCES phis.media_storage_profiles (id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT image_asset_variants_storage_unique UNIQUE (storage_profile_id, storage_key)
);

-- A typeface cut along one unicode range, produced on first request from the original the way an image
-- rendition is.
--
-- A table of its own rather than rows in `image_asset_variants`: that table's width and height are
-- NOT NULL for a reason `next/image` depends on, and its `variant_key` is a closed vocabulary where 0 is
-- a thumbnail -- sharing it would make a number mean one thing or another by a column of a different
-- table. `subset_key` follows `PhiFontSubsetKey` in `@phis/contracts/media`; `subset_version` is the
-- rule a cut was made under, and a cut made under an older one is made again rather than served.
CREATE TABLE IF NOT EXISTS phis.font_asset_subsets (
  asset_id INT NOT NULL REFERENCES phis.media_assets(id) ON DELETE CASCADE,
  subset_key SMALLINT NOT NULL,
  subset_version SMALLINT NOT NULL,
  storage_profile_id INT NOT NULL,
  storage_key VARCHAR(512) NOT NULL,
  content_type VARCHAR(128) NOT NULL,
  bytes BIGINT NULL,
  checksum_algorithm VARCHAR(24) NULL,
  checksum_value VARCHAR(128) NULL,
  CONSTRAINT font_asset_subsets_checksum_check CHECK (
    (checksum_algorithm IS NULL) = (checksum_value IS NULL)
  ),
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (asset_id, subset_key),
  CONSTRAINT font_asset_subsets_storage_profile_id_fkey
    FOREIGN KEY (storage_profile_id)
    REFERENCES phis.media_storage_profiles (id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT font_asset_subsets_storage_unique UNIQUE (storage_profile_id, storage_key)
);

-- The Asset a person shows as themselves on one Site.
--
-- Its own table rather than a column on `user_site_memberships`: an avatar is Site-scoped because the
-- Asset lives in that Site's User Space, and both halves of that are enforced structurally here -- the
-- membership pair and the Asset pair each carry their Site. A column on the membership row could not
-- express the second without widening a table every authorization read touches.
--
-- Deleting the picture removes the binding rather than blocking the delete: an avatar is a personal
-- setting, not a published reference, so `site_cms_references` and its RESTRICT do not apply.
CREATE TABLE IF NOT EXISTS phis.user_site_avatars (
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  asset_id INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, site_id),
  CONSTRAINT user_site_avatars_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT user_site_avatars_asset_site_fk
    FOREIGN KEY (asset_id, site_id)
    REFERENCES phis.media_assets (id, site_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS user_site_avatars_asset_idx
  ON phis.user_site_avatars (asset_id);

CREATE TABLE IF NOT EXISTS phis.site_auth_config (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  config_version SMALLINT NOT NULL DEFAULT 1,
  policy_revision INT NOT NULL DEFAULT 1,
  config JSONB NOT NULL DEFAULT '{
    "policy": {
      "registrationMode": "automatic",
      "existingAccountLinking": "verified-email-confirm",
      "allowPrivilegedAutoLink": false,
      "passwordPolicy": {"minLength": 10},
      "factorPolicy": {"rules": []},
      "recoveryPolicy": {"recoveryCodes": true},
      "sessionPolicy": {"lifetimeDays": 14},
      "allowedCallbackOrigins": []
    },
    "methods": [{
      "methodKey": "password",
      "stage": "primary",
      "installationKey": null,
      "enabled": true,
      "sortOrder": 10,
      "presentation": {"label": "Email and password"}
    }, {
      "methodKey": "passkey",
      "stage": "primary",
      "installationKey": null,
      "enabled": true,
      "sortOrder": 20,
      "presentation": {"label": "Passkey"}
    }, {
      "methodKey": "passkey",
      "stage": "second-factor",
      "installationKey": null,
      "enabled": true,
      "sortOrder": 20,
      "presentation": {"label": "Passkey"}
    }, {
      "methodKey": "totp",
      "stage": "second-factor",
      "installationKey": null,
      "enabled": true,
      "sortOrder": 10,
      "presentation": {"label": "Authenticator app"}
    }, {
      "methodKey": "email-otp",
      "stage": "second-factor",
      "installationKey": null,
      "enabled": true,
      "sortOrder": 30,
      "presentation": {"label": "Email code"}
    }],
    "providers": []
  }'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_auth_config_version_check CHECK (config_version = 1),
  CONSTRAINT site_auth_config_policy_revision_check CHECK (policy_revision > 0),
  CONSTRAINT site_auth_config_json_check CHECK (jsonb_typeof(config) = 'object')
);

CREATE TABLE IF NOT EXISTS phis.user_auth_factors (
  id UUID PRIMARY KEY,
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  factor_type SMALLINT NOT NULL,
  factor_key BYTEA NULL,
  factor_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_ciphertext BYTEA NULL,
  secret_iv BYTEA NULL,
  secret_auth_tag BYTEA NULL,
  label VARCHAR(128) NULL,
  confirmed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NULL,
  consumed_at TIMESTAMPTZ NULL,
  CONSTRAINT user_auth_factors_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT user_auth_factors_type_check
    CHECK (factor_type IN (1, 2, 3, 4)),
  CONSTRAINT user_auth_factors_data_check CHECK (jsonb_typeof(factor_data) = 'object'),
  CONSTRAINT user_auth_factors_secret_check CHECK (
    (factor_type = 2
      AND secret_ciphertext IS NOT NULL
      AND secret_iv IS NOT NULL
      AND secret_auth_tag IS NOT NULL
      AND factor_key IS NULL
      AND consumed_at IS NULL)
    OR
    (factor_type IN (1, 3)
      AND factor_key IS NOT NULL
      AND secret_ciphertext IS NULL
      AND secret_iv IS NULL
      AND secret_auth_tag IS NULL)
    OR
    -- The e-mail code: a switch, no secret. Its codes are `auth_email_codes`; it goes to the primary address.
    (factor_type = 4
      AND factor_key IS NULL
      AND secret_ciphertext IS NULL
      AND secret_iv IS NULL
      AND secret_auth_tag IS NULL
      AND consumed_at IS NULL
      AND confirmed_at IS NOT NULL)
  ),
  -- AES-256-GCM as `transaction-crypto.ts` writes it: a 12-byte initialization vector, a 16-byte tag.
  CONSTRAINT user_auth_factors_secret_size_check CHECK (
    octet_length(secret_iv) = 12 AND octet_length(secret_auth_tag) = 16
  ),
  -- A passkey carries what its assertions are checked against (`src/db/user-passkeys.ts`): the RP id it
  -- was registered for, the COSE public key and the WebAuthn user handle (base64url), the signature
  -- counter, the transports, and its BE/BS flags as bits (`PHI_PASSKEY_FLAGS`).
  CONSTRAINT user_auth_factors_passkey_data_check CHECK (
    factor_type <> 1 OR COALESCE(
      jsonb_typeof(factor_data->'rpId') = 'string'
      AND jsonb_typeof(factor_data->'publicKey') = 'string'
      AND jsonb_typeof(factor_data->'userHandle') = 'string'
      AND jsonb_typeof(factor_data->'signCount') = 'number'
      AND jsonb_typeof(factor_data->'transports') = 'array'
      AND jsonb_typeof(factor_data->'flags') = 'number',
      FALSE
    )
  ),
  -- A recovery code carries its place in its set of ten (`replaceRecoveryCodes`), 1 to 10, so the codes are
  -- shown and numbered in the order they were printed and a used one is named by its number.
  CONSTRAINT user_auth_factors_recovery_code_data_check CHECK (
    factor_type <> 3 OR CASE
      WHEN jsonb_typeof(factor_data->'position') = 'number'
        THEN (factor_data->>'position')::numeric IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10)
      ELSE FALSE
    END
  ),
  CONSTRAINT user_auth_factors_user_site_type_key_unique
    UNIQUE (user_id, site_id, factor_type, factor_key)
);

CREATE INDEX IF NOT EXISTS user_auth_factors_user_site_type_idx
  ON phis.user_auth_factors (user_id, site_id, factor_type);

CREATE UNIQUE INDEX IF NOT EXISTS user_auth_factors_passkey_key_unique_idx
  ON phis.user_auth_factors (factor_key)
  WHERE factor_type = 1;

CREATE UNIQUE INDEX IF NOT EXISTS user_auth_factors_recovery_code_position_unique_idx
  ON phis.user_auth_factors (user_id, site_id, (factor_data->'position'))
  WHERE factor_type = 3;

CREATE UNIQUE INDEX IF NOT EXISTS user_auth_factors_email_code_unique_idx
  ON phis.user_auth_factors (user_id, site_id)
  WHERE factor_type = 4;

CREATE TABLE IF NOT EXISTS phis.auth_transactions (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  provider_installation_key VARCHAR(64) NULL,
  user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  method_key VARCHAR(64) NOT NULL,
  stage VARCHAR(32) NOT NULL,
  state_hash BYTEA NOT NULL UNIQUE,
  nonce_hash BYTEA NULL,
  payload_ciphertext BYTEA NOT NULL,
  payload_iv BYTEA NOT NULL,
  payload_auth_tag BYTEA NOT NULL,
  next_path VARCHAR(1024) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT auth_transactions_stage_check
    CHECK (stage IN ('primary', 'second-factor', 'step-up', 'recovery')),
  -- SHA-256 digests, and AES-256-GCM as `transaction-crypto.ts` writes it: a 12-byte initialization
  -- vector, a 16-byte tag.
  CONSTRAINT auth_transactions_hash_check CHECK (
    octet_length(state_hash) = 32 AND (nonce_hash IS NULL OR octet_length(nonce_hash) = 32)
  ),
  CONSTRAINT auth_transactions_payload_size_check CHECK (
    octet_length(payload_iv) = 12 AND octet_length(payload_auth_tag) = 16
  )
);

CREATE INDEX IF NOT EXISTS auth_transactions_expires_at_idx
  ON phis.auth_transactions (expires_at);

CREATE TABLE IF NOT EXISTS phis.user_sessions (
  id UUID PRIMARY KEY,
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  session_secret_hash BYTEA NOT NULL,
  authenticated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assurance_level SMALLINT NOT NULL DEFAULT 1,
  auth_state SMALLINT NOT NULL DEFAULT 3,
  auth_policy_revision INT NOT NULL DEFAULT 1,
  auth_method_keys VARCHAR(64)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(64)[],
  next_path VARCHAR(1024) NOT NULL DEFAULT '/',
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ NULL,
  ip_address INET NULL,
  user_agent VARCHAR(512) NULL,
  -- The random id of the browser the session was signed in from (`phis_device` cookie). A completed
  -- sign-in revokes the user's other live sessions with the same id; NULL never matches.
  device_id UUID NULL,
  CONSTRAINT user_sessions_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  -- The SHA-256 of the secret half of the session cookie.
  CONSTRAINT user_sessions_secret_hash_check CHECK (octet_length(session_secret_hash) = 32),
  CONSTRAINT user_sessions_assurance_level_check CHECK (assurance_level >= 0),
  CONSTRAINT user_sessions_auth_state_check CHECK (auth_state IN (1, 2, 3)),
  -- `0` is "evaluated under nothing": a Core role change sets it, so the next read reevaluates the
  -- session whatever revision the Site policy is at.
  CONSTRAINT user_sessions_auth_policy_revision_check CHECK (auth_policy_revision >= 0)
);

CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx
  ON phis.user_sessions (user_id);

CREATE INDEX IF NOT EXISTS user_sessions_site_id_idx
  ON phis.user_sessions (site_id);

CREATE INDEX IF NOT EXISTS user_sessions_expires_at_idx
  ON phis.user_sessions (expires_at);

-- One live e-mail code per session and purpose (AUTHENTICATION.md, "Email codes"). purpose: 1 sign-in,
-- 2 enrolment, 3 proof. The payload is `{ code, address }`, AES-256-GCM as `transaction-crypto.ts` writes it.
CREATE TABLE IF NOT EXISTS phis.auth_email_codes (
  id UUID PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES phis.user_sessions(id) ON DELETE CASCADE,
  purpose SMALLINT NOT NULL,
  payload_ciphertext BYTEA NOT NULL,
  payload_iv BYTEA NOT NULL,
  payload_auth_tag BYTEA NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT auth_email_codes_session_purpose_unique UNIQUE (session_id, purpose),
  CONSTRAINT auth_email_codes_purpose_check CHECK (purpose IN (1, 2, 3)),
  CONSTRAINT auth_email_codes_attempts_check CHECK (attempts BETWEEN 0 AND 5),
  CONSTRAINT auth_email_codes_payload_size_check CHECK (
    octet_length(payload_iv) = 12 AND octet_length(payload_auth_tag) = 16
  ),
  CONSTRAINT auth_email_codes_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS auth_email_codes_expires_at_idx
  ON phis.auth_email_codes (expires_at);

-- A member's tokens (AUTHENTICATION.md, "Member tokens"): one Site, one person, scope bits
-- (PhiMemberTokenScope), never more than the person may. secret_hash: SHA-256 over the whole token text, so
-- no session cookie matches it. flags: 1 = issued by the operator.
CREATE TABLE IF NOT EXISTS phis.user_site_tokens (
  id UUID PRIMARY KEY,
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  secret_hash BYTEA NOT NULL,
  label VARCHAR(128) NOT NULL,
  scope_flags INT NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ NULL,
  last_used_address INET NULL,
  revoked_at TIMESTAMPTZ NULL,
  CONSTRAINT user_site_tokens_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT user_site_tokens_secret_hash_check CHECK (octet_length(secret_hash) = 32),
  CONSTRAINT user_site_tokens_scope_check CHECK (scope_flags > 0 AND (scope_flags & ~255) = 0),
  CONSTRAINT user_site_tokens_flags_check CHECK (flags >= 0 AND (flags & ~1) = 0),
  CONSTRAINT user_site_tokens_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS user_site_tokens_member_idx
  ON phis.user_site_tokens (site_id, user_id);

CREATE INDEX IF NOT EXISTS user_site_tokens_user_idx
  ON phis.user_site_tokens (user_id);

-- Add-ons a Site Admin asked the operator for. No reference to server_addons: it may not be installed yet.
-- flags (PhisSiteAddonRequestFlag): 1 fulfilled, 2 declined, 4 withdrawn; none: open.
CREATE TABLE IF NOT EXISTS phis.site_addon_requests (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL,
  requested_by INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  answer VARCHAR(500) NULL,
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ NULL,
  CONSTRAINT site_addon_requests_flags_check CHECK (flags IN (0, 1, 2, 4)),
  CONSTRAINT site_addon_requests_closed_check CHECK ((flags = 0) = (closed_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS site_addon_requests_open_unique
  ON phis.site_addon_requests (site_id, addon_id) WHERE closed_at IS NULL;

CREATE INDEX IF NOT EXISTS site_addon_requests_site_idx
  ON phis.site_addon_requests (site_id, created_at);

CREATE TABLE IF NOT EXISTS phis.user_password_reset_tokens (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  token_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_password_reset_tokens_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE,
  -- The SHA-256 of the token in the mailed link.
  CONSTRAINT user_password_reset_tokens_token_hash_check CHECK (octet_length(token_hash) = 32)
);

CREATE INDEX IF NOT EXISTS user_password_reset_tokens_user_id_idx
  ON phis.user_password_reset_tokens (user_id, site_id, expires_at DESC);

CREATE INDEX IF NOT EXISTS user_password_reset_tokens_site_id_idx
  ON phis.user_password_reset_tokens (site_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS phis.registration_intents (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  email VARCHAR(320) NULL,
  first_name VARCHAR(128) NULL,
  last_name VARCHAR(128) NULL,
  company_name VARCHAR(256) NULL,
  password_ciphertext BYTEA NULL,
  password_iv BYTEA NULL,
  password_auth_tag BYTEA NULL,
  locale VARCHAR(8) NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  status SMALLINT NOT NULL DEFAULT 0,
  verification_token_hash BYTEA NOT NULL,
  verification_token_expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ NULL,
  consumed_at TIMESTAMPTZ NULL,
  meta JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The SHA-256 of the token in the mailed link.
  CONSTRAINT registration_intents_verification_token_hash_check
    CHECK (octet_length(verification_token_hash) = 32),
  -- AES-256-GCM as `registration-secret.ts` writes it: a 12-byte initialization vector, a 16-byte tag.
  CONSTRAINT registration_intents_password_size_check CHECK (
    octet_length(password_iv) = 12 AND octet_length(password_auth_tag) = 16
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS registration_intents_verification_token_hash_unique
  ON phis.registration_intents (verification_token_hash);

CREATE INDEX IF NOT EXISTS registration_intents_site_email_status_idx
  ON phis.registration_intents (site_id, email, status, created_at DESC);

CREATE INDEX IF NOT EXISTS registration_intents_status_expires_idx
  ON phis.registration_intents (status, verification_token_expires_at);

CREATE INDEX IF NOT EXISTS registration_intents_site_name_parts_idx
  ON phis.registration_intents (site_id, first_name, last_name, created_at DESC);

CREATE TABLE IF NOT EXISTS phis.form_definitions (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  owner_module_id VARCHAR(160) NOT NULL,
  form_id VARCHAR(255) NOT NULL,
  version INT NOT NULL DEFAULT 1,
  status SMALLINT NOT NULL DEFAULT 1,
  flags INT NOT NULL DEFAULT 0,
  title VARCHAR(128) NOT NULL,
  description TEXT NULL,
  category VARCHAR(64) NULL,
  tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  descriptor JSONB NOT NULL,
  submit_handler_key VARCHAR(128) NULL,
  confirm_handler_key VARCHAR(128) NULL,
  preview_handler_key VARCHAR(128) NULL,
  default_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  variant VARCHAR(64) NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT form_definitions_descriptor_v1_check CHECK (
    jsonb_typeof(descriptor) = 'object'
    AND descriptor ->> 'schemaVersion' = '1'
    AND jsonb_typeof(descriptor -> 'fields') = 'array'
    AND jsonb_typeof(descriptor -> 'actions') = 'array'
  ),
  CONSTRAINT form_definitions_owner_module_id_check CHECK (
    owner_module_id ~ '^@[^/]+/[^/]+/.+$'
  ),
  CONSTRAINT form_definitions_form_id_check CHECK (
    form_id ~ '^@[^/]+/[^/]+/forms/[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$'
    AND split_part(owner_module_id, '/', 1) = split_part(form_id, '/', 1)
    AND split_part(owner_module_id, '/', 2) = split_part(form_id, '/', 2)
  ),
  CONSTRAINT form_definitions_status_check CHECK (status IN (0, 1, 2)),
  CONSTRAINT form_definitions_site_form_version_unique UNIQUE (site_id, form_id, version)
);

CREATE INDEX IF NOT EXISTS form_definitions_site_id_form_id_idx
  ON phis.form_definitions (site_id, form_id, version DESC, id DESC);

CREATE INDEX IF NOT EXISTS form_definitions_site_id_owner_module_idx
  ON phis.form_definitions (site_id, owner_module_id, version DESC, id DESC);

CREATE INDEX IF NOT EXISTS form_definitions_site_id_status_idx
  ON phis.form_definitions (site_id, status, form_id, version DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS form_definitions_one_working_draft_idx
  ON phis.form_definitions (site_id, form_id)
  WHERE status = 0;

CREATE UNIQUE INDEX IF NOT EXISTS form_definitions_one_published_idx
  ON phis.form_definitions (site_id, form_id)
  WHERE status = 1;

-- What kinds of work a Site's Support handles, and what each kind implies. It was a fixed list
-- compiled into the server, which settled for every Site what kinds exist and left no way to say that
-- one kind is handled in the open and another is not.
CREATE TABLE IF NOT EXISTS phis.support_ticket_types (
  id SMALLSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  key VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  -- 1 = external (the conversation is mirrored to a linked system), 2 = code change,
  -- 4 = offered to requesters.
  flags INT NOT NULL DEFAULT 0,
  -- 0 = a Supporter confirms, 1 = the merge is acceptance.
  close_policy SMALLINT NOT NULL DEFAULT 0,
  -- How long a resolved ticket of this type waits for its requester. NULL falls back to the Site's.
  requester_window_days SMALLINT NULL,
  -- How many of this type one person may open for themselves per period. NULL is no limit, which is
  -- what a type has until a Site says otherwise: a limit is a restriction, and one that arrived by
  -- default would refuse people on a Site that never asked for it.
  requester_allowance SMALLINT NULL,
  -- 0 = none, 1 = calendar month, 2 = calendar year. A calendar period and not a rolling window of
  -- days, unlike `requester_window_days` above: that one measures a single ticket's silence and starts
  -- when the ticket does, where this is a budget somebody has to be able to name the start of.
  requester_allowance_period SMALLINT NOT NULL DEFAULT 0,
  -- Where a Supporter's forward of this type's work goes unless they choose otherwise:
  -- `<providerKey>#<key>` of a support-forwarding target. A preselection, not a rule; NULL is none.
  forward_target VARCHAR(512) NULL,
  -- Retirement, which replaces deleting a type, as `site_groups` does it: the row and its key stay,
  -- a retired type is offered to nobody, and the tickets already opened with it keep naming it.
  retired_at TIMESTAMPTZ NULL,
  sort_order SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT support_ticket_types_site_key_unique UNIQUE (site_id, key),
  CONSTRAINT support_ticket_types_id_site_unique UNIQUE (id, site_id),
  CONSTRAINT support_ticket_types_window_check
    CHECK (requester_window_days IS NULL OR requester_window_days >= 0),
  -- Waiting for a merge presumes there is one: a type without the code-change flag has nothing to wait
  -- for, and its tickets are closed by a person.
  CONSTRAINT support_ticket_types_close_policy_check
    CHECK (close_policy = 0 OR (flags & 2) = 2),
  -- The two halves of the allowance are one statement and cannot be half-written. A count without a
  -- period does not say five of what, and a period without a count limits nothing while looking as
  -- though it does -- which is the version somebody would discover by being let through.
  --
  -- Written as an equality of two IS NULL tests rather than as the two cases OR'd together, because the
  -- obvious spelling does not hold. `requester_allowance >= 0` is NULL when the column is, `false OR
  -- NULL` is NULL, and a CHECK that evaluates to NULL passes. The half-written pair this exists to
  -- refuse is exactly the one that would have been let through.
  CONSTRAINT support_ticket_types_allowance_check
    CHECK (
      requester_allowance_period IN (0, 1, 2)
      AND (requester_allowance IS NULL) = (requester_allowance_period = 0)
      AND (requester_allowance IS NULL OR requester_allowance >= 0)
    )
);

-- Where Support work is routed. Membership is not here: a queue names one Site group, which is who its
-- people are, and what is left is the routing that is not a membership property.
CREATE TABLE IF NOT EXISTS phis.support_queues (
  id SMALLSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  group_id INT NOT NULL,
  key VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  -- 1 = the entry queue, where work with no queue named arrives.
  flags INT NOT NULL DEFAULT 0,
  -- Retirement, which replaces deleting a queue, as `site_groups` does it: the row and its key stay,
  -- nothing routes to a retired queue, and the tickets standing in it are still in it.
  retired_at TIMESTAMPTZ NULL,
  sort_order SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT support_queues_site_key_unique UNIQUE (site_id, key),
  CONSTRAINT support_queues_id_site_unique UNIQUE (id, site_id),
  -- Deliberately without a cascade, as `media_spaces` is: no surface deletes a group, so this fails
  -- against a stray statement instead of taking a Site's Support routing with it.
  CONSTRAINT support_queues_group_site_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
);

CREATE INDEX IF NOT EXISTS support_queues_group_id_idx
  ON phis.support_queues (group_id);

-- Requests handed to one person on top of the periodic allowance their ticket type gives everybody.
--
-- A stock and not a raised limit, and the difference is what the table is for. The limit on the type
-- renews and is lost at each boundary; this is bought or granted, does not renew, and survives the
-- boundary until it is spent or expires. A ticket spends the periodic allowance first and reaches this
-- only when that is empty, so somebody who was handed ten does not find them eaten in a month the free
-- ones would have covered.
--
-- Who writes it is by design not Support. Whether a customer paid for more is knowledge that lives in
-- whatever sold it to them, which is another Add-on; Support states the arithmetic and hands over
-- `support:v1`'s `grant`. See design/SUPPORT.md section 5.
CREATE TABLE IF NOT EXISTS phis.support_allowance_grants (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- Always a type, never "any type". The allowance it adds to is the type's, so a grant that named none
  -- would be a number with nothing to add it to -- and the question of which types it counted against
  -- would be asked for the first time by whoever was refused.
  type_id SMALLINT NOT NULL,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  -- The Add-on that handed it over, in the `@scope/name` form every provider id takes.
  provider_id VARCHAR(128) NOT NULL,
  -- The granter's own name for the occasion: an order number, a contract line. Unique per provider,
  -- which is what makes granting idempotent -- a payment provider retries its webhook, and a shop with
  -- no reference to give would hand over the ten twice and never notice.
  reference VARCHAR(190) NOT NULL,
  amount SMALLINT NOT NULL,
  -- Spent, counted here rather than derived from the tickets: a ticket may be deleted, and a stock that
  -- refilled itself when one was would be a way to get more by throwing work away.
  consumed SMALLINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NULL,
  -- A refund, a chargeback, a contract that ended. The unspent remainder stops counting; the tickets
  -- already opened against it stand, because a payment reversed later does not un-have a conversation.
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT support_allowance_grants_provider_id_check
    CHECK (provider_id ~ '^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$'),
  CONSTRAINT support_allowance_grants_reference_unique
    UNIQUE (site_id, provider_id, reference),
  CONSTRAINT support_allowance_grants_amount_check
    CHECK (amount > 0 AND consumed >= 0 AND consumed <= amount),
  CONSTRAINT support_allowance_grants_type_site_fk
    FOREIGN KEY (type_id, site_id)
    REFERENCES phis.support_ticket_types (id, site_id)
);

-- What the consumption pass reads: this person's live stock of this type, oldest expiry first.
CREATE INDEX IF NOT EXISTS support_allowance_grants_user_type_idx
  ON phis.support_allowance_grants (site_id, user_id, type_id, expires_at NULLS LAST, id)
  WHERE revoked_at IS NULL;

-- Threads are conversations between people on one Site: two colleagues, a group, two groups, or a
-- requester and a Support queue. They were Support's own until the cases outside it arrived, which is
-- why nothing here carries the `support_` prefix any more and why membership is `site_groups` rather
-- than a second group system. See design/THREADS.md.
CREATE TABLE IF NOT EXISTS phis.threads (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- 0 = direct, 1 = group, 2 = cross-group, 3 = support, 4 = file. Fixed when the thread is opened: it
  -- says which conversation this is, and a Site offers each of the first four only while a Module
  -- declares it. A file is Core's own record of one person (`thread_files`) and always offered.
  kind SMALLINT NOT NULL,
  -- 0 = open, 1 = archived. One row carries it, so archiving closes the thread for everyone in it
  -- rather than hiding it from one reader.
  status SMALLINT NOT NULL DEFAULT 0,
  -- The name of the whole chain: the row in an inbox, the heading over the messages, what a
  -- notification is called. Nullable for the integration path alone -- a mail can arrive with an empty
  -- Subject header and is still a conversation, and losing the message to protect a heading would be the
  -- wrong trade. A person opening one is asked for it and the Site route refuses without it, so NULL in
  -- practice means an integration had none.
  subject VARCHAR(255) NULL,
  flags INT NOT NULL DEFAULT 0,
  -- The Add-on that opened this thread with no actor behind it, and may therefore reach it again
  -- without one. NULL is Core's own, which is every thread a person opened.
  owner_provider_id VARCHAR(255) NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  -- The newest message, kept here so an inbox orders and previews without a lateral join per row. The
  -- constraint is added after `thread_messages` exists, because the two reference each other.
  last_message_id INT NULL,
  -- The newest message that is not `Internal`: what a reader who is not Staff orders, previews and
  -- counts unread by, so a note written past a customer does not show them a thread as changed.
  last_public_message_id INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT threads_owner_provider_id_check
    CHECK (owner_provider_id IS NULL OR owner_provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  -- What a ticket's composite foreign key points at, so a ticket and its thread cannot end up on
  -- different Sites.
  CONSTRAINT threads_id_site_unique UNIQUE (id, site_id)
);

CREATE INDEX IF NOT EXISTS threads_site_updated_idx
  ON phis.threads (site_id, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS threads_site_kind_updated_idx
  ON phis.threads (site_id, kind, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS threads_owner_provider_idx
  ON phis.threads (owner_provider_id, site_id)
  WHERE owner_provider_id IS NOT NULL;

-- A person's file on a Site: the one thread of kind 4 (file) that is Staff's record of them, opened on
-- first asking (`threads:v1` `fileOf`). The primary key is what makes it one per person and Site when
-- two requests ask at once. The person is no participant of it and never reads it; the row is also what
-- tells the reader predicate whose file it is. Deleting the user takes the row and leaves the thread,
-- which is Staff's and not theirs.
CREATE TABLE IF NOT EXISTS phis.thread_files (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  thread_id INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, user_id),
  CONSTRAINT thread_files_thread_unique UNIQUE (thread_id),
  CONSTRAINT thread_files_thread_site_fk
    FOREIGN KEY (thread_id, site_id)
    REFERENCES phis.threads (id, site_id)
    ON DELETE CASCADE
);

-- A notice: the one thread of kind 5 (notice) per sender, topic and key on a Site, telling the Site's
-- staff that something needs a person (`notices:v1`, design/THREADS.md "Notices"). The thread has no
-- participants; who is addressed is read from the audience here when the thread is read: Staff whose
-- standing on `ladder_key` reaches `min_level` or holds a bit of `duties`, and the Site's Admins where
-- nobody does (or where `ladder_key` is NULL). The audience is copied from the sender's declaration on
-- every raise, so reading never reads a manifest. A repeat of an open notice only moves the counter and
-- `last_raised_at`; resolving sets flag 1 (Resolved) and archives the thread, the next raise reopens it.
CREATE TABLE IF NOT EXISTS phis.thread_notices (
  thread_id INT PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- The sender: an Add-on's id, or '@phis/server/core'.
  provider_id VARCHAR(255) NOT NULL,
  topic VARCHAR(64) NOT NULL,
  -- '' = raised without a key.
  topic_key VARCHAR(128) NOT NULL DEFAULT '',
  -- The ladder the audience stands on; NULL = the Site's Admins only.
  ladder_key VARCHAR(255) NULL,
  -- At least this level (cumulative level flags: 1, 3, 7, 15); 0 = addressed by duty.
  min_level SMALLINT NOT NULL DEFAULT 0,
  -- Duty mask (`1 << bit`); a Manager holds every duty. 0 = addressed by level.
  duties SMALLINT NOT NULL DEFAULT 0,
  -- 0 = info, 1 = warning, 2 = error.
  severity SMALLINT NOT NULL,
  -- 1 = resolved.
  flags INT NOT NULL DEFAULT 0,
  -- How often it was raised since it was (re)opened.
  occurrences INT NOT NULL DEFAULT 1,
  -- The values of the latest raise, by declared parameter name.
  params JSONB NOT NULL DEFAULT '{}',
  first_raised_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_raised_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ NULL,
  -- When the audience was last mailed about it: a reopening mails at most once a day, and a resolve
  -- mails only where its opening did.
  last_mailed_at TIMESTAMPTZ NULL,
  CONSTRAINT thread_notices_cause_unique UNIQUE (site_id, provider_id, topic, topic_key),
  CONSTRAINT thread_notices_severity_check CHECK (severity IN (0, 1, 2)),
  CONSTRAINT thread_notices_audience_check CHECK (
    (ladder_key IS NULL AND min_level = 0 AND duties = 0)
    OR (ladder_key IS NOT NULL AND (min_level IN (1, 3, 7, 15)) <> (duties <> 0))
  ),
  CONSTRAINT thread_notices_thread_site_fk
    FOREIGN KEY (thread_id, site_id)
    REFERENCES phis.threads (id, site_id)
    ON DELETE CASCADE
);

-- The open notices of one sender and topic across Sites: what Core's jobs read every few minutes to raise
-- or resolve their own (`listOpenPhisNoticesOfTopic`).
CREATE INDEX IF NOT EXISTS thread_notices_open_topic_idx
  ON phis.thread_notices (provider_id, topic)
  WHERE (flags & 1) = 0;

-- Who is in a thread. A group participates as a group: its members are resolved when the thread is
-- read, so somebody who joins afterwards is in the conversation and somebody who leaves is not.
-- Expanding a group into people here would freeze a membership that keeps moving.
CREATE TABLE IF NOT EXISTS phis.thread_participants (
  id SERIAL PRIMARY KEY,
  thread_id INT NOT NULL REFERENCES phis.threads(id) ON DELETE CASCADE,
  -- 0 = user, 1 = group.
  participant_kind SMALLINT NOT NULL,
  user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  group_id INT NULL REFERENCES phis.site_groups(id) ON DELETE CASCADE,
  -- 1 = requester, 2 = external consent, 4 = left, 8 = muted.
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT thread_participants_kind_check CHECK (
    (participant_kind = 0 AND user_id IS NOT NULL AND group_id IS NULL)
    OR (participant_kind = 1 AND group_id IS NOT NULL AND user_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS thread_participants_thread_kind_idx
  ON phis.thread_participants (thread_id, participant_kind);

CREATE INDEX IF NOT EXISTS thread_participants_user_id_idx
  ON phis.thread_participants (user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS thread_participants_group_id_idx
  ON phis.thread_participants (group_id)
  WHERE group_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS thread_participants_thread_user_unique_idx
  ON phis.thread_participants (thread_id, user_id)
  WHERE user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS thread_participants_thread_group_unique_idx
  ON phis.thread_participants (thread_id, group_id)
  WHERE group_id IS NOT NULL;

-- A thread is about at most one person. Internal messages are written past the requester, so a second
-- one would make "hidden from them" a question with two answers.
CREATE UNIQUE INDEX IF NOT EXISTS thread_participants_one_requester_idx
  ON phis.thread_participants (thread_id)
  WHERE (flags & 1) = 1;

CREATE TABLE IF NOT EXISTS phis.thread_messages (
  id SERIAL PRIMARY KEY,
  thread_id INT NOT NULL REFERENCES phis.threads(id) ON DELETE CASCADE,
  -- 0 = user, 1 = integration, 2 = system. An integration is not dressed up as a person: it names the
  -- provider relaying it and carries the outside author in `meta`.
  author_kind SMALLINT NOT NULL,
  -- Deleting a user must not delete what they wrote, so this becomes NULL while the kind stays `user`.
  author_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  author_provider_id VARCHAR(255) NULL,
  body_text TEXT NOT NULL,
  body_markdown TEXT NULL,
  -- The language the body is written in, as its writer declared it: a person in the picker beside the
  -- composer (Site routes, `sourceLang`), an integration through the threads capability, from something it
  -- has -- a mail header, the locale of a form's page. Besides that, a translation of a message that
  -- declared none stores what the provider recognised, because that arrives free with a translation
  -- somebody paid for and dropping it would leave the column empty for every undeclared message. The second carries flag 32,
  -- LangDetected, and never overwrites the first: a declaration is not a guess, and a guess about five
  -- characters is a coin toss that a router must be able to recognise as one.
  -- NULL is never to be read as the Site's default. It names a locale from the platform capability
  -- table, not a translation provider's list: a provider is swapped and a language leaves its list,
  -- while the message stays written in what it was written in. Its case is filtering and routing, which
  -- reading cannot do -- nothing that comes into being while somebody reads fits a WHERE clause.
  source_lang VARCHAR(8) NULL,
  -- 1 = internal, 2 = confidential, 4 = edited, 8 = redacted, 16 = imported, 32 = lang_detected,
  -- 64 = author_removed (the author's account was deleted: set with `author_user_id` going NULL, so a
  -- message of a person who is gone is told from one of the system).
  -- `internal` is who may read it; `confidential` is where it may go, which is nowhere outside Core;
  -- `lang_detected` says source_lang was recognised by a translator rather than declared by a deliverer.
  flags INT NOT NULL DEFAULT 0,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT thread_messages_author_check CHECK (
    (author_kind = 0 AND author_provider_id IS NULL)
    OR (author_kind = 1 AND author_provider_id IS NOT NULL AND author_user_id IS NULL)
    OR (author_kind = 2 AND author_provider_id IS NULL AND author_user_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS thread_messages_thread_created_idx
  ON phis.thread_messages (thread_id, created_at ASC, id ASC);

-- Added here rather than with the table: `threads.last_message_id` points at a row in
-- `thread_messages`, which points back at `threads`, and one of the two directions has to be declared
-- after both tables exist.
--
-- Dropped and re-added rather than added once, because that is a constraint's `IF NOT EXISTS`: the
-- script has to be runnable against a database that already has it. Columns do not need this -- they
-- belong in their `CREATE TABLE` and a development database that predates one is altered by hand
-- ([DB.md](../../DB.md)).
ALTER TABLE phis.threads
  DROP CONSTRAINT IF EXISTS threads_last_message_id_fkey;

ALTER TABLE phis.threads
  ADD CONSTRAINT threads_last_message_id_fkey
  FOREIGN KEY (last_message_id) REFERENCES phis.thread_messages(id) ON DELETE SET NULL;

ALTER TABLE phis.threads
  DROP CONSTRAINT IF EXISTS threads_last_public_message_id_fkey;

ALTER TABLE phis.threads
  ADD CONSTRAINT threads_last_public_message_id_fkey
  FOREIGN KEY (last_public_message_id) REFERENCES phis.thread_messages(id) ON DELETE SET NULL;

-- What an integration calls a message it relayed, so the same delivery arriving twice writes one
-- message. The Site is part of the key because one repository may be linked from two Sites, and the
-- external id would otherwise collide between them.
CREATE TABLE IF NOT EXISTS phis.thread_message_refs (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  provider_id VARCHAR(255) NOT NULL,
  external_id VARCHAR(256) NOT NULL,
  message_id INT NOT NULL REFERENCES phis.thread_messages(id) ON DELETE CASCADE,
  -- 1 = imported, 2 = exported. What came from outside is never sent back out, which is what stops a
  -- mirror from echoing.
  flags INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, provider_id, external_id)
);

CREATE INDEX IF NOT EXISTS thread_message_refs_message_id_idx
  ON phis.thread_message_refs (message_id);

-- What a message carries besides its text. See design/THREADS.md section 5.
--
-- The audience is the message's, never the Asset's Space: an attachment is readable by whoever may read
-- the message it hangs on, and that is the whole rule. Custody says who pays for the bytes and who
-- administers them, which for one conversation would give four different answers depending on who
-- happened to attach the file -- and none of them expresses that an `Internal` note is invisible to the
-- customer reading the thread around it.
CREATE TABLE IF NOT EXISTS phis.thread_message_assets (
  message_id INT NOT NULL REFERENCES phis.thread_messages(id) ON DELETE CASCADE,
  -- Deliberately refusing, against the message's CASCADE. A message that goes takes its links with it,
  -- because a link to nothing records nothing; an Asset something still hangs on does not go at all.
  -- That is what stops a submitter pulling the evidence out from under a ticket: the file stays theirs,
  -- on their quota, but their delete is refused while a message points at it.
  --
  -- `NO ACTION` deferred rather than `RESTRICT`, which is the same refusal at a different moment and is
  -- the only one available: RESTRICT is checked the instant the row goes and cannot be deferred. It has
  -- to be, because deleting a Site reaches this table twice -- down the message's cascade and down the
  -- Asset's -- in no fixed order. Checked at commit, the message side has already taken the link away,
  -- so the Site goes; a single Asset a message still names fails the same check, and does not.
  asset_id INT NOT NULL REFERENCES phis.media_assets(id) ON DELETE NO ACTION
    DEFERRABLE INITIALLY DEFERRED,
  flags INT NOT NULL DEFAULT 0,
  sort_order SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, asset_id)
);

-- Asked from the Asset's side by the delete path, which has to say "still attached" rather than let a
-- constraint violation surface as one.
CREATE INDEX IF NOT EXISTS thread_message_assets_asset_id_idx
  ON phis.thread_message_assets (asset_id);

CREATE TABLE IF NOT EXISTS phis.thread_reads (
  thread_id INT NOT NULL REFERENCES phis.threads(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  last_read_message_id INT NULL REFERENCES phis.thread_messages(id) ON DELETE SET NULL,
  read_at TIMESTAMPTZ NULL,
  PRIMARY KEY (thread_id, user_id)
);

CREATE INDEX IF NOT EXISTS thread_reads_user_read_idx
  ON phis.thread_reads (user_id, read_at DESC);

-- Which kinds of thread this Site offers. Materialized from what its active Modules declare, the way
-- declared Media Space kinds are: a Site gains a kind by running a Module that needs it, and a kind
-- that stops being declared hides its threads without deleting anything.
CREATE TABLE IF NOT EXISTS phis.site_thread_config (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- 1 = direct, 2 = group, 4 = cross-group, 8 = support.
  flags INT NOT NULL DEFAULT 0,
  -- How long a resolved ticket waits for its requester, in days. 0 means it waits for a Supporter.
  requester_window_days SMALLINT NOT NULL DEFAULT 14,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_thread_config_window_check CHECK (requester_window_days >= 0)
);

CREATE TABLE IF NOT EXISTS phis.support_tickets (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- The Site's own type, which says whether this conversation may leave the Site and what ends it.
  type_id SMALLINT NOT NULL,
  status SMALLINT NOT NULL DEFAULT 0,
  channel SMALLINT NOT NULL,
  priority SMALLINT NOT NULL DEFAULT 1,
  severity SMALLINT NULL,
  flags INT NOT NULL DEFAULT 0,
  requester_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  requester_email VARCHAR(320) NULL,
  assignee_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  queue_id SMALLINT NULL REFERENCES phis.support_queues(id) ON DELETE SET NULL,
  -- Which granted stock this ticket came out of, or NULL where it came out of the periodic allowance.
  -- Not a flag: the id is what lets whoever sold the stock say which requests their customer spent it
  -- on, and "was this a paid one" is answered by the same column for free.
  allowance_grant_id INT NULL REFERENCES phis.support_allowance_grants(id) ON DELETE SET NULL,
  -- The ticket's conversation. A ticket is the workflow record -- status, priority, assignment, tasks --
  -- and everything anybody says about it is the thread, which is the same thread model every other
  -- conversation on the Site uses.
  thread_id INT NOT NULL,
  subject VARCHAR(512) NOT NULL,
  summary TEXT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_response_due_at TIMESTAMPTZ NULL,
  resolution_due_at TIMESTAMPTZ NULL,
  last_public_message_at TIMESTAMPTZ NULL,
  last_internal_message_at TIMESTAMPTZ NULL,
  resolved_at TIMESTAMPTZ NULL,
  -- When the fix of a resolved ticket reached the requester, where an integration tracks releases; the
  -- requester window counts from here rather than from resolved_at. See PhisSupportTicketFlag.
  delivered_at TIMESTAMPTZ NULL,
  closed_at TIMESTAMPTZ NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT support_tickets_thread_unique UNIQUE (thread_id),
  CONSTRAINT support_tickets_thread_site_fk
    FOREIGN KEY (thread_id, site_id)
    REFERENCES phis.threads (id, site_id),
  CONSTRAINT support_tickets_type_site_fk
    FOREIGN KEY (type_id, site_id)
    REFERENCES phis.support_ticket_types (id, site_id)
);

CREATE INDEX IF NOT EXISTS support_tickets_site_status_updated_idx
  ON phis.support_tickets (site_id, status, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS support_tickets_site_assignee_status_updated_idx
  ON phis.support_tickets (site_id, assignee_user_id, status, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS support_tickets_site_queue_status_updated_idx
  ON phis.support_tickets (site_id, queue_id, status, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS support_tickets_site_created_at_idx
  ON phis.support_tickets (site_id, created_at DESC, id DESC);

-- The resolution a ticket stands at (`PhisSupportTicket.resolutionToken`, `support:v1` `announceDelivery`): one
-- row per ticket, its token replaced each time the ticket arrives at Resolved (`moveSupportTicketStatusWithDb`),
-- so a ticket reopened and resolved again carries another one and nothing else changes it. Opaque, 24
-- characters of base64url from 18 random bytes; answered only while the ticket stands at Resolved, so a row
-- left behind by a ticket that moved on is never read as its token.
CREATE TABLE IF NOT EXISTS phis.support_ticket_resolutions (
  ticket_id INT PRIMARY KEY REFERENCES phis.support_tickets(id) ON DELETE CASCADE,
  token VARCHAR(32) NOT NULL,
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT support_ticket_resolutions_token_check CHECK (token ~ '^[A-Za-z0-9_-]{24}$')
);

CREATE TABLE IF NOT EXISTS phis.support_ticket_tasks (
  id SERIAL PRIMARY KEY,
  ticket_id INT NOT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE,
  type SMALLINT NOT NULL DEFAULT 0,
  status SMALLINT NOT NULL DEFAULT 0,
  flags INT NOT NULL DEFAULT 0,
  sort_order SMALLINT NOT NULL DEFAULT 0,
  assignee_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  title VARCHAR(255) NOT NULL,
  description TEXT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  due_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS support_ticket_tasks_ticket_sort_idx
  ON phis.support_ticket_tasks (ticket_id, sort_order, id);

CREATE INDEX IF NOT EXISTS support_ticket_tasks_ticket_status_idx
  ON phis.support_ticket_tasks (ticket_id, status, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS phis.support_ticket_assignments (
  id SERIAL PRIMARY KEY,
  ticket_id INT NOT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE,
  from_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  to_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  from_queue_id SMALLINT NULL REFERENCES phis.support_queues(id) ON DELETE SET NULL,
  to_queue_id SMALLINT NULL REFERENCES phis.support_queues(id) ON DELETE SET NULL,
  reason TEXT NULL,
  flags INT NOT NULL DEFAULT 0,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS support_ticket_assignments_ticket_created_idx
  ON phis.support_ticket_assignments (ticket_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS phis.support_ticket_events (
  id SERIAL PRIMARY KEY,
  ticket_id INT NOT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE,
  event_type SMALLINT NOT NULL,
  -- 1 = actor_removed (the actor's account was deleted: set with `created_by_user_id` going NULL, so an
  -- entry of a person who is gone is told from one Core wrote itself).
  flags INT NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS support_ticket_events_ticket_created_idx
  ON phis.support_ticket_events (ticket_id, created_at DESC, id DESC);

-- References from a Phi record into another system. The provider is the Add-on that wrote the link and
-- the whole of the ownership rule; a link carrying `synced` is also what lets that Add-on reach the
-- record's thread with no actor, which is why unlinking ends that reach.
CREATE TABLE IF NOT EXISTS phis.resource_links (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- Exactly one subject, as a real reference rather than a kind and a bare integer: a polymorphic id
  -- has no foreign key, and a link whose subject is gone is a row nothing cleans up.
  thread_id INT NULL REFERENCES phis.threads(id) ON DELETE CASCADE,
  ticket_id INT NULL REFERENCES phis.support_tickets(id) ON DELETE CASCADE,
  ticket_task_id INT NULL REFERENCES phis.support_ticket_tasks(id) ON DELETE CASCADE,
  provider_id VARCHAR(255) NOT NULL,
  -- The provider's own vocabulary. Core stores and indexes both and interprets neither.
  type SMALLINT NOT NULL,
  external_id VARCHAR(256) NOT NULL,
  url TEXT NULL,
  state SMALLINT NULL,
  -- 1 = synced.
  flags INT NOT NULL DEFAULT 0,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT resource_links_provider_id_check
    CHECK (provider_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT resource_links_one_subject_check CHECK (
    (thread_id IS NOT NULL)::int
    + (ticket_id IS NOT NULL)::int
    + (ticket_task_id IS NOT NULL)::int = 1
  ),
  -- One link per subject and external record. The same record may be linked from several subjects --
  -- one issue several tickets wait on -- so the record alone is not the key. Exactly one subject column
  -- is set, and NULLS NOT DISTINCT makes the other two compare equal rather than always unique.
  CONSTRAINT resource_links_subject_external_unique
    UNIQUE NULLS NOT DISTINCT (site_id, provider_id, type, external_id, thread_id, ticket_id, ticket_task_id)
);

CREATE INDEX IF NOT EXISTS resource_links_thread_idx
  ON phis.resource_links (thread_id, provider_id)
  WHERE thread_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS resource_links_ticket_idx
  ON phis.resource_links (ticket_id, provider_id)
  WHERE ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS resource_links_ticket_task_idx
  ON phis.resource_links (ticket_task_id, provider_id)
  WHERE ticket_task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS phis.tr_msg (
  id SERIAL PRIMARY KEY,
  msg TEXT NOT NULL,
  msg_hash BYTEA NOT NULL,
  ctx VARCHAR(128) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tr_msg_hash_ctx_unique UNIQUE (msg_hash, ctx)
);

CREATE TABLE IF NOT EXISTS phis.tr_lang (
  msg_id INT NOT NULL REFERENCES phis.tr_msg(id) ON DELETE CASCADE,
  locale VARCHAR(8) NOT NULL,
  translation TEXT NOT NULL,
  source_hash BYTEA NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tr_lang_pkey PRIMARY KEY (msg_id, locale)
);

CREATE INDEX IF NOT EXISTS tr_lang_external_source_idx
  ON phis.tr_lang (locale, source_hash)
  WHERE source_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS phis.tr_site_msg (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  msg TEXT NOT NULL,
  msg_hash BYTEA NOT NULL,
  ctx VARCHAR(128) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tr_site_msg_site_hash_ctx_unique UNIQUE (site_id, msg_hash, ctx)
);

CREATE TABLE IF NOT EXISTS phis.tr_site_lang (
  msg_id INT NOT NULL REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE,
  locale VARCHAR(8) NOT NULL,
  translation TEXT NOT NULL,
  source_hash BYTEA NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tr_site_lang_pkey PRIMARY KEY (msg_id, locale)
);

CREATE INDEX IF NOT EXISTS tr_site_lang_external_source_idx
  ON phis.tr_site_lang (locale, source_hash)
  WHERE source_hash IS NOT NULL;

-- When a message was last read, one row per message that has been: the day Core last answered a request
-- for it from a translation. Kept apart from the stores so that writing it touches no change marker (the
-- triggers below watch the stores alone) and so that it can be emptied without touching a translation.
-- Written at most once per message and day (src/db/translation-usage.ts); a message without a row has not
-- been read since its table was created. Read by `phis translations usage`; nothing deletes by it.
CREATE TABLE IF NOT EXISTS phis.tr_msg_usage (
  msg_id INT PRIMARY KEY REFERENCES phis.tr_msg(id) ON DELETE CASCADE,
  last_used_on DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS phis.tr_site_msg_usage (
  msg_id INT PRIMARY KEY REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE,
  last_used_on DATE NOT NULL
);

-- Change markers for the translation stores. A Site keeps translations without expiry and compares these
-- on every Site config read; a different value empties that scope. Only equality means anything: the
-- value is a fresh number per change, not a count, so a reset costs one refill and nothing else.
CREATE SEQUENCE IF NOT EXISTS phis.tr_marker_seq AS BIGINT;

CREATE TABLE IF NOT EXISTS phis.tr_marker (
  scope VARCHAR(16) PRIMARY KEY CHECK (scope = 'global'),
  marker BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS phis.tr_site_marker (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  marker BIGINT NOT NULL
);

-- The request path that fills a missing translation sets `phis.translation_fill` for its transaction and
-- is skipped: it adds what no Site holds yet, and taking the marker row lock there would serialize every
-- concurrent fill of a Site. Every other write moves the marker, whichever path it comes from.
CREATE OR REPLACE FUNCTION phis.tr_touch_global_marker() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('phis.translation_fill', true) = 'on' THEN
    RETURN NULL;
  END IF;
  INSERT INTO phis.tr_marker (scope, marker)
  VALUES ('global', nextval('phis.tr_marker_seq'))
  ON CONFLICT (scope) DO UPDATE SET marker = EXCLUDED.marker;
  RETURN NULL;
END;
$$;

-- `changed_rows` is the statement's transition table; a TRUNCATE has none and moves every Site. Rows whose
-- message or Site is already gone in the same statement (a cascade) drop out of the join: the delete on
-- `tr_site_msg` moves the marker for them, and a deleted Site has nothing left to mark.
CREATE OR REPLACE FUNCTION phis.tr_touch_site_markers() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('phis.translation_fill', true) = 'on' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO phis.tr_site_marker (site_id, marker)
    SELECT sites.id, nextval('phis.tr_marker_seq') FROM phis.sites AS sites
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_TABLE_NAME = 'tr_site_msg' THEN
    INSERT INTO phis.tr_site_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.tr_marker_seq')
    FROM (
      SELECT DISTINCT changed.site_id
      FROM changed_rows AS changed
      JOIN phis.sites AS sites ON sites.id = changed.site_id
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSE
    INSERT INTO phis.tr_site_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.tr_marker_seq')
    FROM (
      SELECT DISTINCT msg.site_id
      FROM changed_rows AS changed
      JOIN phis.tr_site_msg AS msg ON msg.id = changed.msg_id
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS tr_lang_touch_marker ON phis.tr_lang;
CREATE TRIGGER tr_lang_touch_marker
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON phis.tr_lang
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_global_marker();

-- A trigger with a transition table serves one event, hence one per event.
DROP TRIGGER IF EXISTS tr_site_lang_touch_marker_insert ON phis.tr_site_lang;
CREATE TRIGGER tr_site_lang_touch_marker_insert
  AFTER INSERT ON phis.tr_site_lang REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

DROP TRIGGER IF EXISTS tr_site_lang_touch_marker_update ON phis.tr_site_lang;
CREATE TRIGGER tr_site_lang_touch_marker_update
  AFTER UPDATE ON phis.tr_site_lang REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

DROP TRIGGER IF EXISTS tr_site_lang_touch_marker_delete ON phis.tr_site_lang;
CREATE TRIGGER tr_site_lang_touch_marker_delete
  AFTER DELETE ON phis.tr_site_lang REFERENCING OLD TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

DROP TRIGGER IF EXISTS tr_site_lang_touch_marker_truncate ON phis.tr_site_lang;
CREATE TRIGGER tr_site_lang_touch_marker_truncate
  AFTER TRUNCATE ON phis.tr_site_lang
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

DROP TRIGGER IF EXISTS tr_site_msg_touch_marker_update ON phis.tr_site_msg;
CREATE TRIGGER tr_site_msg_touch_marker_update
  AFTER UPDATE ON phis.tr_site_msg REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

DROP TRIGGER IF EXISTS tr_site_msg_touch_marker_delete ON phis.tr_site_msg;
CREATE TRIGGER tr_site_msg_touch_marker_delete
  AFTER DELETE ON phis.tr_site_msg REFERENCING OLD TABLE AS changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

DROP TRIGGER IF EXISTS tr_site_msg_touch_marker_truncate ON phis.tr_site_msg;
CREATE TRIGGER tr_site_msg_touch_marker_truncate
  AFTER TRUNCATE ON phis.tr_site_msg
  FOR EACH STATEMENT EXECUTE FUNCTION phis.tr_touch_site_markers();

CREATE TABLE IF NOT EXISTS phis.site_content (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  type SMALLINT NOT NULL,
  slug VARCHAR(255) NOT NULL,
  status SMALLINT NOT NULL DEFAULT 0,
  current_version_id INT NULL,
  published_version_id INT NULL,
  -- The version an Author put forward for publication (CONTENT.md, Submission). A pointer and not a
  -- flag: a save after the submission must not change what the Publisher was asked to look at.
  submitted_version_id INT NULL,
  -- The Widget instance (PhiCmsInstanceId) this row is the content of; NULL for a content type's entry.
  -- Revision trees carry no content id: the binding lives here, so it survives a structure reset.
  instance_id VARCHAR(16) NULL,
  published_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NULL,
  sort_order INT NOT NULL DEFAULT 0,
  -- Bit 1: a Widget's content taken off the live Site. A Page publish and a release leave it offline;
  -- publishing the text itself clears the bit (CONTENT.md, Publishing with texts).
  flags INT NOT NULL DEFAULT 0,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Who the entry is attributed to (CONTENT.md, Curation). The creator until a Publisher names somebody
  -- else or nobody; a member of this Site, so leaving it clears the byline and keeps the entry.
  author_user_id INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_content_site_type_slug_unique UNIQUE (site_id, type, slug),
  -- What a term link names its entry by, so the database holds a link to its own Site and kind.
  CONSTRAINT site_content_id_site_type_unique UNIQUE (id, site_id, type),
  CONSTRAINT site_content_author_membership_fk
    FOREIGN KEY (author_user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE SET NULL (author_user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS site_content_site_instance_unique_idx
  ON phis.site_content (site_id, instance_id)
  WHERE instance_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_content_site_submitted_idx
  ON phis.site_content (site_id)
  WHERE submitted_version_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_content_site_type_status_idx
  ON phis.site_content (site_id, type, status);

CREATE INDEX IF NOT EXISTS site_content_published_at_idx
  ON phis.site_content (published_at);

-- The words an entry is filed under (CONTENT.md, Terms): its tags and its category, one row per term of
-- one kind on one Site. `vocabulary` is 1 for a tag and 2 for a category. The label is source text and is
-- translated where it is read, under the kind's context for its vocabulary.
CREATE TABLE IF NOT EXISTS phis.site_content_terms (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  type SMALLINT NOT NULL,
  vocabulary SMALLINT NOT NULL,
  slug VARCHAR(128) NOT NULL,
  label VARCHAR(128) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_content_terms_vocabulary_check CHECK (vocabulary IN (1, 2)),
  CONSTRAINT site_content_terms_slug_unique UNIQUE (site_id, type, vocabulary, slug),
  CONSTRAINT site_content_terms_identity_unique UNIQUE (id, site_id, type, vocabulary)
);

-- Which entry carries which term. Site, kind and vocabulary are repeated so two foreign keys can hold a
-- link to one Site and one kind, and so the index below can say "one category" without a trigger.
CREATE TABLE IF NOT EXISTS phis.site_content_term_links (
  content_id INT NOT NULL,
  term_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  type SMALLINT NOT NULL,
  vocabulary SMALLINT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  PRIMARY KEY (content_id, term_id),
  CONSTRAINT site_content_term_links_content_fk
    FOREIGN KEY (content_id, site_id, type)
    REFERENCES phis.site_content (id, site_id, type)
    ON DELETE CASCADE,
  CONSTRAINT site_content_term_links_term_fk
    FOREIGN KEY (term_id, site_id, type, vocabulary)
    REFERENCES phis.site_content_terms (id, site_id, type, vocabulary)
    ON DELETE CASCADE
);

-- One category per entry for now. Allowing several is dropping this index; nothing else changes.
CREATE UNIQUE INDEX IF NOT EXISTS site_content_term_links_one_category_idx
  ON phis.site_content_term_links (content_id)
  WHERE vocabulary = 2;

CREATE INDEX IF NOT EXISTS site_content_term_links_term_idx
  ON phis.site_content_term_links (term_id);

CREATE TABLE IF NOT EXISTS phis.site_area_scopes (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- The Area's visibility mask, not a running number: public 1, app 2, admin 8, editor 16,
  -- accounting 64, builder 256. Bits 2, 5 and 7 are unassigned, and those holes are what makes the
  -- column misread at a glance -- 8 looks like the fourth Area and is the third. One value both names
  -- the Area and says what a row is visible in, which is why the mask is stored rather than an
  -- ordinal. PhiCmsVisibilityContext in @phis/contracts/cms decides the numbers -- one file both
  -- phi-server and the site UI read them from -- and nothing may write them out a second time.
  area_id SMALLINT NOT NULL DEFAULT 1,
  -- The Area's structure: its Regions, Layouts, Widgets, Overlays and config.shell, under the
  -- sourcePreset identity of the shell it was taken from.
  published_revision_id INT NULL,
  working_draft_revision_id INT NULL,
  -- The Area's Module selection, config.modules and nothing else. It is edited, published and kept apart
  -- from the structure because the shell an Area takes depends on the Modules it runs: the selection has
  -- to be readable before the identity a structure is stored under is known. Its revisions are rows of
  -- site_area_revisions flagged Modules; clearing the structure leaves both of these pointers standing.
  working_module_draft_revision_id INT NULL,
  published_modules_revision_id INT NULL,
  -- The revision put forward for release, per half (CONTENT.md, Submission). A save after it writes a new
  -- revision.
  submitted_revision_id INT NULL,
  submitted_module_revision_id INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_area_scopes_site_area_unique UNIQUE (site_id, area_id)
);

CREATE TABLE IF NOT EXISTS phis.site_page_scopes (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- The Area's visibility mask, as in site_area_scopes above.
  area_id SMALLINT NOT NULL DEFAULT 1,
  path VARCHAR(512) NULL,
  -- The path this Page will answer on once its pending change is published. NULL when none stands.
  draft_path VARCHAR(512) NULL,
  owner_module_id VARCHAR(255) NULL,
  preset_key VARCHAR(255) NULL,
  tombstoned_at TIMESTAMPTZ NULL,
  published_revision_id INT NULL,
  working_draft_revision_id INT NULL,
  -- The revision put forward for release (CONTENT.md, Submission). A save after it writes a new revision.
  submitted_revision_id INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_page_scopes_identity_check CHECK (
    (path IS NOT NULL AND owner_module_id IS NULL AND preset_key IS NULL) OR
    (path IS NULL AND owner_module_id IS NOT NULL AND preset_key IS NOT NULL)
  ),
  CONSTRAINT site_page_scopes_module_id_check CHECK (
    owner_module_id IS NULL OR owner_module_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'
  ),
  -- Only a Site-owned Page has a path of its own, so only a Site-owned Page can have a pending one.
  CONSTRAINT site_page_scopes_draft_path_check CHECK (
    draft_path IS NULL OR path IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS site_page_scopes_site_area_path_unique_idx
  ON phis.site_page_scopes (site_id, area_id, path)
  WHERE path IS NOT NULL;

-- The pending paths contend with each other exactly as the live ones do, and for the same reason: two
-- Pages must not arrive at one address, and a query that checks for it lets a second writer through.
CREATE UNIQUE INDEX IF NOT EXISTS site_page_scopes_site_area_draft_path_unique_idx
  ON phis.site_page_scopes (site_id, area_id, draft_path)
  WHERE draft_path IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS site_page_scopes_site_area_preset_unique_idx
  ON phis.site_page_scopes (site_id, area_id, owner_module_id, preset_key)
  WHERE owner_module_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_page_scopes_site_area_catalog_idx
  ON phis.site_page_scopes (site_id, area_id, tombstoned_at, id);

CREATE SEQUENCE IF NOT EXISTS phis.site_cms_node_id_seq AS INTEGER;

CREATE TABLE IF NOT EXISTS phis.site_area_revisions (
  id SERIAL PRIMARY KEY,
  area_scope_id INT NOT NULL REFERENCES phis.site_area_scopes(id) ON DELETE CASCADE,
  flags INT NOT NULL DEFAULT 0,
  tree_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  message VARCHAR(256) NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_revision_id INT NULL REFERENCES phis.site_area_revisions(id) ON DELETE SET NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS site_area_revisions_scope_idx
  ON phis.site_area_revisions (area_scope_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS phis.site_page_revisions (
  id SERIAL PRIMARY KEY,
  page_scope_id INT NOT NULL REFERENCES phis.site_page_scopes(id) ON DELETE CASCADE,
  flags INT NOT NULL DEFAULT 0,
  tree_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  message VARCHAR(256) NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_revision_id INT NULL REFERENCES phis.site_page_revisions(id) ON DELETE SET NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS site_page_revisions_scope_idx
  ON phis.site_page_revisions (page_scope_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS phis.site_content_versions (
  id SERIAL PRIMARY KEY,
  content_id INT NOT NULL REFERENCES phis.site_content(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  -- On the version, not the content row: a revision pins the version it shows, and an image swapped
  -- in a draft would otherwise be live the moment the draft is saved.
  asset_id INT NULL REFERENCES phis.media_assets(id) ON DELETE RESTRICT,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_content_versions_content_version_unique UNIQUE (content_id, version_no)
);

CREATE INDEX IF NOT EXISTS site_content_versions_asset_idx
  ON phis.site_content_versions (asset_id)
  WHERE asset_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS phis.site_content_version_text (
  version_id INT NOT NULL REFERENCES phis.site_content_versions(id) ON DELETE CASCADE,
  field_name VARCHAR(64) NOT NULL,
  msg_id INT NOT NULL REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE,
  CONSTRAINT site_content_version_text_pkey PRIMARY KEY (version_id, field_name)
);

-- For the cascade from `tr_site_msg`, which without it scans the table once per deleted message.
CREATE INDEX IF NOT EXISTS site_content_version_text_msg_idx
  ON phis.site_content_version_text (msg_id);

CREATE TABLE IF NOT EXISTS phis.site_nav_scopes (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  key VARCHAR(64) NOT NULL,
  label VARCHAR(128) NULL,
  flags INT NOT NULL DEFAULT 0,
  published_revision_id INT NULL,
  working_draft_revision_id INT NULL,
  -- The revision put forward for release, as on a Page.
  submitted_revision_id INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_nav_scopes_site_key_unique UNIQUE (site_id, key)
);

CREATE TABLE IF NOT EXISTS phis.site_nav_revisions (
  id SERIAL PRIMARY KEY,
  nav_scope_id INT NOT NULL REFERENCES phis.site_nav_scopes(id) ON DELETE CASCADE,
  flags INT NOT NULL DEFAULT 0,
  next_node_sequence BIGINT NOT NULL DEFAULT 1,
  tree_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  message VARCHAR(256) NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_revision_id INT NULL REFERENCES phis.site_nav_revisions(id) ON DELETE SET NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_nav_revisions_next_node_sequence_check
    CHECK (next_node_sequence >= 1 AND next_node_sequence <= 4294967296)
);

CREATE INDEX IF NOT EXISTS site_nav_revisions_scope_idx
  ON phis.site_nav_revisions (nav_scope_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS phis.site_cms_references (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  source_kind SMALLINT NOT NULL,
  source_scope_id INT NOT NULL,
  source_revision_id INT NULL,
  source_location VARCHAR(1024) NOT NULL,
  target_kind SMALLINT NOT NULL,
  -- The Area's visibility mask, as in site_area_scopes.
  target_area_id SMALLINT NULL,
  target_page_scope_id INT NULL REFERENCES phis.site_page_scopes(id) ON DELETE RESTRICT,
  target_asset_id INT NULL REFERENCES phis.media_assets(id) ON DELETE RESTRICT,
  fragment VARCHAR(512) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- 1 Page, 2 Navigation, 3 Content, 4 Area, 5 Theme revision or body; 6 a product's button
  -- (`phis.product_links`, source_scope_id the product's id, no revision).
  CONSTRAINT site_cms_references_source_kind_check CHECK (source_kind IN (1, 2, 3, 4, 5, 6)),
  -- Two kinds and a gap where a third was. A Module Page target is not indexed: the Site owns neither
  -- the Page nor its path, switching the Module off is reversible and gives the routes back, and there
  -- is no row for a foreign key to point at. The kinds keep their numbers so the two that remain mean
  -- what they always did.
  CONSTRAINT site_cms_references_target_check CHECK (
    (target_kind = 1 AND target_page_scope_id IS NOT NULL AND target_area_id IS NOT NULL
      AND target_asset_id IS NULL) OR
    (target_kind = 3 AND target_page_scope_id IS NULL AND target_area_id IS NULL
      AND target_asset_id IS NOT NULL)
  ),
  CONSTRAINT site_cms_references_source_unique
    UNIQUE (site_id, source_kind, source_scope_id, source_revision_id, source_location)
);

CREATE INDEX IF NOT EXISTS site_cms_references_page_target_idx
  ON phis.site_cms_references (site_id, target_page_scope_id)
  WHERE target_page_scope_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS site_cms_references_asset_target_idx
  ON phis.site_cms_references (site_id, target_asset_id)
  WHERE target_asset_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS phis.site_theme_scopes (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  key VARCHAR(64) NOT NULL DEFAULT 'default',
  label VARCHAR(128) NULL,
  flags INT NOT NULL DEFAULT 0,
  published_revision_id INT NULL,
  working_draft_revision_id INT NULL,
  -- The revision put forward for release, as on a Page.
  submitted_revision_id INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_theme_scopes_site_key_unique UNIQUE (site_id, key)
);

CREATE TABLE IF NOT EXISTS phis.site_theme_revisions (
  id SERIAL PRIMARY KEY,
  theme_scope_id INT NOT NULL REFERENCES phis.site_theme_scopes(id) ON DELETE CASCADE,
  flags INT NOT NULL DEFAULT 0,
  tree_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  message VARCHAR(256) NULL,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_revision_id INT NULL REFERENCES phis.site_theme_revisions(id) ON DELETE SET NULL,
  created_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS site_theme_revisions_scope_idx
  ON phis.site_theme_revisions (theme_scope_id, created_at DESC, id DESC);

-- Change marker for what a Site keeps of its published data between reads: its config (the `sites` row,
-- theme record and locales included) and its Navigation, whose targets are published Pages, plus the
-- published Areas and Theme any cache of rendered pages rests on. `GET /api/v1/site` carries it; every
-- process of a Site refreshes its config at most every few seconds and empties its other read caches when
-- the marker moved, so a publish reaches all of them within that interval, not only the process the write
-- passed through. As with the translation markers, only equality means anything.
--
-- Drafts do not move it. The Builder saves drafts as an author works and a Site holds nothing of a draft,
-- so a marker that moved on them would only empty every Site process's cache for no change it could see.
CREATE SEQUENCE IF NOT EXISTS phis.site_read_marker_seq AS BIGINT;

CREATE TABLE IF NOT EXISTS phis.site_read_marker (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  marker BIGINT NOT NULL
);

-- A statement trigger with transition tables, as for the translation markers. The Site's auth config
-- counts as well: its manifest is read on every page with a sign-in Widget and kept like the rest, and
-- registration mode or methods are not published but saved, so nothing else would move the marker.
-- On the scope tables only a
-- published pointer that changed counts (and for Pages the address and tombstone, which publishing
-- writes); an inserted or deleted scope always counts. Rows whose Site is gone in the same statement drop
-- out of the join: a deleted Site has nothing left to mark.
CREATE OR REPLACE FUNCTION phis.site_read_touch_markers() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT sites.id, nextval('phis.site_read_marker_seq') FROM phis.sites AS sites
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_TABLE_NAME = 'sites' THEN
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.id, nextval('phis.site_read_marker_seq')
    FROM (SELECT DISTINCT new_rows.id FROM new_rows JOIN phis.sites AS sites ON sites.id = new_rows.id) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (SELECT DISTINCT new_rows.site_id FROM new_rows JOIN phis.sites AS sites ON sites.id = new_rows.site_id) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (SELECT DISTINCT old_rows.site_id FROM old_rows JOIN phis.sites AS sites ON sites.id = old_rows.site_id) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_TABLE_NAME = 'site_page_scopes' THEN
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (
      SELECT DISTINCT new_rows.site_id
      FROM new_rows
      JOIN old_rows ON old_rows.id = new_rows.id
      JOIN phis.sites AS sites ON sites.id = new_rows.site_id
      WHERE new_rows.published_revision_id IS DISTINCT FROM old_rows.published_revision_id
         OR new_rows.path IS DISTINCT FROM old_rows.path
         OR new_rows.tombstoned_at IS DISTINCT FROM old_rows.tombstoned_at
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_TABLE_NAME = 'site_area_scopes' THEN
    -- An Area publishes its structure and its Module selection apart, so either published pointer counts.
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (
      SELECT DISTINCT new_rows.site_id
      FROM new_rows
      JOIN old_rows ON old_rows.id = new_rows.id
      JOIN phis.sites AS sites ON sites.id = new_rows.site_id
      WHERE new_rows.published_revision_id IS DISTINCT FROM old_rows.published_revision_id
         OR new_rows.published_modules_revision_id IS DISTINCT FROM old_rows.published_modules_revision_id
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_TABLE_NAME = 'site_content' THEN
    -- Content publishes apart from structure (CONTENT.md): only a moved published version is something
    -- a Site holds. Saves and submissions move current_version_id and submitted_version_id only.
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (
      SELECT DISTINCT new_rows.site_id
      FROM new_rows
      JOIN old_rows ON old_rows.id = new_rows.id
      JOIN phis.sites AS sites ON sites.id = new_rows.site_id
      WHERE new_rows.published_version_id IS DISTINCT FROM old_rows.published_version_id
         OR new_rows.published_at IS DISTINCT FROM old_rows.published_at
         OR new_rows.expires_at IS DISTINCT FROM old_rows.expires_at
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSIF TG_TABLE_NAME = 'site_auth_config' THEN
    -- Which sign-in methods and registration mode a Site offers is what its auth manifest says, and a
    -- Site process keeps that manifest; a write that changed nothing in it moves nothing.
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (
      SELECT DISTINCT new_rows.site_id
      FROM new_rows
      JOIN old_rows ON old_rows.site_id = new_rows.site_id
      JOIN phis.sites AS sites ON sites.id = new_rows.site_id
      WHERE new_rows.config IS DISTINCT FROM old_rows.config
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  ELSE
    INSERT INTO phis.site_read_marker (site_id, marker)
    SELECT touched.site_id, nextval('phis.site_read_marker_seq')
    FROM (
      SELECT DISTINCT new_rows.site_id
      FROM new_rows
      JOIN old_rows ON old_rows.id = new_rows.id
      JOIN phis.sites AS sites ON sites.id = new_rows.site_id
      WHERE new_rows.published_revision_id IS DISTINCT FROM old_rows.published_revision_id
    ) AS touched
    ON CONFLICT (site_id) DO UPDATE SET marker = EXCLUDED.marker;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS sites_touch_read_marker_update ON phis.sites;
CREATE TRIGGER sites_touch_read_marker_update
  AFTER UPDATE ON phis.sites REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers();

DO $$
DECLARE
  scope_table TEXT;
BEGIN
  -- One trigger per event and table: a trigger with transition tables serves one event.
  FOREACH scope_table IN ARRAY ARRAY['site_page_scopes', 'site_area_scopes', 'site_nav_scopes', 'site_theme_scopes', 'site_auth_config'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_touch_read_marker_insert ON phis.%1$s', scope_table);
    EXECUTE format(
      'CREATE TRIGGER %1$s_touch_read_marker_insert AFTER INSERT ON phis.%1$s '
      'REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers()',
      scope_table);
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_touch_read_marker_update ON phis.%1$s', scope_table);
    EXECUTE format(
      'CREATE TRIGGER %1$s_touch_read_marker_update AFTER UPDATE ON phis.%1$s '
      'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers()',
      scope_table);
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_touch_read_marker_delete ON phis.%1$s', scope_table);
    EXECUTE format(
      'CREATE TRIGGER %1$s_touch_read_marker_delete AFTER DELETE ON phis.%1$s '
      'REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers()',
      scope_table);
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_touch_read_marker_truncate ON phis.%1$s', scope_table);
    EXECUTE format(
      'CREATE TRIGGER %1$s_touch_read_marker_truncate AFTER TRUNCATE ON phis.%1$s '
      'FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers()',
      scope_table);
  END LOOP;
END;
$$;

-- Content moves the marker on a publish and on a deletion. An insert never carries a published version:
-- a row is created by a save and published by a later update, so the insert trigger would only move the
-- marker for drafts.
DROP TRIGGER IF EXISTS site_content_touch_read_marker_update ON phis.site_content;
CREATE TRIGGER site_content_touch_read_marker_update
  AFTER UPDATE ON phis.site_content
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers();
DROP TRIGGER IF EXISTS site_content_touch_read_marker_delete ON phis.site_content;
CREATE TRIGGER site_content_touch_read_marker_delete
  AFTER DELETE ON phis.site_content
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION phis.site_read_touch_markers();

/*
 * The Site's own search (SEARCH.md): what a visitor finds when they search a Site's Pages.
 *
 * The documents are the Site's, not derived here. A Page's words stand in Widget configs, in content
 * whose Page this schema does not know, and in documents a Widget fetches while the Page is drawn, so the
 * Site resolves each published Page the way a request does and writes the result -- one set per Area and
 * language, replaced whole. A set names what it was built from in `fingerprint`; a Site process offering
 * the set phis already holds is told so and writes nothing, which is how several processes noticing one
 * publish produce one index.
 *
 * `search_vector` is derived in the database so the Site never says how text is indexed. The `simple`
 * configuration on purpose: a Site is written in any language and translated into others, and a stemmer
 * for the wrong one does worse than none. The query matches each word as a prefix instead, which is the
 * part of stemming a reader expects ("install" finds "installieren" and "installation").
 *
 * Only the Public and App Areas: the operator's chrome is not a thing anybody searches.
 */
CREATE TABLE IF NOT EXISTS phis.site_search_sets (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  area_id SMALLINT NOT NULL,
  locale VARCHAR(8) NOT NULL,
  fingerprint VARCHAR(128) NOT NULL,
  document_count INT NOT NULL DEFAULT 0,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_search_sets_pkey PRIMARY KEY (site_id, area_id, locale),
  CONSTRAINT site_search_sets_area_check CHECK (area_id IN (1, 2))
);

CREATE TABLE IF NOT EXISTS phis.site_search_documents (
  site_id SMALLINT NOT NULL,
  area_id SMALLINT NOT NULL,
  locale VARCHAR(8) NOT NULL,
  path VARCHAR(512) NOT NULL,
  title VARCHAR(512) NOT NULL DEFAULT '',
  description VARCHAR(2048) NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  search_vector TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, title), 'A')
    || setweight(to_tsvector('simple'::regconfig, description), 'B')
    || setweight(to_tsvector('simple'::regconfig, body), 'C')
  ) STORED,
  CONSTRAINT site_search_documents_set_fk FOREIGN KEY (site_id, area_id, locale)
    REFERENCES phis.site_search_sets (site_id, area_id, locale) ON DELETE CASCADE,
  CONSTRAINT site_search_documents_pkey PRIMARY KEY (site_id, area_id, locale, path)
);

CREATE INDEX IF NOT EXISTS site_search_documents_vector_idx
  ON phis.site_search_documents USING gin (search_vector);

CREATE TABLE IF NOT EXISTS phis.server_addons (
  addon_id VARCHAR(255) PRIMARY KEY,
  package_name VARCHAR(255) NOT NULL,
  package_version VARCHAR(64) NOT NULL,
  server_abi VARCHAR(64) NOT NULL,
  migration_version SMALLINT NOT NULL DEFAULT 0,
  manifest_digest CHAR(64) NOT NULL,
  release_build_id VARCHAR(255) NOT NULL,
  schema_name VARCHAR(63) NULL,
  flags INT NOT NULL DEFAULT 0,
  installed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  upgraded_at TIMESTAMPTZ NULL,
  activated_at TIMESTAMPTZ NULL,
  disabled_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT server_addons_migration_version_check CHECK (migration_version >= 0),
  CONSTRAINT server_addons_schema_name_check CHECK (
    schema_name IS NULL OR schema_name ~ '^phis_addon_[a-z0-9_]+$'
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS server_addons_package_name_unique_idx
  ON phis.server_addons (package_name);

-- Where an Add-on's tables live, derived from its logical id and written down once.
--
-- The derivation is lossy: `@acme-a/b` and `@acme/a-b` compute to the same name. Recording it under a
-- unique index makes the database, not the CLI, the thing that refuses the second one -- and leaves an
-- installed Add-on on the name it already has if the derivation ever changes. NULL means the Add-on
-- owns no tables, which is the common case.
CREATE UNIQUE INDEX IF NOT EXISTS server_addons_schema_name_unique_idx
  ON phis.server_addons (schema_name)
  WHERE schema_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS server_addons_release_build_id_idx
  ON phis.server_addons (release_build_id);

CREATE TABLE IF NOT EXISTS phis.server_capabilities (
  provider_id VARCHAR(255) NOT NULL,
  capability_id VARCHAR(255) NOT NULL,
  interface_digest CHAR(64) NOT NULL,
  release_build_id VARCHAR(255) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT server_capabilities_provider_capability_unique
    PRIMARY KEY (provider_id, capability_id),
  CONSTRAINT server_capabilities_capability_id_unique UNIQUE (capability_id)
);

CREATE INDEX IF NOT EXISTS server_capabilities_provider_id_idx
  ON phis.server_capabilities (provider_id);

CREATE TABLE IF NOT EXISTS phis.site_server_addons (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  flags INT NOT NULL DEFAULT 0,
  configuration_status VARCHAR(32) NOT NULL DEFAULT 'missing',
  configuration_version SMALLINT NOT NULL DEFAULT 0,
  provider_account_reference VARCHAR(512) NULL,
  effective_status VARCHAR(32) NOT NULL DEFAULT 'disabled',
  diagnostic_code VARCHAR(128) NULL,
  configuration_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled_at TIMESTAMPTZ NULL,
  disabled_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  storage_quota_bytes BIGINT NULL,
  storage_quota_objects INT NULL,
  storage_used_bytes BIGINT NOT NULL DEFAULT 0,
  storage_used_objects INT NOT NULL DEFAULT 0,
  CONSTRAINT site_server_addons_site_addon_unique PRIMARY KEY (site_id, addon_id),
  CONSTRAINT site_server_addons_configuration_version_check CHECK (configuration_version >= 0),
  CONSTRAINT site_server_addons_configuration_status_check CHECK (
    configuration_status IN ('missing', 'ready', 'invalid')
  ),
  CONSTRAINT site_server_addons_effective_status_check CHECK (
    effective_status IN (
      'available',
      'missing',
      'disabled',
      'incompatible',
      'misconfigured',
      'unavailable'
    )
  ),
  CONSTRAINT site_server_addons_storage_used_check
    CHECK (storage_used_bytes >= 0 AND storage_used_objects >= 0)
);

CREATE INDEX IF NOT EXISTS site_server_addons_addon_id_idx
  ON phis.site_server_addons (addon_id);

-- Added here rather than with the table: `media_spaces` is created long before `server_addons` exists.
--
-- Cascading, unlike the group Space above. There the contents are a person's and what happens to them
-- is a person's decision; here removing the Add-on is already the deliberate, destructive act, and a
-- Space belonging to a package that is gone belongs to nobody.
ALTER TABLE phis.media_spaces
  DROP CONSTRAINT IF EXISTS media_spaces_addon_fk;
ALTER TABLE phis.media_spaces
  ADD CONSTRAINT media_spaces_addon_fk
    FOREIGN KEY (addon_id) REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE;

-- What an Add-on's own object store holds on this Site, and what it is allowed to hold.
--
-- The ceiling is Core's and not the Add-on's, for the reason a ceiling always is: a package that could
-- check its own limit could also not check it, so the number that decides lives where the Add-on cannot
-- reach it. What an Add-on may do with the figure is read it, so it can tell somebody why a write was
-- refused instead of failing them silently.
--
-- Both counts, not just bytes. Two hundred thousand small objects cost a listing, a backup and a
-- provider bill even when the bytes are unremarkable, and no byte limit expresses that.
--
-- NULL is "no ceiling", the same reading as `media_spaces.quota_bytes`, and the used columns are a
-- running total rather than something counted on demand: counting means listing the store, which is the
-- unbounded operation the ceiling exists to prevent.
CREATE TABLE IF NOT EXISTS phis.server_addon_migrations (
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  migration_version SMALLINT NOT NULL,
  migration_id VARCHAR(255) NOT NULL,
  checksum CHAR(64) NOT NULL,
  release_build_id VARCHAR(255) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT server_addon_migrations_addon_version_unique
    PRIMARY KEY (addon_id, migration_version),
  CONSTRAINT server_addon_migrations_version_check CHECK (migration_version > 0)
);

-- Which signed deliveries this server has already accepted.
--
-- A sender may retry a webhook when unsure it arrived, and a retry carries the delivery id of
-- the first attempt. Without this table the second copy would be a second message in somebody's thread,
-- and an integration would have to make every handler idempotent by itself -- which is exactly the work
-- Core can do once, at the door, for every Add-on.
--
-- The row reserves the delivery before the handler runs, for a hook without `deliveryRetry`. Once the
-- handler started it stays, whatever the handler answered: such a delivery is handled at most once. Only
-- a reservation whose handler never ran is released. Hooks with `deliveryRetry: "onFailure"` claim in
-- `addon_hook_delivery_attempts` below.
--
-- No Site column. A delivery id is the sender's, unique in their system and not per Site, and a hook
-- that is not Site-scoped has no Site to record anyway.
CREATE TABLE IF NOT EXISTS phis.addon_hook_deliveries (
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  delivery_id VARCHAR(255) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT addon_hook_deliveries_pkey PRIMARY KEY (addon_id, delivery_id),
  CONSTRAINT addon_hook_deliveries_delivery_id_check CHECK (delivery_id <> '')
);

-- What `phis maintain` prunes by. The table grows by one row per delivery and is worth nothing after
-- the sender has stopped retrying.
CREATE INDEX IF NOT EXISTS addon_hook_deliveries_received_at_idx
  ON phis.addon_hook_deliveries (received_at);

-- The claims of verified hooks that opted in to redelivery after failure (`deliveryRetry: "onFailure"`).
-- A hook without the opt-in keeps its claims in `addon_hook_deliveries` above; the key is the same
-- (Add-on, delivery id), and a delivery id already claimed there is acknowledged as a duplicate here too,
-- so nothing claimed before the opt-in is replayed.
--
-- The first claim binds the delivery to its Site, hook and the SHA-256 of the raw body: a redelivery of
-- that id for another Site, hook or body is refused, so a retry cannot retarget the original delivery.
-- `state` is 1 Running (an attempt holds `token` until `lease_until`), 2 Failed (released: the next
-- signed delivery of the id takes a new token) or 3 Completed (2xx or a permanent refusal; later
-- deliveries are duplicates). Only the current token settles; an attempt taken over after its lease ran
-- out settles nothing. Forgotten by `hook-deliveries.prune` with `addon_hook_deliveries`.
CREATE TABLE IF NOT EXISTS phis.addon_hook_delivery_attempts (
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  delivery_id VARCHAR(255) NOT NULL,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  hook_id VARCHAR(255) NOT NULL,
  body_sha256 BYTEA NOT NULL,
  state SMALLINT NOT NULL,
  token UUID,
  lease_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 1,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT addon_hook_delivery_attempts_pkey PRIMARY KEY (addon_id, delivery_id),
  CONSTRAINT addon_hook_delivery_attempts_delivery_id_check CHECK (delivery_id <> ''),
  CONSTRAINT addon_hook_delivery_attempts_body_sha256_check CHECK (octet_length(body_sha256) = 32),
  CONSTRAINT addon_hook_delivery_attempts_attempts_check CHECK (attempts >= 1),
  CONSTRAINT addon_hook_delivery_attempts_state_check CHECK (
    (state = 1 AND token IS NOT NULL AND lease_until IS NOT NULL AND completed_at IS NULL)
    OR (state = 2 AND token IS NULL AND lease_until IS NULL AND completed_at IS NULL)
    OR (state = 3 AND token IS NULL AND lease_until IS NULL AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS addon_hook_delivery_attempts_received_at_idx
  ON phis.addon_hook_delivery_attempts (received_at);

CREATE INDEX IF NOT EXISTS addon_hook_delivery_attempts_site_id_idx
  ON phis.addon_hook_delivery_attempts (site_id);

-- A subject is the reference Core hands an Add-on in place of a user id: one per person and Site, so a
-- purchase one Add-on records and a right another one reads are about the same reference.
CREATE TABLE IF NOT EXISTS phis.entitlement_subjects (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  reference VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT entitlement_subjects_user_unique UNIQUE (site_id, user_id),
  CONSTRAINT entitlement_subjects_reference_unique UNIQUE (reference),
  CONSTRAINT entitlement_subjects_reference_check CHECK (reference ~ '^sub_[a-z0-9]{24}$')
);

-- What Core owes an Add-on, written in the transaction that caused it.
--
-- Telling an integration in the request that produced the change would tie a person's reply to a third
-- party's availability, and a delivery attempted before the commit would announce something that may
-- still roll back. The row is written with the change and dispatched after it; what fails waits for the
-- run of Core's job `addon-events.deliver`, which the scheduler starts every five minutes.
--
-- `thread_id` is not payload. It is what bounds the delivery: a row exists only for an Add-on holding a
-- synced link to that thread, so the outbox cannot become a Site-wide feed of every conversation
-- arriving by push instead of by pull.
-- Minimal Payment execution records. Financial evidence is retained on consumer/provider removal.
CREATE TABLE IF NOT EXISTS phis.payment_profiles (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  key VARCHAR(64) NOT NULL,
  provider_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  draft JSONB NOT NULL,
  merchant_identity VARCHAR(255) NULL,
  revision INT NOT NULL DEFAULT 1 CHECK (revision > 0),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  retired BOOLEAN NOT NULL DEFAULT FALSE,
  probed_at TIMESTAMPTZ NULL,
  -- What the Provider declared when Core last asked, per uppercase currency code and per pricing policy
  -- (`PhisPaymentProfileFeatures`); NULL until the first probe.
  features JSONB NULL,
  PRIMARY KEY (site_id, key),
  CHECK (key ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  CHECK (NOT enabled OR (merchant_identity IS NOT NULL AND probed_at IS NOT NULL AND NOT retired))
);

CREATE TABLE IF NOT EXISTS phis.payments (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  provider_key VARCHAR(255) NOT NULL,
  merchant_identity VARCHAR(255) NOT NULL,
  profile_revision INT NOT NULL CHECK (profile_revision > 0),
  currency_exponent SMALLINT NOT NULL CHECK (currency_exponent BETWEEN 0 AND 4),
  method_features JSONB NOT NULL,
  binding JSONB NULL,
  record JSONB NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  lease_token UUID NULL,
  lease_until TIMESTAMPTZ NULL,
  -- A verified notification arrived while another call held the lease: the generation it met. Cleared by the
  -- reconciliation that claimed after it and asked the Provider; until then the maintenance run selects the payment.
  notified_generation INTEGER NULL,
  -- The payment's disputes in one word as last observed (PAYMENTS.md, disputes); NULL: none ever reported.
  dispute VARCHAR(4) NULL CONSTRAINT payments_dispute_check CHECK (dispute IN ('open','won','lost')),
  -- Whose documents this payment's are (`billing:v1`): the buyer's entitlement subject, and the list line of
  -- its documents; NULL for a guest's and for the payment's description. Core's own, never in `record`.
  document_subject VARCHAR(255) NULL,
  document_label VARCHAR(200) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.payment_profiles(site_id, key) ON DELETE RESTRICT,
  UNIQUE (site_id, consumer_addon_id, id),
  CHECK (record->>'id' = id::text),
  -- The record names its consumer (`PhisPayment.consumerAddonId`), which an observer reads; it is the column's.
  CONSTRAINT payments_record_consumer_check CHECK (record->>'consumerAddonId' = consumer_addon_id),
  CHECK ((record->'amount'->>'minor') ~ '^[1-9][0-9]{0,15}$'),
  CHECK (jsonb_typeof(record->'pricing') = 'object'),
  -- The customer owes the validated total once the Provider reported one, and the base amount before.
  CHECK ((record->>'capturedMinor')::numeric BETWEEN 0 AND COALESCE((record->'totals'->'total'->>'minor')::numeric, (record->'amount'->>'minor')::numeric)),
  CHECK ((record->>'refundedMinor')::numeric BETWEEN 0 AND (record->>'capturedMinor')::numeric),
  CHECK (record->>'status' IN ('created','awaiting_customer','processing','authorized','captured','canceled','expired','failed')),
  -- When Core first observed the capture (`PhisPayment.capturedAt`); null before.
  CONSTRAINT payments_captured_at_check CHECK (jsonb_typeof(record->'capturedAt') IN ('null','string')),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS payments_remote_binding_idx
  ON phis.payments (site_id, profile_key, (binding->>'reference')) WHERE binding IS NOT NULL;
-- A profile's payments, newest first (`listPayments`): an observer's every consumer's, a consumer's its own.
CREATE INDEX IF NOT EXISTS payments_profile_listing_idx
  ON phis.payments (site_id, profile_key, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS payments_active_reference_idx
  ON phis.payments (site_id, consumer_addon_id, (record->>'reference'))
  WHERE record->>'status' NOT IN ('failed','expired','canceled') OR ((record->>'flags')::int & 1) <> 0;
-- Under `stated` one calculation is recorded once, at the capture of the one payment that may still capture it
-- (or did): a second payment stating it is refused while the first has not ended (`taxes:v1`, TAXES.md).
CREATE UNIQUE INDEX IF NOT EXISTS payments_stated_calculation_idx
  ON phis.payments (site_id, (record->'pricing'->'taxes'->>'calculationId'))
  WHERE record->'pricing'->>'tax' = 'stated' AND (record->>'status' NOT IN ('failed','expired','canceled') OR ((record->>'flags')::int & 1) <> 0);

-- A payment method a Provider holds for a payer (PAYMENTS.md, stored methods). Core keeps the Provider's
-- opaque binding and the record a consumer reads; payment details never reach this database. The
-- features are the method's as they stood when it was stored, so a later charge is judged by what was
-- agreed then and needs no live probe.
CREATE TABLE IF NOT EXISTS phis.payment_stored_methods (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  payer_reference VARCHAR(255) NOT NULL,
  method_features JSONB NOT NULL,
  binding JSONB NULL,
  record JSONB NOT NULL,
  -- A set-up without payment: the consumer's key, so a repeated request finds the same record, and the
  -- hosted page it was answered with, so that request can be answered the same way again.
  setup_key VARCHAR(255) NULL,
  setup_checkout JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.payment_profiles(site_id, key) ON DELETE RESTRICT,
  UNIQUE (site_id, consumer_addon_id, setup_key),
  CHECK (record->>'id' = id::text),
  CHECK (record->>'payerReference' = payer_reference),
  CHECK (record->>'status' IN ('pending','active','invalid','revoked','expired')),
  -- A method a charge can be sent to has a binding; one that never got one cannot be active.
  CHECK (record->>'status' <> 'active' OR binding IS NOT NULL)
);
-- Not unique: a payer who stores the same means twice may be given the same reference by the Provider,
-- and refusing the second record would leave its payment unable to settle.
CREATE INDEX IF NOT EXISTS payment_stored_methods_remote_binding_idx
  ON phis.payment_stored_methods (site_id, profile_key, (binding->>'reference')) WHERE binding IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_stored_methods_payer_idx
  ON phis.payment_stored_methods (site_id, consumer_addon_id, profile_key, payer_reference, created_at DESC);

CREATE TABLE IF NOT EXISTS phis.payment_operations (
  id UUID PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  site_id SMALLINT NOT NULL,
  consumer_addon_id VARCHAR(255) NOT NULL,
  action VARCHAR(16) NOT NULL CHECK (action IN ('create','complete','capture','cancel','refund','charge')),
  idempotency_key VARCHAR(255) NOT NULL,
  request JSONB NOT NULL,
  command JSONB NOT NULL,
  record JSONB NOT NULL,
  first_possible_submission_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, consumer_addon_id, payment_id) REFERENCES phis.payments(site_id, consumer_addon_id, id) ON DELETE RESTRICT,
  UNIQUE (site_id, consumer_addon_id, action, idempotency_key),
  CHECK (record->>'state' IN ('reserved','pending','succeeded','failed','indeterminate'))
);
CREATE INDEX IF NOT EXISTS payment_operations_unresolved_idx ON phis.payment_operations (payment_id)
  WHERE record->>'state' IN ('reserved','pending','indeterminate');
-- A payment's operations in the order they were reserved: read by every command and every observation.
CREATE INDEX IF NOT EXISTS payment_operations_payment_idx ON phis.payment_operations (payment_id, first_possible_submission_at, id);

CREATE TABLE IF NOT EXISTS phis.payment_refunds (
  id UUID PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  operation_id UUID NULL UNIQUE REFERENCES phis.payment_operations(id) ON DELETE RESTRICT,
  remote_reference VARCHAR(255) NULL,
  binding JSONB NULL,
  record JSONB NOT NULL,
  -- When Core first recorded the refund: what `listRefunds` orders by.
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- A refund the merchant paid outside the Provider and recorded (`recordRefund`); NULL for every other.
  recorded_paid_at TIMESTAMPTZ NULL,
  recorded_note VARCHAR(500) NULL,
  recorded_by_subject_id INT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE SET NULL,
  UNIQUE (payment_id, remote_reference),
  CHECK ((record->'amount'->>'minor') ~ '^[1-9][0-9]{0,15}$'),
  CHECK (record->>'status' IN ('pending','succeeded','failed','canceled')),
  CONSTRAINT payment_refunds_recorded_check CHECK (
    (recorded_paid_at IS NULL) = (recorded_note IS NULL)
    AND (recorded_paid_at IS NOT NULL OR recorded_by_subject_id IS NULL)
    AND (recorded_paid_at IS NULL OR
      (remote_reference IS NULL AND operation_id IS NOT NULL AND record->>'status' = 'succeeded'))
  )
);

CREATE TABLE IF NOT EXISTS phis.payment_notification_receipts (
  site_id SMALLINT NOT NULL,
  profile_key VARCHAR(64) NOT NULL,
  delivery_id VARCHAR(255) NOT NULL,
  payment_id UUID NOT NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  processed BOOLEAN NOT NULL DEFAULT FALSE,
  claim_token UUID NOT NULL,
  claim_until TIMESTAMPTZ NOT NULL,
  processed_at TIMESTAMPTZ NULL,
  PRIMARY KEY (site_id, profile_key, delivery_id),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.payment_profiles(site_id, key) ON DELETE RESTRICT
);

-- An agreement Core keeps the schedule of (PAYMENTS.md, subscriptions). `record` is what a consumer reads.
-- `anchor_at` is the start of the current term and `term_first_index` the index of its first period, from
-- which every later boundary is computed (the record's `term`, mirrored); `next_charge_at` mirrors the
-- record for the scheduler's index; the lease keeps two scheduler runs from working on one subscription
-- at a time. Under the collection mode `invoice` the record's collection carries `leadDays` (0 to 30) and
-- `dueDays` (0 to 90), the days from an invoice's issue to its due date.
CREATE TABLE IF NOT EXISTS phis.payment_subscriptions (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  request JSONB NOT NULL,
  record JSONB NOT NULL,
  anchor_at TIMESTAMPTZ NULL,
  term_first_index INT NOT NULL DEFAULT 0 CHECK (term_first_index >= 0),
  next_charge_at TIMESTAMPTZ NULL,
  lease_token UUID NULL,
  lease_until TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.payment_profiles(site_id, key) ON DELETE RESTRICT,
  UNIQUE (site_id, consumer_addon_id, idempotency_key),
  CHECK (record->>'id' = id::text),
  CHECK (record->>'status' IN ('pending','active','past_due','canceled')),
  CONSTRAINT payment_subscriptions_collection_check CHECK (record->'collection'->>'mode' IN ('automatic','payment-request','invoice')),
  CONSTRAINT payment_subscriptions_due_days_check CHECK (record->'collection'->>'mode' <> 'invoice'
    OR (record->'collection'->>'dueDays')::int BETWEEN 0 AND 90),
  CONSTRAINT payment_subscriptions_grace_check CHECK ((record->>'graceDays')::int BETWEEN 0 AND 30),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_subscriptions_live_reference_idx
  ON phis.payment_subscriptions (site_id, consumer_addon_id, (record->>'reference')) WHERE record->>'status' <> 'canceled';
CREATE INDEX IF NOT EXISTS payment_subscriptions_due_idx
  ON phis.payment_subscriptions (next_charge_at) WHERE next_charge_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_subscriptions_method_idx
  ON phis.payment_subscriptions ((record->>'storedMethodId')) WHERE record->>'status' <> 'canceled';

-- One row per period. The key is what makes a period exist once however often the scheduler tries.
-- Under `invoice` the record's `documentId` is the invoice of billing:v1 that asks for the period (linked when
-- it becomes available) and, once settled, the one that paid it; `settlement_key` is the consumer's
-- idempotency key of `settlePeriodByDocument`, once per subscription.
CREATE TABLE IF NOT EXISTS phis.payment_subscription_periods (
  subscription_id UUID NOT NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT,
  period_index INT NOT NULL CHECK (period_index >= 0),
  -- How many charges the schedule has made for this period; what the dunning policy counts.
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Under `automatic`, what kept Core from charging at all (never the payer's side, which `attempts` counts):
  -- on how many different days (UTC) since the last real attempt, the last such day, and how many charges
  -- were not made for this period in all. `unavailable_attempts` above 0 says the grace was moved on once.
  unavailable_days SMALLINT NOT NULL DEFAULT 0 CHECK (unavailable_days >= 0),
  unavailable_on DATE NULL,
  unavailable_attempts INTEGER NOT NULL DEFAULT 0 CHECK (unavailable_attempts >= 0),
  -- Under `payment-request`, the moments of the requested period already said, each once:
  -- 1 = requested, 2 = reminder, 4 = due, 8 = grace-ending. Under `invoice`, 1 and 4 mark the period opened
  -- and its invoice overdue; nothing is said for them.
  moments SMALLINT NOT NULL DEFAULT 0 CHECK (moments BETWEEN 0 AND 15),
  settlement_key VARCHAR(255) NULL,
  record JSONB NOT NULL,
  PRIMARY KEY (subscription_id, period_index),
  CHECK ((record->>'index')::int = period_index),
  CHECK (record->>'status' IN ('open','paid','failed','void')),
  CONSTRAINT payment_subscription_periods_document_check CHECK (jsonb_typeof(record->'documentId') IN ('null','string')),
  -- `paidAt` stands exactly on a paid period: the capture that paid it, or the settlement of its invoice.
  CONSTRAINT payment_subscription_periods_paid_at_check CHECK (
    jsonb_typeof(record->'paidAt') IN ('null','string') AND ((record->>'status' = 'paid') = (record->'paidAt' <> 'null'::jsonb))
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_subscription_periods_settlement_key_idx
  ON phis.payment_subscription_periods (subscription_id, settlement_key) WHERE settlement_key IS NOT NULL;

-- A change of a subscription's terms (PAYMENTS.md, changes). `record` is what a consumer reads; the request
-- is kept for idempotency. At most one change of a subscription is pending (`scheduled` or
-- `awaiting_payment`); `payment_id` is the payment of its `due`, linked in that payment's own transaction.
CREATE TABLE IF NOT EXISTS phis.payment_subscription_changes (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  subscription_id UUID NOT NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT,
  reference VARCHAR(40) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  payment_id UUID NULL UNIQUE REFERENCES phis.payments(id) ON DELETE RESTRICT,
  request JSONB NOT NULL,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (subscription_id, reference),
  UNIQUE (site_id, consumer_addon_id, idempotency_key),
  CHECK (record->>'id' = id::text),
  CHECK (record->>'status' IN ('scheduled','awaiting_payment','applied','void')),
  CHECK (record->>'timing' IN ('now','period-end'))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_subscription_changes_pending_idx
  ON phis.payment_subscription_changes (subscription_id) WHERE record->>'status' IN ('scheduled','awaiting_payment');

-- What Core still does after a capture or a succeeded refund (PAYMENTS.md, records): the Provider's documents,
-- what was settled, and under `stated` the tax (`tax`: the sale recorded at the capture, a refund's reversal;
-- TAXES.md). One task per payment, refund (NULL: the capture) and kind, written with the fact and done by the
-- Core job `payments.records.collect`. Retried after 5 and 15 minutes, 1 and 6 hours, then daily, for 14 days
-- from `created_at`; then `failed`. An attempt the Provider could not be reached for is not counted; a tax the
-- engine refused fails at once. `fact_at` is when Core observed the capture or refund -- the instant a tax is
-- posted at -- and a retry never moves it.
CREATE TABLE IF NOT EXISTS phis.payment_record_tasks (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL REFERENCES phis.payments(id) ON DELETE CASCADE,
  refund_id UUID NULL REFERENCES phis.payment_refunds(id) ON DELETE CASCADE,
  kind VARCHAR(16) NOT NULL CONSTRAINT payment_record_tasks_kind_check CHECK (kind IN ('documents','settlements','tax')),
  state VARCHAR(8) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed')),
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT NULL,
  lease_token UUID NULL,
  lease_until TIMESTAMPTZ NULL,
  fact_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT payment_record_tasks_unique UNIQUE NULLS NOT DISTINCT (payment_id, refund_id, kind),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX IF NOT EXISTS payment_record_tasks_due_idx
  ON phis.payment_record_tasks (next_attempt_at) WHERE state = 'pending';
-- A Site's tasks of one kind, newest fact first: the failed tax recordings staff are shown (`phis tax recordings`).
CREATE INDEX IF NOT EXISTS payment_record_tasks_site_kind_idx
  ON phis.payment_record_tasks (site_id, kind, fact_at DESC);

-- What one balance movement of a payment did to the merchant's balance at the Provider (`payments:v1`
-- `listSettlements`): a capture, a refund (with `refund_id`, also a failed refund coming back), a dispute.
-- Recorded by Core and never rewritten: a later correction is a further record. `settled`, `fee`,
-- `withheld_tax` and `net` are signed from the merchant's side in one `settled_currency` (in positive, out
-- negative; a fee charged positive, given back negative; tax withheld positive, given back negative), and
-- `net = settled - fee - withheld_tax` always; `gross` is the payment's or refund's magnitude in its own
-- currency. `exchange_rate` is the Provider's string, never used in arithmetic.
CREATE TABLE IF NOT EXISTS phis.payment_settlements (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  payment_id UUID NOT NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  -- What the movement was; `refund_id` is set exactly for a refund and a refund coming back.
  kind VARCHAR(20) NOT NULL CONSTRAINT payment_settlements_kind_check
    CHECK (kind IN ('capture','refund','refund-returned','dispute','dispute-returned','adjustment')),
  refund_id UUID NULL REFERENCES phis.payment_refunds(id) ON DELETE RESTRICT,
  provider_reference VARCHAR(255) NOT NULL,
  gross_currency CHAR(3) NOT NULL,
  gross_minor BIGINT NOT NULL CHECK (gross_minor >= 0),
  settled_currency CHAR(3) NOT NULL,
  settled_minor BIGINT NOT NULL,
  fee_minor BIGINT NOT NULL,
  withheld_tax_minor BIGINT NULL,
  net_minor BIGINT NOT NULL,
  exchange_rate NUMERIC(20,10) NULL CHECK (exchange_rate > 0),
  available_at TIMESTAMPTZ NULL,
  booked_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.payment_profiles(site_id, key) ON DELETE RESTRICT,
  UNIQUE (site_id, profile_key, provider_reference),
  CONSTRAINT payment_settlements_balanced_check CHECK (net_minor = settled_minor - fee_minor - COALESCE(withheld_tax_minor, 0)),
  CONSTRAINT payment_settlements_refund_kind_check CHECK ((refund_id IS NOT NULL) = (kind IN ('refund','refund-returned')))
);
CREATE INDEX IF NOT EXISTS payment_settlements_payment_idx ON phis.payment_settlements (payment_id, booked_at);

-- Taxes (`taxes:v1`, TAXES.md). A tax profile is to `taxes:v1` what a merchant profile is to `payments:v1`:
-- a Site-local key bound to one engine -- Core's own rates engine (`provider_addon_id` NULL, provider key
-- `@phis/server/taxes/rates`, always `live`, no credentials) or a tax service Add-on -- one account and one
-- mode. `flags`: 1 Enabled, 2 Retired. `features` is the recorded `PhisTaxProviderFeatures`; a rates profile's
-- is rewritten whenever its rows or registrations change. Financial evidence: nothing here cascades.
CREATE TABLE IF NOT EXISTS phis.tax_profiles (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  key VARCHAR(64) NOT NULL,
  provider_key VARCHAR(255) NOT NULL,
  provider_addon_id VARCHAR(255) NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  mode VARCHAR(4) NOT NULL CHECK (mode IN ('test','live')),
  -- The seller's home country, as printed (`PhisTaxCalculation.seller.country`).
  home_country CHAR(2) NOT NULL CHECK (home_country ~ '^[A-Z]{2}$'),
  credential_references JSONB NOT NULL DEFAULT '{}'::jsonb,
  account_identity VARCHAR(255) NULL,
  revision INT NOT NULL DEFAULT 1 CHECK (revision > 0),
  flags SMALLINT NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 3),
  probed_at TIMESTAMPTZ NULL,
  features JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, key),
  CHECK (key ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  CONSTRAINT tax_profiles_engine_check CHECK ((provider_addon_id IS NULL) = (provider_key = '@phis/server/taxes/rates')),
  CONSTRAINT tax_profiles_rates_check CHECK (provider_addon_id IS NOT NULL OR (mode = 'live' AND credential_references = '{}'::jsonb)),
  CONSTRAINT tax_profiles_enabled_check CHECK ((flags & 1) = 0 OR (features IS NOT NULL AND probed_at IS NOT NULL AND (flags & 2) = 0))
);

-- Which consuming Add-on may do what on a tax profile. `operations` bits: 1 calculate (with validateTaxId),
-- 2 record, 4 reverse, 8 read. `merchant_actions` is `PhisTaxProfileGrant.merchantActions`. No grant, no access.
CREATE TABLE IF NOT EXISTS phis.tax_profile_grants (
  site_id SMALLINT NOT NULL,
  profile_key VARCHAR(64) NOT NULL,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  operations SMALLINT NOT NULL CHECK (operations BETWEEN 1 AND 15),
  merchant_actions JSONB NOT NULL DEFAULT '{}'::jsonb,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, profile_key, consumer_addon_id),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT
);

-- Where the seller of a rates profile is registered, one row per jurisdiction (an OSS registration names each
-- member state it covers). A `taxable` rate row needs one on its dates; they are the rates profile's
-- `features.registrations`.
CREATE TABLE IF NOT EXISTS phis.tax_registrations (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  profile_key VARCHAR(64) NOT NULL,
  jurisdiction VARCHAR(16) NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}(-[A-Z0-9]{1,8})?$'),
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('domestic','oss-union','oss-non-union','ioss','state','other')),
  tax_id VARCHAR(64) NULL CHECK (tax_id <> ''),
  active_from DATE NOT NULL,
  expires_at DATE NULL CHECK (expires_at >= active_from),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS tax_registrations_profile_idx ON phis.tax_registrations (site_id, profile_key, jurisdiction, active_from);

-- The rows of a rates profile (`PhisTaxRate`). Never edited and never deleted: a change closes a row
-- (`valid_to`) and opens another, each through `phis.tax_rate_changes`; only the source bookkeeping
-- (`checked_at`, `silent_since`) moves. `rate_milli` is the rate times 1000 ("8.1" = 8100). `flags`:
-- 1 ReverseChargeEligible, 2 Sourced. Rows of one key (country, region, category) never overlap in time
-- (written under the profile's lock).
CREATE TABLE IF NOT EXISTS phis.tax_rates (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  profile_key VARCHAR(64) NOT NULL,
  country VARCHAR(2) NOT NULL CHECK (country = '*' OR country ~ '^[A-Z]{2}$'),
  region VARCHAR(16) NULL CHECK (region ~ '^[A-Z]{2}-[A-Z0-9]{1,8}$'),
  category VARCHAR(16) NOT NULL CHECK (category IN ('*','general','reduced-goods','digital-goods','digital-service','service','shipping','exempt')),
  taxability VARCHAR(16) NOT NULL CHECK (taxability IN ('taxable','zero-rated','exempt','outside-scope')),
  rate_milli INT NOT NULL CHECK (rate_milli BETWEEN 0 AND 100000),
  jurisdiction VARCHAR(16) NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}(-[A-Z0-9]{1,8})?$'),
  label VARCHAR(40) NOT NULL CHECK (label <> ''),
  valid_from DATE NOT NULL,
  valid_to DATE NULL CHECK (valid_to >= valid_from),
  flags SMALLINT NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 3),
  checked_at TIMESTAMPTZ NULL,
  -- Since when no rate source answered for this `Sourced` row; NULL while one does.
  silent_since TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT,
  CONSTRAINT tax_rates_zero_check CHECK (taxability = 'taxable' OR rate_milli = 0),
  CONSTRAINT tax_rates_region_scope_check CHECK (region IS NULL OR (country <> '*' AND left(region, 2) = country AND category <> '*'))
);
CREATE INDEX IF NOT EXISTS tax_rates_lookup_idx ON phis.tax_rates (site_id, profile_key, country, category, valid_from);

-- Every change of a rates profile's table, proposed by a rate source or a person and decided by a person:
-- `open` a row, `replace` a row from a date (closes it the day before and opens the new one), `close` a row.
-- `proposal` holds the new row (`PhisTaxRatePresetRow` without dates) or `{}` for a close; `effective_on` is
-- the new row's first day, or the closed row's last. A source's newer proposal for the same row supersedes
-- the pending one. Kept as long as the rows they touched: the auditor's log.
CREATE TABLE IF NOT EXISTS phis.tax_rate_changes (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  profile_key VARCHAR(64) NOT NULL,
  kind VARCHAR(8) NOT NULL CHECK (kind IN ('open','replace','close')),
  state VARCHAR(10) NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed','confirmed','rejected','superseded')),
  rate_id UUID NULL REFERENCES phis.tax_rates(id) ON DELETE RESTRICT,
  proposal JSONB NOT NULL,
  effective_on DATE NOT NULL,
  source_key VARCHAR(64) NULL,
  -- What the source answered (`PhisTaxRateReport`) and for which date it was asked.
  source_answer JSONB NULL,
  proposed_by VARCHAR(8) NOT NULL CHECK (proposed_by IN ('operator','user','source')),
  proposed_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by VARCHAR(8) NULL CHECK (decided_by IN ('operator','user')),
  decided_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ NULL,
  reason VARCHAR(500) NULL,
  -- The row a confirmed `open` or `replace` opened.
  opened_rate_id UUID NULL REFERENCES phis.tax_rates(id) ON DELETE RESTRICT,
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT,
  CONSTRAINT tax_rate_changes_row_check CHECK ((kind = 'open') = (rate_id IS NULL)),
  CONSTRAINT tax_rate_changes_source_check CHECK ((proposed_by = 'source') = (source_key IS NOT NULL)),
  CONSTRAINT tax_rate_changes_decided_check CHECK ((state = 'proposed') = (decided_at IS NULL)
    AND (state IN ('confirmed','rejected')) = (decided_by IS NOT NULL)),
  CONSTRAINT tax_rate_changes_opened_check CHECK (opened_rate_id IS NULL OR (state = 'confirmed' AND kind <> 'close'))
);
CREATE UNIQUE INDEX IF NOT EXISTS tax_rate_changes_pending_row_idx ON phis.tax_rate_changes (rate_id) WHERE state = 'proposed';
CREATE INDEX IF NOT EXISTS tax_rate_changes_profile_idx ON phis.tax_rate_changes (site_id, profile_key, proposed_at DESC);

-- The Site's rate sources (`@phis/server/service/tax-rates` Add-ons) in the administrator's one order
-- (`position`, 1 first): per country and category the first source that reports a rate proposes it, a later
-- one fills only what the earlier ones lack. `probe` is the last `PhisTaxRateSourceProbe`.
CREATE TABLE IF NOT EXISTS phis.tax_rate_sources (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  key VARCHAR(64) NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  provider_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  provider_key VARCHAR(255) NOT NULL,
  credential_references JSONB NOT NULL DEFAULT '{}'::jsonb,
  position SMALLINT NOT NULL CHECK (position >= 1),
  probe JSONB NULL,
  probed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, key),
  CONSTRAINT tax_rate_sources_position_unique UNIQUE (site_id, position) DEFERRABLE INITIALLY DEFERRED
);

-- When the Core job `taxes.rates.sync` last asked a Site's sources, and how many days apart it asks.
CREATE TABLE IF NOT EXISTS phis.tax_rate_sync (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  every_days SMALLINT NOT NULL DEFAULT 7 CHECK (every_days BETWEEN 1 AND 366),
  last_run_at TIMESTAMPTZ NULL,
  last_result JSONB NULL
);

-- Core's checks of tax ids (`PhisTaxIdCheck`), reused for 24 hours per value; kept as long as a calculation
-- or transaction refers to one, else 30 days (`taxes.prune`).
CREATE TABLE IF NOT EXISTS phis.tax_id_checks (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  type VARCHAR(8) NOT NULL CHECK (type IN ('eu_vat','ch_vat')),
  value VARCHAR(64) NOT NULL,
  country CHAR(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  level VARCHAR(8) NOT NULL CHECK (level IN ('format','registry')),
  result VARCHAR(12) NOT NULL CHECK (result IN ('valid','invalid','unavailable')),
  registry JSONB NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tax_id_checks_reuse_idx ON phis.tax_id_checks (site_id, type, value, country, level, checked_at DESC);

-- A calculation (`PhisTaxCalculation` in `record`) and the canonical input it answered, with its fingerprint
-- for reuse (same consumer and profile, under 60 minutes, same tax date). `engine` holds what the rates
-- engine used per line (the rate row ids); `binding` a tax service's. Kept until `expires_at` unless recorded.
CREATE TABLE IF NOT EXISTS phis.tax_calculations (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  profile_revision INT NOT NULL,
  provider_key VARCHAR(255) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  tax_date DATE NOT NULL,
  request JSONB NOT NULL,
  record JSONB NOT NULL,
  binding JSONB NULL,
  engine JSONB NULL,
  evidence JSONB NOT NULL,
  tax_id_check_id UUID NULL REFERENCES phis.tax_id_checks(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT,
  CHECK (record->>'id' = id::text)
);
CREATE INDEX IF NOT EXISTS tax_calculations_reuse_idx
  ON phis.tax_calculations (site_id, consumer_addon_id, profile_key, fingerprint, created_at DESC);
CREATE INDEX IF NOT EXISTS tax_calculations_expiry_idx ON phis.tax_calculations (expires_at);

-- The ledger: every recorded sale, reversal and reinstatement (`PhisTaxTransaction` in `record`), whatever engine
-- computed it. `mode` `test` never reaches the report. Amounts are magnitudes; the kind says the direction. Kept ten
-- years after the end of the year posted (`retain_until`, MWSTG art. 70, art. 369k VAT Directive). It names no
-- account, so deleting a person's account leaves nothing to detach.
CREATE TABLE IF NOT EXISTS phis.tax_transactions (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  provider_key VARCHAR(255) NOT NULL,
  -- A `reinstatement` takes one reversal back whole (`reverses_id`); it counts like a sale.
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('sale','reversal','reinstatement')),
  mode VARCHAR(4) NOT NULL CHECK (mode IN ('test','live')),
  reference VARCHAR(255) NOT NULL,
  calculation_id UUID NULL UNIQUE REFERENCES phis.tax_calculations(id) ON DELETE RESTRICT,
  reverses_id UUID NULL REFERENCES phis.tax_transactions(id) ON DELETE RESTRICT,
  -- A reversal's mode at the engine: `full` (the first and only one, of everything) or `partial`.
  reversal_mode VARCHAR(7) NULL CHECK (reversal_mode IN ('full','partial')),
  posted_at TIMESTAMPTZ NOT NULL,
  currency CHAR(3) NOT NULL,
  basis VARCHAR(5) NOT NULL CHECK (basis IN ('final','net')),
  base_minor BIGINT NOT NULL CHECK (base_minor >= 0),
  tax_minor BIGINT NOT NULL CHECK (tax_minor >= 0),
  total_minor BIGINT NOT NULL,
  flags SMALLINT NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 3),
  tax_id_check_id UUID NULL REFERENCES phis.tax_id_checks(id) ON DELETE RESTRICT,
  payment_id UUID NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  refund_id UUID NULL REFERENCES phis.payment_refunds(id) ON DELETE RESTRICT,
  binding JSONB NULL,
  record JSONB NOT NULL,
  retain_until DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT,
  CHECK (record->>'id' = id::text),
  CONSTRAINT tax_transactions_subject_check CHECK ((kind = 'sale') = (calculation_id IS NOT NULL)
    AND (kind <> 'sale') = (reverses_id IS NOT NULL) AND (kind = 'reversal') = (reversal_mode IS NOT NULL)),
  CONSTRAINT tax_transactions_total_check CHECK (total_minor = base_minor + CASE basis WHEN 'net' THEN tax_minor ELSE 0 END),
  CONSTRAINT tax_transactions_refund_check CHECK (refund_id IS NULL OR (payment_id IS NOT NULL AND kind = 'reversal'))
);
CREATE INDEX IF NOT EXISTS tax_transactions_reference_idx ON phis.tax_transactions (site_id, consumer_addon_id, reference, created_at);
CREATE INDEX IF NOT EXISTS tax_transactions_reverses_idx ON phis.tax_transactions (reverses_id) WHERE reverses_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tax_transactions_posted_idx ON phis.tax_transactions (site_id, posted_at, id);
-- A reversal is taken back once.
CREATE UNIQUE INDEX IF NOT EXISTS tax_transactions_reinstated_once_idx
  ON phis.tax_transactions (reverses_id) WHERE kind = 'reinstatement';

-- A transaction's lines, what the report sums: per line its amount in the transaction's basis, tax, rate
-- (times 1000), jurisdiction and taxability, and for the rates engine the row it took. A reversal's line
-- names its sale's line by `reference`.
CREATE TABLE IF NOT EXISTS phis.tax_transaction_lines (
  transaction_id UUID NOT NULL REFERENCES phis.tax_transactions(id) ON DELETE RESTRICT,
  position SMALLINT NOT NULL CHECK (position >= 0),
  reference VARCHAR(255) NOT NULL,
  category VARCHAR(16) NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  tax_minor BIGINT NOT NULL CHECK (tax_minor >= 0),
  rate_milli INT NULL CHECK (rate_milli BETWEEN 0 AND 100000),
  jurisdiction VARCHAR(16) NULL,
  taxability VARCHAR(16) NOT NULL CHECK (taxability IN ('taxable','zero-rated','exempt','outside-scope','reverse-charge','not-registered')),
  rate_id UUID NULL REFERENCES phis.tax_rates(id) ON DELETE RESTRICT,
  PRIMARY KEY (transaction_id, position),
  UNIQUE (transaction_id, reference)
);

-- Durable `record`, `reverse` and `reinstate` operations (TAXES.md, idempotency): the request under the consumer's key, the
-- reserved transaction id, the command sent to a tax service with its one provider idempotency key, and the
-- outcome. The rates engine records inside Core's own transaction, so its operations are never indeterminate.
-- `command` of a reversal holds Core's split per line, which the next reversal counts while this one is open.
CREATE TABLE IF NOT EXISTS phis.tax_operations (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE RESTRICT,
  consumer_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  profile_key VARCHAR(64) NOT NULL,
  action VARCHAR(16) NOT NULL CHECK (action IN ('record','reverse','reinstate')),
  idempotency_key VARCHAR(255) NOT NULL,
  request JSONB NOT NULL,
  transaction_id UUID NOT NULL UNIQUE,
  calculation_id UUID NULL REFERENCES phis.tax_calculations(id) ON DELETE RESTRICT,
  reverses_id UUID NULL REFERENCES phis.tax_transactions(id) ON DELETE RESTRICT,
  command JSONB NOT NULL,
  provider_idempotency_key VARCHAR(255) NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN ('reserved','pending','succeeded','failed','indeterminate')),
  error_code VARCHAR(40) NULL,
  binding JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (site_id, profile_key) REFERENCES phis.tax_profiles(site_id, key) ON DELETE RESTRICT,
  UNIQUE (site_id, consumer_addon_id, action, idempotency_key),
  CONSTRAINT tax_operations_subject_check CHECK ((action = 'record') = (calculation_id IS NOT NULL)
    AND (action <> 'record') = (reverses_id IS NOT NULL))
);
-- One calculation records once: one operation that has not failed.
CREATE UNIQUE INDEX IF NOT EXISTS tax_operations_record_once_idx
  ON phis.tax_operations (calculation_id) WHERE action = 'record' AND state <> 'failed';
CREATE INDEX IF NOT EXISTS tax_operations_reversals_idx ON phis.tax_operations (reverses_id) WHERE reverses_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tax_operations_unresolved_idx ON phis.tax_operations (updated_at)
  WHERE state IN ('reserved','pending','indeterminate');

CREATE TABLE IF NOT EXISTS phis.addon_event_outbox (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  event VARCHAR(120) NOT NULL,
  thread_id INT NULL REFERENCES phis.threads(id) ON DELETE CASCADE,
  subject_kind VARCHAR(16) NOT NULL DEFAULT 'thread',
  payment_id UUID NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  subscription_id UUID NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- An event an Add-on emitted (SERVER_ADDONS.md, Events): who said it, how many handlers the chain has
  -- passed through, and the emitter's own key against saying it twice. NULL and 0 on Core's own events.
  emitter VARCHAR(255) NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  hop SMALLINT NOT NULL DEFAULT 0,
  dedupe_key VARCHAR(200) NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ NULL,
  CONSTRAINT addon_event_outbox_event_check CHECK (event <> ''),
  CONSTRAINT addon_event_outbox_hop_check CHECK (hop >= 0),
  CONSTRAINT addon_event_outbox_subject_check CHECK (
    (subject_kind = 'thread' AND thread_id IS NOT NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event NOT IN ('payment.changed', 'entitlement.changed', 'product.changed', 'asset.changed', 'user.registered', 'user.changed', 'user.removed', 'secret-instance.changed', 'billing-document.changed') AND event NOT LIKE '@%') OR
    (subject_kind = 'billing-document' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'billing-document.changed') OR
    (subject_kind = 'user' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event IN ('user.registered', 'user.changed', 'user.removed')) OR
    (subject_kind = 'secret-instance' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'secret-instance.changed') OR
    (subject_kind = 'entitlement' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'entitlement.changed') OR
    (subject_kind = 'asset' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'asset.changed') OR
    (subject_kind = 'product' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'product.changed') OR
    (subject_kind = 'payment' AND thread_id IS NULL AND payment_id IS NOT NULL AND subscription_id IS NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'subscription' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NOT NULL AND emitter IS NULL AND event = 'payment.changed') OR
    (subject_kind = 'emitted' AND thread_id IS NULL AND payment_id IS NULL AND subscription_id IS NULL AND emitter IS NOT NULL AND event LIKE '@%/%:%')
  )
);

-- An emitter's key says it once per listener: a second emit with the same key finds this and writes
-- nothing, which is what makes a repeated job run safe (addon-events.ts, enqueuePhisAddonEmittedEvent).
CREATE UNIQUE INDEX IF NOT EXISTS addon_event_outbox_dedupe_unique
  ON phis.addon_event_outbox (site_id, addon_id, event, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- The dispatcher's read: what is still owed, oldest first, for one Add-on on one Site. Ordering by the
-- key rather than by `created_at` is deliberate -- two events in the same transaction share a timestamp,
-- and an integration replaying them out of order would apply the older state last.
CREATE INDEX IF NOT EXISTS addon_event_outbox_pending_idx
  ON phis.addon_event_outbox (addon_id, site_id, id)
  WHERE delivered_at IS NULL;

-- `phis maintain` (queue-retention) removes delivered rows past their window, oldest first.
CREATE INDEX IF NOT EXISTS addon_event_outbox_delivered_idx
  ON phis.addon_event_outbox (delivered_at)
  WHERE delivered_at IS NOT NULL;

-- Products: what a Site has that somebody can hold (SERVER_ADDONS.md, products:v1;
-- design/COMMERCE_COORDINATION.md section 4). An identity, not a listing: the id a client sees is
-- `supplier_addon_id || ':' || key`. `publisher` is NULL for the Site's own product. A product somebody
-- ever acquired is never deleted; no foreign key points at it from `entitlements`, which keeps an entry
-- whose product is gone.
-- flags: 1 = counted, 2 = free, 4 = released, 8 = withdrawn because the supplier was switched off,
-- 16 = declared by the supplier's manifest, 32 = account required. `sale`, `referral_url`, `free`,
-- `account required` and `parts` are the terms in force; what a publisher asked to change of them on a
-- released product waits in `pending_terms` ({ sale, referralUrl, flags, parts }, `flags` in PhisProductFlag
-- bits: 2 = account required, 4 = free; not the column's bits) until the operator releases it. `image_asset_id` (the picture)
-- and `icon_asset_id` (the small picture beside the title) each go to NULL when their Asset is deleted.
-- `description` is the long text, Markdown, in the source language like `title` and `summary`; '' for none.
-- `source_locale` is the language the three are written in, a locale key in the catalogue's spelling, NULL
-- for the Site's source language (never the Site's own spelled out: Core writes NULL for it).
-- The gallery is `phis.product_gallery`. `deliverer_addon_id` is the Add-on that claimed the product's delivery
-- by reporting it first with a manifest that declares it delivers (entitlements:v1 `reportDelivery`); NULL:
-- nobody did, and the supplier reports. Released by staff only.
CREATE TABLE IF NOT EXISTS phis.products (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  supplier_addon_id VARCHAR(255) NOT NULL,
  key VARCHAR(96) NOT NULL,
  publisher VARCHAR(255) NULL,
  type VARCHAR(64) NOT NULL,
  title VARCHAR(200) NOT NULL,
  summary VARCHAR(1000) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_locale VARCHAR(16) NULL,
  image_asset_id INT NULL,
  icon_asset_id INT NULL,
  sale VARCHAR(8) NOT NULL DEFAULT 'own',
  referral_url VARCHAR(2000) NULL,
  state VARCHAR(10) NOT NULL DEFAULT 'draft',
  flags INT NOT NULL DEFAULT 0,
  parts TEXT[] NOT NULL DEFAULT '{}',
  pending_terms JSONB NULL,
  deliverer_addon_id VARCHAR(255) NULL,
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT products_identity_unique UNIQUE (site_id, supplier_addon_id, key),
  CONSTRAINT products_deliverer_check CHECK (deliverer_addon_id IS NULL
    OR (deliverer_addon_id ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$' AND deliverer_addon_id <> supplier_addon_id)),
  CONSTRAINT products_id_site_unique UNIQUE (id, site_id),
  CONSTRAINT products_supplier_check CHECK (supplier_addon_id ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$'),
  CONSTRAINT products_key_check CHECK (key ~ '^[a-z][a-z0-9.-]*$'),
  -- A product id is held in 255 characters wherever a product is held (PHIS_PRODUCT_ID_MAX).
  CONSTRAINT products_id_length_check CHECK (char_length(supplier_addon_id) + 1 + char_length(key) <= 255),
  CONSTRAINT products_publisher_check CHECK (publisher IS NULL OR publisher <> ''),
  CONSTRAINT products_sale_check CHECK (sale IN ('own', 'referral', 'payout')),
  CONSTRAINT products_referral_check CHECK ((sale = 'referral') = (referral_url IS NOT NULL)),
  CONSTRAINT products_state_check CHECK (state IN ('draft', 'active', 'withdrawn', 'locked')),
  CONSTRAINT products_pending_check CHECK (pending_terms IS NULL OR jsonb_typeof(pending_terms) = 'object'),
  CONSTRAINT products_description_check CHECK (char_length(description) <= 20000),
  CONSTRAINT products_source_locale_check CHECK (source_locale IS NULL OR source_locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  CONSTRAINT products_image_asset_site_fk
    FOREIGN KEY (image_asset_id, site_id)
    REFERENCES phis.media_assets (id, site_id)
    ON DELETE SET NULL (image_asset_id),
  CONSTRAINT products_icon_asset_site_fk
    FOREIGN KEY (icon_asset_id, site_id)
    REFERENCES phis.media_assets (id, site_id)
    ON DELETE SET NULL (icon_asset_id)
);

-- What a Private file of the CDN requires (`phis.site_cdn_files`, flags Private): the products one of
-- which a person must hold (any-of), 1 to `PHIS_CDN_REQUIRES_MAX` rows per Private file, none for a public
-- one, products of the file's own Site -- the publish pipeline keeps that,
-- since a CHECK cannot count rows. NO ACTION towards the product: a product a gated file requires is not
-- removed from under it. The key is immediate, and the Site's cascade reaches the products before it
-- reaches these rows, so removing a Site deletes them first in the same transaction
-- (`deletePhiSiteCdnFileRequirements`).
CREATE TABLE IF NOT EXISTS phis.site_cdn_file_requirements (
  file_id BIGINT NOT NULL REFERENCES phis.site_cdn_files(id) ON DELETE CASCADE,
  product_id INT NOT NULL REFERENCES phis.products(id),
  PRIMARY KEY (file_id, product_id)
);

CREATE INDEX IF NOT EXISTS site_cdn_file_requirements_product_idx ON phis.site_cdn_file_requirements (product_id);


-- The operator's list asks by supplier and by publisher.
CREATE INDEX IF NOT EXISTS products_publisher_idx
  ON phis.products (site_id, publisher)
  WHERE publisher IS NOT NULL;

-- A product's gallery: further pictures beside `image_asset_id`, first to last by `position` (0 up, written
-- whole by `register`, so without gaps until an Asset goes). One row per picture rather than an array, so
-- that each Asset is held by a foreign key as the picture and the icon are: the Media library's delete guard
-- and `media-release:v1` see it (`listProductIdsWithImage`), and an Asset deleted anyway takes its row along,
-- the gallery closing up around it. At most 20 per product (`products:v1`), none twice.
CREATE TABLE IF NOT EXISTS phis.product_gallery (
  product_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  position SMALLINT NOT NULL,
  asset_id INT NOT NULL,
  PRIMARY KEY (product_id, position),
  CONSTRAINT product_gallery_asset_unique UNIQUE (product_id, asset_id),
  CONSTRAINT product_gallery_position_check CHECK (position >= 0 AND position < 20),
  CONSTRAINT product_gallery_product_fk
    FOREIGN KEY (product_id, site_id)
    REFERENCES phis.products (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT product_gallery_asset_site_fk
    FOREIGN KEY (asset_id, site_id)
    REFERENCES phis.media_assets (id, site_id)
    ON DELETE CASCADE
);

-- The Media delete guard asks which products show an Asset.
CREATE INDEX IF NOT EXISTS product_gallery_asset_idx
  ON phis.product_gallery (site_id, asset_id);

-- A product's words as source texts of its Site's translation store: one row per field that has a text,
-- naming the message (`tr_site_msg`) Core keeps it under, in the context `product <id> <field>`. Written by
-- `register` in the product's transaction, so Editor > Translations lists a product's texts as soon as its
-- supplier wrote them, and read beside the product to answer them in a reader's language. A changed text is a
-- new message, and the old one goes (its translations with it): the context is this product's alone, so no
-- other row names it. Deleting the message takes the row along; deleting the product leaves its messages to
-- `removeProduct`, which deletes them first.
CREATE TABLE IF NOT EXISTS phis.product_texts (
  product_id INT NOT NULL REFERENCES phis.products(id) ON DELETE CASCADE,
  field VARCHAR(16) NOT NULL,
  msg_id INT NOT NULL REFERENCES phis.tr_site_msg(id) ON DELETE CASCADE,
  PRIMARY KEY (product_id, field),
  CONSTRAINT product_texts_field_check CHECK (field IN ('title', 'summary', 'description', 'link_label')),
  CONSTRAINT product_texts_msg_unique UNIQUE (msg_id)
);

-- A product's button (`PhisProduct.link`): where it leads -- a Page by its reference or an https address,
-- `PhiLinkTarget` as `readPhisProductLink` read it, never a resolved path -- and what it says, in the
-- product's source language like its title ('' for the Widget's default). No row, no button. Written whole by
-- `register`; the label is also a source text of the Site's translation store (`product_texts`, field
-- `link_label`, context `product <id> link label`). A target that is a Site Page is also a row of
-- `site_cms_references` (source kind 6, the product's id), written and removed with this one, so moving or
-- deleting the Page sees it as it sees a link in a Page.
CREATE TABLE IF NOT EXISTS phis.product_links (
  product_id INT PRIMARY KEY REFERENCES phis.products(id) ON DELETE CASCADE,
  target JSONB NOT NULL,
  label VARCHAR(80) NOT NULL DEFAULT '',
  CONSTRAINT product_links_target_check CHECK (jsonb_typeof(target) = 'object' AND target->>'kind' IN ('page', 'external')),
  CONSTRAINT product_links_label_check CHECK (label = btrim(label))
);

-- What other Add-ons attached to a product: one JSON object per product and Add-on, written whole by
-- that Add-on and nobody else. Display and filtering data, never authority.
CREATE TABLE IF NOT EXISTS phis.product_attributes (
  product_id INT NOT NULL REFERENCES phis.products(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_id, addon_id),
  CONSTRAINT product_attributes_data_check CHECK (jsonb_typeof(data) = 'object')
);

-- Entitlements: who holds which product, from when until when (SERVER_ADDONS.md, entitlements:v1).
--
-- One source's statement that a subject holds a product. `source` is the Add-on that wrote it, or
-- '@phis/server' for an entry the operator wrote by hand; `reference` is the source's own name for it,
-- which is what makes stating it twice harmless. `product` is a product id (`phis.products`) and no
-- foreign key: an entry whose product is gone is kept and does not count.
-- flags: 1 = revoked, 2 = suspended. Whether an entry counts is derived from the flags and the two
-- instants, never stored; `ended_event_at` only records that its ending was announced, `grace_event_at` that
-- the grace after its paid period's end was (a bound entry). `replaces_product` and `replaces_reference` name
-- the entry of the same source this one took the place of (`grant` with `replaces`), both or neither.
CREATE TABLE IF NOT EXISTS phis.entitlements (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  subject_id INT NOT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE CASCADE,
  product VARCHAR(255) NOT NULL,
  source VARCHAR(255) NOT NULL,
  reference VARCHAR(190) NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NULL,
  quantity INT NULL,
  flags INT NOT NULL DEFAULT 0,
  -- The subscription of payments:v1 the entry follows, or NULL. A bound entry has no written end: it counts
  -- while the subscription's latest paid period lasts and, until the subscription ends, for the subscription's
  -- `graceDays` after it, derived on every read.
  subscription_id UUID NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT,
  ended_event_at TIMESTAMPTZ NULL,
  grace_event_at TIMESTAMPTZ NULL,
  replaces_product VARCHAR(255) NULL,
  replaces_reference VARCHAR(190) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT entitlements_reference_unique UNIQUE (site_id, source, product, reference),
  CONSTRAINT entitlements_replaces_check CHECK ((replaces_product IS NULL) = (replaces_reference IS NULL)),
  CONSTRAINT entitlements_product_check CHECK (product ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*:[a-z][a-z0-9.-]*$'),
  CONSTRAINT entitlements_source_check CHECK (source ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$'),
  CONSTRAINT entitlements_reference_check CHECK (reference <> ''),
  CONSTRAINT entitlements_period_check CHECK (ends_at IS NULL OR ends_at > starts_at),
  CONSTRAINT entitlements_quantity_check CHECK (quantity IS NULL OR quantity > 0),
  CONSTRAINT entitlements_end_or_subscription_check CHECK (subscription_id IS NULL OR ends_at IS NULL)
);

-- "Does this subject hold this product": every answer reads here. A product's removal and its
-- counted bit ask whether any entry names it.
CREATE INDEX IF NOT EXISTS entitlements_subject_product_idx
  ON phis.entitlements (subject_id, product);
CREATE INDEX IF NOT EXISTS entitlements_product_idx
  ON phis.entitlements (site_id, product);

-- A subscription's change finds the entries that follow it; the expiry job finds the bound ones.
CREATE INDEX IF NOT EXISTS entitlements_subscription_idx
  ON phis.entitlements (subscription_id)
  WHERE subscription_id IS NOT NULL;

-- The job that owes an ending its event reads only what has an end and was not announced.
CREATE INDEX IF NOT EXISTS entitlements_ending_idx
  ON phis.entitlements (ends_at)
  WHERE ends_at IS NOT NULL AND ended_event_at IS NULL;

-- A report on how far one entry is delivered (entitlements:v1 `reportDelivery`): one row per entry and
-- product delivered -- the entry's own, or a part of the bundle the entry is on -- by the product's
-- deliverer, else its supplier, or by staff through Core. `link` is `{ page, label }`, the page a Page
-- reference and never a Site path. `reporter` is the Add-on that reported, or '@phis/server' for staff;
-- `reported_by_user_id` the person acting for staff (NULL: the operator at the shell, or an Add-on).
-- A report changes no answer: whether the entry counts stays its own.
CREATE TABLE IF NOT EXISTS phis.entitlement_deliveries (
  entitlement_id INT NOT NULL REFERENCES phis.entitlements(id) ON DELETE CASCADE,
  product VARCHAR(255) NOT NULL,
  state VARCHAR(10) NOT NULL,
  link JSONB NULL,
  reporter VARCHAR(255) NOT NULL,
  reported_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (entitlement_id, product),
  CONSTRAINT entitlement_deliveries_reporter_check CHECK (reporter ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$'),
  CONSTRAINT entitlement_deliveries_state_check CHECK (state IN ('pending', 'delivered', 'failed')),
  CONSTRAINT entitlement_deliveries_product_check CHECK (product ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*:[a-z][a-z0-9.-]*$'),
  CONSTRAINT entitlement_deliveries_link_check CHECK (link IS NULL OR (jsonb_typeof(link) = 'object'
    AND jsonb_typeof(link->'page') = 'string' AND jsonb_typeof(link->'label') = 'string'))
);

-- Group rules: "members of this group hold this product" (entitlements:v1 `setGroupRule`, SERVER_ADDONS.md;
-- owner 2026-12-15). One rule per group and product. `set_by` is the Add-on that set it, or '@phis/server' where
-- staff set it through Core (`set_by_user_id` the person acting; NULL: an Add-on, or the operator at the
-- shell). `product` is a product id and no foreign key, as on `entitlements`. A group is retired, never
-- deleted, so the rule stays with it; deleting the Site takes both.
CREATE TABLE IF NOT EXISTS phis.entitlement_group_rules (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL,
  group_id INT NOT NULL,
  product VARCHAR(255) NOT NULL,
  set_by VARCHAR(255) NOT NULL,
  set_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT entitlement_group_rules_unique UNIQUE (site_id, group_id, product),
  CONSTRAINT entitlement_group_rules_group_site_fk
    FOREIGN KEY (group_id, site_id)
    REFERENCES phis.site_groups (id, site_id)
    ON DELETE CASCADE,
  CONSTRAINT entitlement_group_rules_product_check CHECK (product ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*:[a-z][a-z0-9.-]*$'),
  CONSTRAINT entitlement_group_rules_set_by_check CHECK (set_by ~ '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$')
);

-- An Add-on's rules: those on products it supplies.
CREATE INDEX IF NOT EXISTS entitlement_group_rules_product_idx
  ON phis.entitlement_group_rules (site_id, product);

-- What a group rule gave: one row per entry Core wrote because its subject is a member of the rule's group
-- (`PhisEntitlement.origin` `group`). The entry itself is an ordinary row of `entitlements`, source
-- '@phis/server', reference `group-rule:<rule>:<subject>`; this row is what says it is the group's, so no
-- source's update or revoke reaches it. One per rule and subject. `rule_id` goes to NULL when the rule is
-- removed (its entries revoked first); `group_id` stays, which is the origin an entry answers. flags: 1 = its
-- `entitlement.changed` is owed (written to the outbox by `announcePhisGroupRuleEntitlements`).
CREATE TABLE IF NOT EXISTS phis.entitlement_group_origins (
  entitlement_id INT PRIMARY KEY REFERENCES phis.entitlements(id) ON DELETE CASCADE,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  rule_id INT NULL REFERENCES phis.entitlement_group_rules(id) ON DELETE SET NULL,
  group_id INT NOT NULL,
  subject_id INT NOT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE CASCADE,
  flags INT NOT NULL DEFAULT 0,
  CONSTRAINT entitlement_group_origins_rule_subject_unique UNIQUE (rule_id, subject_id)
);

-- A person's entries of group rules, judged on every membership write for them.
CREATE INDEX IF NOT EXISTS entitlement_group_origins_subject_idx
  ON phis.entitlement_group_origins (subject_id);

-- What still owes its event: read after every write and by `entitlements.expire`.
CREATE INDEX IF NOT EXISTS entitlement_group_origins_owed_idx
  ON phis.entitlement_group_origins (site_id, entitlement_id)
  WHERE (flags & 1) <> 0;

-- The Site operator allowing a source to write entitlements: for every product (flag 1) or for the
-- products of the suppliers named. One row per source and Site. A supplier needs no row for its own
-- `free` product.
CREATE TABLE IF NOT EXISTS phis.entitlement_sources (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  source VARCHAR(255) NOT NULL,
  flags INT NOT NULL DEFAULT 0,
  suppliers TEXT[] NOT NULL DEFAULT '{}',
  granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, source),
  CONSTRAINT entitlement_sources_scope_check CHECK (
    ((flags & 1) <> 0 AND cardinality(suppliers) = 0) OR ((flags & 1) = 0 AND cardinality(suppliers) > 0)
  )
);

-- A Site's address book (users:v1, SERVER_ADDONS.md). An entry never changes its text: a change is a new
-- row naming the one it follows (`replaces_id`), and the old one is marked Superseded, so an order or an
-- invoice keeps the address it was made out to. A guest's address (a checkout without an account) is a
-- row without a person. Deleting the account keeps the rows, as a guest's, for the records that point
-- at them.
-- flags, the contract's `PhisSiteAddressFlags` in the low bits: 1 = billing, 2 = shipping, 4 = default
-- billing, 8 = default shipping, 16 = superseded, 32 = removed, 64 = paper documents (the person's wish for
-- invoices, reminders and credit notes on paper; an entry differing only in it is another version). Core's own above them, never answered:
-- 65536 = handed out, set once the address was answered to an Add-on (createAddress, addresses,
-- describe). Core cannot see an Add-on's records, so a handed-out address is what may be pointed at:
-- removing it keeps it as Removed, removing one never handed out deletes it.
CREATE TABLE IF NOT EXISTS phis.site_addresses (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  flags INT NOT NULL DEFAULT 0,
  company_name VARCHAR(256) NULL,
  name VARCHAR(256) NOT NULL,
  line1 VARCHAR(256) NOT NULL,
  line2 VARCHAR(256) NULL,
  postal_code VARCHAR(32) NULL,
  city VARCHAR(128) NOT NULL,
  region VARCHAR(128) NULL,
  country CHAR(2) NOT NULL,
  -- The addressee's own contact where it differs from the account's (domain holder, delivery contact).
  email VARCHAR(254) NULL,
  phone VARCHAR(64) NULL,
  replaces_id INT NULL REFERENCES phis.site_addresses(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_addresses_country_check CHECK (country ~ '^[A-Z]{2}$'),
  CONSTRAINT site_addresses_purpose_check CHECK ((flags & 3) <> 0)
);

-- A person's addresses on a Site, which every proposal and every change reads.
CREATE INDEX IF NOT EXISTS site_addresses_person_idx
  ON phis.site_addresses (site_id, user_id)
  WHERE user_id IS NOT NULL;

-- At most one default billing and one default shipping address per person and Site; a default moves.
CREATE UNIQUE INDEX IF NOT EXISTS site_addresses_default_billing_unique
  ON phis.site_addresses (site_id, user_id)
  WHERE user_id IS NOT NULL AND (flags & 4) <> 0;
CREATE UNIQUE INDEX IF NOT EXISTS site_addresses_default_shipping_unique
  ON phis.site_addresses (site_id, user_id)
  WHERE user_id IS NOT NULL AND (flags & 8) <> 0;

-- The Site's admin letting an Add-on read people without an acting person (users:v1 background access),
-- per Site and until withdrawn: the row is the grant, deleting it withdraws it. `fields` are the fields
-- granted as bits in the order of `PHIS_USER_FIELDS` (1 = name, 2 = email, 4 = phone, 8 = address); what
-- counts is their intersection with the manifest's `users.background`, so a manifest that asks for more
-- keeps the old grant until the admin grants again. `granted_by_user_id` is NULL where the operator
-- granted it from the command line.
CREATE TABLE IF NOT EXISTS phis.addon_users_grants (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  fields SMALLINT NOT NULL,
  granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, addon_id),
  CONSTRAINT addon_users_grants_fields_check CHECK (fields BETWEEN 1 AND 31)
);

-- An address a person shared with an Add-on (users:v1 `shareAddress`): the Add-on's staff of the manifest's
-- `users.shared.level` read it through `addresses` while the row stands. The row is the state; the Add-on
-- ends it (`endAddressShare`) once none of its records uses the address, the Site's admin may end every
-- share of an Add-on, and the address's deletion takes its shares with it. `subject` is the person's
-- entitlement subject, kept so the account can say what is shared without a join.
CREATE TABLE IF NOT EXISTS phis.addon_address_shares (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  address_id INT NOT NULL REFERENCES phis.site_addresses(id) ON DELETE CASCADE,
  subject VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, addon_id, address_id)
);

-- A person's shares, which the account shows under each address.
CREATE INDEX IF NOT EXISTS addon_address_shares_address_idx
  ON phis.addon_address_shares (address_id);

-- Every users:v1 answer that carried a person's data, kept for the Site's `users_access_log_days`: who
-- asked (`actor_user_id`, NULL without an acting person), through which Add-on, by which road
-- (1 = staff, 2 = self, 3 = background, 4 = checkout: a guest's address written without either, 5 = shared:
-- staff of an Add-on's ladder reading an address a person shared with it), with
-- which call (`operation`: 1 = describe, 2 = addresses, 3 = createAddress, 4 = threads:v1 fileOf in the
-- background, 5 = Core's customer file, GET /api/site/members/{userId}/file, whose `addon_id` is
-- '@phis/server'), about which subjects and addresses, and which fields (bits as in `addon_users_grants`). No foreign keys besides the Site: the
-- log outlives the Add-on, the account and the address it names.
CREATE TABLE IF NOT EXISTS phis.users_access_log (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL,
  actor_user_id INT NULL,
  road SMALLINT NOT NULL,
  operation SMALLINT NOT NULL,
  subjects VARCHAR(40)[] NOT NULL DEFAULT '{}',
  address_ids INT[] NOT NULL DEFAULT '{}',
  fields SMALLINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT users_access_log_road_check CHECK (road BETWEEN 1 AND 5),
  CONSTRAINT users_access_log_operation_check CHECK (operation BETWEEN 1 AND 5),
  CONSTRAINT users_access_log_fields_check CHECK (fields BETWEEN 1 AND 31)
);

-- The Site's log in order, and the retention job's walk.
CREATE INDEX IF NOT EXISTS users_access_log_site_idx
  ON phis.users_access_log (site_id, created_at);

-- Every secret the server holds, encrypted, so more than one instance can read them.
--
-- A file-backed store needs every secret on every host and needs them again on every rotation; a row
-- is written once and read by all of them. The key that decrypts these rows is deliberately not here:
-- it lives in each instance's runtime configuration and is the only material a new host needs.
--
-- `key_version` names the root key that sealed the row: the current `secrets.encryptionKey`, or one of
-- `secrets.previousKeys` until `phis secret reencrypt` has moved the row. Every row is sealed with its
-- `reference` as additional authenticated data, so a ciphertext copied to another row does not decrypt;
-- version 1 is the format from before release 0.14, read without it until `reencrypt` moves it.
CREATE TABLE IF NOT EXISTS phis.server_secrets (
  reference VARCHAR(512) PRIMARY KEY,
  site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  key_version SMALLINT NOT NULL DEFAULT 1,
  ciphertext BYTEA NOT NULL,
  iv BYTEA NOT NULL,
  auth_tag BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT server_secrets_key_version_check CHECK (key_version > 0),
  CONSTRAINT server_secrets_addon_id_check CHECK (
    addon_id IS NULL OR addon_id ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'
  ),
  CONSTRAINT server_secrets_iv_check CHECK (octet_length(iv) = 12),
  CONSTRAINT server_secrets_auth_tag_check CHECK (octet_length(auth_tag) = 16),
  CONSTRAINT server_secrets_ciphertext_check CHECK (octet_length(ciphertext) > 0)
);

CREATE INDEX IF NOT EXISTS server_secrets_site_idx
  ON phis.server_secrets (site_id)
  WHERE site_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS server_secrets_addon_idx
  ON phis.server_secrets (addon_id)
  WHERE addon_id IS NOT NULL;

-- Secret instances (SERVER_ADDONS.md, `secrets:v1`): one set of values of a kind an Add-on's manifest
-- declares (`secretKinds`), created per Site by its Admin -- or a Manager of the Add-on where the kind
-- says ManagerMayManage -- in Core's form or with `phis secret instance`. The Add-on keeps only the id.
-- The secret fields are `phis.server_secrets` rows named `i.<uuid32>.<field>` under the owner Add-on and
-- the Site; `public_fields` holds the fields the kind marks Public, in plain text, by declared name.
-- Instance and field rows are written in one transaction; a replace writes the whole set and raises
-- `version`. `kind` is checked against the installed manifest by Core, not here.
-- flags: 1 = Withdrawn (values and public fields deleted, the row kept for its metadata and audit).
-- `bound_label` is what the Add-on said uses it (`bindInstance`), NULL is unused; `bound_at` is when it
-- was last bound and stays when it is released, so an instance ever in use is never purged. An instance
-- with neither `bound_at` nor `last_read_at` older than 7 days is purged by the Core job
-- `secret-instances.purge`. `last_read_at` is written at most once a minute.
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

-- The purge's walk: instances never bound and never read, oldest first.
CREATE INDEX IF NOT EXISTS server_secret_instances_unused_idx
  ON phis.server_secret_instances (created_at)
  WHERE bound_at IS NULL AND last_read_at IS NULL;

-- One instance granted to one other Add-on by the Site's Admin: the owner's kind is Shareable and the
-- grantee declares the use (`secretUses`), both checked by Core when granting. The grantee then reads that
-- instance and no other; a revoked grant reads `missing`.
CREATE TABLE IF NOT EXISTS phis.server_secret_instance_grants (
  instance_id UUID NOT NULL REFERENCES phis.server_secret_instances(id) ON DELETE CASCADE,
  grantee_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  granted_by INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (instance_id, grantee_addon_id)
);

CREATE INDEX IF NOT EXISTS server_secret_instance_grants_grantee_idx
  ON phis.server_secret_instance_grants (grantee_addon_id);

-- Every write to an instance, kept as long as the Site: no value, no field name, only the kind, the
-- actor and the version. No foreign key to the instance or the actor -- the trail outlives both.
-- action: 1 create, 2 replace, 3 withdraw, 4 delete, 5 grant, 6 revoke, 7 purge of an unused instance.
-- actor_user_id NULL: the host operator with the CLI, or (action 7) the scheduler. `grantee_addon_id` is
-- the Add-on a grant or revoke names, and only those.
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

-- The Site's own key pair for site-identity:v1 (SERVER_ADDONS.md, `site-identity:v1`), made on first use.
-- `site_uuid` is the Site's stable identifier for whoever it proves itself to (a vendor's licence server):
-- made with the first key, never replaced by a rotation, and carried along by a restored backup.
CREATE TABLE IF NOT EXISTS phis.site_identities (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  site_uuid UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The Site's Ed25519 keys: exactly one current key (`retired_at` NULL) and at most one retired predecessor,
-- whose public half stays readable for 30 days. The private key is PKCS#8, sealed as a server secret is
-- (AES-256-GCM under secrets.encryptionKey, `key_version` naming the key, `site-identity-key:<kid>` as
-- additional authenticated data) and cleared when it is retired; `phis secret reencrypt` moves it too.
CREATE TABLE IF NOT EXISTS phis.site_identity_keys (
  id SERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.site_identities(site_id) ON DELETE CASCADE,
  kid CHAR(16) NOT NULL,
  public_key BYTEA NOT NULL,
  key_version SMALLINT NULL,
  ciphertext BYTEA NULL,
  iv BYTEA NULL,
  auth_tag BYTEA NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at TIMESTAMPTZ NULL,
  CONSTRAINT site_identity_keys_kid_check CHECK (kid ~ '^[0-9a-f]{16}$'),
  CONSTRAINT site_identity_keys_public_key_check CHECK (octet_length(public_key) = 32),
  CONSTRAINT site_identity_keys_private_check CHECK (
    (retired_at IS NULL AND key_version IS NOT NULL AND ciphertext IS NOT NULL AND iv IS NOT NULL
      AND auth_tag IS NOT NULL AND key_version > 0 AND octet_length(ciphertext) > 0
      AND octet_length(iv) = 12 AND octet_length(auth_tag) = 16)
    OR (retired_at IS NOT NULL AND key_version IS NULL AND ciphertext IS NULL AND iv IS NULL AND auth_tag IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS site_identity_keys_current_unique
  ON phis.site_identity_keys (site_id)
  WHERE retired_at IS NULL;

-- A Site's transport keys (T1): what a Site runtime proves itself with when it calls Core on its own
-- behalf -- `x-phis-token` (or `Authorization: Bearer`) beside `x-phis-site-key`. Core keeps the SHA-256
-- of the key, never the key; the key itself exists once, in the file `phis site credential issue`
-- (or `phis-site credential generate`) wrote 0600 and the Site's systemd unit loads as a credential. A key is good for its own
-- Site only. Several may be active at once, so a rotation overlaps; `flags` bit 1 is Revoked, after
-- which the key is refused. `last_used_at` is written at most once an hour per key and instance, not per
-- request. The operator's `api.internalToken` is not here and opens none of a Site's routes.
CREATE TABLE IF NOT EXISTS phis.site_credentials (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  secret_hash BYTEA NOT NULL,
  label VARCHAR(128) NOT NULL DEFAULT '',
  flags INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NULL,
  CONSTRAINT site_credentials_secret_hash_check CHECK (octet_length(secret_hash) = 32),
  CONSTRAINT site_credentials_flags_check CHECK (flags >= 0 AND (flags & ~1) = 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS site_credentials_secret_hash_unique
  ON phis.site_credentials (secret_hash);

CREATE INDEX IF NOT EXISTS site_credentials_site_id_idx
  ON phis.site_credentials (site_id);

-- What a Site's hosts hold of it: the releases each keeps, their Module packages and the instances that run
-- them (`POST /api/v1/site/build-report`). A report replaces its host's rows. flags: 1 = a development server.
-- The Site says this about itself: no right may ever hang on it (DB.md).
CREATE TABLE IF NOT EXISTS phis.site_builds (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  host_id VARCHAR(128) NOT NULL,
  release_id VARCHAR(128) NOT NULL,
  build_id VARCHAR(255) NOT NULL,
  ui_version VARCHAR(64) NOT NULL,
  site_cli_version VARCHAR(64) NOT NULL,
  packages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  instance_ids VARCHAR(16)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(16)[],
  flags INT NOT NULL DEFAULT 0,
  built_at TIMESTAMPTZ NOT NULL,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_builds_pk PRIMARY KEY (site_id, host_id, release_id),
  CONSTRAINT site_builds_packages_check CHECK (jsonb_typeof(packages_json) = 'array'),
  CONSTRAINT site_builds_flags_check CHECK (flags >= 0 AND (flags & ~1) = 0)
);

-- A Site's `.well-known` files: what it answers under `/.well-known/<name>` on every hostname it is served on.
-- They prove control of the domain (app association, password autofill, domain verification). Written by
-- `phis site well-known` and the Site's Maintainer or Admin, read by the Site with its own key. The name rules,
-- the 128 KiB and the 20 files per Site are held by `src/db/site-well-known.mts`. Not part of a Site export.
CREATE TABLE IF NOT EXISTS phis.site_well_known_files (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  name VARCHAR(128) NOT NULL,
  content_type VARCHAR(64) NOT NULL,
  content BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT site_well_known_files_pk PRIMARY KEY (site_id, name),
  CONSTRAINT site_well_known_files_content_check CHECK (octet_length(content) BETWEEN 1 AND 131072)
);

CREATE TABLE IF NOT EXISTS phis.server_instances (
  instance_id VARCHAR(255) PRIMARY KEY,
  release_build_id VARCHAR(255) NOT NULL,
  addon_manifest_digest CHAR(64) NOT NULL,
  addon_packages_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  capability_digests_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  flags INT NOT NULL DEFAULT 0,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS server_instances_release_ready_idx
  ON phis.server_instances (release_build_id, ((flags & 1) <> 0), last_seen_at DESC);

-- Runtime measurements over time (DB.md, `phis.runtime_metric_samples`): memory today, anything sampled on a
-- clock later (disk, database size). Retention: the Core job `runtime-metrics.prune`.
-- subject: 1 = Core (one serving instance), 2 = a Site's process, 3 = the host. `site_id` is set for a Site
-- subject and NULL for the others. `sampled_at` lies on a five-minute boundary, so every instance that
-- samples in the same window writes the same key.
CREATE TABLE IF NOT EXISTS phis.runtime_metric_samples (
  metric_key VARCHAR(64) NOT NULL,
  subject SMALLINT NOT NULL,
  site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  instance_id VARCHAR(255) NOT NULL,
  sampled_at TIMESTAMPTZ NOT NULL,
  value BIGINT NOT NULL,
  CONSTRAINT runtime_metric_samples_key_check CHECK (metric_key <> ''),
  CONSTRAINT runtime_metric_samples_subject_check CHECK (subject BETWEEN 1 AND 3),
  CONSTRAINT runtime_metric_samples_site_check CHECK ((subject = 2) = (site_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS runtime_metric_samples_unique
  ON phis.runtime_metric_samples (metric_key, subject, COALESCE(site_id, 0), instance_id, sampled_at);

-- The retention read by age.
CREATE INDEX IF NOT EXISTS runtime_metric_samples_sampled_at_idx
  ON phis.runtime_metric_samples (sampled_at);

-- The scheduler's ledger (SERVER_ADDONS.md, Jobs): one row per moment a schedule named, claimed by the
-- instance that inserted it. The unique key is the moment itself, so when every instance computes the
-- same moment from the same clock the database admits exactly one of them and a leader is never
-- elected. `owner` is an Add-on id, or '@phis/server' for Core's own jobs; `site_id` is NULL for a job
-- that runs for the stage rather than for one Site. `locked_until` is the runner's lease: a row whose
-- lease ran out with `finished_at` still NULL belonged to an instance that died mid-run, and another
-- instance may take it over. flags: 1 = succeeded, 2 = taken over after a lost lease, 4 = skipped
-- because the previous moment's run was still going, 8 = started by an operator rather than the clock.
CREATE TABLE IF NOT EXISTS phis.job_runs (
  id BIGSERIAL PRIMARY KEY,
  owner VARCHAR(255) NOT NULL,
  job_id VARCHAR(120) NOT NULL,
  site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  slot_at TIMESTAMPTZ NOT NULL,
  instance_id VARCHAR(255) NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NULL,
  flags INT NOT NULL DEFAULT 0,
  -- How often the run was taken over after a lost lease. A job that kills its process would otherwise be
  -- started again for ever; past the ceiling the run is closed as failed.
  takeovers SMALLINT NOT NULL DEFAULT 0,
  error TEXT NULL,
  CONSTRAINT job_runs_owner_check CHECK (owner ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT job_runs_job_id_check CHECK (job_id <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS job_runs_slot_unique
  ON phis.job_runs (owner, job_id, COALESCE(site_id, 0), slot_at);

-- A job never runs beside itself: two claims in the same moment (the clock's and an operator's) see no
-- running row yet, and this index admits one of them.
CREATE UNIQUE INDEX IF NOT EXISTS job_runs_one_unfinished
  ON phis.job_runs (owner, job_id, COALESCE(site_id, 0))
  WHERE finished_at IS NULL;

-- The takeover read: runs nobody finished whose lease ran out, and the retention read by age.
CREATE INDEX IF NOT EXISTS job_runs_unfinished_idx
  ON phis.job_runs (locked_until)
  WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS job_runs_finished_idx
  ON phis.job_runs (finished_at)
  WHERE finished_at IS NOT NULL;

-- One row per job and Site, kept across runs: the operator's switch and the last outcome, which is
-- what a short-stepped job leaves behind once its individual rows are pruned. flags: 1 = paused.
-- cursor: where a job that walks a list in bounded runs goes on next time (its own shape, written and read
-- by the job alone; `billing.dunning`), null to start at the beginning.
CREATE TABLE IF NOT EXISTS phis.job_states (
  id BIGSERIAL PRIMARY KEY,
  owner VARCHAR(255) NOT NULL,
  job_id VARCHAR(120) NOT NULL,
  site_id SMALLINT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  flags INT NOT NULL DEFAULT 0,
  last_slot_at TIMESTAMPTZ NULL,
  last_success_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  cursor JSONB NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_states_owner_check CHECK (owner ~ '^@[^/]+/[^/]+(?:/[^/]+)*$'),
  CONSTRAINT job_states_job_id_check CHECK (job_id <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS job_states_job_unique
  ON phis.job_states (owner, job_id, COALESCE(site_id, 0));

/*
 * Objects whose rows are already gone, and the only thing that still knows they exist.
 *
 * A store cannot take part in a transaction. However the rows are ordered, removing the object is the
 * last step and the first that can fail on its own -- and once the Asset row is gone, the storage key
 * is gone with it, so nothing can name the object again. The key is therefore written down inside the
 * transaction that removes the row, and the removal that follows clears the note.
 *
 * What stays here is a retry list, and it is short by construction: a row appears only when a store
 * refused or a process died between the commit and the call. Finding them is a bounded read, which is
 * the whole reason for the table -- the alternative is asking the store what it holds that nobody
 * claims, and that answer costs the whole Space every time it is asked.
 */
CREATE TABLE IF NOT EXISTS phis.media_discarded_objects (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  storage_profile_id INT NOT NULL,
  storage_key VARCHAR(512) NOT NULL,
  discarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The same object discarded twice is the retry, not a second file.
  CONSTRAINT media_discarded_objects_key_unique UNIQUE (storage_profile_id, storage_key)
);

CREATE INDEX IF NOT EXISTS media_discarded_objects_site_idx
  ON phis.media_discarded_objects (site_id, discarded_at, id);

/*
 * Every message Core owes a person, written down before anything is sent.
 *
 * Sending inside the request that decided to send is what this replaces. That works for one confirmation
 * and for nothing else: a refused SMTP target is a message lost without a trace while the person was
 * told it was on its way, five hundred recipients in one publish request is a timeout, and the process
 * is shared by every Site on the instance. The row is the record, the request that wrote it tries once
 * itself, and `phis maintain` picks up whatever that attempt did not finish -- the same division
 * `addon_event_outbox` already makes, for the same reason.
 *
 * There is one path and not two. A transactional message goes through here exactly as a circular does,
 * which is what finally gives a password reset the retry it never had.
 *
 * The recipient is an id wherever one exists, and the address is resolved when the row is drained: a
 * person who corrected theirs in between is written to correctly, and a membership that is gone is not
 * written to at all. `recipient_address` is for the messages that precede an account -- an unconfirmed
 * registration has no membership to point at -- and those carry `locale` with them for the same reason,
 * because there is no profile yet to ask.
 *
 * `dedupe_key` is what lets a run be repeated. A circular enumerates its recipients and stops; started
 * again, the keys it would write are already here and the insert is refused one row at a time, rather
 * than by a count somebody has to keep.
 */
CREATE TABLE IF NOT EXISTS phis.notification_outbox (
  id BIGSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  -- Who declared the occasion, and therefore whose words render it: `@phis/server/core` or an Add-on id,
  -- the convention `server_capabilities.provider_id` already uses.
  provider_id VARCHAR(255) NOT NULL DEFAULT '@phis/server/core',
  occasion VARCHAR(120) NOT NULL,
  -- Bit 0: sent rather than asked for, so the sender's consent decided it and the footer owes an
  -- unsubscribe link.
  -- Bit 1: settled without being sent, because by the time it was due nobody wanted it -- the recipient
  -- left its occasion between the enqueue and the drain. Not a failure, so it must not be counted as
  -- one, and not a send either. A flag rather than a boolean column, per the house rule.
  flags SMALLINT NOT NULL DEFAULT 0,
  recipient_user_id INT NULL,
  recipient_address VARCHAR(320) NULL,
  -- The language this message is written in, where the caller knows better than the profile does.
  --
  -- It is required for an address that has no profile to ask, and allowed beside an account because there
  -- genuinely are two answers: what somebody chose once, and what language they are reading right now. A
  -- person half-way through a reset on the German site gets a German mail whether or not their profile
  -- says so. Empty means the profile decides, then the Site's default.
  locale VARCHAR(35) NULL,
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key VARCHAR(200) NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ NULL,
  -- What the transport called it, so a complaint about one mail can be traced back to this row.
  message_id VARCHAR(255) NULL,
  CONSTRAINT notification_outbox_occasion_check CHECK (occasion <> ''),
  -- Exactly one recipient form. Both at once would let the resolved address disagree with the stored one.
  CONSTRAINT notification_outbox_recipient_check CHECK (
    (recipient_user_id IS NOT NULL AND recipient_address IS NULL)
    OR (recipient_user_id IS NULL AND recipient_address IS NOT NULL)
  ),
  -- An address has no profile behind it, so it has to say which language it reads.
  CONSTRAINT notification_outbox_locale_check CHECK (recipient_address IS NULL OR locale IS NOT NULL),
  CONSTRAINT notification_outbox_membership_fk
    FOREIGN KEY (recipient_user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE
);

-- The drain's read: what is still owed on one Site, due first, and oldest first among equally due rows.
-- A dropped row is settled and never claimed again, which is why the flag is in the predicate.
CREATE INDEX IF NOT EXISTS notification_outbox_pending_idx
  ON phis.notification_outbox (site_id, next_attempt_at, id)
  WHERE sent_at IS NULL AND (flags & 2) = 0;

-- `phis maintain` (queue-retention) removes sent rows past their window, oldest first.
CREATE INDEX IF NOT EXISTS notification_outbox_sent_idx
  ON phis.notification_outbox (sent_at)
  WHERE sent_at IS NOT NULL;

-- What makes a repeated run write nothing the first one already wrote.
CREATE UNIQUE INDEX IF NOT EXISTS notification_outbox_dedupe_idx
  ON phis.notification_outbox (site_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- E-mail proofs for Add-ons (`email-proof:v1`, SERVER_ADDONS.md): one row per code that was mailed, and the ledger
-- the limits count, so rows stay for a day. No account and no address in clear: the digests are HMAC-SHA256
-- under a key derived from the runtime key. The proof is derived from `id` and never stored.
CREATE TABLE IF NOT EXISTS phis.email_proofs (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL,
  purpose VARCHAR(64) NOT NULL,
  -- Site, Add-on, purpose, subject and address together.
  slot_digest BYTEA NOT NULL,
  address_digest BYTEA NOT NULL,
  -- Whom the mail counts against: the visitor's address, or one value for all of the Site that cannot be told.
  client_digest BYTEA NULL,
  code_ciphertext BYTEA NOT NULL,
  code_iv BYTEA NOT NULL,
  code_auth_tag BYTEA NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  -- Bit 0: the mail did not go out. The row counts against the visitor and the Site's failed mails only.
  flags SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  code_expires_at TIMESTAMPTZ NOT NULL,
  -- A newer code of the same slot took its place. A proof it gave stands until its own end.
  superseded_at TIMESTAMPTZ NULL,
  confirmed_at TIMESTAMPTZ NULL,
  proof_expires_at TIMESTAMPTZ NULL,
  CONSTRAINT email_proofs_attempts_check CHECK (attempts BETWEEN 0 AND 5),
  CONSTRAINT email_proofs_digest_size_check CHECK (
    octet_length(slot_digest) = 32 AND octet_length(address_digest) = 32
    AND (client_digest IS NULL OR octet_length(client_digest) = 32)
  ),
  CONSTRAINT email_proofs_code_size_check CHECK (
    octet_length(code_iv) = 12 AND octet_length(code_auth_tag) = 16
  ),
  CONSTRAINT email_proofs_expiry_check CHECK (code_expires_at > created_at),
  CONSTRAINT email_proofs_confirmed_check CHECK ((confirmed_at IS NULL) = (proof_expires_at IS NULL))
);

-- One code at a time per slot.
CREATE UNIQUE INDEX IF NOT EXISTS email_proofs_current_idx
  ON phis.email_proofs (slot_digest) WHERE superseded_at IS NULL;
-- `check` reads replaced rows as well.
CREATE INDEX IF NOT EXISTS email_proofs_slot_idx ON phis.email_proofs (slot_digest);
CREATE INDEX IF NOT EXISTS email_proofs_site_created_idx ON phis.email_proofs (site_id, created_at);

-- The operator's limit of e-mail proofs a day (`phis site set --email-proofs-per-day`). No row: 500.
CREATE TABLE IF NOT EXISTS phis.site_email_proof_limits (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  mails_per_day INT NOT NULL CHECK (mails_per_day BETWEEN 0 AND 100000),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

/*
 * The public half of every unsubscribe link, one row per membership.
 *
 * The link has to keep working for as long as the mail carrying it exists -- it sits in somebody's
 * archive, and a dead link there is a dead link against an obligation (Art. 21 GDPR, § 7 UWG). That rules
 * out the shape the other tokens in this schema have: a stored hash cannot be read back, so a durable
 * link could never be rendered a second time. Instead the link carries a signature over the recipient and
 * this salt, and the key that signs it is installation-wide and stays out of the database
 * (`notifications.linkSecret`).
 *
 * Nothing secret is therefore here. The salt alone proves nothing, and one row per membership rather than
 * one per message is the difference between a table that grows with the audience and one that grows with
 * every send. Rotating one person's links replaces their salt; rotating everybody's rotates the key, and
 * invalidates every link still sitting in a mailbox.
 *
 * Acting on such a link records an opt-out of the one occasion it names (`notification_opt_outs`) and does
 * nothing else -- no session, no other Site, no profile -- which is what makes a link that never expires
 * the safe answer rather than the lazy one.
 */
CREATE TABLE IF NOT EXISTS phis.notification_link_salts (
  user_id INT NOT NULL,
  site_id SMALLINT NOT NULL,
  link_salt BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NULL,
  CONSTRAINT notification_link_salts_pkey PRIMARY KEY (user_id, site_id),
  -- Sixteen random bytes; the link signs their 32-character lowercase hex form.
  CONSTRAINT notification_link_salts_link_salt_check CHECK (octet_length(link_salt) = 16),
  CONSTRAINT notification_link_salts_membership_fk
    FOREIGN KEY (user_id, site_id)
    REFERENCES phis.user_site_memberships (user_id, site_id)
    ON DELETE CASCADE
);

/*
 * Who left which circulars, from the unsubscribe link in one of them: one row per membership and occasion.
 *
 * Core holds no consent for a circular (owner, 2026-11-24): the Add-on that sends one holds it and names
 * the recipients it holds it for. What Core holds is the way out, because the link is Core's, and this is
 * its record -- a fact the drain reads before it sends an occasion to somebody, and the sender learns of.
 * The occasion is `provider_id` and `occasion` as `notification_outbox` carries them, so leaving one
 * Add-on's newsletter is not leaving every other circular on the Site. A row is never updated: leaving
 * twice is the same fact, and coming back is the sender's consent to take again, not a row to clear here.
 */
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

-- Billing documents (`billing:v1`, PAYMENTS.md, billing documents): every invoice, receipt, credit note,
-- reminder and confirmation of a Site, the Provider's (fetched after a capture or a succeeded refund) and
-- those an Add-on issues. Immutable once issued: kind, number, issuer, content, subject, reference and the
-- links never change; only the file (once), `status`, the settlements (`billing_settlements`, appended), a
-- write-off (`written_off_*`), `credited_minor`, `payment_state` (derived from those), `flags` (1 = Voided,
-- 2 = Credited, 4 = Detached, 8 = IssuedByCore, 16 = DunningEnded), the delivery (`delivery_channel` until
-- `delivered_at` is set, then `delivered_at`) and `version` move. `subject_id` goes to NULL with `Detached` when the person asks
-- to be deleted; the row and its file stay until `retain_until` (end of the issue year plus the Site's retention
-- period, `billing_storage.retention_years`, fixed at issue). The file
-- lives in Core's private store on the Site's Storage Provider under `storage_key`, never in the Media
-- library. Numbers of issued invoices, credit notes and reminders come from `billing_number_series`.
-- kinds of a source or a series, as bits: 1 = invoice, 2 = credit-note, 4 = reminder, 8 = receipt, 16 = confirmation.
CREATE TABLE IF NOT EXISTS phis.billing_document_sources (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL,
  kinds SMALLINT NOT NULL CHECK (kinds BETWEEN 1 AND 31),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, addon_id)
);

-- A Site's number series, defined by Admin or Accountant (or `phis billing series`). flags: 1 = Closed,
-- 2 = Used (key, template and reset are fixed, kinds only grow). At most one open series per key. The key
-- `customer` is the Site's customer number series (`site_customer_numbers`): it numbers people, no kinds.
CREATE TABLE IF NOT EXISTS phis.billing_number_series (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  key VARCHAR(64) NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  label VARCHAR(200) NOT NULL CHECK (label <> ''),
  template VARCHAR(80) NOT NULL,
  reset VARCHAR(8) NOT NULL CHECK (reset IN ('none','yearly')),
  kinds SMALLINT NOT NULL CHECK (kinds BETWEEN 0 AND 7),
  flags SMALLINT NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ NULL,
  CHECK (((flags & 1) <> 0) = (closed_at IS NOT NULL)),
  CONSTRAINT billing_number_series_customer_kinds_check CHECK ((key = 'customer') = (kinds = 0))
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_number_series_open_key_idx
  ON phis.billing_number_series (site_id, key) WHERE (flags & 1) = 0;

-- The Add-ons that may number from a series.
CREATE TABLE IF NOT EXISTS phis.billing_series_sources (
  series_id UUID NOT NULL REFERENCES phis.billing_number_series(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL,
  PRIMARY KEY (series_id, addon_id)
);

-- The next serial per series and reset period (`period_year`: the issue year for a yearly reset, 0 for
-- none), advanced in the issuing transaction (`UPDATE ... SET next_value = next_value + 1 RETURNING`), which
-- serializes concurrent issues on the row and rolls back with the document: gap-free, never a sequence.
CREATE TABLE IF NOT EXISTS phis.billing_number_counters (
  series_id UUID NOT NULL REFERENCES phis.billing_number_series(id) ON DELETE CASCADE,
  period_year SMALLINT NOT NULL CHECK (period_year >= 0),
  next_value BIGINT NOT NULL DEFAULT 1 CHECK (next_value >= 1),
  PRIMARY KEY (series_id, period_year)
);

-- A person's customer number on a Site (`PhisBillingDocument.customerNumber`, the users:v1 field
-- `customerNumber`): given once from the Site's open `customer` series -- when the membership is created, or
-- when an invoice is issued to a person without one -- in that transaction, and never changed. A new template
-- numbers only those without one. A search finds it by `upper(replace(number, '-', ''))`, over its own index.
CREATE TABLE IF NOT EXISTS phis.site_customer_numbers (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES phis.user_accounts(id) ON DELETE CASCADE,
  number VARCHAR(48) NOT NULL CHECK (number <> ''),
  series_id UUID NOT NULL REFERENCES phis.billing_number_series(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS site_customer_numbers_number_idx
  ON phis.site_customer_numbers (site_id, number);
CREATE INDEX IF NOT EXISTS site_customer_numbers_search_idx
  ON phis.site_customer_numbers (site_id, (upper(replace(number, '-', ''))));

CREATE TABLE IF NOT EXISTS phis.billing_documents (
  id UUID PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('invoice','credit-note','reminder','receipt','confirmation')),
  number VARCHAR(40) NULL,
  -- The buyer's customer number as printed (`PhisBillingDocument.customerNumber`): set by Core at issue from the
  -- subject's `site_customer_numbers` row (given then where it had none), a credit note's and a reminder's from
  -- their invoice; never changed. NULL for a guest's, a person given none (no open `customer` series), a
  -- receipt, a confirmation and a Provider's document.
  customer_number VARCHAR(48) NULL,
  label VARCHAR(200) NOT NULL,
  issuer_kind VARCHAR(8) NOT NULL CHECK (issuer_kind IN ('merchant','provider')),
  issuer_name VARCHAR(200) NOT NULL,
  issuer_tax_id VARCHAR(64) NULL,
  source_kind VARCHAR(8) NOT NULL CHECK (source_kind IN ('provider','addon')),
  source_addon_id VARCHAR(255) NOT NULL,
  consumer_addon_id VARCHAR(255) NOT NULL,
  reference VARCHAR(255) NOT NULL,
  subject_id INT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE SET NULL,
  payment_id UUID NULL REFERENCES phis.payments(id) ON DELETE RESTRICT,
  refund_id UUID NULL REFERENCES phis.payment_refunds(id) ON DELETE RESTRICT,
  subscription_id UUID NULL REFERENCES phis.payment_subscriptions(id) ON DELETE RESTRICT,
  period_index INT NULL,
  corrects_id UUID NULL REFERENCES phis.billing_documents(id) ON DELETE RESTRICT,
  -- The recorded tax it prints (`taxes:v1`): a sale for an invoice, a reversal for a credit note; NULL where none.
  -- The ledger outlives every document (ten years after the year posted), so it never cascades.
  tax_transaction_id UUID NULL REFERENCES phis.tax_transactions(id) ON DELETE RESTRICT,
  -- A Provider's document: its own id for it, unique per Site and source.
  provider_reference VARCHAR(255) NULL,
  series_id UUID NULL REFERENCES phis.billing_number_series(id) ON DELETE RESTRICT,
  series_year SMALLINT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  currency CHAR(3) NOT NULL,
  total_minor BIGINT NOT NULL CHECK (total_minor >= 0),
  presentment_currency CHAR(3) NULL,
  presentment_minor BIGINT NULL CHECK (presentment_minor >= 0),
  status VARCHAR(10) NOT NULL CHECK (status IN ('pending','available','voided','failed')),
  content JSONB NULL,
  -- `PhisBillingDocument.paymentState`, derived from total, credited_minor, the settlements and a write-off;
  -- stored so lists filter by it. NULL for every document without one (only invoices, and reminders that
  -- charge something of their own, have one).
  payment_state JSONB NULL,
  -- `content.payment.dueAt`, so lists and the open/overdue filters need no content.
  due_at TIMESTAMPTZ NULL,
  -- For an invoice: what credit notes that are not voided took off it; 0 for every other document.
  credited_minor BIGINT NOT NULL DEFAULT 0 CHECK (credited_minor >= 0),
  -- The person who issued it by hand (`issuedBy`); NULL where an Add-on issued it on its own.
  issued_by_subject_id INT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE SET NULL,
  -- The write-off: when, why and by whom (NULL: the issuer on its own); all NULL where it was not written off.
  written_off_at TIMESTAMPTZ NULL,
  written_off_reason VARCHAR(500) NULL,
  written_off_by_subject_id INT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE SET NULL,
  -- The key staff wrote it off under (Accounting's write-off route): a repeat answers the document as it stands.
  written_off_key VARCHAR(255) NULL,
  -- How it reaches its buyer (`PhisBillingDocument.delivery`): `email` (Core sends it once available) or
  -- `paper` (Accounting's list "to print"); NULL for a receipt, a confirmation, a Provider's document and a
  -- guest's its issuer delivers. `delivered_at`: when the mail was handed over or staff marked it printed;
  -- NULL while it is still to go out. The channel changes only while `delivered_at` is NULL.
  delivery_channel VARCHAR(8) NULL CHECK (delivery_channel IN ('email','paper')),
  delivered_at TIMESTAMPTZ NULL,
  -- The address book entry the buyer is addressed at (`PhisBillingDocumentIssueInput.buyerAddressId`): its
  -- `PaperDocuments` wish decided the delivery, and Core's reminders follow its current version.
  buyer_address_id INT NULL REFERENCES phis.site_addresses(id) ON DELETE SET NULL,
  content_type VARCHAR(32) NULL CHECK (content_type IN ('application/pdf','text/html')),
  byte_size BIGINT NULL CHECK (byte_size > 0),
  sha256 CHAR(64) NULL,
  storage_key VARCHAR(512) NULL,
  -- An issued document's idempotency key and the request it answered.
  idempotency_key VARCHAR(255) NULL,
  request JSONB NULL,
  void_reason VARCHAR(500) NULL,
  retain_until TIMESTAMPTZ NOT NULL,
  flags SMALLINT NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 31),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1 CHECK (version > 0),
  CONSTRAINT billing_documents_delivery_check CHECK (delivered_at IS NULL OR delivery_channel IS NOT NULL),
  CHECK ((presentment_currency IS NULL) = (presentment_minor IS NULL)),
  CHECK ((storage_key IS NULL) = (sha256 IS NULL) AND (sha256 IS NULL) = (byte_size IS NULL) AND (byte_size IS NULL) = (content_type IS NULL)),
  CHECK (status <> 'voided' OR (flags & 1) <> 0),
  CHECK ((source_kind = 'provider') = (provider_reference IS NOT NULL)),
  CHECK ((series_id IS NULL) = (series_year IS NULL)),
  CHECK (series_id IS NULL OR number IS NOT NULL),
  CONSTRAINT billing_documents_written_off_check CHECK ((written_off_at IS NULL) = (written_off_reason IS NULL)),
  CONSTRAINT billing_documents_written_off_by_check CHECK (written_off_at IS NOT NULL OR written_off_by_subject_id IS NULL),
  CONSTRAINT billing_documents_written_off_key_check CHECK (written_off_at IS NOT NULL OR written_off_key IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_documents_provider_reference_idx
  ON phis.billing_documents (site_id, source_addon_id, provider_reference) WHERE provider_reference IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS billing_documents_idempotency_idx
  ON phis.billing_documents (site_id, source_addon_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS billing_documents_series_number_idx
  ON phis.billing_documents (site_id, series_id, number) WHERE series_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS billing_documents_own_number_idx
  ON phis.billing_documents (site_id, source_addon_id, kind, number) WHERE series_id IS NULL AND source_kind = 'addon' AND number IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_documents_subject_idx
  ON phis.billing_documents (site_id, subject_id, issued_at DESC, id DESC) WHERE subject_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_documents_site_idx ON phis.billing_documents (site_id, issued_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS billing_documents_reference_idx ON phis.billing_documents (site_id, consumer_addon_id, reference);
CREATE INDEX IF NOT EXISTS billing_documents_payment_idx ON phis.billing_documents (payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_documents_corrects_idx ON phis.billing_documents (corrects_id) WHERE corrects_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_documents_pending_idx ON phis.billing_documents (created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS billing_documents_retain_idx ON phis.billing_documents (retain_until);
-- Whether a document still names an address (`addresses.prune`, and a person's removal): such an address is kept.
CREATE INDEX IF NOT EXISTS billing_documents_buyer_address_idx
  ON phis.billing_documents (buyer_address_id) WHERE buyer_address_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_documents_due_idx ON phis.billing_documents (site_id, due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_documents_number_idx ON phis.billing_documents (site_id, number) WHERE number IS NOT NULL;
-- The invoice of a subscription's period (`payments:v1` `period.documentId`, `findPhisBillingPeriodInvoice`).
CREATE INDEX IF NOT EXISTS billing_documents_period_idx
  ON phis.billing_documents (subscription_id, period_index, issued_at DESC) WHERE subscription_id IS NOT NULL AND kind = 'invoice';
-- Accounting's list "to print": the documents on paper that have not gone out yet, oldest first.
CREATE INDEX IF NOT EXISTS billing_documents_to_print_idx
  ON phis.billing_documents (site_id, issued_at, id) WHERE delivery_channel = 'paper' AND delivered_at IS NULL;
-- Core's dunning (`billing.dunning`): the open invoices past their due date that it has not given up on.
CREATE INDEX IF NOT EXISTS billing_documents_dunning_idx
  ON phis.billing_documents (site_id, due_at, id)
  WHERE kind = 'invoice' AND source_kind = 'addon' AND status = 'available' AND (flags & 17) = 0 AND due_at IS NOT NULL;

-- Every receipt of money for a merchant document (`billing:v1` `recordSettlement`), appended by its issuer,
-- never changed or removed; at most 100 per document (`position` 1..100). `idempotency_key` answers a repeat.
-- method: card (a payment through payments:v1, `payment_id` set), transfer, cash, offset, other.
CREATE TABLE IF NOT EXISTS phis.billing_settlements (
  document_id UUID NOT NULL REFERENCES phis.billing_documents(id) ON DELETE CASCADE,
  position SMALLINT NOT NULL CHECK (position BETWEEN 1 AND 100),
  idempotency_key VARCHAR(255) NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  minor BIGINT NOT NULL CHECK (minor > 0),
  -- `payment`: a payment through payments:v1, whatever its method (card, TWINT, ...), named by payment_id.
  method VARCHAR(8) NOT NULL CHECK (method IN ('payment','transfer','cash','offset','other')),
  payment_id UUID NULL REFERENCES phis.payments(id),
  reference VARCHAR(255) NULL,
  -- The person who recorded it by hand; NULL where the issuer recorded it on its own.
  recorded_by_subject_id INT NULL REFERENCES phis.entitlement_subjects(id) ON DELETE SET NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (document_id, position),
  CONSTRAINT billing_settlements_idempotency_unique UNIQUE (document_id, idempotency_key),
  CHECK ((method = 'payment') = (payment_id IS NOT NULL))
);

-- Core's private billing store per Site: what it holds, its own ceiling (`phis site set
-- --billing-quota-bytes/--billing-quota-objects`; NULL: no ceiling of its own), and how long it keeps a
-- document (`--billing-retention-years`, the Site's retention period: 10 unless the Site's law says other,
-- 8 in Germany; a document keeps the `retain_until` it was issued with). Booked before a file is written and
-- given back when it is not, as an Add-on's store is.
CREATE TABLE IF NOT EXISTS phis.billing_storage (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  bytes BIGINT NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  objects INT NOT NULL DEFAULT 0 CHECK (objects >= 0),
  quota_bytes BIGINT NULL CHECK (quota_bytes >= 0),
  quota_objects INT NULL CHECK (quota_objects >= 0),
  retention_years SMALLINT NOT NULL DEFAULT 10 CHECK (retention_years BETWEEN 1 AND 30)
);

-- The Site's billing settings (Accounting > Billing settings, Admin and Accountant; Core's own, never an
-- Add-on's): how invoices, credit notes and reminders reach their buyer unless the buyer or the issuer says
-- otherwise (`delivery_channel`), and Core's dunning -- the series its reminders are numbered from
-- (`dunning_series_key`, an open series of the key that numbers reminders; NULL: Core issues no reminder
-- yet), the yearly interest rate on what is overdue in percent (NULL: none), and its three levels
-- (`dunning_levels`, a JSON array of exactly three `{ graceDays, fees: { <currency>: "<minor>" }, delivery:
-- "email" | "paper" | null, flags }`, flags 1 = Disabled (only the first, the payment reminder), 2 =
-- Interest). Nothing is charged that staff did not enter: no fee for a currency without one, no interest
-- without a rate. No row: e-mail, no series, no interest, 14 days a level and nothing charged.
CREATE TABLE IF NOT EXISTS phis.billing_settings (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  delivery_channel VARCHAR(8) NOT NULL DEFAULT 'email' CHECK (delivery_channel IN ('email','paper')),
  dunning_series_key VARCHAR(64) NULL CHECK (dunning_series_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  dunning_interest_rate NUMERIC(7,4) NULL CHECK (dunning_interest_rate > 0 AND dunning_interest_rate <= 100),
  -- 1 = FeeTaxable: a reminder fee carries VAT (CH, LI), calculated and recorded by Core through the invoice's
  -- tax profile and buyer; unset, it is outside-scope (DE, AT: damages). Interest never carries any.
  dunning_flags SMALLINT NOT NULL DEFAULT 0 CHECK (dunning_flags BETWEEN 0 AND 1),
  dunning_levels JSONB NOT NULL CHECK (jsonb_typeof(dunning_levels) = 'array' AND jsonb_array_length(dunning_levels) = 3),
  -- The Site's payment term for invoices, in days after the issue date (0 = due at once); payments:v1 accepts 0 to 90.
  due_days SMALLINT NOT NULL DEFAULT 30 CHECK (due_days BETWEEN 0 AND 90),
  version INT NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The Site's billing renderer (`@phis/server/service/billing-renderer`, `phis billing renderer set`): the
-- installed Add-on Core asks for the PDF of a document issued with `file: "render"`; no row, no rendering.
-- `probe` is the renderer's last `PhisBillingRendererProbe`, asked when it was selected or probed again;
-- `issue` refuses what it does not cover. `logo_asset_id` and `accent_color` are the Site's branding handed
-- along (`PhisBillingRenderBranding`); a logo Asset that is deleted is simply not handed any more.
CREATE TABLE IF NOT EXISTS phis.billing_renderers (
  site_id SMALLINT PRIMARY KEY REFERENCES phis.sites(id) ON DELETE CASCADE,
  provider_addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  provider_key VARCHAR(255) NOT NULL,
  probe JSONB NOT NULL,
  probed_at TIMESTAMPTZ NOT NULL,
  logo_asset_id INT NULL REFERENCES phis.media_assets(id) ON DELETE SET NULL,
  accent_color CHAR(7) NULL CHECK (accent_color ~ '^#[0-9a-f]{6}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Core's rendering of one document issued with `file: "render"` (`PhisBillingDocument.rendering`), done by
-- the Core job `billing.documents.render` under a lease and asked again until it is done: after 5 and 15
-- minutes, an hour, six hours, then daily, never given up. `pending` -> `rendered` (the file stored is the
-- renderer's, `renderer_addon_id` names it) or `skipped` (the issuer attached its own file first, or
-- withdrew the document). `last_error` is the reason shown to staff while it waits.
CREATE TABLE IF NOT EXISTS phis.billing_render_tasks (
  document_id UUID PRIMARY KEY REFERENCES phis.billing_documents(id) ON DELETE CASCADE,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  state VARCHAR(8) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','rendered','skipped')),
  renderer_addon_id VARCHAR(255) NULL,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error VARCHAR(500) NULL,
  lease_token UUID NULL,
  lease_until TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT billing_render_tasks_lease_check CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CONSTRAINT billing_render_tasks_renderer_check CHECK ((state = 'rendered') = (renderer_addon_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS billing_render_tasks_due_idx
  ON phis.billing_render_tasks (next_attempt_at) WHERE state = 'pending';

-- Access records (`access-log:v1`, SERVER_ADDONS.md): one normalized row per page request, from the Site's own
-- process (`kind` 1) and later from web-server logs (2 = journal, 3 = file). Hand step for a database created
-- before these tables existed; /var/tmp/core-next-handsteps/access-records.sql carries the same CREATE.
--
-- A source is where records come from. Only `kind` 1 is built: the Site posts its buffer to Core, and its
-- row also holds the Site's recording settings (`send_interval_seconds`, the burst thresholds) and its
-- retention. Whether recording is on is not stored here: it is on while the Site's access Module is
-- published in some Area and some Add-on holds a grant (`phis.addon_access_log_grants`). `flags`: 1 =
-- GpcUnknown (the format cannot say whether the client sent GPC), 2 = IncludeAssets. The provider, journal
-- and file columns belong to the later sources and are NULL for kind 1. The counters are what the Site and
-- Core reported: accepted, rejected (malformed or outside the time window), foreign (another host), dropped
-- (the Site's buffer overflowed).
CREATE TABLE IF NOT EXISTS phis.access_sources (
  id SMALLSERIAL PRIMARY KEY,
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  kind SMALLINT NOT NULL,
  label VARCHAR(64) NOT NULL,
  instance_id VARCHAR(255) NULL,
  provider_addon_id VARCHAR(255) NULL REFERENCES phis.server_addons(addon_id) ON DELETE RESTRICT,
  provider_key VARCHAR(255) NULL,
  format_key VARCHAR(64) NULL,
  probe JSONB NULL,
  journal_match VARCHAR(300) NULL,
  path VARCHAR(1024) NULL,
  flags SMALLINT NOT NULL DEFAULT 0,
  retention_days SMALLINT NOT NULL DEFAULT 7,
  -- Seconds the Site buffers before it posts (resolved Site config `accessSendIntervalSeconds`).
  send_interval_seconds SMALLINT NOT NULL DEFAULT 10,
  -- Records from one address, or from one network prefix, within one minute above which Core marks a record
  -- `Burst`; over ten minutes the threshold is five times as high. Per Site.
  burst_address_per_minute INT NOT NULL DEFAULT 120,
  burst_prefix_per_minute INT NOT NULL DEFAULT 600,
  cursor_text VARCHAR(512) NULL,
  file_dev BIGINT NULL,
  file_ino BIGINT NULL,
  file_offset BIGINT NULL,
  head_sha256 BYTEA NULL,
  accepted BIGINT NOT NULL DEFAULT 0,
  rejected BIGINT NOT NULL DEFAULT 0,
  foreign_hosts BIGINT NOT NULL DEFAULT 0,
  dropped BIGINT NOT NULL DEFAULT 0,
  last_at TIMESTAMPTZ NULL,
  last_error VARCHAR(500) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT access_sources_kind_check CHECK (kind BETWEEN 1 AND 3),
  CONSTRAINT access_sources_site_kind_check CHECK (
    kind <> 1 OR (provider_addon_id IS NULL AND provider_key IS NULL AND path IS NULL AND journal_match IS NULL)
  ),
  CONSTRAINT access_sources_retention_check CHECK (retention_days BETWEEN 1 AND 30),
  CONSTRAINT access_sources_interval_check CHECK (send_interval_seconds BETWEEN 5 AND 300),
  CONSTRAINT access_sources_burst_check CHECK (burst_address_per_minute >= 1 AND burst_prefix_per_minute >= 1)
);

-- The Site's own source: one per Site.
CREATE UNIQUE INDEX IF NOT EXISTS access_sources_site_unique
  ON phis.access_sources (site_id) WHERE kind = 1;
CREATE INDEX IF NOT EXISTS access_sources_site_idx
  ON phis.access_sources (site_id);

-- One page request. `tx` is the writing transaction: a consumer reads `(tx, id) > cursor` below
-- `pg_snapshot_xmin(pg_current_snapshot())`, so rows that commit out of id order from several instances are
-- never skipped. `ts` is the request's time, `received_at` Core's. `ip_prefix` (IPv4 /24, IPv6 /48),
-- `visitor_key` (16 bytes) and `user_agent` are filled only while some grant on the Site asks for the field and
-- the request did not carry Global Privacy Control. The address itself is never stored. `flags` are
-- `PhisAccessRecordFlag`; `agent_kind` and `device` are `PhisAccessAgentKind` and `PhisAccessDevice`.
CREATE TABLE IF NOT EXISTS phis.access_records (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tx XID8 NOT NULL DEFAULT pg_current_xact_id(),
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  source_id SMALLINT NOT NULL REFERENCES phis.access_sources(id) ON DELETE CASCADE,
  origin VARCHAR(64) NOT NULL,
  ts TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  method VARCHAR(8) NOT NULL,
  path VARCHAR(1024) NOT NULL,
  status SMALLINT NULL,
  bytes BIGINT NULL,
  duration_ms INT NULL,
  locale VARCHAR(16) NULL,
  language VARCHAR(16) NULL,
  referrer_host VARCHAR(255) NULL,
  agent_kind SMALLINT NOT NULL DEFAULT 0,
  browser VARCHAR(32) NOT NULL DEFAULT '',
  browser_major SMALLINT NULL,
  platform VARCHAR(16) NULL,
  device SMALLINT NOT NULL DEFAULT 0,
  bot_name VARCHAR(64) NULL,
  flags SMALLINT NOT NULL DEFAULT 0,
  ip_prefix CIDR NULL,
  visitor_key BYTEA NULL,
  user_agent VARCHAR(512) NULL,
  CONSTRAINT access_records_visitor_key_check CHECK (visitor_key IS NULL OR octet_length(visitor_key) = 16)
);

-- A consumer's read, and the retention job's walk.
CREATE INDEX IF NOT EXISTS access_records_site_tx_idx
  ON phis.access_records (site_id, tx, id);
CREATE INDEX IF NOT EXISTS access_records_received_at_idx
  ON phis.access_records (received_at);
-- The cascade from `access_sources` (a Site's removal) finds its records by this; without it each deleted source
-- scans the whole table.
CREATE INDEX IF NOT EXISTS access_records_source_id_idx
  ON phis.access_records (source_id);

-- The batches a source already stored, so a batch the Site retried is answered `duplicate` and not stored twice.
-- Forgotten with the records' retention.
CREATE TABLE IF NOT EXISTS phis.access_batches (
  source_id SMALLINT NOT NULL REFERENCES phis.access_sources(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source_id, batch_id)
);
CREATE INDEX IF NOT EXISTS access_batches_received_at_idx
  ON phis.access_batches (received_at);

-- The Site's admin letting an Add-on read the access records (`access-log:v1`), per Site and until withdrawn:
-- the row is the grant, deleting it withdraws it. `fields` are the optional fields granted as bits in the order
-- of `PHIS_ACCESS_FIELDS` (1 = ipPrefix, 2 = visitorKey, 4 = userAgent); 0 grants the classes only. What counts
-- is their intersection with the manifest's `accessLog.fields`. `granted_by_user_id` is NULL where the
-- operator granted it from the command line.
CREATE TABLE IF NOT EXISTS phis.addon_access_log_grants (
  site_id SMALLINT NOT NULL REFERENCES phis.sites(id) ON DELETE CASCADE,
  addon_id VARCHAR(255) NOT NULL REFERENCES phis.server_addons(addon_id) ON DELETE CASCADE,
  fields SMALLINT NOT NULL DEFAULT 0,
  granted_by_user_id INT NULL REFERENCES phis.user_accounts(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, addon_id),
  CONSTRAINT addon_access_log_grants_fields_check CHECK (fields BETWEEN 0 AND 7)
);

-- The salt of one UTC day for `visitor_key`: 32 random bytes shared by every instance, never derived from a
-- persistent secret, deleted after the next day, so a key cannot be linked across days.
CREATE TABLE IF NOT EXISTS phis.access_visitor_salts (
  day DATE PRIMARY KEY,
  salt BYTEA NOT NULL,
  CONSTRAINT access_visitor_salts_salt_check CHECK (octet_length(salt) = 32)
);
