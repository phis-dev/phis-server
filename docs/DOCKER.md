# Container packaging preparation

Core **0.14.0 is the first Docker packaging baseline**. The release owner
confirmed the `v0.14.0` release build and Debian publication to APT testing.
Use the verified artifacts from that run to prepare and test the Core image.

## Artifact and process boundary

The image contains the Core standalone server and the existing bundled CLI.
It consumes the **already built, checked trixie Debian package**, including its
traced native dependencies and the links repaired by `debian/rules`. There is
no second Next.js build and no dependency resolution of application packages.
`dpkg-deb --extract` unpacks the payload without executing Debian maintainer
scripts. Only the package's operating-system dependencies are installed;
the official Node image supplies Node itself.

The application runs as its own `phis` user, UID/GID 10001:10001, with no login
shell and no home directory. The image creates the stage and media directories
with this ownership. Read-only package templates are available under
`/usr/share/phis/templates`; they are not installed into the host's `/etc` and
no service is enabled by the image.
The default image is Node 26.14.0 on Debian trixie, matching the release build's
Node line and providing a glibc baseline that can load its native artifacts.
The image distribution does not require the host to run Debian trixie.
The minimum supported application Node version remains 24.21.0; this image
does not change that contract. The default base is pinned to its multi-platform
manifest digest. The registry was checked for AMD64 and ARM64 during preparation;
review and update that pin deliberately when changing the build's Node version.

Keep the reverse proxy and Site runtimes outside this Core container. Run
`phis install`, stage and service management, Site builds and restarts, and
Module source changes on the host. Apply generated systemd and nginx/TLS
configuration on the host. Use the bundled CLI for explicit Core operations
against the container's configuration, database and installed Add-ons.

## Build from a verified artifact

Use a Docker BuildKit runner with access to the already verified release
artifacts. Run build commands as the build account. Use an otherwise empty
temporary context outside the repository so a checkout's
configuration, credentials, Add-ons, `.next`, `node_modules` and deployment
state never enter the context. The commands below target the first Docker
baseline, **0.14.0**. Run them only after its release checks and APT testing
publication succeed and the verified Debian artifact is available. The preview
tag does not imply approval to publish an image:

```sh
PHIS_VERSION=0.14.0
PHIS_DEB=/var/tmp/release-artifacts/phis_0.14.0-1+trixie_amd64.deb
PHIS_CONTAINER_CONTEXT=$(mktemp -d /var/tmp/phis-container.XXXXXX)
install -m 0644 Dockerfile .dockerignore LICENSE NOTICE THIRD-PARTY-NOTICES.md "$PHIS_CONTAINER_CONTEXT/"
install -m 0644 "$PHIS_DEB" "$PHIS_CONTAINER_CONTEXT/phis.deb"
docker buildx build --platform linux/amd64 --load \
  --build-arg "PHIS_VERSION=$PHIS_VERSION" \
  --tag "phis-server:$PHIS_VERSION-preview" "$PHIS_CONTAINER_CONTEXT"
```

Select the artifact from the exact release run; verify its recorded checksum
before use. The Dockerfile checks package identity, target architecture, trixie
suffix and embedded application version. It fails on an ARM64 artifact supplied
for an AMD64 target (and vice versa). Build ARM64 with its own native release
artifact and an ARM64 runner. Use one context per architecture. The release
workflow tests the native images before the separate, opt-in publication job.

## Persistent state and initialization

`PHIS_ROOT=/srv/phis/stages/prod` is a writable state directory in both Compose
projects. Mount the whole directory so configuration writes can replace the
JSON file atomically.
It holds `config/phis-runtime.json`, the static configuration, desired Add-on
state, and installed artifacts under `addons/<scope>/<name>/<version>/`.
Neither runtime configuration nor keys belong in the image. Back up the state
and database together, and retain the keys needed to decrypt the stored secrets.

