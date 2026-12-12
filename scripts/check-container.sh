#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <local Core image>" >&2
  exit 2
fi

image=$(docker image inspect --format '{{.Id}}' -- "$1")
credentials=$(docker run --rm --pull=never --network none --entrypoint node "$image" -e '
  const { randomBytes } = require("node:crypto");
  console.log(randomBytes(12).toString("hex"), randomBytes(24).toString("hex"), randomBytes(32).toString("base64"));
')
read -r suffix db_password actions_key <<EOF
$credentials
EOF
unset credentials
name=phis-smoke-$suffix
root=/srv/phis/stages/prod
media_path=/srv/phis/media
network= state= media= db= core= no_key=

cleanup() {
  for container in "$no_key" "$core" "$db"; do
    if [ -n "$container" ]; then docker rm -fv "$container" >/dev/null 2>&1 || :; fi
  done
  for volume in "$media" "$state"; do
    if [ -n "$volume" ]; then docker volume rm "$volume" >/dev/null 2>&1 || :; fi
  done
  if [ -n "$network" ]; then docker network rm "$network" >/dev/null 2>&1 || :; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
wait_for() {
  description=$1
  shift
  attempts=0
  until "$@"; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 60 ]; then
      echo "Timed out waiting for $description" >&2
      return 1
    fi
    sleep 1
  done
}

network=$(docker network create --internal "$name")
state=$(docker volume create "$name-state")
media=$(docker volume create "$name-media")
db=$(docker create --name "$name-db" --network "$network" --network-alias db \
  -e "POSTGRES_PASSWORD=$db_password" postgres:17)
docker start "$db" >/dev/null
wait_for PostgreSQL docker exec "$db" pg_isready -q -t 2 -h 127.0.0.1 -U postgres

image_command() {
  entrypoint=$1
  shift
  docker run --rm --pull=never --network "$network" -e "PHIS_ROOT=$root" \
    -v "$state:$root" -v "$media:$media_path" --entrypoint "$entrypoint" "$image" "$@"
}

image_command sh -ec '
  test "$(id -u)" = 10001
  test "$(id -g)" = 10001
  mkdir -p "$PHIS_ROOT/config"
  cp /usr/share/phis/phis-config.json "$PHIS_ROOT/config/phis-config.json"
'
image_command phis config init-keys
image_command phis db bootstrap --admin-uri "postgres://postgres:$db_password@db:5432/postgres" --name containercheck
image_command phis schema apply >/dev/null
image_command phis schema check >/dev/null
image_command phis config validate
create_core() {
  instance=$1
  shift
  docker create --pull=never --name "$instance" --network "$network" \
    -e "PHIS_ROOT=$root" -e "PHIS_INSTANCE_ID=$instance" -e PORT=5301 \
    -v "$state:$root" -v "$media:$media_path" "$@" "$image"
}
http_ready() {
  docker exec "$core" node -e '
    fetch("http://127.0.0.1:5301/operator/login", { redirect: "error", signal: AbortSignal.timeout(2000) })
      .then(async response => process.exit(response.ok && (await response.text()).includes("type=\"password\"") ? 0 : 1))
      .catch(() => process.exit(1));
  ' >/dev/null 2>&1
}
instance_reports() {
  image_command node -e '
    const { execFileSync } = require("node:child_process");
    const result = execFileSync("phis", ["instance", "list", "--json"], { timeout: 5000 });
    const { instances } = JSON.parse(result);
    const ready = process.argv[2] === "true";
    process.exit(instances.some(row => row.instanceId === process.argv[1] && row.ready === ready) ? 0 : 1);
  ' "$name-core" "$1"
}

core=$(create_core "$name-core" -e "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=$actions_key")
docker start "$core" >/dev/null
wait_for 'operator login' http_ready
wait_for 'instance readiness' instance_reports true

docker exec "$core" node -e '
  const { createRequire } = require("node:module");
  const assert = require("node:assert/strict");
  const load = createRequire(`${process.env.PHIS_APP_ROOT}/dist/phis.mjs`);
  const argon2 = load("argon2");
  const sharp = load("sharp");
  (async () => {
    const sample = "container smoke test";
    assert(await argon2.verify(await argon2.hash(sample), sample));
    await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toFile(process.argv[1]);
  })().catch(error => { console.error(error); process.exitCode = 1; });
' "$media_path/smoke.png"

docker exec "$core" phis instance drain
docker stop --time 10 "$core" >/dev/null
instance_reports false
docker start "$core" >/dev/null
wait_for 'operator login after restart' http_ready
wait_for 'instance readiness after restart' instance_reports true
image_command test -s "$media_path/smoke.png"
docker exec "$core" phis instance drain
docker stop --time 10 "$core" >/dev/null
no_key=$(create_core "$name-no-key" -e NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=)
docker start "$no_key" >/dev/null
container_exited() {
  [ "$(docker inspect --format '{{.State.Status}}' "$no_key")" = exited ]
}
if ! wait_for 'Core to exit without a Server Actions key' container_exited; then
  echo 'Missing-key Core container state' >&2
  docker inspect --format 'status={{.State.Status}} running={{.State.Running}} exitCode={{.State.ExitCode}}' "$no_key" >&2 || :
  echo 'Missing-key Core container logs' >&2
  docker logs "$no_key" >&2 || :
  exit 1
fi
[ "$(docker inspect --format '{{.State.ExitCode}}' "$no_key")" -ne 0 ]
if ! docker logs "$no_key" 2>&1 | grep -Fq 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY is not set'; then
  echo 'Core did not report the missing Server Actions key' >&2
  exit 1
fi

echo 'Core container smoke test passed'
