# `phis` command reference

`phis` is the operator CLI of `@phis/server`. It edits the configuration files of one PhiS root,
writes to the PostgreSQL database that root names, scaffolds and builds Site repositories, and
manages server Add-ons and Site Modules. This file lists every command the dispatcher in
`src/cli/phis.mts` accepts.

For a first installation, read [INSTALL.md](./INSTALL.md) instead; it runs these commands in order.

**Changes in 0.15 that break scripts:** `phis addon config --name <setting>` without `--value` now shows
the setting instead of clearing it -- clearing takes `--clear` -- and its `--json` answers carry the
setting as `setting` (`PhisAddonSettingView`). `phis addon enable` and `phis addon upgrade` now wait
until every ready instance serves the change (120 seconds by default, `--timeout`, `--no-wait`) and exit
`1` when one does not in time.

- [Running the CLI](#running-the-cli)
- [Global flags, output and exit codes](#global-flags-output-and-exit-codes)
- [Environment variables](#environment-variables)
- [The PhiS root and its files](#the-phis-root-and-its-files)
- [What a command needs](#what-a-command-needs)
- [config](#config)
- [db](#db)
- [schema](#schema)
- [site](#site)
- [init, reconcile, update (Site scaffold)](#init-reconcile-update-site-scaffold)
- [module (Site Modules)](#module-site-modules)
- [addon (server Add-ons)](#addon-server-add-ons)
- [storage (Storage Profiles)](#storage-storage-profiles)
- [secret](#secret)
- [auth](#auth)
- [operator](#operator)
- [page](#page)
- [translations](#translations)
- [media](#media)
- [maintain](#maintain)
- [mail](#mail)
- [licenses](#licenses)
- [instance](#instance)
- [Common tasks](#common-tasks)
- [Payment profiles](#payment-profiles)
- [Products](#products)
- [Entitlements](#entitlements)
- [Billing](#billing)
- [Tax profiles and rates](#tax-profiles-and-rates)

## Running the CLI

| Where | How |
| --- | --- |
| Source checkout | `pnpm phis <command>` (runs `src/cli/phis.mts` with `node --experimental-strip-types`), or `./phis <command>` |
| Bundled | `pnpm build:cli` writes `dist/phis.mjs`; `pnpm phis:dist <command>` or `./phis <command>` runs it |
| Debian package | `/usr/bin/phis`, a script that runs `/usr/lib/phis/server/phis` |

The `./phis` wrapper runs `dist/phis.mjs` when it exists and falls back to the TypeScript source.
If `PHIS_ROOT` and `PHIS_APP_ROOT` are unset, the wrapper sets both to the wrapper's own directory.
`./phis` prefers `dist/phis.mjs` even when the source is newer; run `pnpm build:cli` after changing
the CLI, or use `pnpm phis`.

In the Debian package, `/usr/bin/phis` sets `PHIS_ROOT=/srv/phis/stages/prod` when the variable is
unset, the stage the package creates and the root the server uses in production. Pass `--root` or set
`PHIS_ROOT` for another stage.

`pnpm phis` runs with the package directory as its working directory, so without `PHIS_ROOT` or
`--root` it operates on the checkout's own `config/`.

## Global flags, output and exit codes

| Flag | Meaning |
| --- | --- |
| `--json`, `-j` | Print the result as one JSON document on stdout. |
| `--root <path>`, `-r <path>` | The PhiS root. Default: `$PHIS_ROOT`, else the current working directory. |
| `--help`, `-h`, `help` | Print the usage text. Only recognised as the first argument; elsewhere `-h` means `--hostname`. |
| `--version`, `-v` | Print the package version (`{"version": ...}` with `--json`). Only on a line without a command; inside a command `-v` can be a flag's value. |

Flag parsing rules. Every command has a fixed list of flags (`PHIS_COMMAND_FLAGS` in
`src/cli/argv.mts`), and each flag either takes a value or is a switch:

- A flag that takes a value takes the next argument, whatever it starts with: `--password -x1` passes
  `-x1`. `--name=value` works as well, and is the clearer form for such values.
- An empty string is a value: `--value ""` and `--value=` pass `""`.
- A value flag at the end of the line fails with `--<flag> needs a value.`
- A switch (`--force`, `--json`, `--install`, ...) takes no value; `--force=yes` is refused.
- A flag the command does not read is refused: `phis <command> does not take --<flag>.` This includes
  flags that belong to another command, e.g. `--api-base-url` on `reconcile`.
- The same name can differ between commands: `site admin --revoke` is a switch, `--remove-ladder
  <ladder>` of `grant team` takes a value.
- Short aliases: `-e --email`, `-u --public-base-url`, `-h --hostname`, `-k --key`, `-l --locale`,
  `-p --password`, `-n --name`, `-d --disabled`, `-j --json`, `-r --root`. Any other single-dash flag
  is refused with `Unknown flag`.
- A line that matches no command is passed to the dispatcher, which answers `Unknown command`.

Output and exit codes:

- On success the command prints a human-readable line, or JSON with `--json`, and exits `0`.
- On failure it prints the message to stderr, plus a structured log line
  (`{"level":"error","service":"cli","event":"cli.command.failed",...}`), and exits `1`. With
  `--json` stderr also carries `{"ok": false, "error": "<message>"}`.
- Some commands finish without throwing but still exit `1` because they found a problem; each is
  noted below (`config validate`, `schema check`, `site check`, `module add|check`, `addon list|check`,
  `addon job`, `addon command`, `secret check`, `media check`, `maintain`, `mail drain`, `email test`, `licenses check`, and
  `instance list` when the instances have not converged on one release and one Add-on set).

## Environment variables

| Variable | Read by | Effect |
| --- | --- | --- |
| `PHIS_ROOT` | CLI, server | The PhiS root when `--root` is not given. The server falls back to `/srv/phis/stages/prod` when `NODE_ENV=production`, otherwise to the application root. |
| `PHIS_APP_ROOT` | CLI, server | The application root, where `scripts/sql/001_create_phis.pgsql` is read from (`schema check`, `schema apply`). Default: two directories above the CLI module. The wrapper sets it; set it yourself when running `dist/phis.mjs` directly, because the bundle lives one directory below the application root. |
| `PHIS_INSTANCE_ID` | CLI, server | Identity of a server instance in `phis.server_instances`. Default: `<hostname>:<root>`. `instance drain` uses it when `--id` is not given. |
| `PHIS_SKIP_VERSION_CHECK` | CLI | Any non-empty value skips the root version check (below). |

`update` passes the environment to the package manager and adds `NEXT_TELEMETRY_DISABLED=1`.

### Root version check

Every command except `help` and `--version` compares the CLI version with
`<root>/config/phis-instance.json` (`{"formatVersion": 1, "phisVersion": "..."}`):

- no stamp, or a CLI newer than the stamp: the command runs and the stamp is rewritten to the CLI
  version (a newer CLI first prints `Note: <root> was last operated by phis <old>, this is <new>.`);
- CLI older than the stamp: the command is refused. Use the CLI that belongs to the root, or set
  `PHIS_SKIP_VERSION_CHECK=1`.

The stamp is only written when the root contains `config/phis-config.json` or
`config/phis-runtime.json`, and a failed write is ignored.

## The PhiS root and its files

All paths are relative to the root.

| File | Written by | Content |
| --- | --- | --- |
| `config/phis-config.json` | the operator | Static configuration: `sites.*` path roots and base port, `translation`, `media`, `email`, `forms`. |
| `config/phis-runtime.json` | the operator, `/setup`, and the CLI | Deployment values and secrets: `database.uri`, `database.migrationUri`, `api.internalToken`, `secrets.encryptionKey`, `auth.transactionEncryptionKey`, `registration.intentEncryptionKey`, `operator.sessionSecret`, `platformSuperUsers`, `sites.overrides`, `bootstrap.enabledUntil` (the setup window). Values here override `phis-config.json`. |
| `config/phis-instance.json` | the CLI | The version stamp above. |
| `config/phis-addons.json` | `addon` commands | Desired state of server Add-ons. Absent means none. |
| `config/phis-modules.json` | `module add|del` | Desired state of Site Modules per Site. Absent means none. |
| `config/phis-email-test.json` | `email test`, the operator's "Send test email" | The last test email a target accepted: when, to whom, from which sender, which target, its answer and queue id. Read by `setup status`. Absent means none was sent. |
| `addons/<scope>/<name>/<version>/addon.mjs` | `addon install|upgrade` | Installed Add-on artifacts. |

Each of these is written through a temporary file and a rename, with a fixed mode whoever writes it, and
as root handed to the owner of the file it replaces (else of `config/`): `phis-runtime.json` `0600` (it
holds the secrets), `phis-modules.json` and `phis-instance.json` `0644` (a Site's own account reads them
for `update`), `phis-addons.json`, `phis-email-test.json` and `phis-proxy.json` `0640`. `phis-config.json`
is the package's (a link to `/usr/share/phis/phis-config.json`) or the operator's own and stays `0644`: the
commands on a Site's host read it. A file the CLI or the server cannot read is an error naming the file and
the account; only a missing file counts as empty.

The CLI writes `phis-runtime.json` through a temporary file and a rename. A running server checks the
modification time of `phis-config.json` and `phis-runtime.json` on every access and reads them again when one
changed, so a CLI command that changes `phis-runtime.json` (`db bootstrap`, `install --email-from`,
`operator add|passwd|enable|disable|del`, `site add|del` and `site config set|add|del` for `sites.overrides`,
`secret init-key`, `auth import-secrets`) or an edit by hand takes effect without a restart.

## What a command needs

| Needs | Commands |
| --- | --- |
| An administrative database connection, passed in | `db bootstrap` — it creates what every row below already expects to exist |
| Configuration files only | `config`, `operator`, `secret init-key`, `reconcile` and `update` (the Site's key and the configuration give its paths; `update --as` also `api.internalToken`), `site static|actions-key|drain|undrain`, `module list`, `module media sync|list|bind` and `module products sync|list` with `--path` (the Site's files and a running Core, no database), `addon list|check|install|upgrade|enable|disable|remove|forget`, `site config set|add|del` (also read the Site row, so a database), `licenses check` |
| `database.uri` (serving role) | `schema check|apply`, all `site` commands except `config set|add|del`, `static`, `actions-key`, `drain|undrain` and `credential generate`, `init`, `module add|del|sync|check` (`check` reads the taken product proposals), `module media sync|list|bind` and `module products sync|list` without `--path` (only to find the Site's directory), `addon reconcile|site|config|role|owner|storage|job`, `storage`, `secret set|check|list|del`, `auth`, `media check`, `page list|reset`, `translations usage|status|export|import`, `maintain`, `payment profile`, `tax`, `instance` |
| `database.migrationUri` (migration role) | `schema drop --force`, `addon migrate`, `addon purge` |
| `secrets.encryptionKey` | `secret set|check`, `auth import-secrets`, `auth provider add|set` with `--secret-file`, `storage` commands that reach a Provider credential, `addon purge` and `addon storage --sweep|--recount` on a Site with an external store, `payment profile probe|enable`, `tax profile probe|enable`, `tax sources add|probe|sync` and `tax rates import` of an Add-on that needs credentials, and `maintain --task payments` (they reach the Provider's credential) |
| `api.internalToken` (the operator's token; route class `operator`) | `addon job`, `addon command`, `mail drain`, `media import`, `site export|import|member add|role set`, `area`, `theme use` (running server), and `module products sync|update --as` (taking a proposal as a member). Never copied into a Site, and refused by every route of a Site's own |
| The Site's key, `config/phis-site-credential` in its source root (route class `site`) | `site check` (running Site), and with `config/site-runtime.json` (`phis.apiBaseUrl`) and a running Core: `module media sync|list|bind`, `module products sync|list`, and `update` when an installed package declares media or proposes products |

There is no fallback from `database.migrationUri` to `database.uri`.

## Commands by host

Where each command runs, from the table `phis <command> --help` prints from (`src/cli/help.mts`):
**core** needs the Core host (database, stage configuration, secrets), **site** the Site host (the
Site's source, build and Modules), **edge** the web server that answers the public names. A command
marked *(site)* is one a Site's own administrator may run through a later Site CLI; every other stays
the operator's. `phis <command> --help` prints the command's usage, its host and its flags.

<!-- commands-by-host:start -->
**core** (194): `config`, `config paths`, `config validate`, `config init-keys`, `setup enable`, `setup disable`, `setup status`, `install`, `schema check`, `schema apply`, `schema drop`, `db drop`, `stage remove`, `db bootstrap`, `site list`, `site add`, `site set`, `site enable`, `site disable`, `site del`, `site locale add` (site), `site locale del` (site), `site member add` (site), `site role set` (site), `site export` (site), `site import` (site), `area show` (site), `area modules` (site), `area set` (site), `area revert` (site), `theme use` (site), `site admin` (site), `site user`, `user delete` (site), `user reset-second-factor` (site), `site customer-numbers assign`, `site credential issue`, `site credential rotate`, `site credential revoke`, `site credential list`, `site credential add`, `site config set source`, `site config set user`, `site config add`, `site config del`, `site config systemd`, `site config docker-compose`, `site config runtime`, `addon list`, `addon check`, `addon install`, `addon upgrade`, `addon migrate`, `addon enable`, `addon disable`, `addon reconcile`, `addon remove`, `addon purge`, `addon forget`, `addon site`, `addon config` (site), `grant show` (site), `grant set` (site), `grant remove` (site), `grant team` (site), `addon owner`, `addon storage`, `addon job`, `addon jobs`, `addon commands`, `addon command`, `addon users`, `addon access-log`, `mail drain`, `email test`, `storage list`, `storage add`, `storage set`, `storage use`, `storage disable`, `storage enable`, `storage del`, `storage cors`, `storage probe`, `cdn attach`, `cdn detach`, `cdn publish`, `cdn list`, `cdn withdraw`, `cdn check`, `cdn access`, `cdn grants`, `cdn import-hosts list`, `cdn import-hosts add`, `cdn import-hosts remove`, `payment profile list`, `payment profile add`, `payment profile set`, `payment profile probe`, `payment profile enable`, `payment profile retire`, `product list` (site), `product show` (site), `product release`, `product lock`, `product unlock`, `product withdraw`, `product deliverer release`, `billing source list`, `billing source allow`, `billing source deny`, `billing series list`, `billing series preview`, `billing series add`, `billing series edit`, `billing series close`, `billing documents list`, `billing documents retry`, `tax profile list`, `tax profile add`, `tax profile set`, `tax profile probe`, `tax profile enable`, `tax profile disable`, `tax profile retire`, `tax profile grant`, `tax profile revoke`, `tax registrations list`, `tax registrations add`, `tax registrations end`, `tax rates list`, `tax rates propose`, `tax rates changes`, `tax rates confirm`, `tax rates reject`, `tax rates import`, `tax sources list`, `tax sources add`, `tax sources remove`, `tax sources order`, `tax sources probe`, `tax sources sync`, `tax sources schedule`, `tax journal`, `tax report`, `entitlement source list`, `entitlement source allow`, `entitlement source deny`, `entitlement list` (site), `entitlement grant` (site), `entitlement revoke` (site), `entitlement delivery` (site), `entitlement group-rule list` (site), `entitlement group-rule set` (site), `entitlement group-rule remove` (site), `secret init-key`, `secret set`, `secret check`, `secret list`, `secret del`, `secret export`, `secret rotate-key`, `secret reencrypt`, `secret drop-previous-keys`, `secret instance list`, `secret instance create`, `secret instance replace`, `secret instance withdraw`, `secret instance delete`, `secret instance grant`, `secret instance revoke`, `auth restore-preset` (site), `auth import-secrets`, `auth provider add` (site), `auth provider set` (site), `operator list`, `operator add`, `operator passwd`, `operator enable`, `operator disable`, `operator del`, `media check`, `media import` (site), `page list` (site), `page reset` (site), `translations usage`, `translations status` (site), `translations export` (site), `translations import` (site), `maintain`, `licenses check` (site), `instance list`, `instance drain`, `instance prune`

**site** (18): `site check` (site), `site credential generate`, `site static sync`, `site static list`, `site actions-key rotate`, `site drain`, `site undrain`, `init` (site), `reconcile` (site), `update` (site), `module list` (site), `module add` (site), `module del` (site), `module sync` (site), `module check` (site), `module media sync` (site), `module media list` (site), `module media bind` (site)

**edge** (10): `proxy config`, `proxy tls`, `site config nginx`, `site config apache`, `site config caddy`, `cdn nginx`, `cdn tls`, `cdn rotate-secret`, `api nginx`, `api tls`
<!-- commands-by-host:end -->

## install

### `phis install`

From a fresh package to a serving installation, in one of two modes, asked for first unless `--mode` gives
it. Run as root. Every step looks first and skips what exists, so a second run only fills gaps. Every
question has a flag; without a terminal, a missing required answer stops the command.

- `--mode browser`: makes the missing keys and the configured directories (below), with `--local-db` or
  `--admin-uri` also the database and with `--email-from` the sender, opens the setup window (`--for`,
  default one hour), enables and restarts `phis@<stage>.service`, and prints the SSH tunnel to `/setup`.
- `--mode full`, in order:
  1. Database, unless `database.uri` is set: `--local-db` (`phis db bootstrap --local`) or `--admin-uri`;
     `--db-name` names the installation. Asked interactively; offered as local when `psql` is here.
  2. Keys (`phis config init-keys`).
  3. Directories (below).
  4. Sender, unless `email.from` is set: `--email-from <address>`, asked interactively (empty skips it),
     written to `email.from` in `phis-runtime.json`. A given `--email-from` replaces a set one.
  5. Schema: `phis schema apply`, then `phis schema check`.
  6. First operator, unless one exists: `--operator-email`, `--operator-password` (asked; left empty, one is
     generated and printed once), `--operator-name`.
  7. First Site, unless one exists and only when asked or `--site-key` is given: `--site-hostname`,
     `--site-support-email`, `--site-name` (default the key), `--site-public-base-url` (default
     `https://<hostname>`), `--site-source-locale` (default `en`), `--site-default-locale` (default the
     source locale); then `--site-admin-email` with `--site-admin-password` (generated and printed once when
     missing) as in `phis site admin`.
  8. Closes the setup window.
  9. Enables and restarts `phis@<stage>.service`. Only for a stage under `/srv/phis/stages/`.
  10. Web server, with `--domain`: when Apache, nginx or Caddy is installed -- on Windows Caddy alone --
     (`--proxy` picks one where several are),
     as `phis proxy config --write`; otherwise the file is printed. HTTPS is not a step: `phis proxy tls`.
     A proxy that `phis proxy tls` put on HTTPS for this domain and web server (the stage's
     `config/phis-proxy.json` says `tls: true`) is written as HTTPS again, and the check below asks it on
     443; there is no flag to step down -- `phis proxy config <kind> --domain <host> --write` does that.
  11. Checks that `/operator/login` answers below 500 -- through the web server for the domain (`curl
     --resolve`, so DNS need not point here yet), else on the loopback port.
  12. Test email, once `email.from` is set: in a terminal it asks whether to send one now and to which
     address (default the operator's), sends it as `phis email test` does and prints each target's
     outcome; a failed test is printed and does not stop the command. Without a terminal the command to
     run is printed. The browser mode prints the command too.

The directories are the three the configuration names and the server writes into: `media.local.rootDir`
(default `/srv/phis/media`), `sites.sourcePathRoot` (`/srv/phis/sites`) and `sites.instancePathRoot`
(`/srv/phis/instances`). A missing one is created and handed to the stage's service account -- the owner of
its `config/` directory, `phis:phis` from the package -- with mode `0750` for the media root (uploads,
served only through PhiS) and `0755` for the Site roots (checkouts and release links, read by the
operator's login and the Sites' processes). One that exists is left as it is; what is wrong with it is
printed and does not stop the command. `phis site add`, `phis init` and adding a Site in the operator UI
do the same.
## setup

The setup pages (`/setup`) are served only while a window is open: until the moment in
`bootstrap.enabledUntil` of `phis-runtime.json`, at most four hours ahead. Missing, past, unreadable or
further ahead than that is closed. The server reads it on every request, without the configuration cache, so
these take effect at once. While the window is open, `/operator/login` is refused. The server logs
`setup.window.open` and `setup.window.closed`.

### `phis setup enable [--for <duration>]`

Opens the window for `--for` (`30m`, `1h`, `1h30m`; a bare number is minutes), default one hour, at most
four. A fresh Debian install opens one by itself. JSON: `{ok, action, until, path}`.

### `phis setup disable`

Closes it now. Finishing the setup in the browser does the same.

### `phis setup status`

The window and what is still missing, in the order the setup does it: database (`database.uri`), schema
and Sites (read from the database), keys, operator; then the three configured directories (`media`,
`sources`, `instances`), each done when it exists, is a directory, belongs to the stage's service account
(the owner of `config/`) and is writable by it -- otherwise the line says what is wrong and how to fix it.
Then `email`: the last test email a target accepted (`phis email test`, or "Send test email" in the
operator console) -- when, to whom, which target and queue id -- or that none was sent yet. A warning
follows while `email.from` is unset. JSON: `{ok, action, window, steps, warnings, emailTest}`, `emailTest`
being the record of `config/phis-email-test.json` or `null`.

## config

### `phis config`

Prints the merged configuration (built-in defaults, then `phis-config.json`, then
`phis-runtime.json`) as JSON. The output includes database URIs, tokens and keys; do not paste it
anywhere.

### `phis config paths`

Prints the root and the absolute paths of the static and runtime configuration files
(`{root, static, runtime}` with `--json`).

### `phis config validate`

Parses both files and validates the merged configuration: types of `sites.*`, `platformSuperUsers`
(email and `passwordHash` present, no duplicates), 64-character hex keys
(`auth.transactionEncryptionKey`, `secrets.encryptionKey`), `media`, `translation` (the source
locales must be in `translation.supportedLocales`), `forms.timeouts`, and the presence of the
retired `auth.secrets` field, `runtimeMetrics.retentionDays` (bounds), and `notices` (`resolvedRetentionDays`, `addonEventsStallAfterMinutes`: bounds,
Add-on ids, and that every Site key it names is a Site's, asked of the database only where it names any; a
database that cannot be asked is an issue then). Exits `1` on any issue. JSON: `{ok, staticError,
runtimeError, issues}`.

It does not check that required values are present; a missing `database.uri` is reported by the
first command that needs it. `bootstrap.enabled` is reported: the setup is a window now
([setup](#setup)).

### `phis config init-keys`

Makes the keys an installation generates for itself, only those that are missing: `api.internalToken`,
`auth.transactionEncryptionKey`, `registration.intentEncryptionKey`, `operator.sessionSecret` (64 hex each)
and `secrets.encryptionKey` (with key version 1). A key that is there is kept, because replacing one orphans
what it protects. A fresh Debian install runs it. JSON: `{ok, action,
created, path}`.

## db

### `phis db bootstrap --admin-uri <postgres uri>`

Creates the database this installation is applied to, the two roles that own parts of it, and writes both
connection strings into `phis-runtime.json`. The step before `schema apply`, and the only one that needs a
connection of its own: `--admin-uri` is a connection allowed to create databases and roles, which is not
either of the roles being created.

Names are derived from `--name`, so one installation's three are recognisably related:
`--name prod` gives the database `phis_prod`, the serving role `phis_prod_user` and the migration role
`phis_prod_migrator`. Without `--name` they are `phis`, `phis_user` and `phis_migrator`. `--database`,
`--role` and `--migration-role` name any of the three outright, and are taken as typed rather than folded.
Passwords are generated unless `--password` or `--migration-password` gives one.

Two roles because ownership is split: the serving role owns the Core schema `phis`, the migration role owns
the schemas of server Add-ons, and neither can drop what the other made. `schema apply` grants the migration
role what Add-on migrations need, reading its name out of `database.migrationUri`.

Creating is idempotent and reports what it found rather than made. `--force` guards the configuration, not
the database: a role that already exists has its password set — there is no reading one back — so a second
run without `--force` is refused rather than handing a running server connection strings it is not using.

`--admin-uri` must name a host. A local socket connection (`postgresql:///postgres?host=...`) carries none,
and the connection strings written from it have to be ones the CLI can parse back.

`--local` instead of `--admin-uri`: PostgreSQL runs on this host and its `postgres` account administers it
over the local socket (peer authentication, the Debian default). The statements run through `psql` as
`postgres` -- `runuser` when the CLI runs as root, which it must be, or `postgres` itself -- so no
administrative role with a password is created. The connection strings use `127.0.0.1` and the cluster's
port, where the two roles sign in with their passwords (Debian's `pg_hba.conf` allows that by default).

Where the administrative connection is not a superuser — a managed database, typically — the command first
grants itself the right to assume the serving role, because `CREATE DATABASE ... OWNER` requires it and
PostgreSQL 16 separated administering a role from assuming it. A superuser is left alone.

The written file holds two passwords. The command does not change its mode or owner: run as root against a
remote database, the file belongs to root, and the server runs as another account. Set mode `0600` and the
owner the server runs as.

### `phis db drop --local | --admin-uri <postgres uri> [--force]`

The counterpart of `db bootstrap`: drops the database and both roles. The names are read from
`database.uri` and `database.migrationUri`, so it removes what this stage uses; `--database`, `--role` and
`--migration-role` name them outright for a stage whose configuration is gone. Without `--force` it connects,
reports what is there to drop, and changes nothing. With `--force` it runs `DROP DATABASE ... WITH (FORCE)`,
which ends the connections still open on it -- Core's schema and every Add-on schema go with the database,
so no `schema drop` comes first -- and then drops the roles. A role that still owns something in another
database is refused by PostgreSQL. The administrative connection is the one `db bootstrap` takes, and may not
run as one of the roles being dropped. The connection strings stay in `phis-runtime.json`.

## stage

### `phis stage remove --local-db | --admin-uri <postgres uri> | --keep-database [--force]`

Takes one stage off the host -- the one `--root` names, which must be `/srv/phis/stages/<stage>`. In this
order: `--backup <file.tar.gz>` writes `config/` and `.env` (every key and both database passwords) to a new
file of mode `0600` first; `phis@<stage>` is stopped and disabled; the database and both roles are dropped
as `db drop` drops them (`--local-db` or `--admin-uri`, or `--keep-database` to leave them); the web server
files `phis proxy` recorded are removed (`--keep-proxy` leaves them); and the stage directory goes last.

What `phis proxy config --write`, `phis proxy tls` and `phis install` write is recorded in
`config/phis-proxy.json`: the file and its checksum, the enabled link, the Apache modules that were off
before (`slotmem_shm`, which `proxy_balancer` pulls in, included), the challenge directory and the
certificate. Removal disables the site, removes the file only while it is what PhiS wrote (an edited one is
kept and named), switches off those modules -- switched back on and named if the web server's check fails
without them, because another site uses them -- checks and reloads, removes `/var/www/phis-acme`, and
deletes the certificate with `certbot delete` unless `--keep-certificate`.

What it finds and did not make is listed and left: site files that proxy to the stage's port or name its
domain (certbot's `-le-ssl` copy, a file written by hand), and certificates for the domain other than the
recorded one. A stage set up before the record existed has none, and its proxy files are then only listed.
When no stage is left it says so and names `apt purge phis`, `deluser phis` and `delgroup phis`. Without
`--force` it only lists all of this.

The configured media and Site roots, which `phis install` creates, are listed as left in place and never
removed, with whether each is empty: by default every stage of a host names the same three, and they hold
the Sites and their uploads rather than anything of the stage's. With no stage left, the list ends with the
`rm -r` that takes them away. One inside the stage directory goes with it and is not listed.

## proxy

The web server in front of the server itself: Apache, nginx or Caddy on Linux, Caddy on Windows. A Site's
own proxy file is `phis site config nginx|apache|caddy`.

### `phis proxy config apache|nginx|caddy --domain <host> [--tls] [--write]`

The file for `sites-available/phis.conf`: the instance pool from the stage's `.env` (`PORT`, else 5301),
`ServerName`/`server_name` the domain, `X-Forwarded-Proto` the scheme it is really served on, and on port 80
`/.well-known/acme-challenge/` answered from `/var/www/phis-acme` ahead of the proxy. `--tls` adds the 443
host with the Let's Encrypt paths and turns port 80 into a redirect. Without `--write` it prints the file.
With `--write` (Apache or nginx installed, run as root) it writes it, runs `a2enmod` for the modules it
needs (`proxy proxy_http proxy_balancer lbmethod_byrequests headers`, and `ssl` with `--tls`) and
`a2ensite phis` or links it into nginx's `sites-enabled`, checks the configuration (`apache2ctl configtest`,
`nginx -t`) and reloads; a configuration the check refuses is not reloaded. The file is written whole each
time: change the flags, not the file.

For `caddy` the file is a Caddyfile site block, `Caddyfile.d/phis.caddyfile` beside the main
`Caddyfile` (`/etc/caddy` on Debian, `%ProgramData%\phis\caddy` on Windows), which `--write` takes in
with one `import` line added to the main file once. Its address is `http://<domain>`, or with `--tls` the
domain alone: Caddy then obtains and renews the certificate itself and redirects port 80, so there is no
certbot and no challenge directory. It balances over the instances in turn, keeps idle connections below
Node's keep-alive timeout (`keepalive 4s`), passes the original `Host` and sets `X-Forwarded-Proto`.
`--write` checks with `caddy validate`, then on Linux reloads the `caddy` unit. On Windows, where Caddy
has no service of its own, PhiS runs it as the service `phis.caddy` (WinSW, virtual account
`NT SERVICE\phis.caddy`, data and certificates under `%ProgramData%\phis\caddy\data`, closed to all but
SYSTEM, the Administrators and that account), opens TCP 80 and 443 in the firewall for caddy.exe, and
starts it, or has a running one read the files again with `caddy reload`. caddy.exe is the operator's
(`winget install CaddyServer.Caddy`, or `PHIS_CADDY_EXE`).

### `phis proxy tls --domain <host> [--email <email>] [--proxy apache|nginx|caddy]`

Writes the plain file, obtains a certificate with `certbot certonly --webroot` (no web server plugin),
then writes the HTTPS file and reloads. certbot renews on its own timer with a deploy hook that reloads the
web server. With Caddy there is no certbot: it writes the file with the domain as its address (`--email`
as the site's `tls` directive, kept in the record for later writes) and Caddy obtains the certificate. Never
run by `phis install`: it needs DNS to point here and is the operator's decision.

Both record what they wrote in the stage's `config/phis-proxy.json`, which `phis stage remove` reads to take
exactly that away again.
The operator's Sites panel reads the same record: a Site's deployment snippets put the web server it names
first and the other collapsed, and with `tls: true` that server's snippet serves the Site on 443 and
redirects port 80, answering certbot's challenge from the same webroot. Without a record the panel takes
the one of `/etc/apache2`, `/etc/nginx` and `/etc/caddy` that exists, none when several do. A Caddy
proxy is removed by taking its file out and reloading; the import line, Caddy's own certificates and, on
Windows, the `phis.caddy` service stay.

## schema

### `phis schema check`

Connects with `database.uri` and compares the tables `scripts/sql/001_create_phis.pgsql` declares
with the tables in schema `phis`. Prints the missing ones and exits `1` if any are missing. Also
lists extensions the script creates (`pg_trgm`) that are not installed. Read-only.

### `phis schema apply`

Runs `001_create_phis.pgsql` with `database.uri`. The script is idempotent (`CREATE ... IF NOT
EXISTS`), so it is safe to repeat and is the step to run after every server upgrade. It runs as the
serving role on purpose: Core tables belong to that role. The role needs the right to create the
schema `phis` and the `pg_trgm` extension, or a superuser creates the extension beforehand.

When `database.migrationUri` is set, it also grants the migration role what Add-on migrations need
(`USAGE` on `phis`, `REFERENCES` on the Core tables Add-ons may reference, read/write on the Add-on
catalogue tables, and a few narrower grants). Prints the created tables and the grantee.

### `phis schema drop [--force]`

Destructive. Without `--force` it prints what would be dropped and changes nothing. With `--force`
it drops every Add-on schema recorded in `phis.server_addons` (with `database.migrationUri`, which
owns them) and then `DROP SCHEMA phis CASCADE` (with `database.uri`). All Core data is lost.
The dry run needs only `database.uri`; `--force` also needs `database.migrationUri`. Run `phis schema
apply` to rebuild an empty schema.

## site

All `site` commands need the database. Site keys and host names are lowercased. A Site key must match
`[a-z0-9][a-z0-9._-]{0,63}` (after lowercasing), the rule for a segment of a secret reference, which
the key becomes part of; `site add` refuses any other key.

### `phis site list [--key <site key>]`

Lists Sites (`key`, `enabled`, `hostname`, `name`), optionally one. JSON includes every column the
CLI reads and the resolved `sourceLocale`.

### `phis site add`

```text
phis site add --key <site key> --name <site name> --hostname <hostname> --public-base-url <url>
              --source-locale <locale> --default-locale <locale> [--available-locales <csv>]
              --support-email <email> [--time-zone <iana zone>]
```

Creates a Site.

| Flag | Required | Notes |
| --- | --- | --- |
| `--key`, `-k` | yes | Unique Site key. |
| `--name`, `-n` | yes | Display name; also the mail sender name. |
| `--hostname`, `-h` | yes | The host the Site answers on. |
| `--public-base-url`, `-u` | yes | Absolute URL, e.g. `https://www.example.com`. |
| `--source-locale` | yes | The locale content is authored in. Immutable once written. |
| `--default-locale` | yes | Always added to the available locales. |
| `--available-locales` | no | Comma-separated additional locales. |
| `--support-email`, `-e` | yes | `--email` is accepted as an alias. |
| `--time-zone` | no | The IANA zone the Site's dates and times are shown in, e.g. `Europe/Berlin`; `UTC` when absent. Stored in its canonical spelling. |

Every locale must be listed in `translation.supportedLocales` (default: `["en"]`).

The time zone is one for the server render and the browser: both format the same instant with it, so
the text a page is hydrated against is the text the reader sees. The host's own zone plays no part.

Side effects: writes `sites.overrides.<key>.sourceLocale` to `phis-runtime.json` first, then inserts
the `phis.sites` row (mail sender `no-reply@<hostname>`, contact recipient = support email, a random
form guard secret) and an empty `phis.site_auth_config` row in one transaction. If the insert fails,
the runtime file is restored. Refuses when an override with a `sourceLocale` already exists for the
key. Then creates the configured directories that are missing, as `phis install` does; one that cannot
be made or is wrong is a warning (JSON `directoryProblems`), and the Site stays created.

### `phis site set --key <site key> [--name] [--hostname] [--public-base-url] [--support-email] [--time-zone] [--default-locale] [--users-access-log-days] [--billing-quota-bytes] [--billing-quota-objects] [--billing-retention-years]`

Updates the given fields; at least one is required. `--default-locale <l>` makes `l` the default locale
and adds it to the available ones (it must be in `translation.supportedLocales`); the source language
stays the installation's (`sites.overrides`). A change reaches every running instance of Core within two
seconds, without a restart: the database moves the Site's change marker, and each instance drops its cached
rows of a Site whose marker moved (`src/db/site-cache-signal.ts`) -- a new public base URL reaches mails,
payment links and the passkey relying party at once. `--billing-quota-bytes <n|none>` and
`--billing-quota-objects <n|none>` set the ceiling of Core's private billing store on the Site (PAYMENTS.md,
section 16; none by default, `none` lifts it). `--billing-retention-years <1-30>` sets the Site's retention
period of billing documents (default 10; 8 for a German Site): a document is kept until 1 January after its issue
year plus this period, both in the Site's time zone (`--time-zone`), fixed when it is issued, so a change applies to documents issued afterwards. The Site-wide `--entitlement-grace-days` is gone with
phis-contracts 0.9: every subscription carries its own grace. Also rewrites the mail sender
(`no-reply@<hostname>`), the sender name and the contact recipient from the resulting values.

### `phis site enable|disable --key <site key>`

Sets the Site's active flag.

### `phis site del --key <site key> [--force]`

Destructive. Deletes the `phis.sites` row (and whatever cascades from it in the database) and removes
`sites.overrides.<key>` from `phis-runtime.json`. It does not touch the Site's source directory,
release artifacts, secrets stored under `site:<key>:...`, or web server and service configuration.

The cascade takes the only rows that name the Site's stored objects. Without `--force` the command
deletes a Site only where nothing would stay behind; otherwise it lists what would, counted per kind
(media files, image variants, font subsets, objects still waiting for removal, unfinished uploads, CDN
files, unfinished CDN uploads, objects in an Add-on's `storage:v1` store), deletes nothing and exits 1.
With `--force` it disables the Site, so that nothing is uploaded meanwhile, removes those objects from their storages and then the Site. Where an object cannot be removed, the Site is kept, stays disabled and
the command names what is left; it can be run again (`site enable` puts the Site back). A linked CDN file has no bytes in the bucket and
is not counted. Files of the billing store are kept on purpose: they are listed, hold nothing up and are
never removed. There is no further confirmation. `--json`: `{ ok, action: "site.del", key, hostname,
objects, kept }`, and `{ ok: false, action: "site.del", key, objects, kept }` where nothing was deleted for
want of `--force`; `kept` is `{ billingDocuments }`.

Some rows are kept by the database and hold the Site (payments, payment and tax profiles, tax records).
Before anything is touched the command tries the deletion in a transaction it rolls back; where that is
refused, with or without `--force`, it lists those rows, deletes nothing and exits 1. `--json` then also
carries `blockedBy`, a list of `{ table, rows }` (`rows` is null where only the refusing table is known).

Removing a Site in the operator console is refused under the same condition and names this command; it
removes no stored object itself.

### `phis site locale add --key <site key> --locale <locale>`

Adds a locale to the Site's available locales. The locale must be in
`translation.supportedLocales`.

### `phis site locale del --key <site key> --locale <locale>`

Takes a locale out of the Site's available locales. Nothing is deleted: its translations and the content
written in it stay in the stores, and `site locale add` brings the locale back with them. The default
locale cannot be taken out; make another one the default first (`site set --default-locale`). The
Admin's locale page writes the same list through the same function. `--json`:
`{ ok, action: "site.locale.del", key, locale, availableLocales }`.

### Site export and import

```bash
phis site export --site <site key> --out <file.json> [--parts <part,...>] --api-base-url <Core URL>
phis site import --site <site key> --file <file.json> [--parts <part,...>] [--dry-run] [--publish] [--force]
                 [--ignore-module-fingerprint] --api-base-url <Core URL>
```

A Site's published Builder state as one file, and the way back onto the same Site or another one --
on this installation or another. Both are carried out by Core (the Builder's save and publish run in
the server process), so both need `--api-base-url` and `api.internalToken`; the CLI reads and writes the
file and states the Site's Module packages from `config/phis-modules.json`.

**Parts.** `settings`, `theme`, `modules`, `structure`, `pages`, `navigation`, `translations`. Without
`--parts` an export holds every part but `settings`; an import applies every part the file holds.
`--parts` narrows either; an import naming a part the file lacks is refused.

| Part | What it holds |
|---|---|
| `settings` | Name, support address, time zone, default and available locales. Never the hostname, the public URL, the sender address derived from them or a secret. Only with `--parts settings`. Written at once, in one transaction; locales are only added. |
| `theme` | Every stored Theme (`site_theme_scopes`), published revision: label and Theme; and `live`, the key of the stored Theme the Site shows (`null` when it shows none of them). |
| `modules` | Per Area, the published Module selection (`{ modules }` of the Modules revision). |
| `structure` | Per Area, the published structure revision (the shell tree) and the content bound to its Widgets. |
| `pages` | Every published, not deleted Page the Site stored: its own Pages by path, Module Page overrides by Module and preset; tree, bound content, title and description in the source language. |
| `navigation` | Every Navigation's published overlay (custom items, overrides, hidden items). |
| `translations` | The Site's own translation store (`tr_site_msg`/`tr_site_lang`): every message with its answers per locale. Never the global store. |

**The file.** Deterministic JSON: keys sorted at every depth, sets sorted by identity, no time stamp, so
two exports of one state are the same bytes and a diff of two files is a diff of two states. It names no
Site id and no path on disk. Its outline:

```json
{
  "format": "phis-site-transfer",
  "version": 1,
  "origin": "sha256:…",
  "sourceLocale": "en",
  "modulePackages": { "fingerprint": "sha256:…", "packages": [{ "name": "@phis/shop", "spec": "^0.15.0" }] },
  "references": {
    "assets": { "<asset id>": { "space": "site", "folder": "Brand", "name": "logo.svg", "checksum": "sha256:…" } },
    "pages": { "<page scope id>": { "area": "public", "path": "/contact" } }
  },
  "parts": {
    "theme": { "version": 1, "themes": { "default": { "label": "default", "theme": {} } }, "live": "default" },
    "modules": { "version": 1, "areas": { "public": { "config": { "modules": {} } } } },
    "structure": { "version": 1, "areas": { "app": { "tree": {}, "content": {} } } },
    "pages": { "version": 1, "pages": [{ "area": "public", "path": "/about", "ownerModuleId": null, "presetKey": null,
      "meta": { "title": "About", "description": null }, "tree": {}, "content": {} }] },
    "navigation": { "version": 1, "menus": { "public:header": { "overlay": {} } } },
    "translations": { "version": 1, "entries": [{ "ctx": "", "msg": "Hello", "translations": { "de": "Hallo" } }] },
    "settings": { "version": 1, "name": "…", "supportEmail": "…", "timeZone": "UTC", "defaultLocale": "en", "availableLocales": ["en"] }
  }
}
```

Every part carries its own `version`; a reader refuses a version it does not know. `content` maps a bound
Widget's instance id to `{ storage, value, published }`: the published text (or Asset id), else the
current one with `published: false`. Asset and Page ids stay in the trees as the source had them and are
listed once in `references`; `origin` is an opaque mark of the source Site, not its id. Page paths are read
as the Builder stores them (one leading slash, none trailing); two entries for one Page are refused. An
export reads every part from one snapshot of the database (read-only `REPEATABLE READ`), so a publish
meanwhile cannot leave a Navigation pointing at a Page the file does not hold.

**Import.** Three steps, the same with and without `--dry-run`: Core reads the target, plans, and --
unless it is a dry run -- applies.

- **References are mapped by what identifies them anywhere.** An Asset by Space (`site`, `group:<key>`,
  `addon:<id>`), folder path and file name, the checksum deciding between two of one name; a Site Page by
  Area and path, or by being one the file brings. Module Pages are named by a derived id that is the same
  everywhere. Copy the Media first (`phis media import`); the Media files themselves are not in the file.
- **Node ids.** Into the Site the file came from (`origin`), every id keeps its value, so a restore
  leaves content bound where it was. Anywhere else, the tree's own node ids are minted anew under the
  target's Working Draft and every mention of them moves along (DB.md, CMS node identity); where a scope
  has no Draft to mint under, an empty one is saved first.
- **Checked before anything is written.** Every tree the import would write passes the Builder's
  validation already in the plan -- references mapped, node ids minted under a stand-in Draft, content
  inlined -- so a dry run names a tree the Builder would refuse (`invalid`), and nothing is written while
  one would be.
- **Written as the Builder writes.** Every tree is stored by the Builder's save, as a Working Draft; the
  published revision stays live. In order: settings (one transaction), the Site Pages the file brings and
  the target lacks (empty Drafts, so every reference to them has a scope id), the Pages' trees, Themes,
  Module selections, Area structures, Navigations, translations (one transaction, only added or updated,
  never deleted). Only once every Draft is written does `--publish` publish them through the Builder's
  publish -- Themes, Module selections, Pages, Areas, Navigations, then the bound content that was
  published on the source -- so a failure among the Drafts leaves the live Site as it was. Of the Themes,
  only the file's `live` one becomes the Site's; the others are published as stored Themes. An import
  deletes nothing the file does not hold.
- **A failure stops the import** and answers `{ error, failedScope, applied }`: the scope it stopped at
  and what stayed written (as Drafts, or published where publishing had begun). A placeholder Draft whose
  tree was not written is discarded again, and a Page scope the import created with it removed unless
  something written meanwhile points at it. A conflict with another write -- a Working Draft opened on a
  scope after the plan, a Page created meanwhile -- answers 409; any other failure 500, logged with its
  stack. Exit 1 either way.
- **Refused, with nothing written** (the plan's `blockers`):
  - a Module the trees run whose package the target is not built with (`missingModules`, named);
  - a reference with no counterpart, or two (`unresolved`, with where it was);
  - a tree the Builder's validation refuses (`invalid`, with its words);
  - texts in another source language than the target's;
  - settings the target cannot take: no time zone, an empty name or support address, a locale outside
    the installation's `translation.supportedLocales` (as the Site's locale settings refuse it);
  - translations in a locale the target does not offer once the import is written;
  - a different Module package set than the source's (`modulePackages.matches: false`), unless
    `--ignore-module-fingerprint`: Core cannot parse a Widget's config -- the Site's packages do -- so
    trees from other packages are written unchecked;
  - an open Working Draft the import would write over (`openDrafts`), unless `--force`. A Working Draft
    that appears on a scope after the plan stops the import (409) unless `--force`.

The two overrides are separate flags on purpose: `--force` is about people -- it writes over somebody's
unfinished edit -- and `--ignore-module-fingerprint` about packages -- it writes trees no Module of the
target has checked. One never comes with the other.

`--dry-run --json` prints the plan; an import prints the same with what it wrote. Exit 1 when refused.

```json
{
  "site": "acme", "parts": ["modules", "pages"], "dryRun": true, "publish": false, "force": false,
  "ignoreModuleFingerprint": false,
  "modulePackages": { "file": "sha256:…", "target": "sha256:…", "matches": true },
  "missingModules": [],
  "unresolved": [{ "kind": "asset", "sourceId": 12, "identity": { "space": "site", "folder": "Brand", "name": "logo.svg", "checksum": null }, "reason": "missing" }],
  "invalid": [],
  "openDrafts": [],
  "scopes": [{ "part": "pages", "scope": "page:public/about", "action": "create" }],
  "translations": null,
  "blockers": ["1 reference(s) have no counterpart on the target; see unresolved."],
  "ready": false
}
```

Applied, the answer adds `applied` (`[{ part, scope, revisionId, published }]`) and
`translationsWritten`. `scope` is `theme:<key>`, `modules:<area>`, `area:<area>`, `page:<area><path>`,
`page:<area>@<module>#<preset>`, `navigation:<key>`, `settings`, `translations`, or `live-theme` (with
`--publish`, the switch of the Site's Theme to the file's `live` one); `action` is
`create`, `update` or `unchanged`, and an unchanged scope is not written. `unresolved[].reason` is
`missing`, `ambiguous` (with `candidates`), `personal` (a file of someone's own Space) or `unknown`.
`phis site export --json` prints `{ ok, action: "site.export", site, file, bytes, parts, modulePackages,
references: { assets, pages } }`. These shapes are stable; a later Site route answers the same.

Not a database backup: revision history, Drafts, Media files, people, groups, grants and Add-on data
are not in the file.

### `phis site credential issue|rotate|revoke|list|generate|add`

```text
phis site credential issue    --site <site key> --out <file> [--label <text>]
phis site credential rotate   --site <site key> --out <file> [--label <text>] [--revoke-previous]
phis site credential revoke   --site <site key> --id <key id>
phis site credential list     --site <site key>
phis site credential generate --out <file>
phis site credential add      --site <site key> --sha256 <hex> [--label <text>]
```

A Site's transport keys (`phis.site_credentials`, [DB.md](../DB.md#phissite_credentials)): what the Site
runtime calls Core with. A key opens the routes of class `site` -- `/api/v1/auth/*`, `/api/v1/site/*`,
`/api/v1/forms/*`, Module media and products, `/api/site/*`, Add-on routes with `auth: "internal"` -- for its
own Site only: the Site `x-phis-site-key` names must be the key's. It opens none of the operator's routes,
and the operator's `api.internalToken` opens none of a Site's ([API.md](./API.md)). The Site relays browser
requests under `/api/addons` with its key, so an `internal` Add-on route is reachable by any visitor and
authorizes the caller itself.

- `issue` makes a key and writes it into `--out`, a file that must not exist yet, mode `0600`, the key alone
  without a newline. Never standard output; `--json` prints `{ ok, action, site, credential, file, revoked }`
  with `credential` as `list` shows it, never the key. Core keeps only its SHA-256. The Site's unit loads
  the file: `LoadCredential=phis-site-credential:<file>`; restart the Site. Run as root, the file goes to
  the owner of the directory it is written into (the Site's `config/`, so its account's, as after `init`);
  `phis update` and `phis site check` read `config/phis-site-credential` in the Site's source root, so put
  it there for the Site's account.
- `rotate` issues the next key the same way. The previous keys stay active, so the Site keeps working until
  it restarts on the new one; then `revoke --id` them -- or pass `--revoke-previous` to revoke every other
  active key of the Site at once, for a Site that already runs on the new file.
- `revoke` marks a key Revoked (`flags` bit 1). Core refuses it within 30 seconds (a confirmed key is held
  that long per instance). A revoked key is never active again; issue another.
- `list` prints every key of the Site: `id`, `label`, `flags`, `state` (`active` or `revoked`),
  `createdAt`, `lastUsedAt` (to within an hour). `--json`: `{ ok, action, site, credentials: [...] }`.
- `generate` runs on the Site's host and makes a key there, for a Site whose host is not the Core host: it
  writes the key into `--out` exactly as `issue` does (a new file, `0600`, the key alone without a newline,
  `phisk_` and 32 random bytes in base64url) and prints only its SHA-256, 64 hexadecimal digits. It needs
  neither the database nor the Site row. `--json`: `{ ok, action: "site.credential.generate", file, sha256 }`.
  Run it as root for a file only systemd reads (`/etc/phis/sites/<key>/core.credential`, say), or as the
  Site's account for the file `phis update` reads (`<source path>/config/phis-site-credential`).
- `add` registers a key made elsewhere by its SHA-256 alone: the key never leaves the Site's host and
  never passes through Core, which stores only the digest anyway. `--sha256` takes exactly 64 hexadecimal
  digits (either case); a digest registered already, for any Site, is refused. The key is active at once,
  like an issued one, and rotation works the same way: `add` the next, restart the Site on it, `revoke`
  the previous. `--json`: `{ ok, action: "site.credential.add", site, credential }`, `credential` as `list`
  shows it.

  Without `phis` on the Site's host, `openssl` makes an equally good key. The digest must be of the key
  without a newline -- the Site trims the file, Core hashes what the Site sends:

  ```bash
  (umask 077; openssl rand -hex 32 | tr -d '\n' > /etc/phis/sites/acme/core.credential)
  sha256sum /etc/phis/sites/acme/core.credential | cut -d' ' -f1   # for --sha256 on the Core host
  ```

  `generate` is the one to prefer where `phis` is installed: the same format as an issued key (the
  prefix makes a leaked key recognisable as one), no newline to forget, and a file that cannot overwrite
  another.

### `phis site customer-numbers assign --key|-k <site key> [--dry-run]`

Gives every member of the Site who has no customer number one from the Site's open customer number series
(`phis billing series add --key customer`), in the order they joined (the membership's creation), all in one
transaction. A member joining later is numbered by joining; this is for the members who joined before the
Site had a series, run once by the operator and never by itself. `--dry-run` gives the numbers in that
transaction and rolls it back, so it prints exactly what a run would give now and keeps nothing. Without an
open series it gives nothing and fails, naming how many members are without a number. `--json` prints
`series`, `assigned` (`userId`, `number`, `joinedAt` each), `pending` and `dryRun`.

```bash
phis site customer-numbers assign --key demo --dry-run
phis site customer-numbers assign --key demo
```

### `phis site identity show|rotate --site <site key>`

The Site's own Ed25519 key pair, which `site-identity:v1` reads and signs with
([SERVER_ADDONS.md](../SERVER_ADDONS.md#site-identityv1)). Both print the Site's UUID, the current key id
(`kid`, the first 16 hex digits of SHA-256 over the raw public key), the public key (base64url of its 32
bytes) and, within 30 days of a rotation, the previous key; `--json` prints them as `identity`.

- `show` makes the identity if the Site has none yet, as an Add-on's first `read()` would, so the public key
  can be handed to a vendor before any Add-on asked. Needs `secrets.encryptionKey` only then.
- `rotate` replaces the key: a new key with a new `kid`, the old private key destroyed, its public key kept
  as `previous` for 30 days (a key retired before that is dropped). The UUID never changes. Run it on a
  staging Site restored from a production backup, which otherwise is the same Site to every licence server.
  Needs `secrets.encryptionKey`.

There is no route for either; the private key never leaves the database, where it is sealed under
`secrets.encryptionKey` like every stored secret.

### `phis site admin`

```text
phis site admin --site <site key> --email <email> [--password <pw>] [--first-name <n>] [--last-name <n>]
phis site admin --site <site key> --list
phis site admin --site <site key> --email <email> --revoke
```

- Grant (default): gives the account the Admin role on the Site, creating the account and its
  membership if the email is new. A password is written only for an account this call creates;
  without `--password` it gets a random password nobody knows, and the command says how to set one.
  An existing account's password is never changed. The operator's CLI is not bound by the Site's minimum
  password length. Can be run for several administrators. An Admin holds
  no other Core role: an account that holds one is refused (`admin_exclusive`, exit 1, nothing written).
- `--list`: lists accounts holding the Admin role (email, user id, role flags, name, whether a
  password is set).
- `--revoke`: removes the Admin role; the account and its other roles stay.

### `phis site user --site <site key> --email <email> --password <pw> [--overwrite]`

Sets the password of an existing account that is a member of the Site. Refuses when the account
already has a password unless `--overwrite` is given. The credential belongs to the account, not to
the Site, so it opens every Site the account is a member of; the command prints how many. The operator's CLI
is not bound by the Site's minimum password length.

### `phis site member add --site <site key> --email <email> [--first-name <n> --last-name <n>] --api-base-url <url>`

Makes a person a plain member of the Site, as the Admin's Users page does (`src/lib/site-members.ts`,
with the operator as the one who acts). A new address gets an account nobody can sign in to yet -- an
unknown random password and the must-change flag -- and Core mails the password setup link; once signed
in the person can add a passkey. An address with an account on another Site only becomes a member here:
its password, flags and profile are the person's on every Site and stay as they are. A member already is
refused (`account_exists`). Carried out by Core, which sends the mail, so it needs `--api-base-url`.
`--json`: `{ userId, email, coreRoleFlags, roleTags, changePassword, linkedExistingAccount, setupMailSent }`.

### `phis site role set --site <site key> --user <email|user id> --roles <role,...|none> --api-base-url <url>`

Sets the member's own Core roles to exactly the ones named (`admin`, `maintainer`, `builder`, `publisher`,
`author`, `supporter`, `accountant`, `staff`; `none` takes them all). The rules are the Users page's: Admin
together with another role is refused (`admin_exclusive`), roles a person holds through a Team are the
Team's and stay. Once someone is `staff`, `phis grant set` can give them levels on Add-on ladders.
`--json`: `{ userId, email, coreRoleFlags, roleTags, previousCoreRoleFlags, previousRoleTags }`.

### `phis user delete --user <user id> [--site <site key>]`

Deletes a person's account on every Site it belongs to, or with `--site` removes the person from that one
Site -- the account's deletion where it is their only Site. The same procedure as deleting a user on a Site's
Users page, for an account several Sites share, which no Site's admin governs whole. On each Site concerned:
the person's private Media Space goes with its files (noted for removal; the serving instance removes them
from storage as it next deletes something there), their support tickets lose requester and e-mail address and
are closed where open, their billing documents are detached and kept, their addresses are deleted unless a
billing document within its retention or an Add-on's share names them (then kept as `Removed` until the Core
job `addresses.prune` finds nothing naming them), and `user.removed` is owed to the Add-ons that listen, which
`addon-events.deliver` delivers. Refused with nothing changed (`account_has_running_subscriptions`,
`account_has_open_invoices`) while a subscription of the person still runs or an invoice is still open. An empty `--site`
value is refused, so that an unset variable does not turn the removal from one Site into the account's deletion.

### `phis user reset-second-factor --user <user id> [--site <site key>]`

Removes a person's authenticator apps, passkeys and recovery codes and ends their sessions, on every Site or
with `--site` on that one. For somebody who lost the device and the codes: they sign in again with password or
provider and enrol anew where the Site requires a second factor. A Site Admin does the same for one of their
users on the Users page (Reset second factor). An empty `--site` value is refused.

### `phis site check --key <site key> [--url <base url>] [--path <site source path>]`

Asks a running Site which of its Modules are deactivated because a server capability is missing:
`GET <base url>/api/site/module-diagnostics` with the Site's own key in `x-phis-token`, read from
`<path>/config/phis-site-credential` (the file its unit loads; `--path` defaults to the Site's configured
source directory). The Site answers its own key only, never the operator's token. The base URL
defaults to `http://<host>:<port>` of the Site's first configured instance (see
[`site config`](#phis-site-config)). Exits `1` when a Module is deactivated. Requires the key file and a
reachable Site. Run it after server or Site updates.

Also reads the installed packages in the Site's configured source directory and the Module media mapping
from the Core in `config/site-runtime.json`. Warns once per declared file or folder without an Asset or
Folder, including a hand binding whose target was deleted. Each warning names the package and key and
gives `phis module media sync --site <site key>` as the remedy. This check is read-only and does not repair
media. Media inspection or Core connection failures are warnings; they do not change the capability
diagnostic's exit status. No media request is made when no installed package declares media.

### `phis site config`

Instance locations are derived from `phis-config.json` unless overridden in
`sites.overrides.<key>` of `phis-runtime.json`:

| Value | Default |
| --- | --- |
| Source path | `<sites.sourcePathRoot>/<key>`, `sites.sourcePathRoot` defaults to `/srv/phis/sites` |
| Instance path | `<sites.instancePathRoot>/<key>`, default root `/srv/phis/instances` |
| Port | `<sites.basePort> + <site id>`, `sites.basePort` defaults to `52000` |
| Host | `localhost` |
| Static pool | `<source path>/static-pool`, or `<sites.staticPoolPathRoot>/<key>` where that is set |
| Releases the static pool keeps | `sites.staticPoolReleases`, `3` (an integer from 1 to 50; anything else is an error) |

The source path is also the default `--path` of `init`, `reconcile`, `update` and `module`.

#### `phis site config set source --key <site key> [--source-host <host> --source-port <port> --source-path <path>]`

Writes `sites.overrides.<key>.source` in `phis-runtime.json`. All three flags together set it; none
removes it. Used by `site config nginx --source` to proxy to a development server.

#### `phis site config set user --key <site key> [--user <account>] [--group <group>]`

Writes `sites.overrides.<key>.user` and `.group` in `phis-runtime.json`: the Linux account the Site's
unit runs as, and its group. What is given is set and what is left out removed; neither flag removes both,
and the unit runs as `phis` with that account's own group again, as every Site did before 0.15. A name is
read strictly, here and wherever the unit is made: a lower-case letter or `_`, then lower-case letters,
digits, `_` or `-`, at most 32; anything else, and `root`, is an error (`config validate` reports it too).
Refused while the Site's `source` or `instances` override lies in `phis-runtime.json`, which the Site's
own account cannot read (see [Running a Site as its own user](#running-a-site-as-its-own-user));
`set source` and `add` refuse the same for a Site that has a `user`. `--json`: `{ ok, action:
"site.config.set.user", key, user, group, account: { user, group } }`. Render the unit again afterwards.

#### `phis site config add --key <site key> --instance-host <host> [--instance-port <port>] --instance-path <path>`

Appends an instance to `sites.overrides.<key>.instances`. Once any instance is listed, the derived
default instance is no longer used.

#### `phis site config del --key <site key> --instance-host <host>`

Removes every listed instance on that host.

#### `phis site config nginx|apache|caddy|systemd|docker-compose|runtime --key <site key>`

```text
phis site config nginx   --key <site key> [--source] [--tls] [--instances <n>]
phis site config apache  --key <site key> [--tls] [--instances <n>]
phis site config caddy   --key <site key> [--tls] [--instances <n>]
phis site config systemd --key <site key> [--instance <n> | --instances <n>]
```

Prints a configuration snippet to stdout. Nothing is written or installed. `--tls` for Caddy makes the
Site's host name the address, and Caddy obtains the certificate itself. `--tls` (nginx and Apache)
serves the Site on 443 with the certificate under `/etc/letsencrypt/live/<site host>/` and keeps port 80
for certbot's challenge and the redirect, the way `phis proxy tls` serves the server; the operator's
Sites panel shows that form when the stage's proxy record says `tls: true`. With `--json` the
snippet is in `config` next to the Site record; `runtime --json` prints the structured summary.

- `nginx`: one file for nginx's `http` context (on Debian, `/etc/nginx/sites-available/<key>.conf`
  linked from `sites-enabled/`, which `nginx.conf` includes inside `http {}`). It holds, in order:
  - `map $http_upgrade $phis_site_<key>_connection`: `upgrade` when the request asks for a protocol
    upgrade, else empty;
  - `upstream phis_site_<key>` with a `server` line for **every** instance (`127.0.0.1:<port>` for a
    local host, `<host>:<port>` otherwise; with `--instances` the numbered instances), each with
    `max_fails=1 fail_timeout=10s`, and `keepalive 64` and `keepalive_timeout 4s`;
  - a `server` block for `server_name <hostname>` on port 80 with `client_max_body_size 2g`;
    `gzip` for pages, RSC payloads, JSON, scripts and styles (`gzip_proxied any`, 1 kB and up) and the
    include of `/etc/nginx/snippets/phis-brotli[.]conf`, the Brotli settings the file's header lists,
    which nginx skips while the file does not exist; `location ^~ /_next/static/` aliased to
    `<static pool>/_next/static/` (see [`site static`](#phis-site-static-synclist)) when an instance is on
    this host, with `gzip_static on` and `Cache-Control: public, max-age=31536000, immutable`;
    `location = /api/site/ready` proxied like the rest but `allow 127.0.0.1; allow ::1; deny all;` (see
    below); and `location /` proxied to the upstream with `proxy_http_version 1.1`, `Host $http_host`,
    `Upgrade $http_upgrade`, `Connection $phis_site_<key>_connection`, the forwarding headers
    (`X-Forwarded-Host $http_host`) and an empty `Accept-Encoding`, so the Site answers uncompressed
    and nginx compresses.

  `keepalive_timeout` stays below Node's keep-alive timeout of 5 s: otherwise nginx reuses a
  connection Node has closed and a `POST` fails with `502`. `Host $http_host` keeps a non-default
  port, which the Site's form relay compares with the `Referer`. Names carry the Site key (characters
  other than letters, digits and `_` become `_`), so the files of several Sites can be included
  together. With `--source`, the upstream is the source override instead and a `/_next/webpack-hmr`
  location for a development server is added, and `/_next/static/` is proxied like the rest. No TLS.
- `apache`: a `VirtualHost *:80` with `ProxyPass / http://127.0.0.1:<port>/ ttl=4` for the primary
  instance (the first local one, else the first); with `--instances` a `balancer://phis_site_<key>` over
  the numbered instances instead, each `BalancerMember ... ttl=4 hcmethod=GET hcuri=/api/site/ready
  hcinterval=5 hcpasses=1 hcfails=1`, so `mod_proxy_hcheck` takes a drained or starting instance out
  within 5 s and back once it answers 200; `/_next/static/` served from the static pool's
  `_next/static` with a rewrite to the `.br` or `.gz` copy the browser accepts; `BROTLI_COMPRESS;DEFLATE`
  (or `DEFLATE` without `mod_brotli`) for the proxied answers, whose request loses `Accept-Encoding`.
  Needs `proxy proxy_http headers rewrite deflate` (and `brotli`); with `--instances` also
  `proxy_balancer lbmethod_byrequests proxy_hcheck`. `ttl=4` closes idle backend connections below Node's
  keep-alive timeout of 5 s, as nginx's `keepalive_timeout 4s`. `<Location "/api/site/ready">` has
  `Require local`.
- `caddy`: a Caddyfile site block for `http://<hostname>` (`--tls`: the bare host name, served by
  Caddy over HTTPS), for a file of its own in `Caddyfile.d` beside the one `phis proxy` writes, with
  `request_body { max_size 2GB }`; `handle_path /_next/static/*` with `file_server { precompressed br gzip }`
  and `Cache-Control: public, max-age=31536000, immutable` from the static pool's `_next/static` when an
  instance is on this host; and `encode zstd gzip` with `reverse_proxy` to every instance
  (`lb_policy round_robin`, `lb_try_duration 5s`, `header_up -Accept-Encoding`,
  `transport http { compression off; keepalive 4s }`), with several instances also probed on
  `/api/site/ready` (`health_uri`, every 5 s, `2xx` healthy). `lb_try_duration` sends a request whose
  instance refuses the connection (stopping, restarting) to another one for up to 5 s; Caddy retries only
  what never reached an instance, so a `POST` is not sent twice. A matcher `@phis_local_only`
  (`path /api/site/ready`, `not remote_ip 127.0.0.1 ::1`) answers `403` before the proxy.

**The readiness route is answered to this host only**, in all three: it names the instance and the release it
runs and says when it is drained, which nobody outside needs. Nothing that decides on it asks through the
web server: Apache's `mod_proxy_hcheck` and Caddy's `health_uri` probe each instance on its own port, a
rollout script asks `127.0.0.1:<port>`, and nginx does not probe. A load balancer in front of several hosts
that has to probe through the web server is let in by adding its address beside the loopback ones.

When an instance of the Site on this host runs a release the static pool holds no manifest of,
`nginx`, `apache` and `caddy` print a warning on stderr (the snippet on stdout is unchanged): from that
configuration its `/_next/static/` answers 404 until `site static sync` adds it. A warning, not a refusal:
nothing is installed, and the pool is commonly filled between writing the file and reloading the server.

The copies the web servers send are written by `phis update` ([INSTALL.md](./INSTALL.md), steps 7 and 8).
- `systemd`: a unit for one instance, running `/usr/bin/node server.js` as `User=<account>` --
  `sites.overrides.<key>.user`, else `phis` -- with `Group=<group>` where `sites.overrides.<key>.group` is
  set ([`site config set user`](#phis-site-config-set-user---key-site-key---user-account---group-group)) in the
  instance path, with `NODE_ENV=production`, `HOSTNAME=127.0.0.1`, `PORT=<port>`, `Restart=always`,
  and a commented `Environment=PHIS_RENDER_CACHE_MB=128` (the per-process memory bound of the render
  cache), and `LoadCredential=phis-site-credential:<source path>/config/phis-site-credential`: the Site's
  key, which the Site reads from `$CREDENTIALS_DIRECTORY/phis-site-credential` and nowhere else
  ([`site credential`](#phis-site-credential-issuerotaterevokelistgenerateadd)). `HOSTNAME` keeps the Site bound to loopback so only the proxy reaches it.
  Both kinds of unit are hardened: `NoNewPrivileges=yes`, `PrivateTmp=yes`, and one
  `InaccessiblePaths=-<path>` each for this stage's root (its `config/`, Add-ons and secrets), the
  configured media root (`media.local.rootDir`) and every Local Storage Profile's `rootDir` -- read from
  the configuration and the database, never written into the code; `-` lets the Site start while a
  media root does not exist yet. The Site reads none of them: it reads `config/site-runtime.json`,
  `release.json` and `.next/BUILD_ID` in the directory it runs in, its key from
  `$CREDENTIALS_DIRECTORY` and the drain file from `$RUNTIME_DIRECTORY`. A Site whose source, instance or
  static pool lies inside one of those directories is refused (move it out). The operator's Sites panel
  shows the same unit. Without
  `--instance` the unit is for the primary instance and has `RuntimeDirectory=phis-site-<key>`, where
  [`site drain`](#phis-site-drainundrain---key-site-key---instance-n) leaves its file; `--instance <n>`
  picks the n-th (from 0) as `site config runtime` lists them, so a Site with several instances gets one
  unit each (without a drain directory). Every unit stops gracefully: on `SIGTERM` Next closes its
  listener, finishes the requests it has and exits with 143 (`SuccessExitStatus=143`,
  `TimeoutStopSec=30`). There is no `ExecStop`; an instance is drained before it stops.

  `--instances <n>` prints one template unit, `phis-site-<key>@.service`, for n instances on this host
  ([Several instances of a Site on one host](#several-instances-of-a-site-on-one-host)): instance i
  runs from `<instance path>@<i>`, listens on the Site's port plus `100 * (i - 1)` (the unit lists
  `PHIS_SITE_PORT_<i>=<port>` and starts `node` with `PORT=${PHIS_SITE_PORT_%i}`; a number not listed
  refuses to start), sets `PHIS_SITE_INSTANCE=%i` and has `RuntimeDirectory=phis-site-<key>@%i` (`@`,
  which no site key holds, so instance 2 of `shop` and a Site keyed `shop-2` never share one). `nginx`,
  `apache` and `caddy` with the same `--instances` pool those instances. 1 to 16 instances; a port that
  something else on this host takes is refused: another Site's configured instance, another Site's
  numbered instance (its `<instance path>@<n>` link exists here), or Core (`PORT` in the `.env` of this
  stage and of every stage under `/srv/phis/stages`).
- `docker-compose`: a service skeleton with a placeholder image.
- `runtime`: the Site row and its resolved source and instance locations.

### `phis site static sync|list`

```text
phis site static sync --key <site key> [--release <release id>]... [--path <site source path>]
phis site static list --key <site key>
```

A Site's **static pool**: Next's build files (`.next/static`) of several releases side by side, which
`site config nginx|apache|caddy` serve `/_next/static/` from. So instances on different releases can stand
behind one web server: a page an instance still on the previous release rendered names that release's
files, a browser that loaded a page before the switch asks for them after it, and both find them.

```text
<static pool>/                      <source path>/static-pool, or <sites.staticPoolPathRoot>/<key>
  _next/static/...                  the files, as /_next/static/... addresses them, .br and .gz copies included
  releases/<release id>.json        one manifest per release: { version, releaseId, buildId, files: [{ path, size, sha256 }] }
```

- `phis update` adds every release it builds, then prunes. Nothing else has to run for a Site that is
  updated with it.
- A file is only ever added, never replaced: names under `.next/static` carry a content hash or sit under
  the build's id, so a name that comes again with other bytes is refused (exit 1). A `.br` or `.gz` copy
  that differs from the pool's is another compression of the same original; the pool's stays. A file that
  appears while it is being added is accepted with the same bytes and refused with others.
- Adding and pruning hold an exclusive `flock` on `<static pool>/.lock` (util-linux `flock(1)`, waiting up
  to 300 s), so two `update` or `sync` runs never meet; a rollout script can hold the same lock
  (`flock <static pool>/.lock ...`). A release's manifest is written after its files, so the pool never
  names files it lacks. Hosts without `flock(1)` (Windows) are refused.
- Written by the Site's account, never root (refused): root writing in a tree that account owns follows
  the links it placed there, and leaves files that account can no longer prune. Run it as the owner of the
  Site's source (`sudo -u phis phis site static sync ...`, or the Site's own account).
- Modes are set, not taken from the umask or the release: directories `2750`, files `0640` (manifests and
  `.lock` too), each file written afresh so it takes the group of the directory it is made in. The web
  server reads the pool through that group, never through "other": make the pool's directory
  `<Site account>:www-data` (`www-data` on Debian and Ubuntu) with `2750`, and the setgid bit hands
  `www-data` to everything below it, without the Site's account being in that group. A pool directory
  `update` makes itself gets the Site account's own group. A pool made before 0.15 keeps its modes until
  the commands in [Running a Site as its own user](#running-a-site-as-its-own-user) set them.
- `appDirectory` in a release's `release.json` is read strictly: `""`, or a relative path below the release
  without `.`, `..` or empty segments; anything else is an error.
- Pruning keeps the newest `sites.staticPoolReleases` releases (default 3) and **every release an
  instance on this host runs** -- what `<instance path>` and the numbered `<instance path>@<n>` link to --
  and removes every other manifest and every file no kept manifest names. A release an instance runs is
  never pruned, however old.
- `sync` adds the releases `--release` names (directories under `<source>/.phis/releases`), or without
  it the releases the Site's instances here run -- the directories their links lead to now -- and prunes.
  An instance link that leads nowhere, or to a directory without `release.json`, is an error naming it.
  Neither `sync` nor `list` needs the database: the Site's paths come from the configuration and its key. Run it once before a web server serves a Site
  from its pool for the first time (a release built before the pool existed is not in it), and before an
  instance goes back to a release the pool no longer holds (a rollback past the newest N).
  `--json`: `{ ok, action: "site.static.sync", site, pool, keepReleases, added: [{ releaseId, buildId,
  files, copied }], running, kept, removedReleases, removedFiles }`.
- `list` prints the releases in the pool and which of them run here. `--json`: `{ ok, action:
  "site.static.list", site, pool, keepReleases, releases: [{ releaseId, buildId, files, running }] }`.

The pool's root is laid out as an asset prefix's origin is (`<prefix>/_next/static/...`). Several hosts
serve the files from object storage behind a CDN instead (PHIS-SITE-HOST-ARCHITECTURE, Owner 15.12.): the
same tree copied to a bucket, the Site built with `assetPrefix` pointing there, and the web server
templates leave `/_next/static/` out. That step is not built in 0.15; the templates take the static
source from one place (`resolveStaticSource`, `src/lib/site-deployment-config.ts`) so it is a switch there.

### `phis site actions-key rotate --key <site key> [--path <site source path>]`

Replaces the Site's Server Actions key, `<path>/config/next-server-actions-key` (`--path` defaults to the
Site's source path from the configuration; no database), with 32 new random bytes in base64: written
beside the old file with mode `0600` and the old file's owner, then renamed over it. Never printed;
`--json`: `{ ok, action: "site.actions-key.rotate", site, file }`. Refused where the file does not exist
(`update` makes the first key) or holds no key, and for an account that neither owns it nor is root.

Nothing running changes: every release carries the key it was built with (see
[`update`](#phis-update-site-key)). The next `update` builds with the new key, and it **takes effect with
the next full rollout**, once every instance runs a release built after the rotation. While instances on
releases from before and after run side by side, they do not know each other's Server Actions -- `@phis/ui`
reloads the page once, as for any changed action. Rotate when a release or its build output may have been
read by someone else.

### `phis site drain|undrain --key <site key> [--instance <n>]`

Takes one Site instance on this host out of rotation, or back. The Site answers its readiness itself
(`@phis/ui`, below): `GET /api/site/ready` turns `503` while the file `drain` lies in the instance's runtime
directory, `/run/phis-site-<key>` for the single unit, `/run/phis-site-<key>@<n>` for instance n of the
template unit (`site config systemd`, `RuntimeDirectory=`). systemd removes that directory when the
instance stops, so a restart is ready again by itself; `undrain` takes the file away earlier. Neither
needs the database. Fails when the directory does not exist (the instance is not running, or its unit
predates `RuntimeDirectory=`). `--json`: `{ ok, action: "site.drain"|"site.undrain", site, instance,
file, changed }`.

### Several instances of a Site on one host

The free way to run a Site on more than one process, and to update it without a gap: n instances on
this host behind its web server, updated one after the other. Across several hosts the same order is
phis-host's to run.

**Readiness.** `GET /api/site/ready` on an instance (no token, no call to Core, a file check per
request) answers

```json
{ "ready": true, "instance": 2, "release": "2026-12-15T10-25-58-381Z-a48af1f519ec" }
```

with `200`, or the same with `"ready": false` and `503` while the instance is drained or cannot read its
transport key. `instance` is the unit's instance number (`PHIS_SITE_INSTANCE`, `null` for the single
unit), `release` the release id from the `release.json` the instance runs (`null` for a development
server). It does not ask Core: an unreachable Core would otherwise take every instance out at once.

**Setting it up**, for a Site now running as the single unit `phis-site-<key>`:

1. `sudo -u phis phis site static sync --key <key>` -- the pool, with the release the instance runs (as the
   Site's account; root is refused).
2. `phis site config systemd --key <key> --instances 2` into `/etc/systemd/system/phis-site-<key>@.service`;
   `systemctl daemon-reload`.
3. The links: `ln -sfn "$(readlink -f /srv/phis/instances/<key>)" /srv/phis/instances/<key>@1`, the same for
   `@2`.
4. `systemctl start phis-site-<key>@2` (its own port), then the web server's config with `--instances 2`
   and a reload -- instance 1's port is the single unit's, which still answers on it -- then
   `systemctl disable --now phis-site-<key>` and `systemctl enable --now phis-site-<key>@1 phis-site-<key>@2`.

**How the web server sees a drained or stopping instance.**

- Apache (`mod_proxy_hcheck`) and Caddy (`health_uri`) probe `/api/site/ready` every 5 s and send
  nothing to an instance that answers `503` or not at all, and resume once it answers `200`.
- nginx without NGINX Plus has no active checks and never reads the route. It leaves an instance by its
  failures: on `SIGTERM` the instance closes its listener and finishes the requests it has; a new
  connection is refused, and nginx sends that request to the other instance -- a `POST` as well, since
  nothing reached the stopping one -- and leaves the refusing one alone for `fail_timeout` (10 s); after
  that it tries it again, by then started on the new release. A drain has no effect on nginx itself; the
  script below still waits a grace period after it, for the balancers that probe. What nginx cannot avoid
  is the moment a stopping instance closes an idle pooled connection just as nginx sends on it: a `GET`
  is retried, a `POST` in that instant fails. To take even that out, take the instance out of nginx's
  upstream (`down`) and reload before stopping it.
- A load balancer in front of several hosts probes the route like Apache does.

**Different releases at once.** While instance 1 runs the new release and instance 2 the old, both are
behind one web server:

- `/_next/static/` comes from the static pool, which holds both releases' files.
- A browser holding a page of one release that navigates and lands on the other gets Next's own answer:
  the RSC payload carries the build id, Next 16 compares it with the page's and loads the target as a
  whole document instead (one hard navigation, no broken page).
- Server Actions are encrypted and their ids salted with one key per Site, `config/next-server-actions-key`
  (`phis update` makes it once and builds every release with it, `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`), so
  an action that did not change is the same action on both releases. One that changed or went is
  unknown to the other release; `@phis/ui` then reloads the page once.
- `deploymentId` is not set: it only adds `?dpl=` to asset addresses for a CDN that keeps old
  deployments apart, which the pool does here.

**Rendered pages.** Each instance keeps the Public pages it rendered in its own memory
(`@phis/ui/next/cache-handler`); nothing is on disk and nothing is shared, so two instances never write
the same cache and a release switch leaves nothing behind. A shared store would hand a page rendered by
one release to a browser of the other, which Next answers with the hard navigation above on every hit;
on one host each instance renders a page once after it starts, which is cheaper than that. A cache shared
across hosts is object storage's, with the release in its keys -- not in 0.15.

**Updating, one instance at a time** -- an example for one host, run as root; not something `phis` runs:

```bash
#!/usr/bin/env bash
# Rolls the Site's instances on this host over to a release, one at a time. Run as root.
set -euo pipefail
SITE=acme
RELEASE="$1"                          # a release id from `phis update`, under $SOURCE/.phis/releases
SOURCE=/srv/phis/sites/$SITE
INSTANCES=("1 53001" "2 53101")       # instance number and port, as `phis site config systemd --instances 2` lists them
GRACE=10                              # the balancer's probe interval (5 s) plus the longest request

ready_on() {                          # instance answers ready, on the release
  curl -fsS "http://127.0.0.1:$1/api/site/ready" 2>/dev/null | grep -q "\"release\":\"$RELEASE\""
}

test -f "$SOURCE/.phis/releases/$RELEASE/release.json"
sudo -u phis phis site static sync --key "$SITE" --release "$RELEASE"   # its files are served before it runs
for entry in "${INSTANCES[@]}"; do
  read -r n port <<<"$entry"
  phis site drain --key "$SITE" --instance "$n"                          # /api/site/ready answers 503
  sleep "$GRACE"
  ln -sfn "$SOURCE/.phis/releases/$RELEASE" "/srv/phis/instances/$SITE@$n.next"
  mv -T "/srv/phis/instances/$SITE@$n.next" "/srv/phis/instances/$SITE@$n"
  systemctl restart "phis-site-$SITE@$n"     # finishes its requests, starts on the release, no longer drained
  for _ in $(seq 60); do ready_on "$port" && break; sleep 2; done
  ready_on "$port" || { echo "instance $n is not ready on $RELEASE; the others still run the previous release" >&2; exit 1; }
done
sudo -u phis phis site static sync --key "$SITE"   # keeps the newest releases and the running one, drops the rest
```

A rollback is the same script with the previous release id: `site static sync --release` puts its files
back where the pool has dropped them.

### Running a Site as its own user

A Site can run under a Linux account of its own instead of `phis` (0.15: one account per Site, which both
builds and runs it). The account owns the Site's tree, builds it with `phis update` and runs it through
its unit; it reads none of the Core's secrets, no other Site's files and no media. Rules:

- **A Site's account is never in the group `phis`**, nor in `www-data`. The Core's `config/`, its
  Add-ons and the media are `phis`'s and its group's; the web server reads the Site's static pool through
  the pool directory's group.
- **As the Site's account:** `phis update`, `phis reconcile` (no database: the Site's key and
  `phis-config.json` give its paths), `phis site static sync|list`, `phis site actions-key rotate`,
  `phis site drain|undrain`, `phis site credential generate`. They read `phis-runtime.json` only where
  the account may, which a Site's own account may not; then they say so (`Note: ... is not this account's
  to read`) and take the Site's settings from `phis-config.json` alone. Any other failure to read a
  configuration file stops them.
- **As the operator (root or `phis`):** everything with the database or the Core's files -- `phis init`
  (registers the Site's key), `phis site config set|add|del|systemd|nginx|apache|caddy`, `phis site
  credential issue|rotate|revoke|add`, `phis module add|del|sync|check` (they change `phis-modules.json`;
  run as root they hand what they write in the Site's tree to its owner), `phis update --as` (it needs
  `api.internalToken` and says so when it cannot read it), and the web server and the unit themselves.
- **A Site with a `user` keeps its path overrides out of `phis-runtime.json`.** Its account cannot read
  that file, so `sites.overrides.<key>.source` and `.instances` for it there are refused (by `site config
  set user`, `set source`, `add`, `config validate` and by every command on the Site's host that can read
  the file); put them under `sites.overrides.<key>` in `phis-config.json`, or use the derived paths.

Steps, as root, for a Site `acme` (account `phis-acme`):

```bash
# 1. The account, with a home for its pnpm store and npm cache; no login shell, not in the group phis.
adduser --system --group --home /var/lib/phis-sites/acme --shell /usr/sbin/nologin phis-acme

# 2. The Site's tree is the account's: source, releases, build output, config/ with its key.
install -d -o phis-acme -g phis-acme -m 0750 /srv/phis/sites/acme
#    an existing Site: chown -R phis-acme:phis-acme /srv/phis/sites/acme
#    phis init acme --api-base-url <core url>   (as root: every file it writes goes to phis-acme)

# 3. The unit runs as the account.
phis site config set user --key acme --user phis-acme --group phis-acme

# 4. The static pool outside the Site's tree, read by the web server through its group.
#    In phis-config.json: "sites": { "staticPoolPathRoot": "/srv/phis/static", ... }
install -d -o root -g root -m 0755 /srv/phis/static
install -d -o phis-acme -g www-data -m 2750 /srv/phis/static/acme
#    The instance links stay under sites.instancePathRoot (/srv/phis/instances, root- or phis-owned);
#    the operator switches them (ln -sfn) as before.

# 5. The Site's key, written as the account (0600), and its digest registered with the Core.
sudo -u phis-acme phis site credential generate --out /srv/phis/sites/acme/config/phis-site-credential
phis site credential add --site acme --sha256 <digest printed above> --label "own user"
#    (phis init does both itself; phis site credential issue --site acme --out <file>, run as root,
#    writes a new key and hands the file to the owner of its directory.)

# 6. Build as the account, then fill the pool before the web server reads from it.
sudo -u phis-acme -H phis update acme
sudo -u phis-acme -H phis site static sync --key acme

# 7. The web server and the unit, rendered again.
phis site config nginx --key acme --tls > /etc/nginx/sites-available/acme.conf   # alias <pool>/_next/static
nginx -t && systemctl reload nginx
phis site config systemd --key acme > /etc/systemd/system/phis-site-acme.service
systemctl daemon-reload && systemctl restart phis-site-acme
```

The web server reaches the pool only through `/srv/phis/static` (`0755`) and the Site's directory there
(group `www-data`, `2750`); a pool inside the Site's tree (`<source>/static-pool`, the default) is behind
the Site's `0750` directories and answers 403. The web server never reads a release: everything but
`/_next/static/` is proxied, so releases stay `0750`. Media is delivered by the Core alone; its files are
`0640` and its directories `0750`, the service account's group (`phis`), which no Site's account is in.

Not in 0.15, planned for 0.16: the Modules a Site was built with recorded in the database instead of
`phis-modules.json` (H4); two accounts per Site, one that builds and owns the source and one that only runs
it (H6), with `phis-site`, a Site CLI of its own; `phis-site check` on the Site's host (H8); a `current` link
in the Site's own tree instead of the instance link under `/srv/phis/instances` (H12); and
`sites.overrides` out of `phis-runtime.json`, so a Site's account reads its own settings.

## area and theme

The Builder's Area and Theme switches from the command line. Like `site import`, they are carried out by
Core and need `--api-base-url`. `area modules` and `area set` are an export and an import of one part for
one Area: what they write is planned, validated and stored exactly as an imported file is, and they are
refused for the same reasons (`--force` as there).

### `phis area show --site <site key> --area <area> --api-base-url <url>`

Prints the Area's published Module selection and structure as JSON: `{ site, area, modules: { config } |
null, structure: { tree, content } | null }`, in the transfer file's shape.

### `phis area modules --site <site key> --area <area> [--add <module id>]... [--remove <module id>]... [--publish] [--force] --api-base-url <url>`

Without `--add`/`--remove`, lists the Modules the Area runs (`--json`: `{ site, area, modules }`). With
them, changes `runtimeModules` and saves the selection as a Draft, published with `--publish`. A removed
Module takes its seed entry and the auth provider role with it. What a Module brings when the Builder
activates it -- seeds such as support queues, Media kinds, thread kinds -- comes from its package, which
Core does not load: a Module that needs them is activated in the Builder, or its selection imported from
a Site where it is set (`site import --parts modules`). `--json` prints the import's answer.

### `phis area set --site <site key> --area <area> --node <id>|region:<root id> --config <json> [--dry-run] [--publish] [--force] --api-base-url <url>`

Changes one node of the Area's published structure: a Layout, a Widget or an Overlay by its instance id,
or a Region as `region:<id of its root Layout>`. `--config` is a JSON Merge Patch (RFC 7396) on the
node's `config`: `null` removes a key, an object merges. Saved as a Draft, published with `--publish`.
A patch that leaves the node as it is plans the Area as `unchanged` and writes nothing. `--force` writes
over an open Working Draft of the structure.

### `phis area revert --site <site key> --area <area> --revision <id> [--publish] --api-base-url <url>`

Restores an earlier revision of the Area as its Working Draft, through the Builder's restore; the
revision says whether it is a structure or a Module selection. Refused (409), as `theme use` is, while that
half of the Area has an open Working Draft. `--publish` publishes it. `--json`:
`{ site, area, part: "structure"|"modules", restoredFromRevisionId, revisionId, published }`.

### `phis theme use --site <site key> --key <theme key> --api-base-url <url>`

Makes one of the Site's stored Themes the live one: its published revision is published again, which
writes it as the Site's Theme. Refused while that Theme has an open Working Draft. A Module's Theme preset
is not a stored Theme -- the Builder makes one from it -- so a Theme reaches a Site through the Builder or
`site import --parts theme`. `--json`: `{ site, key, revisionId }`.

## init, reconcile, update (Site scaffold)

```text
phis init      <site key> --api-base-url <url> [--path <dir>] [--package-manager pnpm|npm|yarn|bun] [--install]
phis reconcile <site key> [--path <dir>] [--package-manager pnpm|npm|yarn|bun] [--install]
phis update    <site key> [--path <dir>] [--package-manager pnpm|npm|yarn|bun]
```

The Site row must exist (`phis site add`). The site key is positional.

| Flag | Default | Notes |
| --- | --- | --- |
| `--path` | `<sites.sourcePathRoot>/<key>` (or the source override path) | The Site repository. |
| `--package-manager` | the Site's own | See [Package manager](#package-manager). |
| `--api-base-url` | none, required | `init` only. The address the Site's server-side code uses to reach `@phis/server`, written to `config/site-runtime.json`. The PhiS root does not record where the server listens (that is `PORT` and `HOSTNAME` in its environment), so there is no default: the Debian package serves on `http://127.0.0.1:5301`, the development server on `http://127.0.0.1:3101`. |
| `--install` | off | Runs the package manager's install after `init` or `reconcile`. `update` always installs. |

The scaffold (version 3) is generated by `src/lib/site-scaffold.mts`.

#### Package manager

Without `--package-manager`, `init` uses npm, and `reconcile` and `update` use the Site's own
manager: the name in `package.json` `packageManager`, else the manager whose lockfile the Site has
(`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`/`bun.lockb`). A Site with neither,
or with lockfiles of several managers, is refused until `--package-manager` names one. No lockfile
is deleted.

With `--package-manager`, that manager is used, the lockfiles of the other managers are deleted,
and `packageManager` is set to `<manager>@<version>` when it named a different manager.

### `phis init <site key> --api-base-url <url>`

Creates a new Site repository. Fails when the target exists and is not an empty directory
(`Site target ... already exists; use phis reconcile`), when `--api-base-url` is missing or not an
http(s) URL. Writes every scaffold file and
`.phis/scaffold-manifest.json` (scaffold version, site key, SHA-256 of every file written). Before that it
creates the configured directories that are missing, as `phis install` does, and warns about one that is
wrong (JSON `directoryProblems`). See
[INSTALL.md](./INSTALL.md#6-scaffold-the-site) for the file list.

`config/site-runtime.json` gets `site.key`, `site.publicUrl` (the Site's public base URL, else
`https://<hostname>`), `phis.apiBaseUrl` and `network.internalApiTimeoutMs` (`8000`) -- no token. Only
`init` writes this file, with mode `0600`; run as root, it gives the file the owner of the nearest directory
that existed before `init` (the Sites root `phis install` made for the service account), so the Site can read
it and nobody else can.

Then `init` issues the Site its own transport key, as
[`phis site credential issue`](#phis-site-credential-issuerotaterevokelistgenerateadd) does, into
`config/phis-site-credential` (mode `0600`, the owner of `config/`, ignored by the scaffolded `.gitignore`).
The Site's unit loads it (`LoadCredential=phis-site-credential:<that file>`, see
[`site config systemd`](#phis-site-config)); the Site reads it from `$CREDENTIALS_DIRECTORY`. The
operator's `api.internalToken` is never copied into a Site. `--json` names the key as `credential`
(`id`, `file`), never its value.

`package.json` pins exact versions, none of them kept by the CLI. `@phis/ui` is the newest release
published in the Server's Major.Minor line; beside it stand the versions that `@phis/ui` states in
`package.json#phis.testedWith`, the ones it is built and tested with (`next`, `react`, `react-dom`,
`antd`, `@ant-design/icons`, `typescript`, `@types/node`, `@types/react`, `@types/react-dom`). Both come
from `npm view` run in the Site's directory, so the npm configuration (registry, auth, proxy) applies;
one try with a bounded wait. Without `npm_config_cache` in the environment, `npm view` caches in
`/var/cache/phis-npm` when that directory exists and is writable -- the `phis` account has no home for
npm's default `~/.npm` -- and in npm's default otherwise. Registry access is required at runtime.
If the registry cannot answer, no UI release exists in the Server's line, or the selected version lacks
valid `phis.testedWith`, the command stops with an English error and an operator action. Restore registry
access or publish a matching UI release with exact tested package versions, then retry. Server builds
never query the UI registry, inspect a UI checkout or record replacement versions. `init` reports JSON
`siteVersions` with `uiVersion`, `packages` and `source: "registry"`.

### `phis reconcile <site key>`

Brings an existing Site repository to the current scaffold:

- Canonical files that are missing are created, files that differ are overwritten (`repaired`).
  Site edits to those files are lost.
- The Site root must hold a `package.json` (`No Site at ...` otherwise).
- `package.json` is merged by adding, not resetting: a dependency (in `dependencies` or
  `devDependencies`), script or top-level field the scaffold needs and the Site lacks is added with
  the scaffold's value; everything the Site already has keeps the Site's value, including version
  ranges such as `@phis/ui`. An added dependency takes the version the Site's own `@phis/ui` states in
  `phis.testedWith` when the Site pins `@phis/ui` exactly, else the version `init` would choose. Two exceptions: `engines.node` is set to the scaffold's `>=24.21.0`
  (other `engines` keys stay), and `packageManager` changes only with an explicit
  `--package-manager` (see above).
- Site-owned files (`PHI_SITE_OWNED_AFTER_INIT`) are left alone when they exist: `.gitignore`, the
  Module projection `src/generated/site-modules.ts`, `site-modules-client-<area>.ts` (one per Area),
  `site-modules-authoring-client.ts`, `site-modules-fonts.ts`, `site-module-packages.json`, and
  `config/site-runtime.json`. A
  missing `.gitignore` or projection file is recreated with its initial content. A missing
  `config/site-runtime.json` is not: `reconcile` knows neither the server address nor the token.
  Create it from `config/site-runtime.example.json`.
- Files the previous scaffold wrote (per the old manifest) that the current one no longer writes are
  deleted when their content is unchanged (`removed`), and left in place when the Site edited them
  (`kept`). Directories emptied by a removal are removed. Site-owned files are never removed this way.
- The manifest is rewritten.

JSON output lists every file with its action: `created`, `repaired`, `unchanged`, `removed`, `kept`.
Review `kept` entries by hand; a kept route file can collide with its new location.

### `phis update <site key>`

`reconcile` (with the same `package.json` rule: versions are kept), then in the Site directory:
install (`pnpm install --no-frozen-lockfile`, `npm install`, `yarn install`, `bun install`),
the Module media import (`phis module media sync`, below; skipped when no installed package declares
media), `run typecheck`, `run build`, and then packages a release into `.phis/releases/<release id>/`.
A refused media item, an invalid declaration or a Core that cannot be reached prints a warning and a
`phis module media sync --site <site key>` remedy, then continues with the build. Media import is
idempotent and uses the same logic as the explicit command. Because product proposals may name missing
pictures, an incomplete media import defers the product synchronization for this update and prints a
`phis module products sync --site <site key>` remedy; no product proposals are changed in that case.
This lets the operator build the Site and repair its media after fixing Core or the declaration.
After a successful media import it hands the products the installed packages propose to Core, which takes them when a Site Admin
activates the package in the Builder (`phis module products sync`, below); with `--as <email|user id>` it takes
them now, as that member. A proposal that waits or is refused is printed and does not stop it.
Product synchronization errors after successful media import retain their existing failure behavior and
can stop the update. Warnings are printed to stderr, including with `--json`.
`update` does not raise dependency versions; change them in the Site first (e.g. `npm install @phis/ui@<version>`),
then run `update`.
`reconcile` and `update` need no database: they take the Site from its key and the configuration (its source
path, instance links and static pool), as `site static` does, so the Site's own account runs them
([Running a Site as its own user](#running-a-site-as-its-own-user)); a key that is none is refused, one
the Core does not know fails at the first Core request. `--as` is the operator's: it reads
`api.internalToken` from `phis-runtime.json` before anything is built and stops with the file and the
account named when it cannot.

The release:

- is a copy of `.next/standalone`. Links inside it are copied as links, so a release does not depend
  on `.next/standalone`, which the next build replaces.
- finds `server.js` where Next put it: at the top of `.next/standalone` for a Site that is its own
  tracing root, or nested under the Site's path relative to the tracing root (a Site inside a pnpm
  workspace: `.next/standalone/<site dir>/server.js`, with `node_modules` at the top). Fails when
  there is none. For a nested build a `server.js` at the release top starts the nested one, so every
  release starts with `node server.js` in its directory.
- gets `.next/static` and `public/` next to that `server.js`. Every file in `.next/static` of 1 kB or
  more whose type compresses gets a `.br` (Brotli, quality 11) and a `.gz` (gzip, level 9) copy beside
  it, written only where it comes out smaller, for the web server to send as they are
  (`site config nginx|apache|caddy`). A nested build also gets `.next/static` at the release top, a
  relative link to the nested one, so the web server reads `<instance path>/.next/static` either way.
- contains no `config/site-runtime.json`. Next's file tracer copies the file into
  `.next/standalone`; the copy leaves out every file of that name. In its place the app directory
  gets `config/site-runtime.json` as a relative link to the Site root's
  `config/site-runtime.json`. The standalone server changes into its own directory before it reads
  the file, so a release run where `update` built it reads the Site's current file. A release copied
  to another host needs that host's file at `<release>/config/site-runtime.json` (replace the link).
- holds `release.json` (`releaseId`, `scaffoldVersion`, `buildId`, `uiVersion`, `appDirectory`, `createdAt`; `uiVersion` is the `@phis/ui` version the Site resolved at build, read from `node_modules/@phis/ui/package.json` in the Site root or above, an error when there is none -- a release carries no `@phis/ui/package.json` of its own); a nested
  build also has it beside the nested `server.js`, as a relative link, where the Site reads its release
  for `/api/site/ready`.
- leaves out the file `config/next-server-actions-key`, as it leaves out the transport key -- but not the
  key: Next writes it into `.next/server/server-reference-manifest.json` (`encryptionKey`), which the release
  carries, and into the build cache's `.next/cache/.rscinfo` in the Site's `.next`. Whoever reads either
  can forge the encrypted arguments of the Site's Server Actions. So every directory of the release is
  `0750` -- `.next/static` and `public` excepted, whose files are public anyway -- and its `.next/cache`,
  made empty for the server's own cache, `0700`; the Site's `.next` is `0750` and its `.next/cache` `0700`.
  Owner is the account that ran `update` (the Site's), group that account's own group, whatever group a
  setgid directory above would hand down. The web server needs none of it -- it serves `/_next/static/`
  from the static pool and proxies the rest -- so its account must not be in that group.

The build gets the Site's Server Actions key, `config/next-server-actions-key` (32 random bytes in base64,
mode `0600`, ignored by the scaffolded `.gitignore`), as `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`. `update`
makes the file the first time and reads it every time after; a file that holds no such key stops the
update. Next writes that key into the build (above) and salts every Server Action's id with it, so every
release of the Site shares both: a page from one release calls its actions on an instance running another
([Several instances of a Site on one host](#several-instances-of-a-site-on-one-host)). Left to Next, the
key changes every 14 days. Never printed; `--json` names the file as `serverActionsKey: { file, created }`.
[`site actions-key rotate`](#phis-site-actions-key-rotate---key-site-key---path-site-source-path) replaces it.

Before it installs and builds, `update` checks what would otherwise stop it after the build: it refuses root
(the static pool is the Site's account's, see [`site static`](#phis-site-static-synclist)) and a host without
`flock(1)`, and every instance link of the Site on this host must lead to a release.

Then `update` adds the release's `.next/static` to the Site's static pool and prunes it
([`site static`](#phis-site-static-synclist)); `--json` reports it as `staticPool`, the shape of
`site static sync`. The web server serves `/_next/static/` from there.

`update` prints a note when the Site root has no `config/site-runtime.json`. Nothing is deployed or
restarted; the release directory is what an instance path points at. The scaffold's `.gitignore`
ignores `.phis/releases/`; a Site created before that entry was added needs it added by hand, because
`reconcile` does not rewrite `.gitignore`.

A running Site reads `config/site-runtime.json` once per process; restart it after changing that file.

## module (Site Modules)

A Site Module is a package the Site build imports through the generated projection
`src/generated/site-modules*.ts`. The desired state is `config/phis-modules.json` in the PhiS root.
`module` commands never fetch packages and never build.

The projection is written together: `site-modules.ts` (Server), one `site-modules-client-<area>.ts` per
Area, `site-modules-authoring-client.ts`, `site-modules-fonts.ts`, and `site-module-packages.json`, the
installed package names the scaffold's `next.config.ts` spreads into `transpilePackages` -- a package from
a tarball or a registry is compiled only when named there, and its `./fonts` boundary loads nothing
otherwise. Everything that is not in the
desired state is read from each package's manifest in the Site's `node_modules`, because no command runs
a Module: the Areas in its `package.json#phis` (`modules[].eligibleAreas`) are written into the Server
file as placements and decide which Area files carry the package's Client door. A door is not an
import: the Area file writes it as `{ moduleIds, Door: dynamic(() => import("<pkg>/client").then(openPhiSiteModuleClientDoor)) }`,
and the Site opens it where a rendered Page or shell uses one of those Modules, so a Page that uses none of
them loads none of the package's code (phis-ui MODULES.md, "Client code loads only where the Page uses the
Module"); the Builder and the Editor open every door of their Area. Its `exports` decide
whether the fonts file imports `./fonts` — that boundary calls `next/font/local` and throws outside a
Next build. A package that is not installed yet has neither answer: it stays in the Server file, where
the Site's build refuses it by name, and `add` and `sync` say to run `sync` once it is installed.

`--path` (default: the Site source path as for `init`) selects the Site repository for every command
except `list`. Those commands refuse to run when the directory holds no `package.json`
(`No Site at <path>`), so a wrong `--path` does not record a Module for a directory no build reads.

### `phis module list [--site <site key>]`

Lists installed Modules per Site (`packageName`, `origin`, `spec`). Reads only the desired state.

### `phis module add --site <site key> --package <@scope/name> [--spec <spec>] [--path <dir>]`

Records the Module and rewrites the projection. With `--spec` (a version range or `workspace:*`) the
package is also added to the Site's `package.json` dependencies (origin `resolved`); without it the
package must already be resolvable (origin `local`). Then inspects the installed package and prints
its issues, or `not installed yet` before the package manager ran. Exits `1` when the inspection
finds issues. Next: install dependencies, rebuild the Site, activate the Module for an Area in the
Builder. When the package was not installed yet, run `phis module sync` after the install as well:
the font projection is read from the installed package, and without it a Module's typefaces stay out
of the build.

If the package is already installed, also imports its declared media through the same idempotent logic
as `phis module media sync`, using the running Core in the Site's runtime configuration. Media failures
warn with the package/key where available and a sync command to retry; they do not undo or abort the
addition. If the package is not installed yet, the existing installation hint remains; run
`phis module media sync --site <site key>` after installing, or use `phis update <site key>`.

### `phis module del --site <site key> --package <@scope/name> [--force] [--path <dir>]`

Removes the Module from the desired state, its dependency from `package.json` and rewrites the
projection. Refuses when blocks owned by the package are still drawn on published pages, and lists
them per Area; `--force` removes it anyway (the blocks stay in their pages and stop being drawn).
Rebuild the Site afterwards.

### `phis module sync --site <site key> [--path <dir>]`

Rewrites the projection from the desired state, for example after a scaffold, a hand edit, or the
install that followed an `add`. The installed packages are read again, so a `./fonts` boundary that
arrived with the install reaches `site-modules-fonts.ts` here. Rebuild afterwards.

### `phis module check --site <site key> [--package <@scope/name>] [--path <dir>]`

Inspects the installed Module packages in the Site's `node_modules` against the Module contract, the
products a package proposes (`phis.products`, issue `products_invalid`) among it. Fails when the path has no
`package.json`; exits `1` when a package has issues. It then lists each proposed product with what it came to
on the Site -- `created`, `found`, `waiting` or `no longer proposed` (see `phis module products list`) -- and
why the waiting ones wait: `@phis/products` is not enabled for the Site, or nobody synced yet. A waiting
proposal fails nothing.

### `phis module media sync|list|bind`

A Module package can bring its own pictures: it declares them under `phis.media` in its `package.json`
(design/MODULE_MEDIA.md, section 3) and Core puts each into the Site's Media library once, as an ordinary
Asset in the Site Space, remembering which Asset stands for which declared name on this Site. The running
Core writes the files; the CLI reads the packages and posts to Core's Site routes
(`/api/v1/module-media`, the Site's own `config/site-runtime.json` for `phis.apiBaseUrl` and its key from
`config/phis-site-credential`, the Site named by `x-phis-site-key`). It needs no database when `--path` names the
Site's directory; without `--path` the directory is resolved as the other `module` commands do, which reads
the Site's row and the stage settings. The packages are the Site's installed Modules
(`config/phis-modules.json`), read from its `node_modules`; nothing of a package is run.

```json
"phis": { "media": {
  "folders": [{ "key": "acme", "name": "Acme" }, { "key": "acme-shots", "name": "Screenshots", "parent": "acme" }],
  "files":   [{ "key": "acme-icon", "file": "dist/media/icon.png", "folder": "acme", "alt": "Acme app icon" }]
} }
```

`key` is lowercase letters, digits and hyphens (at most 64), unique across the package's folders and files,
and never changes once published. `file` is relative, inside the package after every symlink is resolved,
and an existing regular file. `alt` is required (at most 255 characters), `title` optional. Every violation
is reported with the package and the key, and stops the command before any request.

#### `phis module media sync --site <site key> [--path <dir>]`

Reads the mapping from Core and posts, folders first (parents before children), only what is missing: a name
without a row or whose Asset or Folder is gone, and a file whose SHA-256 differs from the one its row
recorded. Core applies the rules itself and answers per item `unchanged`, `created`, `repaired`,
`replaced`, `bound-left` or `refused` (with the reason):

- a row with `Bound` (see `bind`) and an existing target is left alone (`bound-left`);
- a row whose target is there stands; a changed file follows the package only while the Asset still carries
  the digest the import wrote. Core cannot replace an Asset's content under its id, so a changed file is a
  new Asset, the name moved to it, and the old Asset left in the library (`replaced`; a stored Page keeps the
  old picture);
- a missing target is made again (`repaired`), including a hand binding whose target was deleted: Core
  clears `Bound` and restores the package file or folder. An existing Folder of the same name under the
  same parent is used instead of duplicated;
- a file is written into the Storage Profile the Site Space writes new uploads to, with an upload's content
  checks (what the bytes are, SVG rules, image size) and quota, under a lock per Site.

Nothing is ever deleted: removing a package leaves its Assets and rows. Exits `1` when an item is refused,
the declaration is invalid or Core cannot be reached.
`update` and an already-installed `module add` use this same import automatically, but report media
failures as warnings so those commands can continue. The explicit `module media sync` command remains
strict. `site check` only reads the mapping and warns about missing targets; it never imports them.

#### `phis module media list --site <site key> [--path <dir>]`

Every declared name and every stored row: kind, package, key, Asset or Folder id, and the state `package
file`, `hand binding`, `missing` or `no longer declared`. Exits `1` when a declaration is invalid.

#### `phis module media bind --site <site key> --package <name> --key <key> (--asset <id> | --folder <id> | --reset)`

Points a declared name at an Asset (`--asset`) or Folder (`--folder`) of the Site Space of the Site, for
example the pictures that already lie in the library as uploads. Core validates the target; the name must be
one the package declares. It sets `Bound`, so `sync` leaves the name alone while its target exists and the
Site follows the binding. If the target disappears externally, the binding ends; the next `sync` restores the package file
or folder and clears `Bound`.
`--reset` ends a binding by removing its row, so the next `sync` writes the package's file again; it refuses a
name that is not bound.

Automatic Add-on `media-release:v1` keeps Assets referenced by any Module media name of the same Site,
including hand bindings and mappings left after package removal. Manual Media library deletion refuses
an Asset while a same-Site mapping names it and that package remains in the Site's CLI desired state
(`config/phis-modules.json`). The refusal names the package and key. Folder deletion applies the same
installed-package rule to the entire branch, including mapped descendants. Rebind the name to another
Asset/Folder, or remove the package with `phis module del`, before deleting; a removed package's leftover
mapping does not block manual deletion. Core reads the running stage's desired state on each check,
without caching it or inferring installation from Add-on activation. These checks use the existing
manual pre-delete flow; they do not serialize concurrent hand bindings. An external deletion still
leaves an orphan target that the next `sync` repairs from the package.

### `phis module products sync|list`

A Site package (Module) may propose products for the Site to keep as its own. It declares them under
`phis.products` in its `package.json`, with what `@phis/products`' command `product.add` takes; Core makes
each one once per Site through that command and records that it did (SERVER_ADDONS.md, `products:v1`,
"Products a Site package proposes"; DB.md `site_module_products`, `site_module_product_proposals`). As with
media, the CLI reads the packages and posts them to Core's internal route (`/api/v1/module-products`, the
Site's own `config/site-runtime.json`, the Site named by `x-phis-site-key`); no package code runs. Core keeps
each package's list and takes it when a Site Admin activates the package in the Builder -- publishes an Area's
Module selection holding one of its Modules -- as that admin.

```json
"phis": {
  "media": { "files": [{ "key": "acme-icon", "file": "dist/media/icon.png", "alt": "Acme app icon" }] },
  "products": [{ "key": "acme-pro", "title": "Acme Pro", "summary": "Everything Acme does.",
                 "description": "## Features\n\n- Fast\n- Small", "kind": "app", "state": "active", "flags": 2,
                 "picture": "acme-icon", "icon": "acme-icon", "gallery": ["acme-shot-1", "acme-shot-2"] }]
}
```

- `key`: lowercase letters, digits and hyphens, starting with a letter, at most 48; unique in the package.
  The product's key at the Site is the package name's parts and this key joined by dots
  (`@acme/site` and `acme-pro` are `acme.site.acme-pro`, the product `@phis/products:acme.site.acme-pro`), so
  two packages cannot collide. A package name with a dot, an underscore or a leading digit cannot propose.
- `title` (required, at most 200), `summary` (at most 1000) and `description` (Markdown, at most 20000), in the
  package's `sourceLocale`; `kind` (a
  lower-case word or words joined by dashes, `product` where none is said); `state` `draft` (the default) or
  `active`; `flags` the bits of `PhisSitePackageProductFlag` (`Counted` 1, `AccountRequired` 2), which Core hands
  `product.add` as the product's own `flags` (`PhisProductFlag`, the same two bits), never as booleans.
- `picture` and `icon` name one of the package's own `phis.media.files` by its key, `gallery` a list of such
  keys in order (at most 20, none twice). Core hands `product.add` the Asset each name stands for on the Site,
  so the media are imported first (`phis module media sync`, which `update` runs before); a proposal waits
  until every one of them is there.

Every violation is reported with the package and the key, and stops the command before any request.

#### `phis module products sync --site <site key> [--as <email|user id>] [--path <dir>]`

Hands every installed package's proposals to Core (`{ package, proposals }`, the package's whole list, so a
proposal the package dropped is no longer kept; a package that proposes none any more but had proposals kept
is handed over empty). Without `--as` that is all: each proposal not taken answers `waiting` for the Builder's
activation. With `--as` it also reads the taken proposals and posts every other one, to be taken now. `--as`
names the member the product is made as, as for `phis addon command`: a member of the Site, not disabled, who may keep the Site's products
(Editor on the `@phis/products` ladder, which the Admin holds and which is granted with `phis grant`). Core answers
per proposal:

- `created`: `@phis/products` made it now;
- `found`: the Site had a product under the key already; it is recorded as taken and left as it is;
- `taken`: recorded before, so nothing is asked -- a product the Site changed, withdrew or removed since is
  never made or changed again;
- `waiting`: not taken yet -- waiting for the Builder's activation (without `--as`), `@phis/products` is not on
  for the Site, or a picture is not in the library yet; nothing is recorded and the next sync asks again;
- `refused`: `@phis/products` said no (the member may not keep products, Core's refusal); nothing is
  recorded. Exits `1`.

#### `phis module products list --site <site key> [--path <dir>]`

Every proposal and every recorded row: state (`created`, `found`, `waiting`, or `no longer proposed` for a
row whose proposal the package dropped, which changes nothing), package, key and the product's id, and for a
waiting one why: not handed to Core yet, waiting for a Site Admin to activate the package in the Builder, or
what the last activation answered (`supplier_unavailable`, `media_missing`, `supplier_refused` -- the admin
lacks Editor on the `@phis/products` ladder). `phis module check` lists the same. Exits `1` when a declaration is
invalid.

## addon (server Add-ons)

A server Add-on is one `addon.mjs` artifact. `config/phis-addons.json` is the desired state, the
database registry is what the server dispatches against, and `reconcile` publishes one to the other.
The release id recorded is the CLI's package version. The lifecycle is described in
[ADDON_HOWTO.md](../ADDON_HOWTO.md#5-how-it-is-installed-and-activated).

An absent `config/phis-addons.json` reads as no Add-ons installed; the first `addon install` writes it.

### `phis addon list`

Lists installed Add-ons (`addonId`, `enabled`, `package@version`). Entries that no longer validate
against this release are listed first; exits `1` when there are any. Then lists each Site that asked for
an Add-on whose configuration is not `ready` (or would change), with the missing settings (`configuration`
in `--json`); that part reads the database.

### `phis addon check`

Verifies every entry: manifest digest, artifact present and matching its digest, no two Add-ons
claiming the same service provider. Reports search queries without a text index, and each Site whose
stored configuration status is not `ready` or differs from what the installed manifest makes of it,
naming the missing settings. Exits `1` when an
entry does not validate and prints the way out (`upgrade` or `remove`). Once every entry validates, it
also reports the required secrets (`secrets`, `PhisAddonSecretFlag.Required`) that are not set -- an
`addon` secret once, a `site` secret per Site the Add-on is enabled for (JSON `missingSecrets`); that part
reads the database (`database.uri`), whether a secret exists, never its value. Reported, not refused. A
secret declared `PhisAddonSecretFlag.Generated` is never reported: Core creates it (below).

### `phis addon install --artifact <path>`

Imports the artifact once to read and validate its manifest, copies it to
`addons/<scope>/<name>/<version>/addon.mjs` and records it **disabled**. Refuses an Add-on id or
package name that is already installed. Next steps: `reconcile`, `migrate`, `enable`, `reconcile`.

### `phis addon upgrade --addon <@scope/name> --artifact <path> [--repackage] [--timeout <seconds> | --no-wait]`

Installs a newer (or same-version, different-bytes) artifact beside the old one and repoints the
entry; the enabled state is kept. Then waits, as `addon enable` does, until every ready instance serves
the new Add-on set. Refuses a different Add-on id, a lower schema version, the
identical artifact, and a changed package name unless `--repackage`. Until the next `reconcile`
(and `migrate`, when the schema version rose) the Add-on answers `503`. Rolling back is `upgrade`
with the older artifact.

The command also reads, without writing, what the new manifest makes of each Site's stored
configuration status. A setting the release declares `required: true` with neither a stored value nor a default turns a
`ready` Site `missing`; the output then names that Site and the missing settings (`WARNING`), and `--json`
carries them as `configuration`. The status itself is written by `phis addon reconcile`, in the same step
that registers the new manifest. Core switches the Add-on's module off on a Site whose status is not
`ready`, so set the values (`phis addon config`) before the release goes live.

`phis addon reconcile` then creates the secrets the Add-ons declare `PhisAddonSecretFlag.Generated` where none
is stored: a `site` secret for each Site the Add-on is requested for, an `addon` secret once. The value is 32
random bytes as 64 hex characters, sealed like `phis secret set` and never printed; the output says only
`generated <name> for site <key>` (JSON `generatedSecrets`). It is idempotent and never overwrites a stored
value, so an operator's own (`phis secret set`) stays. `phis addon site --enable` does the same for its Site.

### `phis addon migrate [--addon <@scope/name>]`

Derives and applies the schema of one Add-on, or of all installed Add-ons, with
`database.migrationUri`, granting the serving role (the user in `database.uri`) access. Unchanged
Add-ons report `already at schema version`. Safe to repeat.

### `phis addon enable|disable --addon <@scope/name>`

Changes `enabled` in the desired state only. Takes effect after `phis addon reconcile`.

`enable` then waits until every ready instance reports the new Add-on set (`phis.server_instances`; an
instance takes it up at its next heartbeat, about half a minute), so the reconcile that activates it comes
after (SERVER_ADDONS.md section 17). `--timeout <seconds>` (default `120`) bounds the wait and exits `1`
naming the instances that lag; `--no-wait` returns at once. A drained or silent instance is not waited
for, and with no ready instance there is nothing to wait for. `--json` adds `convergence: { digest,
converged, waitedSeconds, timeoutSeconds, serving, lagging }` (`null` with `--no-wait`).

### `phis addon reconcile`

Writes the desired state into the registry for this release, records each Add-on's effective status
on the Sites that requested it (`available` or `disabled`), and creates groups a manifest declares for
Sites that have the Add-on enabled. Groups are never retired here. It also registers the products a manifest
declares on those Sites, withdraws those a manifest stopped declaring, and brings the products in step with
whether their supplier runs: an Add-on that is disabled or removed has its active products withdrawn, one
switched on again gets exactly those back ([`phis product`](#products)). It also re-derives the
configuration status of every Site that requested the Add-on against the manifest just registered, and
reports each Site whose status changed (`configuration` in `--json`), naming the missing settings.
Needs the database.

### `phis addon remove --addon <@scope/name>`

Refuses while the Add-on is enabled. Deletes every installed version directory of the Add-on and its
entry in the desired state. Data stays; see `purge`.

### `phis addon purge --addon <@scope/name>`

Destructive and irreversible. Refuses while the Add-on is still installed. With
`database.migrationUri` it drops the Add-on's schema and deletes every record of it (Site assignments,
applied migrations, catalogue row, its stored secrets), notes its Media objects for removal by the
serving instance, and then deletes the objects of its per-Site stores.

### `phis addon forget --addon <@scope/name>`

Removes the entry from `phis-addons.json` without validating it, for a desired state that no longer
parses against this release. The artifact stays on disk. Files only.

### `phis addon site`

```text
phis addon site --addon <@scope/name>
phis addon site --addon <@scope/name> --site <site key> --enable [--without-module]
phis addon site --addon <@scope/name> --site <site key> --disable
```

- Without `--enable`/`--disable`: lists the Sites the Add-on is activated for (site id, requested,
  configuration status, effective status).
- `--enable`: requests the Add-on for the Site, computes the configuration status from its declared
  settings, and creates the groups it declares. If the Add-on has a Module half (the same package
  name) that the Site does not have in `phis-modules.json`, it refuses; run `phis module add` and
  rebuild first, or pass `--without-module` to enable only the server half. It also registers the
  products the manifest declares at the Site (new ones `active`), and puts back the products Core
  withdrew when the Add-on was switched off. Names the required secrets that are not set for the Site
  (JSON `missingSecrets`), with the `phis secret set` to run; it enables all the same. Creates the Add-on's
  `Generated` secrets for the Site where none is stored (JSON `generatedSecrets`, names only).
- `--disable`: withdraws the request, retires the Add-on's groups on that Site and withdraws its active
  products there (products and entitlement entries stay). Refuses when the Add-on was never activated there.

### `phis addon config --addon <@scope/name> --site <site key> [--name <setting> [--value <value> | --clear]]`

- Without `--name`: lists the declared settings.
- `--name` alone: shows that one setting. **Changed in 0.15:** until 0.14 this cleared the setting.
- `--name` with `--value`: validates and stores the value. An empty value (`--value ""` or
  `--value=`) is a value and is validated like any other.
- `--name` with `--clear`: removes the stored value, so the declared default applies (or none).

The answers are the settings route's (`PhisAddonSettingView`: `name`, `type`, `description`, `default`,
`value` -- the stored value of the declared type, else the default, else null -- and `required`).
`--json`: `{ ok, addon, site, settings: [...] }` for the list, `{ ok, addon, site, setting }` for one
setting shown, set or cleared (**changed in 0.15**: a set answered `{ ok, addon, site, name, value }`).
Refuses to set or clear when the Add-on is not activated for the Site (`addon site --enable` first).

### `phis grant`

Levels, duties and Team grants (AUTHORIZATION.md, "Granting"). The operator stands above the Admin: none of
the route rules of who may grant what apply, but the model's own do -- a level is one the ladder offers (an
Add-on's manifest `levels`, a Core ladder's `PHI_CORE_LADDER_LEVELS`; AUTHORIZATION.md, "Offered levels"), a
duty is a bit the Add-on declares (0 to 4), `set` grants only to a member who is Staff (any Core role, own or a
Team's; customers hold no level), a Team carries no Admin, Maintainer or Manager, and a level on a Core ladder
goes only to a member holding its Area role (own or a Team's; for `@phis/server/core:accounting` the
Accountant) or, with `team --ladder`, to a Team carrying it (`--core-roles` in the same call counts).
`remove` and `--remove-ladder` always work. A ladder is one of Core's own (`@phis/server/core:accounting`,
Member and Manager, without duties; AUTHORIZATION.md, "Core ladders") or the id of an installed, enabled
Add-on whose manifest is current and declares `levels`; an older one is offline, and one without `levels` has
no ladder.

```text
phis grant show   --site <site key> --user <id|email>
phis grant set    --site <site key> --user <id|email> --ladder <@scope/name> --level member|author|editor|manager [--duties <bit,...>]
phis grant remove --site <site key> --user <id|email> --ladder <@scope/name>
phis grant team   --site <site key> --group <id> [--core-roles <role,...>|none]
                  [--ladder <@scope/name> --max-level member|author|editor [--duty <bit>:<team level> ...]]
                  [--remove-ladder <@scope/name>]
```

- `show`: a member's standing on the Site: the Core roles a Team gives them and each ladder's level and duties,
  each with where it comes from (their own grant or a Team).
- `set`/`remove`: a member's own level and duties on a ladder; `set` replaces the earlier grant.
- `team`: a Team's grants. Without a change flag it prints them. `--core-roles` takes Core role keys
  (`none` clears them; never `admin`, `maintainer` or `staff` -- every member is Staff already), `--ladder` with `--max-level` (up to Editor) sets the
  Team's ceiling on a ladder, each `--duty <bit>:<team level>` gives a duty from that Team level on, and
  `--remove-ladder` takes a ladder away. The group must be a Team.

### `phis addon owner --addon <@scope/name> --site <site key> [--from <user id>|none] --to <user id>`

Moves ownership of the Add-on's rows on this Site from one account to another. Without `--from` (or
with `none`) it moves the rows nobody owns. The target must be a member of the Site. Tables without a
Site column are skipped and listed.

### `phis addon storage`

```text
phis addon storage --addon <@scope/name> --site <site key> [--quota-bytes <n>] [--max-objects <n>]
                   [--unlimited] [--sweep] [--recount]
```

Prints the Add-on's store usage on the Site (bytes and objects against their ceilings) and optionally:

| Flag | Effect |
| --- | --- |
| `--quota-bytes <n>` | Sets the byte ceiling (whole number, `0` allowed and means nothing may be stored). |
| `--max-objects <n>` | Sets the object-count ceiling. |
| `--unlimited` | Removes both ceilings. |
| `--sweep` | Deletes Media Assets in the Add-on's Space that nothing links to and expired reservations, then deletes their objects from the store. Objects the command cannot remove (the built-in Local store, a Provider that refuses) stay noted and the server removes them. |
| `--recount` | Lists the store prefix and rewrites the usage counters from what is really stored. Costs a full listing. |

Setting a ceiling refuses when the Add-on is not activated for the Site. `--sweep` runs before
`--recount`. Both reach the store directly; this works for the built-in Local store and for Providers
from installed Add-ons.

### `phis addon job --addon <@scope/name> --job <job id> --site <site key> --api-base-url <url>`

Asks the running server to run a declared job for a Site now, out of turn: `POST <api base
url>/api/v1/addons/jobs` with the internal token. Core runs a job with a `schedule` by itself
([SERVER_ADDONS.md](../SERVER_ADDONS.md#jobs)); this command is for a job without one, or for a run
the operator wants now. The run goes through the scheduler's ledger, so `phis addon jobs` shows it, and
it is refused while a run of the same job is still going. With `--addon @phis/server` and no `--site`
it runs one of Core's own jobs (`addon-events.deliver`, `entitlements.expire`, `notifications.deliver`,
`auth.prune`, `job-runs.prune`).
`--api-base-url` is required, the server's address as reached from where the CLI runs (Debian package:
`http://127.0.0.1:5301`); there is no default. Exits `1` when the server refuses. Requires
`api.internalToken` and a running server.

### `phis addon job --addon <@scope/name> --job <job id> [--site <site key>] --pause | --resume`

The operator's switch on the scheduler, written to the ledger directly: a paused job is passed by on
every instance from its next tick on, and `phis addon job` refuses to run it. With `--site` the switch
is one Site's; without, it is the stage's, which is where a Core job (`--addon @phis/server`) lives.
Needs the database, not a running server.

### `phis addon jobs [--addon <@scope/name>] [--site <site key>] [--limit <runs>]`

The scheduler's ledger: for every job that ran or was paused, its last success, its last error and
whether it is paused, then the most recent runs (20 unless `--limit` says otherwise), each with the
moment it was for, the instance that ran it, and `ok`, `failed`, `skipped` or `running`. Nothing is
started. `--json` answers `{ states, runs }`.

### `phis addon commands [--addon <@scope/name>]`

What the installed Add-ons offer to `addon command`: each command's id, its one-line description and,
where the Add-on states it, what the input holds. Read from the desired state, so no server needs to
run. `--json` answers `{ addons: [{ addonId, commands: [{ id, description, input }] }] }`.

### `phis addon command --addon <@scope/name> --command <command id> --site <site key> --as <email|user id> [--input <json|@file|->] --api-base-url <url>`

Runs one of an Add-on's commands on the serving instance, as the member of the Site that `--as` names
(SERVER_ADDONS.md, Commands): their levels answer and what they change carries them as its author, so
the command can do what they could do in the browser and nothing more. `--input` is inline JSON, a file
after `@` (resolved against the working directory) or `-` for standard input; without it the input is
`null`. Needs `api.internalToken`. The answer is printed as JSON; `--json` prints the whole outcome with
the run id and the actor. Exits `1` when the command was refused, by Core (`409`: not installed, not
declared, not enabled for the Site; `code: "area_not_entered"` when the person does not enter the
command's Area, `code: "requires_not_held"` when they lack its level or duty) or by the Add-on (`422`,
with its message).

### `phis addon access-log --site <site key> [--addon <@scope/name>] [--grant [--fields <ipPrefix,visitorKey,userAgent>] | --revoke]`

The Site's grants of `access-log:v1`, the access records ([SERVER_ADDONS.md](../SERVER_ADDONS.md#access-logv1)),
for the operator standing in for the Site's admin. Without a switch it lists, per installed Add-on requiring
the capability, the optional fields its manifest asks for beyond the classes (`asks`), whether it holds a grant
at all, what is `granted`, what of that is `effective` (granted and still asked) and what is `awaiting` a grant.
`--grant` grants what the manifest asks for, or the part of it `--fields` names (`--fields ""` grants the classes
only, no address prefix, visitor key or User-Agent); `--revoke` withdraws it. `--json` answers
`{ site, addons: [...] }` for a list and `{ site, addonId, granted, changed }` or `{ site, addonId, revoked }`
for a switch. Recording itself is not switched here: the Site records while its access Module is active and some
Add-on holds a grant.

## storage (Storage Profiles)

A Storage Profile binds a Site to a Media Storage Provider with its configuration and a credential
reference. The built-in Provider is Core's Local storage; other Providers come from installed
Add-ons. See [GROUPS_AND_STORAGE.md](../GROUPS_AND_STORAGE.md).

`--site` is lowercased, as in every other command.

### `phis storage list --site <site key>`

Lists the Site's Profiles and which Profile each Media Space writes new uploads to.

### `phis storage add --site <site key> --key <profile key> --provider <provider id> [--config <json|@file>] [--secret-name <name>|--secret-reference <ref>] [--cdn] [--create-bucket [--website]]`

Validates the configuration with the Provider's own factory (for Local: `rootDir` absolute,
`storageKeyPrefix` relative), inserts the Profile, probes it, and writes the CORS rules of every
Profile. `--config @file` reads JSON from a file resolved against the PhiS root. `--secret-name`
builds the reference `site:<site>:addon:<provider add-on>:<name>` (or `...:core:<name>`);
`--secret-reference` takes a full reference. Store the secret with `phis secret set` first.

`--cdn` makes the Profile a Site's CDN bucket (`PhiMediaStorageProfileFlags.Cdn`, set only here): no Space
may write to it, Site administration does not list it, and no CORS or lifecycle rule is written into it.
See `phis cdn` below. `--create-bucket` has the Provider create the bucket before the Profile is written
(`provisionStorage`, through the storage's own API; a bucket this key already owns is accepted), and
`--website` also has it serve the bucket as a website. An endpoint that offers no website is reported, not
failed. The key needs the right to create buckets. On Garage the result is a bucket only that key can name
(a local alias), which its website endpoint does not serve; create a CDN bucket there with
`garage bucket create` instead ([GROUPS_AND_STORAGE.md](../GROUPS_AND_STORAGE.md#a-sites-cdn)).

An S3 Profile (`@phis/storage-s3/s3`) takes:

| Field | Meaning |
| --- | --- |
| `endpoint` | The address this Server reaches the storage at. `https`, or `http` to the local host only. |
| `publicEndpoint` | The address a browser reaches the storage at. Optional; decides the upload path (below). |
| `bucket`, `accessKeyId`, `region` | As the storage names them. The secret access key is the Profile's secret. |
| `prefix` | Optional key prefix in the bucket, in front of Core's own `sites/<site key>/…`. Leave it empty unless several installations share one bucket (a dev and a prod stage with the same Site key would otherwise write the same keys). Do not put `sites/<site key>` in it: Core adds that itself. |
| `forcePathStyle`, `uploadPlanTtlSeconds` | Path-style addressing (default `true`); how long an upload plan stays valid (60–3600 s, default 900). |

**Upload path.** Whether `publicEndpoint` is set decides how an upload's body travels; there is no
separate setting, because the two cannot disagree.

- **Set:** the browser uploads straight to the storage over a presigned PUT, signed over
  `publicEndpoint` (it may equal `endpoint`). The body never passes through the Server; the storage
  verifies the SHA-256 the browser computed; a body above one part (16 MiB) is sent in parts and an
  interrupted upload can be continued. The storage needs a CORS rule for the Sites' origins, which
  `storage add`, `storage set` and `storage cors` write.
- **Empty:** the storage is taken to be reachable from the Server only (an internal Garage, a private
  network). Every upload streams through the Server's own upload route, as with local storage: the
  Server computes the digest, no CORS rule is needed, but the body passes the reverse proxy's request
  limit (`client_max_body_size` in nginx, `LimitRequestBody` in Apache), and nothing is sent in parts,
  so an interrupted upload starts again.

Delivery is unaffected either way: the Server reads every object over `endpoint`.

### `phis storage set --site <site key> --key <profile key> [--config <json|@file>] [--replace] [--secret-name|--secret-reference]`

Merges `--config` into the stored configuration (`--replace` replaces it), optionally changes the
credential reference, validates, probes again and rewrites CORS rules.

### `phis storage use --site <site key> --key <profile key>`

Points the Site Space (not user or group Spaces) at the Profile for new uploads. Existing Assets stay
where they are. Fails when the Site Space does not exist yet; it is created the first time media is
used.

Refuses while a serving Instance (heartbeat within 90 seconds and ready) does not hold the Profile's
Provider Add-on, and names those Instances: every request landing on one would be refused. With no
serving Instance at all, for example while the Server is stopped during setup, it proceeds with a
warning. An Instance that lacks the Provider later answers the affected media requests with 503
`storage_provider_unavailable` and logs `media.storage.provider_unavailable`.

Site administrators set the same things from the Storage panel of the Admin Media settings, among the
Profiles created here: the Profile the Site Space writes to, the Profile new User and Group Spaces start
on (existing ones keep theirs), the Profiles offered for that (empty offers all), and which are paused.
Pointing a Space elsewhere moves no files. One existing User or Group Space is pointed from the Spaces
table of the same settings, and a group's from the Admin groups list
(`PATCH /api/site/media/spaces/group:<id>` with `storageProfile`), under the same rules: an offered,
enabled media Profile whose Provider every serving Instance holds.

### `phis storage disable|enable --site <site key> --key <profile key>`

Disabling stops new objects, not old ones. What the Profile holds keeps being delivered. Every new
write into it is refused: a Media upload answers 409 `storage_profile_disabled`, and an Add-on's
storage write or Asset reservation fails with a named error. Derived files of existing Assets (image
variants, font subsets) are still written. Use it before moving Spaces to another Profile with
`storage use`, which refuses a disabled Profile. `enable` runs the same Instance check as `use`.
`storage list` marks a disabled Profile.

### `phis storage del --site <site key> --key <profile key>`

Deletes the Profile. Refuses, naming the counts, while a Space, an Asset, an image variant or a font subset
still uses it, while an upload session still names it, or while it carries the CDN. Nothing is deleted to
make room: expired upload sessions are released by `phis maintain --task upload-sessions` (and the
scheduled job), after which the command can be run again; live ones go with their own expiry.

### `phis storage cors`

Writes the CORS rule of every external store from the Site registry (the Sites' public base URLs).
Run it after changing a Site's public base URL.

### `phis storage probe --site <site key> [--key <profile key>]`

Tests each external Profile (writability, verified checksum algorithms) and records the result and the
checksum algorithm on the Profile. The Local Provider is not probed.

## cdn

A Site's CDN: a bucket of files published once and served from a host of their own. The contract is
[GROUPS_AND_STORAGE.md](../GROUPS_AND_STORAGE.md#a-sites-cdn).

### `phis cdn attach --site <site key> --profile <profile key> --public-base-url <https://host[/path]> [--private-profile <profile key>]`

Binds the Site to a `--cdn` Profile and the address its files are served from (https, no query, no trailing
slash). Moving an attached CDN to another Profile is refused while it offers files. Afterwards a probe
object is written, fetched through the public address and removed. A host that does not deliver yet (no DNS
record, no certificate) is a warning, so the CDN can be attached before its host exists.

`--private-profile` binds a second `--cdn` Profile as the private bucket of Private files
([GROUPS_AND_STORAGE.md](../GROUPS_AND_STORAGE.md#private-files)) and, where the CDN has none yet, stores a
signing secret of 32 random bytes as the Core secret `site:<site>:core:cdn.signing.<id>` (never printed). It
must be another bucket than `--profile`, and the public base URL must be a host's root, because minted addresses
live under `/.p/` of that host. Attaching again keeps the secret; moving Private files to another private
bucket is refused. Without the flag an existing private bucket stays. `--json`: `{ ok, action: "cdn.attach",
site, profile, publicBaseUrl, privateProfile, signsAddresses, secretCreated, delivery }`.

### `phis cdn detach --site <site key>`

Removes the binding, with the rows of withdrawn files. Refused while a file is offered or an upload is
open. What the catalogue's copies still hold leaves the Site Space's `used_bytes` with it. The signing secret
of the private side is deleted with it (`secretRemoved` in `--json`).

### `phis cdn publish --site <site key> --name <name> --version <version> --file <path> [--as <file name>] [--content-type <type>] [--os <names>] [--arch <names>] [--private --requires <product id>[,<product id>]]`

Uploads one file to `<name>/<version>/<file>` (the file name is `--as`, else the file's own) and records it
with origin `cli`. It is the operator's road into the CDN pipeline the CDN page and `cdn-publish:v1` share
(`src/lib/cdn-publish.mts`). The bytes go from the file straight to the storage over the Provider's presigned
plan, in 16 MiB parts above one part, with each part's SHA-256 signed in where the Profile verifies SHA-256.
A key that is taken, in the catalogue or in the bucket, or with an upload open (the CDN page's, an Add-on's,
or a killed run of this command with another file, until `cdn-uploads.prune` ends it a day later), is refused:
publish a new version instead. A failed run of a multipart upload is carried on by running the same command
again, which sends only the missing parts.

Name and file name take letters, digits and `. _ + ~ -`; the version takes a colon as well, for an epoch
(`1:2.0-1`). None starts with a dot, a tilde or a colon.

`--os` and `--arch` are comma lists of the platform names (`linux`, `windows`, `macos`, `android`, `ios`,
`chromeos`, `other`; `x64`, `arm64`, `x86`, `arm32`, `riscv64`), stored as `PhisCdnFileOs`/`PhisCdnFileArch`
bits. Without them the file name decides where it is obvious: `.dmg`/`.pkg` macOS, `.exe`/`.msi` Windows,
`.deb`/`.rpm` Linux, `.apk` Android, and one architecture name among its parts (`amd64`, `x86_64`, `arm64`,
`aarch64`, `i386`, `armhf`, `riscv64`, ...). Otherwise nothing is stated.

The content type is `--content-type`, else the extension's, else `application/octet-stream`. HTML, SVG, XML
and JavaScript are refused under any extension or type. The Profile needs a `publicEndpoint` (it may equal
`endpoint`), or its Provider offers no direct upload. The operator's publish is not bound by the Site's
`max_object_bytes`, and its bytes count in the Site Space whether or not they fit the quota.

`--private` publishes a Private file: its bytes go to the private bucket, it requires one of the products in
`--requires` (1 to 20 distinct product ids of the Site, any state, comma-separated), its `url` is empty and
only a minted address reaches it (`cdn-deliver:v1`). A CDN without a private bucket answers
`private-not-configured`, an unknown or repeated product `requires-invalid`; `--requires` without `--private`
is refused. A key is unique across both buckets, and a Private file never becomes public: publish the same
bytes under another key for that.

Progress goes to stderr; the result prints the key, size, SHA-256, platform and public URL (for a Private file
what it requires). `--json`: `{ ok, action: "cdn.publish", site, file, platform, verified }`, `file` as
`PhisCdnFileV1` with `flags` and `requires`.

### `phis cdn list --site <site key> [--name <name>] [--withdrawn] [--access public|private|all]`

The catalogue, by name and newest first: copies and links, each with its storage (`cdn` or `link`, a link's
source address below it), origin (`cli`, `upload`, `addon <id>`) and platform. `--withdrawn` includes
withdrawn and deleted files, marked `WITHDRAWN` or `DELETED`. Private files are marked `PRIVATE` with what
they require; `--access` narrows to public or Private files (default `all`). `--json` adds `private`,
`flags`, `requires` and `accessFlags` to each file.

### `phis cdn withdraw --site <site key> --key <name/version/file> [--delete]`

Takes a file -- a copy or a link -- out of the offer. Its key stays taken and a link already handed out keeps
working; `--delete` removes a copy's bytes from the bucket as well, gives them back to the Site Space and sets
`Deleted`. Deleting a link sets `Deleted` and moves no bytes. A cache in front of the host may serve a copy
until it expires. A withdrawn Private file is minted for no more; an address minted before works until it
expires, and `--delete` removes the bytes from the private bucket.

### `phis cdn check --site <site key> [--adopt]`

Lists the bucket and compares it with the catalogue's copies (links are not checked): objects nobody recorded
(written with another tool), offered files whose bytes are gone, and sizes that disagree. `--adopt` records the
unrecorded objects whose keys and types are publishable with origin `cli`, hashing each once, and checks again.
An object of an upload that is still open is left to that upload.
The result says `ok: false` unless bucket and catalogue agree (`PhisCdnCheckReportFlags.Consistent`). Where the
CDN has a private bucket it is checked against the Private files the same way; an object in the wrong bucket is
named, and nothing in the private bucket is adopted.

### `phis cdn access --site <site key> --key <name/version/file> --requires <product id>[,<product id>]`

Replaces what a Private file requires, whole: the one thing about it that changes after publishing. Same rules
as `publish --requires`; a public file is refused. `--json`: `{ ok, action: "cdn.access", site, key, before,
requires }`.

### `phis cdn grants --site <site key> [--key <name/version/file>] [--since <iso instant>] [--limit <1..1000>]`

The addresses Core minted for Private files, newest first (default 100): key, subject, the Add-on that asked,
nonce, `Resume` flag, minted and expiry instant. No address and no signature is stored; the nonce is what the
CDN host's private log records. Grants older than 13 months are forgotten by `queues.prune`
(`phis maintain --task queue-retention`). `--json`: `{ ok, action: "cdn.grants", site, grants: [{ key,
subject, addonId, nonce, flags, mintedAt, expiresAt }] }`.

### `phis cdn import-hosts list|add|remove --site <site key> [<host>]`

The hosts an Add-on's `cdn-publish:v1` may import from or link to for this Site (for example the copy mode of
`@phis/releases` sources); empty by default, which imports and links nothing. Written only here, on the Core
host: neither the Site's administration nor the configuration files set it. A host is a lowercase name without
scheme, port, path or wildcard, matched exactly (`github.com`); every redirect of an import is checked against
the list again. The Site needs a CDN (`phis cdn attach`). `add` and `remove` are idempotent and answer with the
list afterwards. The server reads the list at each import, so a change applies at once. `--json`: `{ ok, action:
"cdn.import-hosts.list|add|remove", site, [host, changed,] hosts }`. Example for a Site that publishes GitHub
releases: `phis cdn import-hosts add --site acme github.com`, then `release-assets.githubusercontent.com` and
`objects.githubusercontent.com`.

### `phis cdn nginx --site <site key> --upstream <origin> [--format nginx|apache|caddy] [--tls] [--secret-file <path>] [--private-host <bucket>] [--write]`

The server block for the CDN's host, which is taken from the public base URL and must have no path. It allows
GET only, proxies to `--upstream` with the CDN's own host as `Host` (Garage serves the website bucket named after
the host it is asked for), never the visitor's: a `Host` header or an absolute URI naming the private bucket's
alias would otherwise read a Private file unsigned wherever this server block answers unknown names. It adds `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
`Cache-Control` follows the status: `public, max-age=31536000, immutable` for 200, 206 and 304, `no-store`
for every other answer, so a 404 does not outlive the publish that ends it. Port 80 answers certbot's challenge from
`/var/www/phis-acme`. `--tls` adds the 443 host with the Let's Encrypt paths and turns port 80 into a
redirect. Without `--write` the file is printed; with it, it is written to
`/etc/nginx/sites-available/<host>.conf`, linked, checked with `nginx -t` and reloaded. It is not recorded in
`phis-proxy.json`, so `phis stage remove` leaves it.

Where the CDN has a private bucket, the file also serves `location ^~ /.p/`: nginx `secure_link` checks the
minted address (`s` = base64url MD5 of `"<e>|<uri>|<n> <secret>"`, `phisCdnSignedPayload`; the `|` stands in
no key and no nonce, so the address of `x.zip.sig` does not open `x.zip` with `n=.sig<nonce>`), answers `403` for
a nonce that is not exactly 16 base64url characters (checked before the signature), `403` for a
missing or wrong signature and `410` for an expired one, and proxies to the private bucket by `Host`
`--private-host` (default: the private Profile's `bucket`), GET only, `Cache-Control: private, no-store`,
`Referrer-Policy: no-referrer`, attachment, the query not passed on. Its log
`/var/log/nginx/<host>.private.log` records the nonce, never the signature. The secret is read from an
`include` of its own, `/etc/nginx/phis-cdn/<host>.secret.conf` (a `map` in the http context), never from the
printed file: `--write` writes it (0640, group `www-data` when run as root), and `--secret-file <path>` writes
it to another path, which the printed file then includes.

`--format apache` prints the same host as Apache virtual hosts (`a2enmod proxy proxy_http headers` and, for a
private bucket, `lua`; `ssl` with `--tls`). Apache has no `secure_link` and its expressions hash to hex only,
so `/.p/` is checked by a `LuaHookAccessChecker` (the nonce's length first, as nginx) whose Lua (`/etc/apache2/phis-cdn/<host>.lua`) is printed
after the vhost; it reads the secret per request from `/etc/apache2/phis-cdn/<host>.secret` (`--secret-file`
writes it). The public `Location` sets `RequestHeader set Host "<host>"` with `ProxyPreserveHost On` (Off would send the
upstream's address, which `RequestHeader` does not replace), the private one its bucket's after it.
`--format caddy` prints a Caddyfile site block for a CDN without a private bucket (`header_up Host <host>`); with one it is
refused, because Caddy cannot compute the scheme's MD5 without a plugin -- use nginx (also on Windows) or Apache
there. `--write` writes nginx only. `--json`: `{ ok, action: "cdn.nginx", format, site, host, private:
{ bucketHost, secretFile, luaFile } | null, secretFile: { path, group } | null, companions: [{ path, content }],
content, written }`.

### `phis cdn tls --site <site key> --upstream <origin> [--email <email>] [--secret-file <path>] [--private-host <bucket>]`

`phis cdn nginx --write` for the plain host, a certificate with `certbot certonly --webroot`, then the HTTPS
file. DNS must point here first. With a private bucket the secret file is written first.

### `phis cdn rotate-secret --site <site key> [--format nginx|apache] [--secret-file <path> [--write]]`

A new signing secret under a new reference; the old one is deleted. Core signs with the new one at once, the CDN
host once it reads the new file: `--secret-file` writes it there in the format's syntax, and `--write` (nginx)
then runs `nginx -t` and a reload. `--write` needs `--secret-file`: Core does not keep the path the vhost
includes, so it is stated each time -- `/etc/nginx/phis-cdn/<host>.secret.conf` where `phis cdn nginx` was run
without `--secret-file`. `--format caddy`, `--write` with another format and `--write` without `--secret-file`
are refused before anything is rotated. Addresses minted before stop verifying (`403`) and clients mint
again; one lives an hour at most. Apache's Lua reads the file per request and needs no reload. `--json`:
`{ ok, action: "cdn.rotate-secret", site, host, reference, previousRemoved, secretFile, reloaded, note }`.

## api

The API host of a Site: one name per Site (for example `api.example.com` for Site `acme`) under which the
dynamic public endpoints are reachable, apart from the CDN's host, which stays a pure file host. Both commands
are modelled on `phis cdn nginx` and `phis cdn tls`.

### `phis api nginx --site <site key> --host <api host> --upstream <site origin> [--core <core origin>] [--format nginx|apache] [--tls] [--write]`

The server block for `--host`. It publishes an allowlist and answers `404` for every other path:
`/api/hooks/` and `/api/addons/` go to `--upstream`, the Site's own origin (Core resolves the Site from the
`x-phis-site-key` header the Site's proxy sets), and the exact paths `/api/v1/tr` and `/api/v1/locales`, the
translation mirror, go to `--core`, the Core's origin (default `http://127.0.0.1:<PORT>` of the stage, 5301
for the package). `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-For` are passed; an incoming
`Authorization` and every `x-phis-*` header the Site's proxy sets are blanked first. No cache rules are added: the
responses set their own headers. Request bodies are capped at 1 MiB. Port 80 answers certbot's challenge from
`/var/www/phis-acme`; `--tls` adds the 443 host with the Let's Encrypt paths and turns port 80 into a redirect.
Without `--write` the file is printed; with it, it is written to `/etc/nginx/sites-available/<host>.conf`,
linked, checked with `nginx -t` and reloaded. It is not recorded in `phis-proxy.json`.

`--format apache` prints the same allowlist as Apache virtual hosts (`a2enmod proxy proxy_http headers alias`,
`ssl` with `--tls`): `ProxyPass` for the two doors, `ProxyPassMatch` for the two exact mirror paths, the same
headers unset per door, `LimitRequestBody 1048576`, and `RedirectMatch 404` for every other path. `--write` writes
nginx only. `--json`: `{ ok, action: "api.nginx", format, site, host, content, written }`.

### `phis api tls --site <site key> --host <api host> --upstream <site origin> [--core <core origin>] [--email <email>]`

`phis api nginx --write` for the plain host, a certificate with `certbot certonly --webroot`, then the HTTPS
file. DNS must point here first.

## secret

Secrets are stored encrypted in `phis.server_secrets` with `secrets.encryptionKey`. A reference is
`[site:<site key>:](core|addon:<@scope/name>):<name>`; names are lowercase, `[a-z0-9._-]`, up to
96 characters (a Site key up to 64). Every value is sealed with its full reference as additional
authenticated data, so a ciphertext copied to another row does not decrypt there. Names starting with
`i.` are the fields of secret instances (below) and are refused by `set`, `check` and `del`.

The runtime configuration holds the current key with its version (`secrets.encryptionKeyVersion`,
required) and, after a rotation, the replaced keys in `secrets.previousKeys` (`[{ version, encryptionKey }]`),
which only read. Key version 1 is the format from before release 0.14, sealed without additional
authenticated data: a row of version 1 is read while its key is held, and nothing is written under version
1 any more -- until `rotate-key` has run, every write of a secret answers that the rotation is due.

**Backups.** A dump of `phis.*` carries every secret, the secret instances with their grants and audit
trail (`server_secret_instances`, `server_secret_instance_grants`, `server_secret_audit`) and the Site
identity keys, all sealed. It is readable only with the runtime configuration's `secrets.encryptionKey` --
and `secrets.previousKeys` while rows are still below the current version -- so back up `config/` with the
dump. Site packages and Site exports carry no secret instance.

### `phis secret init-key`

Writes a new random `secrets.encryptionKey` (version 2) to `phis-runtime.json`. Refuses when a key
exists, because replacing it makes every stored secret unreadable; `rotate-key` replaces one. Every
server instance needs the same key.

### `phis secret set --name <name> [--site <site key>] [--addon <@scope/name>] [--value <value>]`

Stores or replaces a secret. The value is read from stdin (a trailing newline is removed); stdin must
not be a terminal. `--value` works but warns, because the value is visible in the process list and
shell history. An empty `--value` is refused.

```sh
printf '%s' "$SMTP_PASSWORD" | phis secret set --name smtp-password --site acme
```

### `phis secret check --name <name> [--site] [--addon]`

Prints `configured`, `missing` or `unreadable` (stored but not decryptable with the keys held)
without printing the value. Exits `1` for `unreadable`.

### `phis secret export --name <name> [--site <site key>] [--addon <@scope/name>] --out <file> --reason "<text>"`

The one way a stored value leaves Core, for moving it to another installation by hand. Operator only and
root only: there is no route for it and none is planned for a Site CLI. The value goes into a new file --
an existing one is refused (`wx`), mode `0600`, exactly the stored bytes with no newline, so
`phis secret set --name … < file` on the other host stores it unchanged -- and never to standard output.
Before the value is written, one line goes to the system journal through `logger` (tag `phis`,
`auth.notice`): the reference, the file, who asked (`SUDO_USER`) and the reason, never the value. When the
journal cannot be written, nothing is. Delete the file once it has been used.
`--json`: `{ ok, action: "secret.export", reference, file, bytes, reason, by }`.

### `phis secret check`

Without `--name`: where the key rotation stands. Prints the current key version, the previous versions
held, and how many sealed values (`server_secrets` rows, Site identity keys) are below the current version,
per version. Exits `1` while any value is below it, and while the current key is still version 1 (the
format before additional authenticated data). `--json`: `currentVersion`, `previousVersions`, `below`
(`[{ place, keyVersion, count }]`), `rotationRequired`.

### `phis secret rotate-key`

Writes a new random current key to `phis-runtime.json` with the version one above every version the file
names, and moves the replaced key to `secrets.previousKeys`, written as `init-key` writes it (owner-only,
the owner of the file it replaces). Nothing in the database changes: every value stays readable through
the previous key. Then restart every instance of the installation with this file (copy it to every host
first) -- an instance still holding the old file cannot read what is sealed with the new key -- and run
`reencrypt`. The steps of a rollout are in the release notes of 0.14.

### `phis secret reencrypt [--batch <rows>]`

Moves every value sealed below the current key version -- `server_secrets` rows and the private halves of
Site identity keys -- to the current key, binding each to its place. Batches of `--batch` rows (200 unless
given), each its own transaction with its rows locked `FOR UPDATE SKIP LOCKED`, so it runs beside the
server and twice is once. A value that does not decrypt with the keys held is left as it is and named
(set it again); a row another writer held is left for the next run. Warns about live instances that
started before the runtime configuration last changed: they may still hold the old keys. Exits `1` while
anything is left below the current version.

### `phis secret drop-previous-keys`

Removes `secrets.previousKeys` from `phis-runtime.json` once nothing is sealed below the current version;
refused otherwise. Copy the file to every host afterwards.

### `phis secret instance list --site <site key> [--addon <@scope/name>] [--kind <kind>]`

Lists the Site's secret instances (SERVER_ADDONS.md, `secrets:v1`, Secret instances): id, owner Add-on,
kind, label, version, state, and what uses it. Metadata only; `--json` adds the public fields, grants and
dates.

### `phis secret instance create --site <site key> --addon <@scope/name> --kind <kind> --label <text> [--fields-file <path>]`

Creates an instance of a kind the Add-on's manifest declares, with the Site Admin's authority; the audit
trail records the host operator (no user). The fields are a JSON object of every field of the kind
(`{"username": "...", "password": "..."}`), read from `--fields-file` or, without it, from standard input --
never from the command line. Prints the new instance's id.

```sh
phis secret instance create --site acme --addon @acme/domains --kind registrar.ionos --label "IONOS main" < ionos.json
```

### `phis secret instance replace --site <site key> --id <uuid> [--label <text>] [--fields-file <path>]`

Writes the whole set again (an optional field left out or empty is cleared) and raises the version. A
withdrawn instance is not replaced.

### `phis secret instance withdraw|delete --site <site key> --id <uuid>`

`withdraw` deletes the values and keeps the instance (reads answer `withdrawn`); `delete` removes it, and is
refused while an Add-on says it uses it (withdraw it instead). The audit trail stays.

### `phis secret instance grant|revoke --site <site key> --id <uuid> --to <@scope/name>`

Grants one instance of a `Shareable` kind to another Add-on enabled on the Site that declares the use in
`secretUses`, or ends the grant. The event `secret-instance.changed` every write owes is delivered by the
server's `addon-events.deliver` job.

### `phis secret list [--site <site key>] [--addon <@scope/name>]`

Lists references, key versions and update times. Never values.

### `phis secret del --name <name> [--site] [--addon]`

Deletes the secret.

## auth

### `phis auth provider add --site <site key> --provider google|apple|github|microsoft --client-id <id> [options]`

### `phis auth provider set --site <site key> --key <installation key> [options]`

A Site's identity providers from the command line, with the checks and writes of Admin > Identity Provider:
the installation in the Site's auth document and its client secret in the encrypted store.

| Option | |
| --- | --- |
| `--key <installation key>` | A lowercase slug. `add` takes the provider's name when it is left out; `set` needs it. |
| `--secret-file <path>\|-` | The client secret, for Apple the `.p8` signing key, from a file or (`-`) standard input. Never an argument, never printed. |
| `--enabled on\|off` | `add` defaults to `on`. |
| `--login on\|off` | Offer the provider for signing in; `add` defaults to `off` and needs a secret for `on`. |
| `--sort-order <n>` | Its place among the sign-in methods. |
| `--client-id <id>` | Required by `add`. |
| `--tenant <tenant>` | Microsoft only: `common` (default), `organizations`, `consumers` or a tenant id. |
| `--team-id <id>`, `--key-id <id>` | Apple only, ten letters and digits each. |
| `--scopes <list>` | Space or comma separated; empty returns to the provider's default. |
| `--restrictions <list>` | Google: hosted domains. GitHub: organizations. |
| `--prompt <value>` | Google and Microsoft only. |
| `--trusted-email-link on\|off` | |
| `--callback-origin <origin>` | One of the Site policy's allowed callback origins. |

`set` changes only what is given; an empty value clears `--team-id`, `--key-id`, `--scopes`, `--restrictions`,
`--prompt` and `--callback-origin`. A secret cannot be cleared. A change that would leave the Site without an
enabled sign-in method is refused. `add` refuses an installation key in use. Both answer the installation
(`secretStatus` says whether a secret is stored) and the redirect URI to enter at the provider; `--json`:
`{ "ok": true, "action": "auth.provider.add", "site": "demo", "installation": { ... } }`. The test of an
installation stays on the Admin page.

```sh
phis auth provider add --site demo --provider apple --client-id com.example.login \
  --team-id ABCDE12345 --key-id FGHIJ67890 --secret-file ./AuthKey.p8 --login on
```

### `phis auth restore-preset --site <site key>`

Restores the first-party authentication UI (`@phis/ui/modules/auth`) as the auth provider in the
Public, App and Admin Areas of the Site, deactivates a foreign auth provider Module there, and clears
page-preset overrides of the auth pages. Idempotent; prints per Area whether anything changed and
which Module owns public `/login`. Use it when a Site locked itself out through its auth Module
selection.

### `phis auth import-secrets`

Moves the retired cleartext `auth.secrets` map from `phis-runtime.json` into the encrypted store,
rewrites stored references to the new form, and removes `auth.secrets` from the file once anything
was imported. Requires `secrets.encryptionKey`.

## operator

Platform operators are the accounts of the operator UI (`/operator`). They live in
`platformSuperUsers` of `phis-runtime.json` (argon2 password hashes), not in the database. The server
rereads that file when it changes, so every `operator` command takes effect without a restart.

| Command | Effect |
| --- | --- |
| `phis operator list [--email <email>]` | Lists operators (email, enabled, name). |
| `phis operator add --email <email> --password <pw> [--name <display name>] [--disabled]` | Adds an operator; refuses a duplicate email. |
| `phis operator passwd --email <email> --password <pw>` | Replaces the password and ends the operator's sessions. |
| `phis operator enable|disable --email <email>` | Sets `enabled`. |
| `phis operator del --email <email>` | Removes the operator. The last one can be removed. |
| `phis operator secret` | Writes `operator.sessionSecret` if it is missing. Every operator write above does the same; this is for an installation from before the key existed, which has no operator sessions until it is set. |

Operator session cookies are signed with `operator.sessionSecret` and with nothing else -- not with
`api.internalToken`, which every Site runtime holds.

The cookies are stateless, so what ends one is the operator's `sessionGeneration` in
`platformSuperUsers`: every cookie carries the value it was signed with, and each request checks it
against the runtime file. Logging out and `phis operator passwd` count it up, which ends every session
that operator holds, a copied cookie included. A removed or disabled operator's sessions end the same
way, on their next request.

Passwords given on the command line are visible in the process list and shell history. A password
that starts with `-` is passed as it is (`--password -x1` or `--password=-x1`).

## page

### `phis page list --site <site key> [--area <area>]`

Lists every Page the Site itself has stored (the rows of `phis.site_page_scopes`), in one Area or in all of
them: the Area, the path (a Site's own Page) or the owner Module and preset key (a Module's Page), the
published revision id, the Working Draft revision id (`-` where there is none), whether it is tombstoned,
and when it was updated. A Module's Page the Site never changed is not listed: the preset answers for it and
nothing is stored. With `--json`, `{"ok": true, "action": "page.list", "site", "pages": [...]}`. Reads only.
Needs `database.uri`.

The Area is named by its key (`public`, `app`, `admin`, `builder`, `editor`, `accounting`), as the Builder's
routes and the Site's `area` parameter name it; an id is not accepted.

### `phis page reset --site <site key> --area <area> (--preset <preset key> [--module <module id>] | --path <path>) [--force] [--dry-run]`

Takes a Module's Page back to its preset: deletes the Site's own version of it with all its revisions, which
is what the Builder's "Reset to preset" does (CONTENT.md, Reset). It runs the same database function as the
Builder's route (`DELETE /api/site/cms/page/override`), in one transaction, so the Content sweep, the
reference rows and the change markers are that function's: what is live changes at once, and the preset
answers again with the same instance ids, content written for its nodes still bound to them. Widgets the
Site added to the preset go with the override.

It is an editor's write, like `translations import`: the Site reads the change at once. Needs `database.uri`.

Without `--force` it changes nothing: it reports the scope, the number of revisions and the published and
draft revision ids that would go, as `schema drop` and `db drop` do. `--dry-run` asks for that explicitly and
also wins over `--force`. With `--force` it deletes. `--preset` names the Page by its preset key; if two
Modules have a stored Page with that key, `--module <module id>` says which. `--path` is accepted only to
refuse with a clear message the Page a Site made itself, which has no preset to go back to and is never
deleted by this command. Exit `1`, with the reason, when the Site or Area is unknown, when nothing is stored
for the address (`Nothing stored for ...; the preset is already live.`), when the stored Page is a Site's own,
and when more than one Page matches. With `--json`, `{"ok": true, "action": "page.reset", "site", "page",
"revisions", "dryRun", "deleted"}`.

## translations

### `phis translations usage [--unused-for <days>] [--site <site key>] [--examples <n>]`

Reports, per store -- the global one and each Site's, or one Site's with `--site` -- how many messages it
holds, how many were read in the last `--unused-for` days (`90d` by default; `12w` or a number of days),
how many were not and how many characters they make, since when the store is tracked, and up to
`--examples` (5) of the unread ones. A message counts as unread when its last read, or its creation if it
was never read, lies further back. It changes nothing. Needs `database.uri`. TRANSLATIONS.md, "When a
message was last read".

### `phis translations status [--site <site key>] [--locale <code>[,<code>...]]`

How far each locale covers a store: the number of messages, and per locale how many hold a translation and
how many do not. The global store without `--site`, one Site's with it. A locale named in `--locale` is
listed even where it holds nothing yet. Reads only. Needs `database.uri`.

### `phis translations export --locale <code> [--site <site key>] [--missing] [--out <file.json>]`

Writes the store's messages with what each holds for `--locale` as a JSON file (version 1: `store`,
`locale`, `exportedAt`, `entries` of `hash`, `ctx`, `msg`, `translation` or null); `--missing` keeps only
those without a translation. To stdout, or to `--out`, which must be a new file. `extern` units (a source
in a language other than the canonical one) are left out. Reads only. Needs `database.uri`.

### `phis translations import --file <file.json> [--site <site key>] [--add] [--overwrite] [--replace-source] [--dry-run]`

Writes a file's translations into the store it was exported from (the file names it; `--site` must say
the same). An entry with `translation: null` is skipped. Refused, each with its reason, and exit `1`: a
message the store no longer holds, a source that changed since the export (the hash and the text are
compared), an empty translation, one whose placeholders (`%n`, `%1`, `{name}`) differ from the source's,
and for an `html` unit one whose tags differ. A translation the store already holds is kept unless
`--overwrite`. Into a Site's store only a locale the Site offers is written: any other file is refused with the Site's locales named, exit `1`, nothing written. One transaction; `--dry-run` rolls it back and reports what it would write. It is an
editor's write, so the change markers move and every Site reads the new texts. Needs `database.uri`.
TRANSLATIONS.md, "Translating through a file".

`--add` also creates the messages the store does not hold yet (a text no provider has answered for, such
as one added to a Module while the provider quota is used up), global or, with `--site`, a Site's, the
same way. They are created by the function the request path creates them with, so the key is the one a
runtime lookup computes. Each entry needs `msg` (the source text, in the canonical source language -- the
file has no source language of its own), `ctx` (the stored context, exactly as the runtime asks with it,
`""` included; an `html` unit carries `[html]` in front; it is part of the key) and `translation`;
`hash` may be left out and is computed, and one that is given must be the message's. Without `--add` the
file needs `hash` as before. Before anything is written the import aborts, naming every entry, when `msg`
is empty, `ctx` is not a valid context in its canonical form, or one key occurs twice with different
translations (twice with the same translation counts once). An `extern` unit and a translation into the
canonical source language are refused, exit `1`, like any refused entry. The summary then reads `created`
(new messages, each with its translation) apart from `filled` (a translation added to a message the store
held), `replaced` and `kept`; with `--dry-run` it lists the messages it would create. A message that exists
by then is filled as without `--add`. With `--json`, `counts.created` and `created` are added.
Example (`fr.json`): `{"version": 1, "store": "global", "locale": "fr", "exportedAt": "-", "entries":
[{"ctx": "Navigation", "msg": "Add to cart", "translation": "Ajouter au panier"}]}`.

`--replace-source` takes an entry whose key (hash and context) the store holds with other words -- a text
rewritten after its first 50 characters, which the key does not cover -- as the message's new source:
the message keeps its id and key, its text becomes the entry's `msg`, the entry's translation is written
for the file's locale whatever it held (with or without `--overwrite`), and its answers in every other
locale are deleted, since they translate the old text. The `hash` must be the new text's (it may be left
out and is computed). Without the flag such an entry stays refused (`its source text changed since the
export`). Refused with it, exit `1`: a translation into the canonical source language, a message holding a
protected external variant, a product's text, a message content versions read as their own text, and a
second, different source for a key the same file already replaced. The summary adds `source replaced`,
and each replaced message is listed with its opening, the old and the new text from the character where
they part, and the answers dropped per locale; with `--dry-run` as `would replace` and `would drop`. With
`--json`, `counts.sourceReplaced` and `sourceReplaced` (`hash`, `ctx`, `msg`, `differsAt`, `oldExcerpt`,
`newExcerpt`, `dropped` of `locale` and `translation`) are added. Works for the global store and, with
`--site`, a Site's. TRANSLATIONS.md, "A source that changed past its key".
Example (`de.json`, Site `phisys`): `{"version": 1, "store": "phisys", "locale": "de", "exportedAt": "-",
"entries": [{"ctx": "[html]", "msg": "<the whole new paragraph>", "translation": "<its German>"}]}`, then
`phis translations import --file de.json --site phisys --replace-source --dry-run`.

## media

### `phis media check [--fix] [--prune-staging]`

For every Local Storage Profile's `rootDir`, walks the directory and reports entries not owned by the
owner of the root directory itself (the account the server runs as). Exits `1` when there are
findings and `--fix` is not given. `--fix` changes ownership back (`chown`), which needs a user
allowed to do so, typically root. Missing roots are reported.

It also reports staged upload bodies under `<prefix>/uploads-temp/` that no upload session names and that
are older than the lifecycle window (one day longer than a session may live): what an S3 Profile's
lifecycle rule removes, and a Local root has no rule for. Younger files are left alone, since their
session may be being written. `--prune-staging` removes the reported files; without it, findings exit `1`.

### `phis media import --site <site key> --file <path> [--file <path> ...] [--folder <path>|<id>] [--alt <text>] [--title <text>] --api-base-url <url>`

Puts local files into the Site Space of the Site's Media library, each as an ordinary Asset, and answers
their Asset ids -- for anything that names a picture by id, such as a product made by hand. The files go to
the serving instance with `api.internalToken`, as `phis addon command`: Core writes them through the
Storage Service of the Profile the Site Space writes new uploads to, with the checks an upload meets (the
content sniffed, an unsafe SVG refused, the Site's `max_object_bytes`, the Space's quota). Each Asset is
`Ready` and delivered as the Site Space delivers, publicly; nothing is mapped to a package
(`phis module media` is the import with a mapping).

- `--file` names one file and is given once per file; paths are relative to the working directory. Every
  file is checked first (it exists, is a regular file, is not empty, is not named twice) and nothing is sent
  while one of them fails. The Asset's name is the file's base name.
- `--folder` digits are a Folder id of the Site Space; anything else is a path from its root with `/`
  between the names (`Products/PhiVoice`; `/2026` for a name made of digits). Every missing Folder along the
  path is made, under the lock the Module media import makes its Folders under, and an existing one is
  found case-insensitively; nothing is made in a locked Folder and nothing put into one. Without
  `--folder` the files go to the root.
- `--alt` and `--title` apply to every file of the call (at most 255 characters each). A text per file is
  a call per file.
- Each file is its own import, streamed from the disk with its length stated: Core holds a body of up to
  64 MiB to check and decode it, and streams a larger one to the Provider, so a file of the Site's limit is
  never held whole by either side. A file Core refuses does not undo the files before it, and the files
  after it are still sent. The command exits `1` when any file was refused; the report names each one with
  its reason (`media_asset_too_large`, `media_quota_exceeded`, `unsafe_svg_upload`, `content_type_not_allowed`,
  `image_too_large`, `media_folder_locked`, `folder_not_found`, `storage_profile_disabled`, ...). Run it
  again with the same files: what was imported is answered as `existing`.
- Bytes already in the Site Space (the same SHA-256) are not written a second time: the answer is
  `existing` with that Asset's id, and its folder and texts stay as they are.

The text answer is a short table (status, Asset id, file, type, bytes, folder). `--json` prints the array,
one item per file in the order named: `{ file, status: "created"|"existing"|"refused", assetId, name,
contentType, bytes, folder: { id, path } | null, reason?, detail? }` (`path` is empty for an existing Asset
in another Folder than the one asked for).

A product made by hand from the CLI, with its pictures (`@phis/products` takes pictures only: images of at
most 10 MiB, ready and delivered publicly -- what this import writes into the Site Space):

```bash
phis media import --site demo --api-base-url http://127.0.0.1:5301 --json \
  --folder Products/PhiVoice --alt "PhiVoice AI" \
  --file ./phivoice-icon.png --file ./screen-1.png --file ./screen-2.png
# [{ "file": "./phivoice-icon.png", "status": "created", "assetId": 812, ... }, { ..., "assetId": 813 }, { ..., "assetId": 814 }]

phis addon command --site demo --as ops@example.test --api-base-url http://127.0.0.1:5301 \
  --addon @phis/products --command product.add \
  --input '{"key":"phivoice","title":"PhiVoice AI","picture":812,"gallery":[813,814]}'

phis addon command --site demo --as ops@example.test --api-base-url http://127.0.0.1:5301 \
  --addon @phis/shop --command listings.add \
  --input '{"productId":"@phis/products:phivoice","slug":"phivoice","prices":{"CHF":"1800"},"kind":"digital","taxCategory":"digital-goods","status":"draft"}'
```

`product.drop` gives the pictures up again: Core deletes each one nothing else uses.

## maintain

### `phis maintain [--list] [--task <id>] [--dry-run]`

Runs the cleanup tasks by hand, now, in the order below. `--list` prints them.

The server does this on its own: every task except `addon-storage` is also a Core job that the server's
clock runs (`payments.recover`, `upload-sessions.prune`, `cdn-uploads.prune` and `access-records.prune` hourly; `queues.prune`, `hook-deliveries.prune`,
`addon-assets.collect`, `support-tickets.close`, `addresses.prune` and `secret-instances.purge` nightly, see
[SERVER_ADDONS.md](../SERVER_ADDONS.md#maintenance-without-a-timer)). **You need no timer for it.** The
job and the task call one function, so this command does what the job does -- it is for running a step
out of turn, for `--dry-run`, and for `addon-storage`, which lists every store in full and so is the one
step left out of the clock. Tasks are bounded and idempotent:

| Id | Effect |
| --- | --- |
| `payments` | Reconciles up to 100 Payments that are marked as needing reconciliation or have an operation still `reserved`, `pending` or `indeterminate`: it asks the Payment Provider for the current state and records it, and never replays a financial command. Needs `secrets.encryptionKey` to reach the Provider's credential. With `--dry-run` it only counts the candidates and makes no Provider call. |
| `cdn-uploads` | Aborts the CDN uploads (CDN page and Add-on imports) whose expiry passed -- the reservation back to the Site Space, the multipart assembly given up -- takes over the ones whose hashing stalled for 10 minutes (their instance died) and finishes them, and forgets ended uploads after 30 days. Opens each Site's CDN storage through the installed Provider, so it needs `secrets.encryptionKey`. With `--dry-run` it only counts. |
| `upload-sessions` | Deletes expired upload sessions and gives their reserved bytes back to their Media Spaces. Up to 1000 sessions per statement and 50 statements per run (the next run continues). |
| `addon-assets` | Deletes the rows of Media Assets in Add-on Spaces that nothing links to any more. The stored objects are noted in the database; the server removes them with later deletions on the Site and with the job `addon-assets.collect`. With `--dry-run` it only reports how many Spaces it would examine. |
| `hook-deliveries` | Deletes the records of verified hook deliveries (`phis.addon_hook_deliveries`, used to recognise a retried webhook) older than 30 days, far past any sender's retry window. Up to 1000 rows per statement and 50 statements per run. |
| `queue-retention` | Deletes settled rows of the queues and resolved notices: `phis.notification_outbox` rows with `sent_at` older than 90 days and mails given up after their eight attempts whose last attempt was more than 90 days ago (`next_attempt_at`), `phis.payment_notification_receipts` rows that are `processed` with `processed_at` older than 90 days, `phis.addon_event_outbox` rows with `delivered_at` older than 30 days, `phis.site_cdn_grants` rows minted more than 396 days ago, and the threads of notices that are `Resolved` with `resolved_at` older than `notices.resolvedRetentionDays` (stage configuration, 7 to 3650 days, 180 by default; with their `phis.thread_notices` row and messages; an open notice never). Rows still owed are never deleted, however old; neither are mails dropped without sending. Removes up to 1000 rows per statement and 50 statements per table per run (the next run continues), and reports one line with the counts per table. With `--dry-run` it only counts. |
| `addon-storage` | Lists every Add-on store of every Site and rewrites its byte and object counters from what is really stored, the same as `phis addon storage --recount` for all of them. Costs a full listing per store; stores this process cannot reach are named and skipped. With `--dry-run` it only reports how many stores it would list. |
| `access-records` | Deletes the access records (`phis.access_records`) and batch ids past their source's retention (7 days unless the Site's admin set another, 30 at most) and the visitor salts of days before yesterday. Up to 1000 rows per statement and 50 statements per table per run, rows locked `SKIP LOCKED`. The same step as the Core job `access-records.prune` (hourly). With `--dry-run` it only counts. |
| `addresses` | Deletes the `Removed` addresses and the guests' addresses older than 30 days that no billing document within its retention and no Add-on share names. At most 1000 per run, rows locked `SKIP LOCKED`. The same step as the Core job `addresses.prune` (daily 03:35). With `--dry-run` it only counts. |
| `secret-instances` | Deletes the secret instances that were never bound (`bindInstance`) and never read within 7 days of their creation -- a credential form that was abandoned -- with their sealed values, an audit row each (action 7, no actor) and `secret-instance.changed` (`deleted`) owed to the owner where it listens. At most 100 per statement and 20 statements per run, rows locked `SKIP LOCKED`. The same step as the Core job `secret-instances.purge` (daily 03:50). With `--dry-run` it only counts. |
| `support-requester-window` | Closes resolved support tickets whose requester did not answer within the window (the ticket type's, else the Site's; `0` switches it off), recording a close event. At most 500 per run, oldest resolution first; tickets locked by another writer are left to the next run. Reads already show such tickets as closed, so this only brings the stored row in line. |

`--task` runs one, `--dry-run` reports without changing anything. A failing task is reported and the
others still run; the exit code is `1` when any task failed. Safe to run twice, and from two instances at once.

## mail

### `phis mail drain [--limit <rows>] --api-base-url <url>`

Sends what is still owed from the notification outbox (`phis.notification_outbox`). A notification is
tried once by the request that wrote it, and Core's own job `notifications.deliver` retries every five
minutes ([SERVER_ADDONS.md](../SERVER_ADDONS.md#jobs)); this command is the same retry when an
operator wants it now. It posts to `<api base url>/api/v1/notifications/drain` with the internal
token, so the drain runs in the serving process, where the mail configuration, the translation cache
and the transport are.

`--api-base-url` is required, the server's address as reached from where the CLI runs (Debian package:
`http://127.0.0.1:5301`); there is no default. `--limit` is the number of rows to claim in one run, a positive whole number; the server takes 100
when it is not given and never more than 1000. The command prints how many rows it claimed, sent,
dropped and failed, or the server's JSON answer with `--json`. It exits `1` when the server refuses or
fails the request. Requires `api.internalToken` and a running server.

## email

### `phis email test --to <address> [--site <site key>]`

Sends a short test message by exactly the path every server message takes: `email.from` and
`email.fromName` as the sender, `email.smtp.targets` tried in order with `email.smtp.secure`, `ignoreTls`
and `tlsRejectUnauthorized`, the first target that accepts it winning. When `email.smtp.auth` (`user` and
`password`) is set, every target is logged in with it and STARTTLS is required unless `secure` is true; a
login failure shows as `auth`, a missing or failed STARTTLS as `tls`, and the password is never printed.
With `--site` the sender is that
Site's own (`mail_from_name <mail_from>` of its row, as the notification outbox sends it); the transport
is the same, since the server holds no per-Site SMTP settings or credentials. The configuration is read
from the stage's files, not from a running server, so a change to `phis-runtime.json` is tested before the
server reads it.

It prints, per target tried, either `accepted` with the server's answer and the queue id read from it
(`queued as …`, `id=…`), or where it failed: `connect`, `tls`, `auth`, `sender` (MAIL FROM refused),
`recipient` (RCPT TO refused), `data` or `other`, with the server's answer. A target that accepted is
written to `config/phis-email-test.json` (atomically, owned like `config/`), which `phis setup status`
shows. Exits `1` when no target accepted the message. JSON:
`{ok, action, siteKey, from, to, accepted, attempts, recordPath}`.

The operator console has the same as "Send test email" under Infrastructure, to the signed-in
operator's address by default; it uses the configuration as the files hold it.

## licenses

### `phis licenses check [--package <directory>]`

Scans the installed production and development dependencies of a package (default: `@phis/server`
itself) and reports non-permissive licenses. A production finding that is not acknowledged in
`src/cli/licenses.mts` is blocking and makes the command exit `1`. Does not need a PhiS root
configuration or the database.

## instance

Each server process writes a heartbeat row to `phis.server_instances` (release id, Add-on digest,
readiness).

### `phis instance list [--stale-after <seconds>]`

Lists instances; one counts as ready only if it reported ready within `--stale-after` seconds
(default `90`). Reports when several releases or Add-on sets are serving at once, which means a
rollout has not finished, and exits `1` in that case, so a deployment script can wait on it.

### `phis instance drain [--id <instance id>]`

Takes the instance out of rotation: its ready bit goes off and stays off while the process runs, and the
process answers `503` on `GET /api/v1/ready` within two seconds, so a load balancer probing it stops sending.
The row stays; the next start of the process under the id brings it back. The id defaults to
`PHIS_INSTANCE_ID`, else `<hostname>:<root>`. Run it before stopping a server process; the Debian unit
`phis@.service` runs it as `ExecStop`.

### `GET /api/v1/ready`

Not a command, but what the commands above are for: the route a load balancer probes on each instance.
`200 { "ready": true, "instanceId": "…", "release": "…" }`, or `503` with `ready: false` while the
instance's secret store is unreadable, its heartbeat has not got through for three intervals, or it was
drained. No token, no Site.

### Rolling out on one host

Several Core instances on one host behind a load balancer that probes `/api/v1/ready`: the schema first,
then one instance at a time, each out of rotation before it stops and back in before the next goes. The
schema change is additive (DB.md, "Expand only while a rollout runs"), so the instances still on the old
release keep working meanwhile. Across several hosts the same order is phis-host's to run.

```bash
#!/usr/bin/env bash
# Instances as "<systemd unit> <instance id> <port>"; the ids are what `phis instance list` shows.
set -euo pipefail
INSTANCES=("phis@prod-a web1:/srv/phis/stages/prod-a 5301" "phis@prod-b web1:/srv/phis/stages/prod-b 5302")

phis schema apply                 # additive only; old instances keep serving
phis addon migrate                # Add-on schemas, additive as well
for entry in "${INSTANCES[@]}"; do
  read -r unit id port <<<"$entry"
  phis instance drain --id "$id"  # /api/v1/ready answers 503 within two seconds
  sleep 10                        # the load balancer's probe interval plus in-flight requests
  systemctl restart "$unit"
  until curl -fsS "http://127.0.0.1:$port/api/v1/ready" >/dev/null; do sleep 2; done
done
phis addon reconcile              # the registry follows the release now serving everywhere
phis instance list                # exit 0: one release and one Add-on set serve
```

### `phis instance prune [--forget-after <seconds>]`

Deletes rows of instances silent for longer than `--forget-after` seconds (default `2592000`, 30 days).

## Common tasks

| Task | Commands |
| --- | --- |
| First installation | [INSTALL.md](./INSTALL.md) |
| Upgrade the server | install the new release, `phis schema apply`, `phis addon check`, `phis addon migrate`, `phis addon reconcile`, restart, `phis site check --key <site>` |
| Create a Site | `phis site add`, `phis site admin`, `phis init`, `phis update` ([INSTALL.md](./INSTALL.md#5-create-a-site)) |
| Update a Site to a new scaffold or `@phis/ui` | raise the version in the Site (`npm install @phis/ui@<version>`), `phis update <site>`, deploy the new release, restart ([INSTALL.md](./INSTALL.md#11-updating-later)) |
| Add a Module to a Site | `phis module add`, `phis update <site>`, deploy, activate in the Builder ([INSTALL.md](./INSTALL.md#9-add-modules)) |
| Install an Add-on | `phis addon install`, `reconcile`, `migrate`, `enable`, `reconcile`, `phis addon site --enable` ([INSTALL.md](./INSTALL.md#10-add-add-ons)) |
| Remove an Add-on | `phis addon site --disable` per Site, `addon disable`, `addon reconcile`, `addon remove`, then `addon purge` to discard data |
| Reset a forgotten Site admin password | `phis site user --site <site> --email <email> --password <pw> --overwrite` |
| Reset an operator password | `phis operator passwd --email <email> --password <pw>` |
| Take a server instance out of rotation | `phis instance drain --id <id>` |
| Roll out a release on one host with several instances | [Rolling out on one host](#rolling-out-on-one-host) |
| Remove a stage | `phis stage remove --local-db --backup <file>` to see the plan, then again with `--force`; `apt purge phis` once no stage is left ([README.Debian](../debian/README.Debian)) |

## Payment profiles

Core owns merchant profiles and explicit consumer grants. The CLI uses only installed Provider
artifacts; no profile file can select a package import or supply a credential value.

Before the first profile: apply the Core schema with `phis schema apply`. It creates the Payment
tables, but it does not change a table that already exists, so a database whose
`phis.addon_event_outbox` predates Payments needs that table's new columns and constraints added by
hand before a Payment consumer is admitted ([DB.md](../DB.md#payment-execution)).
Then install and enable the Provider Add-on, enable it for the Site that will take payments
(`phis addon site --enable`), and store its credentials with `phis secret set`, passing the value on
stdin rather than on the command line.

```bash
phis payment profile list --site demo
phis payment profile add --site demo --file /protected/path/stripe-sandbox.json
phis payment profile set --site demo --file /protected/path/stripe-sandbox.json
phis payment profile probe --site demo --key stripe-sandbox --currency CHF,EUR
phis payment profile enable --site demo --key stripe-sandbox --currency CHF,EUR
phis payment profile retire --site demo --key stripe-sandbox
phis maintain --task payments --dry-run
phis maintain --task payments
```

Add/set file (references only; its policy names must exist in the installed consumer manifest):

```json
{
  "key": "stripe-sandbox",
  "providerKey": "@phis/stripe/stripe",
  "mode": "test",
  "credentialReferences": {
    "apiKey": "site:demo:addon:@phis/stripe:stripe-sandbox-api",
    "webhookSecret": "site:demo:addon:@phis/stripe:stripe-sandbox-webhook"
  },
  "grants": [{
    "consumerAddonId": "@example/shop",
    "operations": ["read", "create", "complete", "refresh", "capture", "cancel", "refund"],
    "merchantActions": {
      "capture": { "requires": [], "jobs": [], "events": [] },
      "cancel": { "requires": [], "jobs": [], "events": [] },
      "refund": { "requires": [], "jobs": [], "events": [] },
      "profileRefresh": { "requires": [], "jobs": [], "events": [] }
    }
  }],
  "observers": [{ "observerAddonId": "@example/payouts" }]
}
```

The consumer must require `payments:v1` and declare `payment.changed`. `observers` is required (empty where
nobody observes); an observer's manifest must ask (`payments.observe`) and require `payments:v1`. It is told of
and reads every payment of the profile and does nothing else ([PAYMENTS.md](../PAYMENTS.md#4-consumer-capability)). `subscriptionEnd`,
`subscriptionPrice` and `profileRefresh` are optional; absent, nobody may take that action.
`profileRefresh` is who may make Core ask the Provider again for the profile's reach
(`refreshProfileReach`, [PAYMENTS.md](../PAYMENTS.md#14-profile-reach)), such as a Shop's manager. Empty merchant policies permit
only an authenticated operator or the Admin, within that consumer/profile grant. Add starts disabled;
set preserves the pinned merchant/provider/mode, increments the revision and disables new creation
until reprobed/enabled. Changing provider, account or mode requires a new key. Retired keys are not
reused, but existing payment evidence and reconciliation remain available. No profile delete or
financial purge is offered. Grant removal hides existing records from that consumer without deleting
financial evidence.

Probe is read-only against the PSP and records merchant identity/mode/method features; a changed
merchant or mode fails closed. `--currency` is required and names one or more currencies, comma-separated
(`CHF,EUR`); there is no default. The Provider is asked per currency, once under `final`/`none` and then once
per further pricing policy its methods declare, each in both usages, and every currency is answered before
any is recorded, so a currency in which it offers no method refuses the command (`method_unavailable`) and
records nothing. Each currency is recorded beside the ones recorded before (`payment_profiles.features`, one
recording per policy; the JSON answer's `features`); a currency not named keeps its recording. What a consumer
reads as the profile's features and the collection mode a plan would get in a currency (`profileFeatures`,
`chooseCollection`) is this recording, so a profile is probed in every currency a consumer sells in. Enable
probes again and requires every ready serving instance (the
existing 90-second readiness window) to carry the installed Provider version and Core Payment
capabilities. It cannot establish that a webhook endpoint is reachable. Configure the separate
Stripe endpoint signing secret and validate real notification delivery before relying on fulfilment.

When `phis addon migrate` or `phis addon reconcile` registers a new release of a payment Provider Add-on
(after `phis addon upgrade`), every enabled profile it serves is probed again in each currency it was last
recorded in. A profile or currency that cannot be asked -- a missing secret, a Provider that does not
answer, another merchant -- keeps what was recorded before and is reported as a warning (`paymentFeatures`
in the JSON output); the command itself still succeeds.

Before v1 the recording has one shape. A profile recorded before phis-contracts 0.9 held `methods` (a probe
per currency); the column is replaced by `features` by hand ([DB.md](../DB.md#existing-databases-phis-contracts-09-owner-2026-11-27))
and the profile is probed again with every currency it serves.

The maintenance task selects at most 100 unresolved payments, reconciles stored remote commands and
reports unavailable/concurrent claims. Dry-run changes nothing and makes no Provider calls. Retries
never switch Provider/account or generate replacement financial commands. No polling timer is added.

## Products

Core keeps the Site's product directory ([`products:v1`](../SERVER_ADDONS.md#productsv1)): what a Site has
that somebody can hold, who supplies it, and in what state it is. Suppliers register their products; `phis
product` is the operator's side: reading them, releasing a publisher's product, locking, unlocking and
withdrawing. `--site <site key>` is required on every subcommand. The CLI writes the database rows,
including the `product.changed` outbox rows; the running server delivers them.

```bash
phis product list --site demo [--supplier @acme/licenses] [--publisher <reference>] \
  [--state active[,withdrawn,...]] [--unreleased]
phis product show --site demo --product @acme/licenses:pro
phis product release --site demo --product @acme/licenses:pro
phis product lock --site demo --product @acme/licenses:pro
phis product unlock --site demo --product @acme/licenses:pro
phis product withdraw --site demo (--product @acme/licenses:pro | --supplier @acme/licenses | --publisher <reference>)
phis product deliverer release --site demo --product @acme/licenses:pro
```

- `list` shows every product of the Site in every state, one line each: id, state, type, title, publisher,
  and whether it is released, has terms pending release, or has a supplier that is switched off. `--state`
  takes one or several of `draft`, `active`, `withdrawn`, `locked`. `--unreleased` shows what waits for the
  operator: publisher's products not yet released, and released ones with pending terms.
- `show` prints one product with its terms (sale, free, whether an account is required, parts), pending terms,
  its deliverer and which Add-ons attached attributes. `list` names a product's deliverer (`delivered by
  @acme/keys`) where one claimed it.
- `deliverer release` releases the claim an Add-on made on the product's delivery by reporting it first with a
  manifest that declares it delivers (`PhisProduct.deliverer`, [`entitlements:v1`](../SERVER_ADDONS.md#entitlementsv1)):
  the supplier reports again until the next declaring Add-on that reports claims it; the reports made stay.
  It owes `product.changed`; a product nobody claimed is answered `No change`. Admin and Accountant do the same
  in Accounting (`POST /api/site/accounting/products/{id}/deliverer/release`, docs/API.md).
- `release` releases a publisher's product, or applies the pending terms of a released one; the Site's own
  product needs none and the command says so. A product cannot be `active` before it is released.
- `lock` stops every entitlement entry for the product from counting while it is locked -- a locked bundle
  gives none of its parts, a locked part is held through no bundle -- and refuses the supplier every move. `unlock` takes it to `withdrawn`: the state before the lock is not kept, and the
  supplier can move it on.
- `withdraw` takes one product, or every active product of a supplier or of a publisher, out of sale; holders
  keep what they have. A single product may be in `draft` or `active`; a locked one is unlocked first.
- Core also moves products by itself: when `phis addon site --enable` or `phis addon reconcile` registers
  the products a manifest declares (`active`, withdrawing what a manifest stopped declaring), and when a
  supplier is switched off or removed (its active products are withdrawn) or back on (exactly those return).
  Both commands list what they did. A sync leaves a product's picture and icon alone (the manifest names neither) and
  changes nothing, not even `version`, where the declaration is the same as the stored product.

## Entitlements

Core keeps who holds which product ([`entitlements:v1`](../SERVER_ADDONS.md#entitlementsv1)). `phis
entitlement` manages which sources the Site allows to write, and writes entries by hand with the source
`@phis/server`. What can be held is the product directory: `phis product list`. `--site <site key>` is
required on every subcommand. The CLI writes the database rows, including the `entitlement.changed` outbox
rows; the running server delivers them.

```bash
phis entitlement source list --site demo
phis entitlement source allow --site demo --source @acme/shop (--all-products | --suppliers @acme/licenses[,...])
phis entitlement source deny --site demo --source @acme/shop
phis entitlement list --site demo --user 42 [--product @acme/licenses:pro]
phis entitlement grant --site demo --user 42 --product @acme/licenses:pro --reference support-case-17 \
  [--ends 2027-01-01T00:00:00Z] [--quantity 3]
phis entitlement revoke --site demo --product @acme/licenses:pro --reference support-case-17
phis entitlement delivery --site demo --entry 1234 --product @acme/domains:ch --state delivered \
  [--page <Page reference> --label "Your domains"]
phis entitlement group-rule list --site demo [--group 17] [--product @acme/app:beta]
phis entitlement group-rule set --site demo --group 17 --product @acme/app:beta
phis entitlement group-rule remove --site demo --group 17 --product @acme/app:beta
```

- `source allow` allows an installed Add-on to write entitlements, for every product (`--all-products`) or
  for the products of exactly the suppliers named (`--suppliers`, comma-separated), and replaces what was
  allowed for that source before; the row records no granting user (the operator). `source deny` takes the
  leave back; entries the source wrote stay. `source list` shows one line per source. A supplier needs no
  row for its own product that carries `Free`.
- `list` shows one user's entries on the Site, every source's: product, source, reference, start and end
  (for an entry bound to a subscription, the end of its latest paid period, and the subscription's id),
  quantity, flags and its standing now (`valid`, `not-started`, `ended`, `revoked`, `suspended`,
  `product-locked` -- the last while its product is locked or gone), the entry it replaces, its delivery
  reports, and its entry id (what `delivery` takes). A
  user id that names no account is refused with `No such user at <site>.` (exit code 1, like the other
  not-found answers), and `list` leaves no subject behind for it. More than 500 entries are refused, never
  cut: name one `--product`.
- `grant` writes an entry with the source `@phis/server`. The user must exist (else `No such user at <site>.`)
  and be an active member of the Site, the
  product must exist and be `active`, `--quantity` is required exactly when the product is counted, and
  `--ends` must be an ISO instant in the future. The operator's entry is never bound to a subscription; that is a source's own. Granting the same `--reference` again answers the first
  entry and writes nothing. `revoke` revokes the `@phis/server` entry of that product and reference.
- `delivery` reports by hand how far one entry is delivered (`pending`, `delivered`, `failed`) for its own
  product or a part of the bundle it is on: a product no Add-on delivers -- a domain registered by staff -- or a
  correction of what an Add-on reported. Staff report whatever Add-on claimed the product, and claim nothing;
  the row records `@phis/server` as reporter and no user (the operator at the shell). `--page` and `--label`
  together set the link the person finds it at (a Page reference, never a Site path; a Site Page must be one of
  this Site), and a report without them removes the link. It owes `entitlement.changed` where it changed
  something. The entry id is the one `list` answers. Admin and Accountant report the same in Accounting
  (`POST /api/site/accounting/entitlements/{entryId}/delivery`), recorded as themselves.
- `group-rule` manages group rules ([`entitlements:v1`](../SERVER_ADDONS.md#entitlementsv1), "Group rules"):
  the members of a group -- directly or through nested groups -- hold a product while they are members. `set`
  writes a rule on any group of the Site (`--group`, its id) for any product the Site has; the group must be in
  service and the product `active`, and setting an existing rule changes nothing. A new rule gives every member
  an entry at once (source `@phis/server`, reference `group-rule:<rule>:<subject>`, origin `group`, no end,
  quantity 1 on a counted product). `remove` ends the rule and revokes every entry it gave; what the same people
  hold otherwise stays. Joining, leaving, nesting and retiring follow by themselves. The rule records
  `@phis/server` and no user (the operator at the shell). `list` shows the Site's rules, narrowed to a group or
  a product. With `--json`: `list` answers `{ ok, action: "entitlement.group-rule.list", site, rules }`, `set`
  and `remove` `{ ok, action, site, rule, changed }` -- each rule `{ id, siteId, groupId, product, setBy,
  setByUserId, createdAt }`, `rule` `null` where `remove` found none. The `entitlement.changed` events are
  written to the outbox by the command and delivered by the running server. An entry a rule gave is the
  group's: `revoke` does not reach it, and `grant` refuses a reference starting with `group-rule:`. `list`
  shows such an entry with `by group <id>`.

## Billing

Core keeps the Site's billing documents and number series (`billing:v1`, [PAYMENTS.md](../PAYMENTS.md) section
16). `phis billing` allows the Add-ons that issue documents, defines number series (the Accounting page
"Number series" does the same for an Accountant at Manager on `@phis/server/core:accounting` and for the Admin), lists and retries documents, and selects the Site's
billing renderer. `--site <site key>` is required on every subcommand.

```bash
phis billing source list --site demo
phis billing source allow --site demo --addon @phis/invoices --kinds invoice,credit-note,reminder
phis billing source deny --site demo --addon @phis/invoices
phis billing series list --site demo
phis billing series preview --site demo --template 'PHI-{YY}{xxxxx}' --reset yearly
phis billing series add --site demo --key invoice --label "Invoices" --template 'PHI-{YY}{xxxxx}' --reset yearly \
  --kinds invoice,credit-note,reminder --sources @phis/invoices
phis billing series edit --site demo --id <series id> [--label <text>] [--kinds <...>] [--sources <@a/b,...>]
phis billing series close --site demo --id <series id>
phis billing series add --site demo --key customer --label "Customer numbers" --template 'DEM-{YY}{xxxxx}' --reset yearly
phis billing documents list --site demo [--failed] [--limit 50]
phis billing documents retry --site demo --id <document id>
phis billing renderer show --site demo
phis billing renderer set --site demo --provider @phis/billing-pdf/renderer [--logo-asset <asset id|none>] [--accent <#rrggbb|none>]
phis billing renderer probe --site demo
phis billing renderer clear --site demo
phis billing renderer retry --site demo --document <document id>
```

- `source allow` allows an installed Add-on to issue the kinds named, at most those its manifest declares in
  `billing.issues`, and replaces what it was allowed before; `deny` takes the leave back, its documents stay.
- A template is literal text (`A-Z a-z 0-9 - _ / .`), exactly one serial `{x...}` -- its `x` are a minimum width
  and the serial keeps counting past it -- and at most once each `{YYYY}`, `{YY}`, `{MM}` (the issue date in the
  Site's time zone; the month never resets). `--reset yearly` needs a year in the template. `preview` answers
  the number the next issue would get now. Once a series has numbered a document its key, template and reset
  never change and its kinds only grow; a new template is `series add` with the same key and `--replaces <id>`,
  which closes the old series in the same step. `--sources` names installed, enabled Add-ons whose manifest
  declares `billing.issues`; `add` and `edit` say which of the three a refused one lacks.
- The key `customer` is the Site's customer number series: no `--kinds`, no `--sources`, nothing is issued
  from it. Each member is numbered from its open series once -- when they become a member, or when an invoice
  is issued to them first -- and keeps the number; a new template (`--replaces`) numbers only those without
  one. `phis site add` starts every Site with `<KEY>-{YY}{xxxxx}`, yearly (the first three letters and digits
  of its key); members who joined before a Site had one get theirs from
  [`phis site customer-numbers assign`](#phis-site-customer-numbers-assign---key-k-site-key---dry-run).
- `documents list` shows the newest documents (`--failed`: those whose fetching from the Provider was given
  up); `documents retry` makes a failed Provider's document `pending` again and starts its collection task
  over -- the server's job `payments.records.collect` asks the Provider at its next run. A document waiting for
  its rendering shows the reason of the last failed attempt.
- `renderer set` selects the installed Add-on that declares the provider key as a billing renderer
  (`@phis/server/service/billing-renderer`) for documents issued with `file: "render"`: it must be enabled,
  built for this release's interface and ready on the Site; it is probed at once and the probe recorded
  (`application/pdf` required), and the words it declares are recorded in the Site's translation store under
  `<addonId>: billing document` (a word the renderer qualifies per jurisdiction under `<addonId>: billing
  document, <qualifier>`, such as `Germany`), so they can be translated (Editor > Translations, `phis
  translations export|import --site`) before the first document is printed; a word the store cannot keep is
  named. A document's look comes from the Site's published Theme: its primary colour is the accent, its brand
  logo for light backgrounds the logo (a PNG or JPEG; an SVG logo is not printed and the seller's name stands
  in its place). `--logo-asset` (a PNG or JPEG Asset of the Site's Media library of at most 1 MiB) and
  `--accent` (a `#rrggbb` colour) override the Theme; either left out keeps what was set, `none` follows the
  Theme again. `show` prints the selection (the probe with the number of its words), the logo and accent a
  document gets and where each comes from, and every installed renderer; `probe` asks the
  selected one again and records its words as `set` does; `clear` removes the
  selection (issuing with `render` is refused from then on, and documents already waiting keep waiting with
  the reason shown); `retry` asks a waiting document's rendering at the next run of `billing.documents.render`.

## Tax profiles and rates

Core calculates, records and reverses the tax of a sale (`taxes:v1`, [TAXES.md](../TAXES.md)). `phis tax` sets
up tax profiles and their grants, keeps a rates profile's registrations and rate table (every change proposed
and confirmed, the operator being the person who decides), orders the Site's rate sources, and reads the
ledger. `--site <site key>` is required on every subcommand. A tax service's or rate source's credential is read
as a payment Provider's is (`secrets.encryptionKey`).

```bash
# A rates profile of Core's own engine: live, no credentials, no Add-on.
echo '{"key":"rates","providerKey":"@phis/server/taxes/rates","mode":"live","homeCountry":"CH"}' > /protected/path/rates.json
phis tax profile add --site demo --file /protected/path/rates.json
phis tax registrations add --site demo --profile rates --jurisdictions CH --kind domestic --tax-id "CHE-123.456.788 MWST" --from 2024-01-01
phis tax rates propose --site demo --profile rates --kind open --country CH --category '*' --taxability taxable --rate 8.1 \
  --jurisdiction CH --label MWST --from 2024-01-01 --flags sourced
phis tax rates confirm --site demo --change <change id>
phis tax profile enable --site demo --key rates
phis tax profile grant --site demo --key rates --addon @phis/shop --operations calculate,record,reverse,read

phis tax rates list --site demo --profile rates [--on 2026-06-01 | --all]
phis tax rates propose --site demo --profile rates --kind replace --row <row id> --from 2027-01-01 --rate 8.5
phis tax rates propose --site demo --profile rates --kind close --row <row id> --to 2026-12-31
phis tax rates changes --site demo [--profile rates] [--state proposed]
phis tax rates reject --site demo --change <change id> --reason "Not yet in force"

# Rate sources: Add-ons of the service kind tax-rates, in one order per Site.
phis tax sources add --site demo --key tedb --provider @acme/tedb/rates [--credentials token=<reference>] [--position 1] [--accept-billed]
phis tax sources order --site demo --keys tedb,stripe
phis tax sources schedule --site demo --every-days 7
phis tax sources sync --site demo
phis tax rates import --site demo --profile rates --source tedb --preset eu-oss [--from 2026-01-01] [--sourced] [--yes]

phis tax journal --site demo [--profile rates] [--from 2026-01-01] [--to 2026-03-31] [--test]
phis tax report --site demo --from 2026-01-01 --to 2026-03-31 [--profile rates] [--csv]

# The tax Core records for payments under stated: failed (default) or pending recordings, and Retry.
phis tax recordings --site demo [--state failed|pending|done] [--limit 100]
phis tax recordings retry --site demo --payment <payment id> [--refund <refund id> | --capture]
```

- `profile add|set` takes a JSON file `{ key, providerKey, mode, homeCountry, credentialReferences? }`. A tax
  service's `providerKey` is one an installed Add-on declares under `@phis/server/service/taxes`, its references
  point into that Add-on's Site secrets. Another engine, account or mode is a new profile; `set` raises the
  revision and disables the profile. `probe` records what the engine declares (a rates profile: what its table
  says), `enable` probes and checks every ready instance serves `taxes:v1`, `disable` stops new calculations,
  `retire` is for good -- both still reverse their transactions.
- `profile grant` names the operations (`calculate` includes `validateTaxId`) and, with `--refresh-requires`
  (levels and duties of the consumer's ladder, any one admits), `--refresh-jobs` and `--refresh-events`, who may refresh the profile's features; the Add-on must require
  `taxes:v1`. `revoke` takes the grant back.
- A taxable row needs a registration of its jurisdiction on all its dates; one registration per jurisdiction (an
  OSS registration: one per member state, `--jurisdictions` takes a list). `registrations end` is refused while a
  taxable row depends on it.
- Nothing of the table changes on `propose`. `confirm` applies the change (`--from` corrects the date): `replace`
  closes the row the day before and opens the new one; a change that lies in the past says how many sales were
  recorded at the old row since. Rows are never edited and never deleted. `--flags` names `reverse-charge` and
  `sourced` (`none` clears them on `replace`).
- `sources add` probes the source first; a source that bills each question is added only with `--accept-billed`,
  after the line that says how many jurisdiction-and-category pairs a run asks. `sync` is "Check now": the
  server's job `taxes.rates.sync` asks on the schedule. Differences become proposals; `rates changes --state
  proposed` lists them. `rates import` shows a preset's rows and writes them only with `--yes`.
- `journal` lists live transactions newest first (`--test` the test ones); `report` sums the live ledger per
  profile, jurisdiction, rate, currency and taxability, sales and reversals apart, in the sale's currency.
- `recordings` lists the `tax` record tasks of payments under `stated` (PAYMENTS.md section 15): the sale Core
  records at a capture, a refund's reversal. A task fails at once when the engine refused (`last_error` names
  the code) and after 14 days when a tax service never answered. `retry` starts the payment's failed ones (or
  only the capture's, `--capture`, or one refund's) again; the server's `payments.records.collect` records them
  at its next run, under a new attempt, posted when the capture or refund happened.