An operator prepares a state directory owned by UID/GID 10001:10001 with a private
`config/` directory and a mode-0600 `phis-runtime.json`, using the existing
configuration contract. A copy of the non-secret static configuration is
available in the image at `/usr/share/phis/phis-config.json`; copy it into
`<root>/config/phis-config.json` or reproduce its reviewed operator configuration.
Check symlinks when moving an existing host stage: host-only absolute targets
will not resolve inside a container. Do not mount a running production stage
into a preview container.
Set the existing `runtime.containerized` configuration value to `true` so the
operator interface reports Docker as the operational mode.

The Compose files mount local media at `/srv/phis/media`, the default in the
static configuration. If `media.local.rootDir` uses a different path, adjust the
mount target to match. PostgreSQL runs outside these Compose projects. Set
`database.uri` and `database.migrationUri` to connections reachable from their
containers. Use separate credentials for serving and migrations, and give the
dev project its own isolated database.

Generate a distinct `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` for each installation
and share it across that installation's replicas. Store it as
`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=<base64 key>` in a mode-0600 runtime env
file outside the checkout. Generate the base64 value with
`head -c 32 /dev/urandom | base64`, as the Debian installer does. Compose
passes this file to the container with `env_file` and sets `HOSTNAME=0.0.0.0`
so Core accepts connections on its container port.

The startup command serves Core. Run initial schema setup and Add-on operations
explicitly. Before v1, Core schema changes on an existing database use
Owner-managed SQL. Serialize CLI operations that write installation state.

## Compose deployment

Both projects run the prebuilt Core image with `NODE_ENV=production` on
container port `5301`. The dev project is for isolated release testing.

| Compose file | Project | Host listener | Instance ID |
| --- | --- | --- | --- |
| `docker-compose.prod.yml` | `phis-prod` | `127.0.0.1:5301` | `phis-prod` |
| `docker-compose.dev.yml` | `phis-dev` | `127.0.0.1:3101` | `phis-dev` |

Each project runs one Core instance. The intended reverse proxy and Site runtimes
use the corresponding loopback listener on the host. A Site on the same Compose
network can reach `phis:5301`. Site selection uses `x-phis-site-key`, and the
Site proxy forwards the internal token for `/api/addons/*`.

Store the Compose settings in a file per project outside the checkout. Pass the
file with Compose `--env-file`. `PHIS_IMAGE` and the profile-specific path
variables are Compose inputs. Core configuration remains in the stage JSON files.
Set `PHIS_IMAGE` to an explicitly selected version tag or digest already loaded
on the Docker host. Both projects use `pull_policy: never`.

For example, `/etc/phis-container/dev/compose.env` can select the locally built
preview:

```dotenv
PHIS_IMAGE=phis-server:0.14.0-preview
PHIS_DEV_STATE_DIR=/srv/phis-container/dev/stage
PHIS_DEV_MEDIA_DIR=/srv/phis-container/dev/media
PHIS_DEV_RUNTIME_ENV_FILE=/etc/phis-container/dev/runtime.env
```

For production, use a separate `/etc/phis-container/prod/compose.env` with
`PHIS_IMAGE` set to the approved Core image and `PHIS_PROD_STATE_DIR`,
`PHIS_PROD_MEDIA_DIR` and `PHIS_PROD_RUNTIME_ENV_FILE` set to the corresponding
production paths. Both bind source directories must already exist and be
writable by UID/GID 10001:10001. Give each project separate directories and a
separate runtime env file.

From the repository directory, select the dev project for the commands below.
For an approved production operation, select the production Compose file and
settings file instead.

```sh
phis_compose() {
  docker compose --env-file /etc/phis-container/dev/compose.env \
    -f docker-compose.dev.yml "$@"
}
phis_compose config --quiet
```

## Explicit Core operations

Use the Compose service's image, mounts and environment for Core setup,
configuration, remote PostgreSQL bootstrap, schema, Add-on, secret, and
instance operations. The CLI may update its version marker even for report
commands, so keep `PHIS_ROOT` writable. `PHIS_APP_ROOT` stays at the packaged
application directory. On a new isolated stage, initialize the missing Core
keys, configure the database connections, then apply and check the initial
schema before starting the server.

