# Installing PhiS

This walkthrough takes a fresh Linux host to a running `@phis/server` with one Site, in order. Every
command is described in [CLI.md](./CLI.md); the configuration keys are listed in
[README.md](../README.md).

The examples use:

| Placeholder | Example |
| --- | --- |
| PhiS root (stage) | `/srv/phis/stages/prod` |
| server address | `http://127.0.0.1:5301` (the Debian package's port; use yours) |
| Site key | `acme` |
| Site source path | `/srv/phis/sites/acme` |
| Site instance path | `/srv/phis/sites/acme/current` |

Run `phis` with `--root /srv/phis/stages/prod`, or export `PHIS_ROOT=/srv/phis/stages/prod` once; the
examples below assume the variable is exported.

### The short way: `phis install`

On a host with the Debian package, one command does steps 2 to 4 and the server's web server:

```sh
sudo apt install phis              # makes the keys and opens the setup window for an hour
sudo phis install                  # asks: in the browser, or completely here
```

`phis install --mode full` creates the database on the local PostgreSQL as `postgres` (or through
`--admin-uri`), creates the media root `/srv/phis/media` and the Site root `/srv/phis/sites` for the `phis`
account (what `media.local.rootDir` and `sites.sourcePathRoot` name), asks for the sender (`--email-from`, written to `email.from`), applies the
schema, creates the first operator (a password left empty is generated and shown
once), optionally a first Site with its administrator, and with `--domain <host>` writes and enables the
proxy file when Apache or nginx is installed. It leaves the setup closed, starts `phis@prod.service` and
checks `/operator/login` through the proxy. Once a sender is set it offers a test email (`phis email test`). Every step looks first and skips what exists, so running it
again only fills gaps; every question has a flag ([CLI.md](./CLI.md#phis-install)), so it also runs
unattended. HTTPS is a separate, deliberate step once DNS points at the host:
`phis proxy tls --domain <host> --email <you>` ([section 8](#the-servers-own-web-server)). A proxy that
step put on HTTPS stays on HTTPS when `phis install` runs again for the same domain and web server.

`phis install --mode browser` does only what the browser cannot -- the keys, the same two directories,
the database with `--local-db` or `--admin-uri` and the sender with `--email-from` -- opens the setup window, starts the service and prints the SSH tunnel to
reach `/setup` ([the setup pages](#alternative-the-setup-pages)).

The sections below are the same installation step by step, and what a host without the package follows.

1. [Prerequisites](#1-prerequisites)
2. [Install the server and configure the PhiS root](#2-install-the-server-and-configure-the-phis-root)
3. [Create the database schema](#3-create-the-database-schema)
4. [Start the server and create the first operator](#4-start-the-server-and-create-the-first-operator)
5. [Create a Site](#5-create-a-site)
6. [Scaffold the Site](#6-scaffold-the-site)
7. [Install, build and run the Site](#7-install-build-and-run-the-site)
8. [Web server and service units](#8-web-server-and-service-units)
9. [Add Modules](#9-add-modules)
10. [Add Add-ons](#10-add-add-ons)
11. [Updating later](#11-updating-later)

## 1. Prerequisites

- **Node.js 24.21.0** or later, for the server, the CLI and every Site. Earlier releases leak memory
  under React Flight rendering and run out of memory under load. `@phis/server` declares
  `"engines": {"node": ">=24.21.0"}`, a generated Site the same, the Debian package depends on
  `nodejs (>= 24.21.0)`, and the server's setup page fails its Node check below that. Neither Debian 13
  (trixie) nor Ubuntu 24.04 (noble) ships Node 24 or later in its own archive; install it from
  [NodeSource](https://github.com/nodesource/distributions) first, whose `nodejs` package satisfies that
  dependency. Node 26 is the recommended line (NodeSource `node_26.x`, which releases are built and
  tested on); 24.21 stays the minimum and is tested as well. Without it `apt install phis` stops on the unmet dependency, because noble's own `nodejs`
  is 18; a host whose NodeSource Node is older than 24.21 gets it upgraded along with the package, and
  services already running on the old Node keep it until they restart.
- **No package manager for the server itself** when it is installed from the Debian package or the
  package tarball: the server and the `phis` CLI run on Node alone. **pnpm** is needed only to build the
  server from source (the release builds with pnpm 11; `@phis/server` names pnpm in `devEngines`, so npm
  refuses to run the repository's own scripts).
- **`phis-site` on every Site host** (npm package `@phis/site-cli`, `npm install -g @phis/site-cli`): it
  creates, builds and runs the Sites (step 6). `phis` and the Debian package do none of that.
- **A package manager for each Site**, which `phis-site` runs in the Site's directory: **npm** by default for
  a new Site, or yarn, bun or pnpm if the Site uses one (`--package-manager`, else the Site's
  `packageManager` field or lockfile).
- **`polkitd`** on a Site host, so the Site's account may restart its units and start its build.
- **PostgreSQL** with the `pg_trgm` extension available (Debian: part of the `postgresql`
  package). `pg_trgm` is a trusted extension, so a role with `CREATE` on the database can install it.
- A **reverse proxy** (nginx or Apache) for TLS and public host names.
- A system account the services run as, e.g. `phis`, owning the PhiS root, the Local media root and
  the two Site roots. `phis install` creates the three for the owner of the stage's `config/`.
- Outbound SMTP relay reachable from the server (`email.smtp.targets`), if the Sites send mail.

Create the two database roles and the database. The serving role owns the Core schema `phis`; the
migration role owns the schemas of server Add-ons. Both need `CREATE` on the database.

`phis db bootstrap` does this, once the server is installed — step 2 below, after which:

```sh
phis db bootstrap --local --name prod          # PostgreSQL on this host, run as root
phis db bootstrap --admin-uri postgres://<admin>@<host>:5432/postgres --name prod
```

`--local` runs the statements through `psql` as `postgres` over the local socket, so no administrative
role with a password is needed; the connection strings it writes use `127.0.0.1` and the cluster's port.

It creates `phis_prod`, `phis_prod_user` and `phis_prod_migrator`, generates a password for each, and writes
both connection strings into `config/phis-runtime.json`, so step 2's table does not ask for them again
([CLI.md](./CLI.md#phis-db-bootstrap---admin-uri-postgres-uri)). `--admin-uri` is a connection allowed to
create databases and roles, and it must name a host; it need not be a superuser.

By hand, equivalently:

```sql
CREATE ROLE phis_prod_user LOGIN PASSWORD '<serving password>';
CREATE ROLE phis_prod_migrator LOGIN PASSWORD '<migration password>';
CREATE DATABASE phis_prod OWNER phis_prod_user;
GRANT CREATE ON DATABASE phis_prod TO phis_prod_migrator;
```

## 2. Install the server and configure the PhiS root

### From source

The repository builds as a package of its own, the way the release workflow builds it
(`.github/workflows/release.yml`). It carries no lockfile and no `pnpm-workspace.yaml`; its one sibling
dependency, `@phis/contracts`, comes from npm at the version `package.json` names. It needs Node 24.21 or
later and pnpm 11. Write the workspace file the release writes -- it allows the native build scripts and
exempts the `@phis` packages from pnpm's minimum release age -- then install, build the server and
bundle the CLI:

```sh
git clone https://github.com/phis-dev/phis-server.git && cd phis-server
printf 'allowBuilds:\n  argon2: true\n  esbuild: true\n  sharp: true\n  unrs-resolver: true\nminimumReleaseAgeExclude:\n  - "@phis/*"\n' > pnpm-workspace.yaml
pnpm install --no-frozen-lockfile
pnpm build                                     # next build
pnpm build:cli                                 # dist/phis.mjs, which ./phis prefers
```

Run the CLI as `pnpm phis ...` or `./phis ...` from the `phis-server` directory
([CLI.md](./CLI.md#running-the-cli)).

### From the Debian package

The package is published to the apt repository on `apt.phisys.com` for Debian 13 (trixie) and Ubuntu
24.04 (noble), on `amd64` and `arm64`. Every release lands in the `testing` channel; `stable` receives a
release once it is promoted. Add the repository and its signing key, then install:

```sh
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://apt.phisys.com/repo-signing-key.asc \
  | sudo gpg --dearmor -o /etc/apt/keyrings/phisys-archive-keyring.gpg
echo "deb [signed-by=/etc/apt/keyrings/phisys-archive-keyring.gpg] https://apt.phisys.com/testing $(. /etc/os-release && echo "$VERSION_CODENAME") main" \
  | sudo tee /etc/apt/sources.list.d/phisys.list
sudo apt update
sudo apt install phis
```

The same packages are attached to each GitHub release, as
`phis_<version>-<revision>+<distribution>_<arch>.deb` (for example `phis_0.2.7-1+trixie_amd64.deb`),
for a host that installs without the repository (`sudo apt install ./phis_<...>.deb`). Debian 12
(bookworm) is not served: its glibc is older than the one the package is built against.

The package installs the server to `/usr/lib/phis/server`, the CLI to `/usr/bin/phis`, creates the
`phis` user and the stage `/srv/phis/stages/prod` with an empty `config/phis-runtime.json`, a link to
the packaged `phis-config.json` (`/usr/share/phis/phis-config.json`), and `.env` holding `PORT=5301`, `HOSTNAME=127.0.0.1` and a generated
`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`. The service is `phis@prod.service`. The server address is then
`http://127.0.0.1:5301`. `/usr/bin/phis` operates on `/srv/phis/stages/prod` unless `--root` or
`PHIS_ROOT` names another stage ([CLI.md](./CLI.md#running-the-cli)).

The package makes `config/phis-runtime.json` and `.env` mode `0600`, owned by `phis:phis`, and sets that
again on every upgrade, because both hold secrets. An ordinary user therefore cannot run the CLI against
the stage: run it as the service account, `sudo -u phis phis ...`, or as root. A write as root keeps the
file's owner and group, so the server can still read it afterwards; the CLI creates the file mode `0600`
whoever runs it. Continue with the configuration below.

### From the package tarball

`@phis/server` is not on npm; the Debian package is the release (README, "Distribution"). The tarball
`pnpm package:pack` builds carries the same standalone server, the same operator CLI and the same schema
file as the Debian package, with the runtime dependencies resolved by npm instead of copied in beside them.
It has not been installed on a real host yet. What it
does not carry is the machine: no service account, no stage, no service unit, no proxy configuration, and no
generated `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` -- which production requires and every Instance of one
installation has to share. Take those from [debian/](../debian/) where the installation needs them.

```sh
npm install -g ./phis-server-<version>.tgz
phis --help                          # the bin wrapper names the application root the CLI reads
```

The server is the standalone `server.js` in the package directory:

```sh
PHIS_ROOT=/srv/phis/stages/prod PORT=5301 HOSTNAME=127.0.0.1 \
  NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=... \
  node "$(npm root -g)/@phis/server/server.js"
```

`npm install` warns that it did not run `argon2`'s install script. It is not needed: both native packages
ship prebuilt binaries, and hashing and image processing work from the installed tarball as it is. Continue
with the configuration below.

### The PhiS root

The PhiS root is the directory the server and the CLI read `config/` from. The server takes it from
`PHIS_ROOT`, and in production falls back to `/srv/phis/stages/prod`. Create it, owned by the
service account:

```sh
install -d -o phis -g phis /srv/phis/stages/prod/config
```

| File | Action |
| --- | --- |
| `config/phis-config.json` | Copy from `phis-server/config/phis-config.json` and adjust. On Debian it is a symbolic link to the packaged `/usr/share/phis/phis-config.json`, which an upgrade replaces: put a change in `phis-runtime.json`, whose values override it, or replace the link with a copy of your own, which the package then leaves alone. |
| `config/phis-runtime.json` | Create; start from `phis-server/config/phis-runtime.example.json` (Debian: `/usr/share/doc/phis/examples/`). Contains secrets: mode `0600`, owned by the service account. |
| `config/phis-addons.json` | Optional; `phis addon install` creates it. |

In `phis-config.json`, check at least:

| Key | Why |
| --- | --- |
| `translation.supportedLocales`, `translation.sourceLocale` | `phis site add` accepts only supported locales. |
| `sites.sourcePathRoot`, `sites.basePort` | Default Site source path and port (`basePort + site id`). A release runs from the link `current` in the source directory. |
| `sites.staticPoolPathRoot`, `sites.staticPoolReleases` | Where each Site's static pool lies (`<root>/<key>`; unset: `<source path>/static-pool`) and how many of the newest releases it keeps beside the running ones (1 to 50, default 3). The web server sends `/_next/static/` from there (`phis-site static`). |
| `media.local.rootDir` | Where the Local Storage Profile writes media; default `/srv/phis/media`. |
| `email.from`, `email.fromName`, `email.smtp.targets` | Outbound mail. `email.from` has no default, and nothing can be mailed until it is set; `phis setup status` warns. `phis email test --to <you>` (or "Send test email" under Infrastructure in the operator console) sends one message by exactly that path and prints each target's outcome. |
| `email.smtp.auth.user`, `email.smtp.auth.password` | Login to the SMTP relay, for an installation without a local mail server. Both or neither (`phis config validate` refuses one alone). |

Sending through a remote relay such as `mail.example.com:587` takes this in `phis-runtime.json`:

```json
"email": {
  "from": "no-reply@example.com",
  "smtp": {
    "targets": ["mail.example.com:587"],
    "secure": false,
    "auth": { "user": "no-reply@example.com", "password": "<password>" }
  }
}
```

With `auth` set the login is only sent over an encrypted connection: on port 587 STARTTLS is required and
the send fails when the relay does not offer it; `"secure": true` (port 465) encrypts from the start;
`ignoreTls: true` together with `auth` is refused. The certificate is checked as before (not for
`127.0.0.1`/`localhost`, unless `tlsRejectUnauthorized` says otherwise). One login serves every entry of
`targets` and every Site; per-target or per-Site credentials do not exist. The password stays in
`phis-runtime.json` (readable by its owner alone) and is not shown by the operator console. Check it with
`phis email test --to <you>`.

The defaults of the two directories are this layout: `/srv/phis/media` and `/srv/phis/sites`, shared by every stage of a host. An installation set up with the earlier defaults
(`/var/phis/media`, `/opt/phis/sources`, `/var/www/phis/sites`) names its paths in `phis-runtime.json`.
`phis install` and `phis site add` create a missing one for the owner of `config/` (mode
`0750` for media, `0755` for the Site root); without them, as root:

```sh
install -d -o phis -g phis -m 0750 /srv/phis/media
install -d -o phis -g phis -m 0755 /srv/phis/sites
```

In `phis-runtime.json`, set the values the server needs. `phis db bootstrap` writes the two connection
strings and `phis config init-keys` every key below that is missing (a fresh Debian install has already run
it); by hand, generate each 64-character hex value with `openssl rand -hex 32`:

```json
{
  "database": {
    "uri": "postgresql://phis_prod_user:<serving password>@127.0.0.1:5432/phis_prod",
    "migrationUri": "postgresql://phis_prod_migrator:<migration password>@127.0.0.1:5432/phis_prod"
  },
  "api": {
    "internalToken": "<random token>"
  },
  "auth": {
    "transactionEncryptionKey": "<64 hex>"
  },
  "registration": {
    "intentEncryptionKey": "<64 hex>"
  }
}
```

The example file validates as it is but holds placeholders, and it leaves out the two 64-hex keys
(`auth.transactionEncryptionKey`, `registration.intentEncryptionKey`), because a placeholder there
would not validate; add them as above.

Then make the keys that are still missing and validate:

```sh
phis config init-keys         # api.internalToken, auth.transactionEncryptionKey,
                              # registration.intentEncryptionKey, operator.sessionSecret,
                              # secrets.encryptionKey -- only the missing ones; every instance
                              # needs the same file
phis config validate
```

`api.internalToken` is the operator's token: the `phis` CLI carries out commands through the serving
instance with it (route class `operator`). It is never copied into a Site and opens none of a Site's routes;
every Site has a transport key of its own (step 6, `phis site credential`).
`operator.sessionSecret` signs the operator session cookies; it is deliberately not the internal token. The `/setup` finish step makes every key that is
still missing, too.

An Add-on that imports files into a Site's CDN, or links to them (`cdn-publish:v1`, for example
`@phis/releases` copying release assets), may only reach the hosts the operator names for that Site. The
list is empty by default, which imports and links nothing; nobody but the operator writes it, on the Core
host:

```sh
phis cdn import-hosts add --site acme github.com
phis cdn import-hosts add --site acme release-assets.githubusercontent.com
phis cdn import-hosts add --site acme objects.githubusercontent.com
phis cdn import-hosts list --site acme
```

Each entry is a lowercase host name without scheme, port or path, matched exactly; every redirect of an
import is checked against it again. Only `https` on port 443 is fetched, and a host that resolves to a
private, loopback or link-local address is refused whatever the list says
([GROUPS_AND_STORAGE.md](../GROUPS_AND_STORAGE.md#a-sites-cdn)). The server reads the list at each import,
so a change applies without a restart. The list used to be `cdn.importHosts` in `phis-runtime.json`; that
key is no longer read, so an installation upgrading from it runs the commands above once per Site, after adding the column
(`ALTER TABLE phis.site_cdns ADD COLUMN IF NOT EXISTS import_hosts TEXT[] NOT NULL DEFAULT '{}'`).


A resolved notice (design/THREADS.md, "Notices") is deleted with its thread 180 days after it was resolved.
Another window, a whole number of days from 7 to 3650, is set for the stage; a value of another type or out
of bounds fails `phis config validate` and the job, rather than reading as 180:

```json
{
  "notices": {
    "resolvedRetentionDays": 365
  }
}
```

Core tells a Site's Admins when the oldest event an Add-on is owed there waits too long (notice
`addon-events-stalled`): after 30 minutes, or after what the Add-on's manifest suggests
(`eventDelivery.stallAfterMinutes`). The operator sets another wait for one Add-on on one Site, longer or
shorter, as a whole number of minutes from 10 to 1440, keyed by Site key and Add-on id; it replaces the
manifest's. A value of another type or out of bounds fails `phis config validate` and the judgement of that
Site and Add-on (logged as `notice.core_failed`; the others are judged), rather than reading as the default. A
Site key no Site has fails `phis config validate` too:

```json
{
  "notices": {
    "resolvedRetentionDays": 365,
    "addonEventsStallAfterMinutes": {
      "demo": { "@acme/erp-sync": 240 }
    }
  }
}
```

Runtime measurements (memory of the Core instances and of each Site's processes, drawn by the Admin Dashboard's
runtime card) are kept for 30 days. Another window, a whole number of days from 1 to 365, is set for the stage;
a value of another type or out of bounds fails `phis config validate` and the job, rather than reading as 30:

```json
{
  "runtimeMetrics": {
    "retentionDays": 14
  }
}
```

In production the server also needs the environment variable `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`
(base64 of 32 bytes: `head -c 32 /dev/urandom | base64`) and refuses to start without it. Instances
of one installation share the value. Other server environment variables (`PORT`, `HOSTNAME`,
`TRUST_PROXY`, `PHIS_INSTANCE_ID`) are described in [README.md](../README.md).

## 3. Create the database schema

```sh
phis schema apply
phis schema check
```

`apply` creates the `phis` schema, its tables and `pg_trgm` as the serving role, and grants the
migration role what Add-on migrations need. It is idempotent and is run again after every server
upgrade ([CLI.md](./CLI.md#schema)).

## 4. Start the server and create the first operator

Start the server with the PhiS root and a loopback bind:

```sh
# from source, in the phis-server checkout
PHIS_ROOT=/srv/phis/stages/prod NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=<key> \
  pnpm exec next start -H 127.0.0.1 -p 5301

# Debian package
systemctl enable --now phis@prod.service
```

The server is built with `output: "standalone"`, so `next start` logs a warning that it does not work
with that setting and recommends the standalone `server.js`. The Debian package runs the standalone
`server.js` (see `debian/rules` for the files it takes from `.next/standalone`).

Before stopping a server process, `phis instance drain` withdraws its readiness; the Debian unit does
this in `ExecStop`.

Create the first platform operator, the account of the operator UI at `/operator`:

```sh
phis operator add --email ops@example.com --password '<password>' --name 'Operations'
```

The server checks the modification time of `phis-config.json` and `phis-runtime.json` on every access and
reads them again when one changed, so the new operator can sign in at once. The same holds for every later
CLI command that changes `phis-runtime.json` (other `operator` commands, `site add`, `site config
set|add|del`, `secret init-key`), and for editing the file by hand.

### Alternative: the setup pages

While the setup window is open, the server serves `/setup`, a guided flow: runtime checks, first
operator (only while none exists), translation mode, database connection (writes `database.uri`),
schema (the same script as `phis schema apply`), an optional first Site, and finish, which makes every
missing key and closes the window. While the window is open, `/operator/login` is refused.

The window is a moment in `bootstrap.enabledUntil` of `phis-runtime.json`, at most four hours ahead, which
the server reads on every request, without its cache:

```sh
phis setup enable [--for 30m]   # default one hour; a fresh Debian install opens one by itself
phis setup status               # time left, and what is still missing
phis setup disable              # closes it at once
```

The setup pages have no login: keep the server reachable only by the operator while the window is open
(loopback bind, SSH tunnel: `ssh -L 5301:127.0.0.1:5301 <host>`, then `http://127.0.0.1:5301/setup`).
They do not write `database.migrationUri`; `phis db bootstrap` does (step 1). A Site
created there gets no `sites.overrides.<key>.sourceLocale` (its source locale is
`translation.sourceLocale`) and no administrator; continue with `phis site admin` in step 5.

## 5. Create a Site

```sh
phis site add --key acme --name 'ACME' --hostname www.acme.example \
  --public-base-url https://www.acme.example \
  --source-locale en --default-locale en --available-locales en,de \
  --support-email support@acme.example
```

This inserts the Site row and writes the immutable `sites.overrides.acme.sourceLocale` to
`phis-runtime.json`. All locales must be in
`translation.supportedLocales`. The key must match `[a-z0-9][a-z0-9._-]{0,63}`
([CLI.md](./CLI.md#site)).

Give the Site its first administrator, who signs in on the Site itself:

```sh
phis site admin --site acme --email admin@acme.example --password '<password>' \
  --first-name Ada --last-name Admin
```

Without `--password` the account gets an unknown random password; set one with
`phis site user --site acme --email admin@acme.example --password '<password>' --overwrite`
([CLI.md](./CLI.md#phis-site-admin)).

`phis site config runtime --key acme` shows the Site's derived source path, instance path and port.

## 6. Scaffold the Site

Everything from here to a running release is `phis-site`'s, on the host that runs the Site -- this one, on a
single host. Its reference is `docs/CLI.md` of `@phis/site-cli`.

**Who runs what.** On this host, type these commands in a root shell. A line with `phis` or without a prefix
runs as root. Type the `phis-site` commands below as the account that owns the Site's directory, here
`sudo -u phis`. `phis-site` runs no command as root (only its help and version): it works in a directory the
Site's account can write, and root would follow whatever that account put there. Whatever runs the Site's own
copy of `phis-site` or installs (`--install`) is also refused for an account that does not own the directory.

First the host's tools, once per Site host:

```sh
npm install -g @phis/site-cli                       # the host's copy, /usr/bin/phis-site
apt install polkitd
install -d -m 0755 /var/lib/phis-site/build-locks   # the build slots of this host
touch /var/lib/phis-site/build-locks/build-1.lock
```

Then where the web server reads the Site's build files from. They are built by the Site's account and
read by the web server, which cannot enter the Site's own directory (`0750`), so on a combined host the
static pool lies outside it, readable through the web server's group (`www-data` for nginx and Apache, `caddy`
for Caddy). Add the key to `config/phis-runtime.json`, inside the `sites` object `phis site add` has written
there (the file keeps its owner `phis` and mode `0600`):

```json
{ "sites": { "staticPoolPathRoot": "/srv/phis/static" } }
```

```sh
phis config validate
install -d -o root -g root -m 0755 /srv/phis/static
install -d -o phis -g www-data -m 2750 /srv/phis/static/acme   # one per Site
```

Then the units, the slice, the polkit rule, the host file and the web server file, rendered by Core into a
new directory only root can write, since root runs what lies in it (`bundle` refuses a directory of another
owner or one others can write):

```sh
out=$(mktemp -d /root/phis-bundle.XXXXXX)
phis site config bundle --key acme --out "$out"
sh "$out/install.sh" && systemctl daemon-reload     # enables nothing
```

The bundle is rendered on the Core host; for a Site on another host copy the directory there, keeping it
root's, and run its `install.sh` there. It holds `/etc/phis/sites/acme.json`, from which `phis-site` takes the
Site's paths, static pool, instances and build unit.

An installed Site keeps its old units. What a later release changes in them (0.18: the soft memory limit, no
swap under a limit, and the record of a kill for lack of memory; 0.18.1: the Site's key in the build unit) arrives only when the bundle is rendered again:

```sh
phis site config bundle --key acme --out "$out"      # a new, empty directory, as above
sh "$out/install.sh" && systemctl daemon-reload
sudo -u phis phis-site restart acme                  # the running instances take the new units
```

Check a tightly set memory limit first ([CLI.md](./CLI.md#phis-site-config-set-limits---key-site-key-and-set-instances---key-site-key---count-n)):
a unit with a limit no longer swaps.

Then the Site's key, and the scaffold, as the Site's account:

```sh
cd /srv/phis/sites
sudo -u phis phis-site credential generate acme --path /srv/phis/sites/acme   # prints the key's SHA-256
phis site credential add --site acme --sha256 <that digest>                   # on the Core host
sudo -u phis phis-site init acme --path /srv/phis/sites/acme --api-base-url http://127.0.0.1:5301 --install
```

- The Site row must exist, and the target must not exist or hold nothing but the Site's secret files;
  otherwise use `phis-site reconcile`.
- The key lies in `config/phis-site-credential` (mode `0600`); the Site's unit loads it as a systemd
  credential (`LoadCredential=phis-site-credential:<file>`), as does its build unit, and the Site reads it from
  `$CREDENTIALS_DIRECTORY` only. Without the credential the Site does not start. `phis site credential issue
  --out` makes and registers the key in one step on a single host.
- `--path` defaults to the host file's source path; inside the Site's directory `<key>` may be left out.
- `--api-base-url` is required: the address the Site's server-side code uses to reach
  `@phis/server`, as seen from the host the Site runs on. The Debian package serves on
  `http://127.0.0.1:5301`. Only `init` writes it into `config/site-runtime.json`.
- `--package-manager` defaults to `npm` for a new Site.
- `--install` and the build keep npm's cache in `<site>/.phis/npm-cache` (`npm_config_cache`), which they set
  themselves: the `phis` account has no home.
- `init` asks Core for the Site and Core's version with the key and scaffolds that Major.Minor line.

What `init` writes (scaffold version 3):

| Path | Content |
| --- | --- |
| `package.json` | Scripts `dev`, `build`, `start`, `typecheck`; exact pins of `@phis/site-cli` (devDependency), of `@phis/ui` and of the versions it was tested with (`next`, `react`, `react-dom`, `antd`, `@ant-design/icons`, `typescript`, `@types/*`), see below; `engines.node >=24.21.0`; `packageManager`. |
| `tsconfig.json`, `next.config.ts` | `output: "standalone"`, the in-memory render cache handler from `@phis/ui/next/cache-handler`, `transpilePackages` with `@phis/ui` and the installed Module packages from `src/generated/site-module-packages.json`. The configuration is wrapped in `withPhiNextConfig` from `@phis/ui/next/config`, which generates Ant Design's structure from the Ant Design installed in the Site. |
| `.gitignore` | Ignores `node_modules/`, `.next/`, build output, `.phis/releases/`, `.phis/build/`, `current`, `current@*`, `config/site-runtime.json`, `config/phis-site-credential` and `config/phis-member-token`. |
| `config/site-runtime.json` | `site.key`, `site.publicUrl`, `phis.apiBaseUrl`, `network.internalApiTimeoutMs` (`8000`); no token. Mode `0600`; run as root, `init` gives it the owner of the nearest directory that existed before (the Sites root `phis install` made for `phis`). |
| `config/phis-site-credential` | The Site's transport key (made before `init`), the key alone. Mode `0600`, owner of `config/`. Loaded by the Site's unit as the credential `phis-site-credential`; `phis-site` reads it for its calls to Core. |
| `config/phis-modules.json` | The Module packages the Site is built with, an empty list at first; in the Site's git. |
| `config/site-runtime.example.json` | The same keys with `site.publicUrl` and `phis.apiBaseUrl` empty. |
| `src/proxy.ts` | Request routing (`@phis/ui/next/site-proxy`). |
| `src/app/(site)/` | Route group for everything that reads the request: root layout, index page, `not-found`, `forbidden`, `unauthorized`; the Public Area under `[root]/` and the Areas `accounting`, `admin`, `app`, `builder`, `editor`, `intra`, each with a `(root)` and a `(pages)` branch and their region slots; `builder/api/[[...path]]`. |
| `src/app/(static)/static-render/[marker]/[mode]/[root]/` | Route group for the anonymous Public Area render that is cached per page, locale and colour scheme. |
| `src/app/api/{auth,site,addons,hooks}/[[...path]]/route.ts` | Thin proxies to `@phis/server`. |
| `src/app/global-error.tsx` | The page of last resort for an error the root layouts throw; it renders its own document from `@phis/ui/next/global-error` and asks the CMS for nothing. |
| `src/app/sitemap.xml/route.ts`, `src/app/robots.txt/route.ts` | The crawler files. Asset bytes travel through the `/api/site` proxy. |
| `src/app/globals.css` | Empty Site stylesheet. |
| `src/runtime-modules/` | Area hosts that receive the Module projection. |
| `src/generated/site-modules.ts`, `site-modules-client-<area>.ts`, `site-modules-authoring-client.ts`, `site-modules-fonts.ts`, `site-module-packages.json` | The Module projection, empty until `phis-site module add`. Build state, ignored by git. |
| `.phis/scaffold-manifest.json` | Scaffold version, Site key, and the SHA-256 of every file written. `reconcile` uses it. |

`config/site-runtime.json`, `.gitignore` and the `src/generated/` files belong to the Site after
`init`: `reconcile` leaves them as they are.

The versions in `package.json` are none of the scaffold's own. `@phis/ui` is the newest one published in
Core's Major.Minor line (PhiS 0.8.x takes the newest `@phis/ui` 0.8.x; contracts, Server and
`@phis/ui` share Major.Minor). Everything beside it is what that `@phis/ui` states in
`package.json#phis.testedWith`, the exact versions it is built and tested with. Both are asked of the npm
registry with `npm view`, in the Site's directory, so the npm configuration applies (`registry`, scope
registries, auth, proxy). npm caches under the home directory, and the `phis` service account has none;
when the environment sets no `npm_config_cache`, those calls use `/var/cache/phis-npm` if it exists and
is writable (the Debian package creates it, owned by `phis`; elsewhere `install -d -o phis -g phis /var/cache/phis-npm`), else npm's default. If the registry cannot answer, has no UI release in Core's line, or the
selected version lacks valid `phis.testedWith`, the command stops. Check registry access or publish a
matching UI release with exact tested package versions, then retry. A Site created by hand from a clone takes its versions from its own `package.json`.

`src/generated/` is ignored by git as well. The projection is written from the list of Modules the Site is
built with, `config/phis-modules.json`, which is in the Site's git: `phis-site update` writes it from that list
after the install and before the build, and on a development machine `phis-site module sync` does. A Site
without the list is refused by `update`, `module`, `check` and `report --development`, not taken as a Site
without Modules. Every other file is canonical
and is overwritten by `reconcile`. Put Site-specific code in new files, not in canonical ones.

`config/site-runtime.json` is ignored by git, so a fresh clone of the Site has none: create it from
`config/site-runtime.example.json` on every host that builds or runs the Site. `reconcile` does not
create it.

The canonical files are thin wrappers: routes, proxy and Area hosts call into `@phis/ui` and hold no
CMS, media, locale or proxy logic of their own. A change to that shared behaviour reaches a Site by
updating `@phis/ui` and rebuilding. The scaffold contains no optional feature packages; Modules are
added only with `phis-site module add` (step 9), and `reconcile` keeps them.

Commit the repository.

## 7. Install, build and run the Site

```sh
cd /srv/phis/sites/acme
sudo -u phis phis-site update acme --path /srv/phis/sites/acme
```

`update` reconciles the scaffold, runs the Site's package manager (install, `typecheck`, `build`; the Module projection is written between the first two),
copies the standalone build with `.next/static` and `public/` into
`/srv/phis/sites/acme/.phis/releases/<release id>/` and tells Core what the host now holds. The printed release
id is the directory name. It runs the Site's own copy of `phis-site`, which needs the dependencies installed
once: `phis-site init --install`, or `phis-site reconcile acme --install`. The build runs in the Site's build
unit, one build at a time on the host.
Next nests the app inside `.next/standalone` when the Site is built inside a workspace; `update` finds
it there and writes a `server.js` at the top of the release that starts it, so every release starts
the same way.

The release's `.next/static` gets a Brotli (`.br`, quality 11) and a gzip (`.gz`, level 9) copy beside
every file of 1 kB or more whose type compresses (scripts, styles, JSON, SVG, fonts other than WOFF); the
web server snippets of step 8 send those copies as they are. The names carry a content hash, so they are
compressed once, at the highest setting, and never go stale. It takes a few seconds per release and about
doubles the size of `.next/static` on disk (17 MB of scripts and styles came to 5 MB of `.br` and 5.7 MB of
`.gz`). A release whose app Next nested links `.next/static` at its top as well.

`update` then adds the release's `.next/static`, copies included, to the Site's static pool,
`/srv/phis/static/acme/` (step 6), which the web server snippets of step 8 serve `/_next/static/` from,
and keeps the files of the newest three releases and of every release an instance runs there
(`phis-site static list`). The build runs with the Site's Server Actions key,
`config/next-server-actions-key`, which `update` makes the first time. Next writes that key into the build
(`.next/server/server-reference-manifest.json`), so `update` leaves every directory of the release `0750`
(its `.next/cache` `0700`) for the Site's account and group, and the Site's `.next` the same; the web server
reads nothing there. `update` runs as the Site's account, as here: it refuses root.

The release holds no copy of `config/site-runtime.json` and never the Site's key, which reaches the
running release only as its unit's credential. Its
`config/site-runtime.json` is a relative link to `/srv/phis/sites/acme/config/site-runtime.json`,
which the release reads when it starts. A release copied to another host needs that host's own file
in place of the link.

`@phis/ui` and the other dependencies must be resolvable by the package manager, from a registry or a
workspace.

Nothing runs the release yet. Switch the Site to it and enable its unit, which step 6 already installed:

```sh
sudo -u phis phis-site release use <release id> --site acme   # links current, restarts, waits until ready
systemctl enable phis-site-acme.service                       # several instances: phis-site-acme@1 ...@2
```

`release use` restarts through the polkit rule of step 6. One lock per Site keeps `release use`, `rollback`,
`restart` and `prune` from running at once, and `phis-site release rollback` puts every instance back to what
it ran before the last `release use` or `rollback`.

- The port is `sites.basePort + site id` (`phis site config runtime --key acme` prints it).
- The Site reads `config/site-runtime.json` once per process, through the release's link from
  `/srv/phis/sites/acme/config/`. After changing the file, restart the Site; no new release is
  needed.
- Rendered Public Area pages are kept in the process's memory, 128 MB per process by default. Set
  `PHIS_RENDER_CACHE_MB` to change it and size the host's memory for all Site processes (see
  `STATIC_RENDERING.md` in `@phis/ui`). Instances do not share the cache.
- `npm start` (`next start`) in the source directory also serves the build, but warns that it does
  not work with the scaffold's `output: "standalone"`; use `server.js` in production.

For development, `npm run dev` in the Site directory runs `next dev`; `phis-site report --development` tells Core
which Modules it holds.

## 8. Web server and service units

The bundle of step 6 already put the units and the web server file at their paths
(`/etc/systemd/system/phis-site-acme.service`, `/etc/nginx/sites-available/phis-site-acme`; for Apache
`/etc/apache2/sites-available/phis-site-acme.conf`, for Caddy `/etc/caddy/Caddyfile.d/phis-site-acme.caddy`).
Enable the web server file; do not write a second one for the same host name:

```sh
# nginx
ln -s /etc/nginx/sites-available/phis-site-acme /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx

# Apache instead
a2enmod proxy proxy_http headers rewrite deflate && a2ensite phis-site-acme
apache2ctl configtest && systemctl reload apache2
```

The bundle renders the web server the stage's record names, nginx where it names none, and HTTPS where that
record says `phis proxy tls` set the stage up for it. An HTTPS file names a certificate under
`/etc/letsencrypt/live/www.acme.example/`, which has to exist before the file is enabled. To serve the Site over
HTTPS with nginx, obtain the certificate first, then enable the file as above, then put the renewal on the
webroot the file answers:

```sh
apt install certbot
install -d -m 0755 /var/www/phis-acme
systemctl stop nginx; certbot certonly --standalone -d www.acme.example; systemctl start nginx
phis site config nginx --key acme --tls > /etc/nginx/sites-available/phis-site-acme   # if it is not HTTPS yet
ln -sf /etc/nginx/sites-available/phis-site-acme /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot certonly --webroot -w /var/www/phis-acme -d www.acme.example --force-renewal \
  --deploy-hook 'systemctl reload nginx'
```

`phis site config` also prints each file on its own and writes nothing
([CLI.md](./CLI.md#phis-site-config)); the operator UI (`/operator?section=sites`, a Site's deployment action)
shows the same snippets, Apache and nginx both, the stage's web server first; over HTTPS when `phis proxy tls`
set the stage up for it; and Caddy collapsed after them.

The systemd unit runs `/usr/bin/node server.js` as `phis` in the instance path with
`NODE_ENV=production`, `HOSTNAME=127.0.0.1`, `PORT=<port>` and `Restart=always`. It carries
`#Environment=PHIS_RENDER_CACHE_MB=128` commented out; uncomment and change it if the default does not
fit. `LoadCredential=phis-site-credential:/srv/phis/sites/acme/config/phis-site-credential` hands the
Site its key (step 6); systemd reads the file as root and gives the process a copy under
`$CREDENTIALS_DIRECTORY`, so the file itself may stay root's. The build unit,
`phis-site-acme@build.service`, carries the same line: `phis-site update` builds there, and the build runs
the Site's code. Check the Node path, then:

```sh
systemctl daemon-reload
```

A Site with several instances (`phis site config add`) gets one unit per instance:
`phis site config systemd --key acme --instance <n>` into `phis-site-acme-<n>.service`, numbered as
`phis site config runtime --key acme` lists them. With `phis site config set instances` it has one template
unit, `phis-site-acme@.service`, which the bundle installs. A Site unit has no drain step; `phis instance drain`
is for server instances.

The nginx file belongs in nginx's `http` context, which is where Debian includes
`sites-enabled/*`. It holds a `map` that sets `Connection` to `upgrade` only for upgrade requests, an
`upstream` with every instance of the Site, `keepalive 64` and `keepalive_timeout 4s`, and a `server`
block on port 80 for the Site's host name with `client_max_body_size 2g`, `proxy_http_version 1.1`,
`Host $http_host` and the forwarding headers. Keep `keepalive_timeout` below Node's keep-alive timeout
of 5 s when you edit it: otherwise nginx reuses connections Node has closed and `POST` requests fail
with `502` (the phis-host README, section "Web server in front of several instances", has the details
and the Apache equivalent). The Site's proxy routes forward `/api/auth`, `/api/site`, `/api/addons` and `/api/hooks` to the
server internally, so the server itself needs no public host name for the Site.
Expose the operator UI (`/operator`) only to operators.

#### Compression and the build files

Every web server snippet (`nginx`, `apache`, `caddy`) does two things the Site itself does not:

- **`/_next/static/` is served from disk**, from the Site's static pool (`<static pool>/_next/static`),
  with `Cache-Control: public, max-age=31536000, immutable`, and the `.br` or `.gz` copy `phis-site update` wrote
  (step 7) when the browser accepts it. The pool holds the files of the last releases side by side, so
  instances on different releases may share one web server and be updated one after the other
  ([CLI.md, "Several instances of a Site on one host"](./CLI.md#several-instances-of-a-site-on-one-host)).
  Only a Site with an instance on this host has its files there; a Site whose instances all run elsewhere
  proxies these requests too, as does `site config nginx --source`. A Site whose release predates the
  pool needs `phis-site static sync --site <site>` once before its web server reads the new snippet.
- **Everything else is compressed live by the web server.** The browser's `Accept-Encoding` is not passed
  on, so the Site answers uncompressed (Next would only offer gzip), and the web server picks the
  encoding: pages, RSC payloads (`text/x-component`), JSON, scripts and styles of 1 kB or more.

Per web server:

- **nginx**: `gzip_static` for the copies and `gzip` for the rest, both built in. Brotli needs the module:

  ```sh
  apt install libnginx-mod-http-brotli-filter libnginx-mod-http-brotli-static
  ```

  and then, once for every Site on the host, `/etc/nginx/snippets/phis-brotli.conf` with the lines the
  top of the generated file lists (`brotli on`, `brotli_comp_level 5`, `brotli_types ...`,
  `brotli_static on`). Each Site's server block includes that file through a pattern
  (`phis-brotli[.]conf`), which nginx skips when it does not exist: without the module, leave the file out
  and the Site is served with gzip. Writing the file without the module stops nginx from starting.
  `add_header` in the `/_next/static/` location replaces the server block's: repeat a server-wide header
  such as `Strict-Transport-Security` there.
- **Apache**: `a2enmod proxy proxy_http headers rewrite deflate`, and `brotli` for Brotli. A rewrite in the
  `<Directory>` of the static files picks the copy, `AddEncoding` labels it, and the type comes from the
  original's extension. The rest goes through `BROTLI_COMPRESS;DEFLATE` where `mod_brotli` is loaded,
  `DEFLATE` alone where it is not.
- **Caddy** (`phis site config caddy --key acme [--tls]`): a site block with `file_server { precompressed br
  gzip }` for the copies and `encode zstd gzip` for the rest; Caddy has no Brotli encoder. `--tls` makes the
  address the bare host name, which Caddy serves over HTTPS with a certificate it obtains itself. The pool's
  `keepalive 4s` is the same rule as nginx's `keepalive_timeout`.

The same keep-alive rule applies to a proxy in front of several server instances. The templates the
package installs (`/usr/share/phis/templates/nginx/phis.conf` and `.../apache2/phis.conf`, copied to
`sites-available/phis.conf` by `postinst`) carry it: an `upstream phis` pool with the instances the
package runs — `phis@prod.service` on `127.0.0.1:5301` and a commented line for a second one —
`keepalive 64`, `keepalive_timeout 4s`, the `Connection` map, and `Host $http_host`. Add a further
instance of the same stage as a further line in that pool. Another stage is another installation with
its own database: give it its own `upstream` and `server` block, never a line in this one. The Apache
template is a `balancer://phis` with `ttl=4` per member, which is the same rule on that side.

### `.well-known` files

A Site's `/.well-known/` files (app associations, domain verifications, `security.txt`) need no web server
configuration: the proxy passes the address to the Site like any other, and the Site answers it from Core,
the same on every hostname it is served on. Keep them with
[`phis site well-known`](./CLI.md#phis-site-well-known-setlistremove) or in the Site's administration, and
remove a location written by hand for them -- a rewrite of the proxy file deletes it anyway. Only
`/.well-known/acme-challenge/` is answered by the web server.

A Site's Maintainer and Admin write these files, subfolders included, without you. What they can do with them
on the hostname: obtain a TLS certificate for it from a CA that validates over HTTP (`pki-validation/`), tie
apps to it (`apple-app-site-association`, `assetlinks.json`), publish PGP keys for addresses at the domain
(`openpgpkey/`), let other origins use its passkeys (`webauthn`), and prove the domain to outside services.
Each write and removal in the administration is logged at `warn` (`site.well_known.set|removed`) with the
Site, the account, the name, size, content type and digest, never the content; watch for them.

### The server's own web server

The proxy in front of the server itself (the operator UI, and the host name Sites call) is written for its
domain rather than edited from the template:

```sh
phis proxy config apache --domain api.example.com            # prints the file
phis proxy config apache --domain api.example.com --write    # writes sites-available/phis.conf, runs
                                                              # a2enmod/a2ensite (nginx: links it),
                                                              # checks the configuration, reloads
phis proxy tls --domain api.example.com --email ops@example.com
```

`proxy tls` obtains a certificate with certbot's webroot challenge -- the file answers
`/.well-known/acme-challenge/` from `/var/www/phis-acme` on port 80, so no certbot plugin is needed -- and
then writes the HTTPS file: port 80 redirects, port 443 proxies with `X-Forwarded-Proto "https"`. certbot
renews on its own timer and reloads the web server. It runs only when called; `phis install` never does.
Both commands write the whole file again: change their flags rather than the file. `phis install` with
`--domain` writes the file too: as HTTPS when the stage's record (`config/phis-proxy.json`) says
`proxy tls` put that domain on HTTPS behind that web server, else as plain HTTP. Plain HTTP over a TLS proxy
takes `phis proxy config <apache|nginx> --domain <host> --write` without `--tls`.

No Site key is accepted through this name: each file marks what it forwards (`x-phis-public-proxy`). A Site on
this host takes Core's local address (`http://127.0.0.1:5301`) as its Core address; a Site on another host takes
a tunnel or the transport host.

### The transport host, for Sites on other hosts

Name a free port in `config/phis-runtime.json`, restart the instance, then write the web server file:

```json
{ "api": { "transportPort": 5311 } }
```

```sh
systemctl restart phis@prod
phis transport tls --host core.example.net --email ops@example.com --allow 203.0.113.10
```

See [CLI.md](./CLI.md#transport) and [AUTHENTICATION.md](../AUTHENTICATION.md#the-transport-host).

### API host

A Site's dynamic public endpoints -- webhooks (`/api/hooks/`), Add-on routes (`/api/addons/`) and, on the
installation that serves one, the translation mirror (`/api/v1/tr`, `/api/v1/locales`) -- are published under
a host of their own, one per Site, so the CDN's host stays a pure file host that never proxies the application.
Anything else on this host answers `404`.

1. DNS: an A and AAAA record for the host (`api.example.com`) pointing at this machine.
2. Write the plain file and get the certificate, then the HTTPS file, in one step:

```sh
phis api tls --site acme --host api.example.com --upstream http://127.0.0.1:53001 --email ops@example.com
```

   `--upstream` is the Site's origin (what its web-server block proxies to); `--core` is the Core's origin and
   defaults to the stage's own port. `phis api nginx --site acme --host api.example.com --upstream <origin> [--tls]`
   prints the file, and with `--write` places it. Both write the whole file again: change the flags, not the file.
3. Point readers at it: other installations read translations with `translation.mirrorBaseUrl`
   (default `https://api.phis.dev`).

[`phis api` in the CLI reference](./CLI.md#api) lists the flags.

### A translation mirror

A mirror is published under the API host above (`phis api nginx`), which carries the two doors already. An installation that other installations read global translations from -- `translation.mirrorBaseUrl` on
their side, `cdn+deepl` as their mode -- is published differently from a Site or an operator host. It
needs `api.publicToken` set and `translation.allowPublicReads` on, and its host name answers two paths
and nothing else:

```nginx
server {
    listen 443 ssl;
    server_name api.example.test;

    # certificates, HSTS

    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    location = /api/v1/tr {
        proxy_pass http://127.0.0.1:5301;
    }

    location = /api/v1/locales {
        proxy_pass http://127.0.0.1:5301;
    }

    location / {
        return 404;
    }
}
```

Exact matches, so `/api/v1/tr/anything` is not a door too. The `404` is the point of the block: the
`location /` the templates above carry would publish the operator UI, the setup pages and every internal
`/api/v1` route under this host name as well. They refuse a caller without a Site's key or the operator's
token, so an unfiltered mirror is surface rather than a leak, but the setup pages have no login of their own.
A mirror is never published through a Site's proxy routes -- they set the Site's key, which turns every
caller into a trusted one; [TRANSLATIONS.md](../TRANSLATIONS.md), "How a mirror is served", has the
reasoning and what an edge cache in front would have to respect.

## 9. Add Modules

A Site Module is a package the Site build includes.

```sh
cd /srv/phis/sites/acme
sudo -u phis phis-site module add --site acme --package @acme/catalog --spec <version>
sudo -u phis phis-site update acme --path /srv/phis/sites/acme --use
```

`module add` records the Module in the Site's `config/phis-modules.json` and adds the dependency when `--spec`
is given. `update --use` installs, writes `src/generated/site-modules*.ts` from the list -- including
`site-modules-fonts.ts`, which lists the installed packages that export `./fonts`, and
`site-module-packages.json`, which `next.config.ts` reads so Next compiles every installed Module package --
builds a new release and switches the Site to it. Then activate the Module for an Area in the
Builder. `phis-site module check` inspects the installed packages.

## 10. Add Add-ons

A server Add-on is one `addon.mjs` artifact, installed once per PhiS root and activated per Site.

```sh
phis addon install   --artifact ./dist/addon.mjs
phis addon reconcile
phis addon migrate   --addon @acme/status
phis addon enable    --addon @acme/status
phis addon reconcile
```

If the Add-on has a Module half (the same package name), add it to the Site first (step 9), then
activate the Add-on for the Site:

```sh
phis addon site   --addon @acme/status --site acme --enable
phis addon config --addon @acme/status --site acme                  # list settings
phis addon config --addon @acme/status --site acme --name <setting> --value <value>
```

Secrets the Add-on declares are stored with `phis secret set --addon @acme/status --site acme --name
<name>` (value on stdin); a secret declared Generated is created by Core on `addon reconcile` and
`addon site --enable`. Levels and duties of the Add-on's ladder are granted with `phis grant`
([CLI.md](./CLI.md#phis-grant)).

Core keeps its own clock. An Add-on's job runs at the moments its `schedule` names, the notification
outbox and the Add-on event outbox are retried every five minutes, and one instance runs each moment
however many serve the stage ([SERVER_ADDONS.md](../SERVER_ADDONS.md#jobs)); `phis addon jobs` shows
what ran. Nothing to install for that.

Core's cleanup runs on the same clock, as jobs of its own: sent mail and delivered events past their
window, expired upload reservations, settled webhook records, unreferenced Add-on files, resolved
support tickets past their requester window, and the reconciliation of unclear payments
([SERVER_ADDONS.md](../SERVER_ADDONS.md#maintenance-without-a-timer) lists them). You need no timer, no
systemd service and no cron entry for it; a host that used to carry a `phis-maintain` timer can drop it.
`phis maintain` stays as the same steps run by hand, and as the one place for the recount of the Add-on
stores (`phis maintain --task addon-storage`), which is too heavy for the server process.

## 11. Updating later

### Server

Install the new server release -- `sudo apt update && sudo apt install phis` from the Debian package, or
pull and rebuild the checkout (step 2) from source. The Debian package restarts every running
`phis@<stage>` instance itself once the new release is in place, one after the other; from source the
restart below is yours. Then:

```sh
phis schema apply
phis addon check
phis addon migrate
phis addon reconcile
```

From source, restart the server instances one by one (`phis instance drain` first). Then check
`phis instance list`.

### Site

After an upgrade of the server's Major.Minor, the Site's `@phis/ui` and `@phis/site-cli` have to be raised to
that line **before** `update --use`; without that `update` is refused by the version check. Raise them, the
versions that `@phis/ui` states in `phis.testedWith`, and any Module package whose peer range does not allow
the new line, in one go. `npm` run as `phis` needs a cache, since the account has no home:

```sh
npm install -g @phis/site-cli@<server's Major.Minor>     # as root, the host's copy
cd /srv/phis/sites/acme
cache=npm_config_cache=/srv/phis/sites/acme/.phis/npm-cache
sudo -u phis env $cache npm view @phis/ui@<version> phis.testedWith
sudo -u phis env $cache npm install --save-exact @phis/ui@<version> @phis/site-cli@<version> \
  next@<tested> react@<tested> react-dom@<tested> antd@<tested> ...   # every entry of testedWith
sudo -u phis phis-site update acme --path /srv/phis/sites/acme --use
sudo -u phis phis-site check --site acme                  # on each Site's host
```

A patch release of the same line needs the two commands `update --use` and `check` only. `check` needs
`--site` when it is run outside the Site's directory. (A pnpm, yarn or bun Site uses its own manager's
commands for the `npm install` line.)

`update` runs `reconcile` first, which:

- rewrites the canonical scaffold files to the current scaffold (Site edits to them are lost);
- adds to `package.json` what the scaffold needs and the Site lacks, keeping every version, script
  and field the Site already has; only `engines.node` is set to `>=24.21.0`. A dependency it adds is
  pinned to the version the Site's own `@phis/ui` states in `phis.testedWith` (if the Site pins one exactly;
  otherwise as `init` chooses). It never raises a version the Site states;
- keeps the Site-owned files (`PHI_SITE_OWNED_AFTER_INIT`: `config/site-runtime.json`, `.gitignore`,
  `src/generated/site-modules*.ts`) as they are;
- removes files an earlier scaffold wrote and the current one no longer does, if their content is
  unchanged, and reports edited ones as `kept`, which you move or delete by hand;
- uses the Site's own package manager and deletes no lockfile, unless `--package-manager` names a
  different one.

A Site scaffolded before `.phis/releases/` was part of the generated `.gitignore` needs that line
added by hand; `reconcile` appends only the lines for the member token, `current`, `current@*`,
`.phis/build/`, `.phis/release-history.json`, `.phis/switch.lock`, `.phis/npm-cache/` and `.phis/home/`.

Review the changes (`phis-site reconcile acme --json` lists every file with its action, and `git diff`
shows them; run it as the Site's account), then switch to the new release (`phis-site release use`, or
`update --use`). To change the
server address or token of an existing Site, edit `config/site-runtime.json` yourself; `reconcile`
does not rewrite it. Keep it at mode `0600`, owned by the account the Site runs as: it holds the internal
token. A Site scaffolded by 0.8.0 or earlier has it at `0644`; `chmod 0600` it by hand.
