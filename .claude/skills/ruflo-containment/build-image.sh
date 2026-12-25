#!/usr/bin/env bash
set -euo pipefail
skill_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="${AREA51_RUFLO_IMAGE:?Set a disposable image alias}"
builder="area51-ruflo-builder-${GITHUB_RUN_ID:-$$}"
[[ "$image" =~ ^[a-zA-Z0-9-]+$ ]]
cleanup() { incus delete "$builder" --force >/dev/null 2>&1 || true; }
trap cleanup EXIT
incus launch images:debian/12/cloud "$builder" --vm -c limits.cpu=2 -c limits.memory=3GiB
ready=false
for _ in $(seq 1 90); do
  if incus exec "$builder" -- true >/dev/null 2>&1; then ready=true; break; fi
  sleep 2
done
test "$ready" = true
incus exec "$builder" -- bash -lc '
  set -euo pipefail
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y --no-install-recommends nodejs
  corepack enable
  corepack prepare pnpm@10.33.0 --activate
  mkdir -p /opt/ruflo /workspace /home/node
  chown 1000:1000 /workspace /home/node
'
for file in package.json pnpm-lock.yaml pnpm-workspace.yaml; do
  incus file push "$skill_dir/runtime/$file" "$builder/opt/ruflo/$file"
done
incus exec "$builder" -- bash -lc '
  set -euo pipefail
  cd /opt/ruflo
  pnpm install --frozen-lockfile --ignore-scripts --no-optional
  pnpm list --depth Infinity --json > installed-tree.json
  find / -xdev -perm -4000 -type f -exec chmod u-s {} + || true
  rm -rf /var/lib/apt/lists/* /root/.cache
'
incus stop "$builder"
incus publish "$builder" --alias "$image"