```sh
phis_compose run --rm --entrypoint phis phis config init-keys
# Set the database connections in the stage runtime configuration before continuing.
phis_compose run --rm --entrypoint phis phis schema apply
phis_compose run --rm --entrypoint phis phis schema check
phis_compose up -d
```

For an Add-on upgrade, pass the reviewed bundled `addon.mjs` as `--artifact`
from a separate read-only input mount. The writable stage retains the installed
bundle and desired state. Follow the documented check, migrate, reconcile and
restart procedure in [CLI.md](CLI.md).

Before a planned stop, drain the running instance via `exec`, which uses that
instance's existing `PHIS_INSTANCE_ID`, then stop Core with the configured
SIGTERM grace period. When targeting a different instance explicitly, look up
its id with `phis instance list` and pass it to `phis instance drain --id`.

```sh
phis_compose exec phis phis instance drain
phis_compose stop phis
```

To update, prepare the selected image on the Docker host, update `PHIS_IMAGE`
in the project's Compose settings and perform the release's explicit database
and Add-on steps before bringing up the new Core process. Confirm database and
Add-on compatibility before restoring an older image.

`phis secret rotate-key` writes runtime configuration. Restart **every** Core
replica with the new key set before `phis secret reencrypt`; only remove previous
keys after the documented checks. A read-only runtime file or a replica still
using the previous key set makes that sequence unsafe. See [CLI.md](CLI.md).

## Release workflow

Each native runner builds from its checked `deb-amd64` or `deb-arm64` artifact
from the same release run. The image build checks the packaged CLI and native
bindings, then exercises explicit database/schema setup, the operator login
page, readiness/drain, restart, basic media-file persistence and rejection of a
missing Server Actions key against isolated PostgreSQL. It does not submit an
operator Server Action or exercise the media API or an Add-on.
The jobs retain the tested images as workflow artifacts for seven days.

Image publication to `ghcr.io/phis-dev/phis-server` is opt-in. Configure required
Owner reviewers on the `container-publish` environment before setting the
repository variable `PHIS_CONTAINER_PUBLISH` to `true`. An approved publishing
job uses the tested images to publish architecture-specific images and a
combined version manifest. Deployments select an image separately.
The publication job also verifies source revision, version, architecture and
Debian input digest before pushing and attests the combined image digest.
It does not move a `latest` alias. Image jobs run on tag pushes; the existing
manual APT channel promotion does not rebuild or publish container images.

Before using the image in production, complete an actual run of these container
checks and verify Add-on upgrade/migration/reconcile, the media API, font
subsetting and an operator Server Action on an isolated installation. These
checks complement the release smoke test. The preparation host lacks Docker
and Podman, so the new jobs and smoke test have not yet been executed with a
container runtime. Static validation and checks of the extracted AMD64 Debian
payload on host Node do not replace that run.

## Manual test of a published release

Once `container-test.yml` is available on `main`, run **Test a released Core
container** from GitHub Actions on `main` with the published release tag. The
default is `v0.14.0`. On each native runner, the workflow downloads the matching
trixie `.deb` attached to that GitHub release. The Dockerfile and
`scripts/check-container.sh` come from the selected `main` revision so the run
tests the current packaging against the released Core payload.

Both architecture jobs build and load the candidate locally, then run the
container smoke test. Successful jobs report the release commit, asset name
and download SHA-256. If the release metadata contains a SHA-256 digest, the
job verifies the download against it. The workflow leaves the release, APT
channel and container registry untouched.

[Dockerfile reference](https://docs.docker.com/reference/dockerfile/),
[Compose container specification](https://docs.docker.com/reference/compose-file/container-spec/),
[official Node images](https://github.com/nodejs/docker-node), and
[GitHub image publishing](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images).
