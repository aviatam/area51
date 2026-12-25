#!/usr/bin/env bash
set -euo pipefail
skill_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="${AREA51_RUFLO_IMAGE:?Set a disposable image alias}"
builder="area51-ruflo-builder-${GITHUB_RUN_ID:-$$}"
[[ "$image" =~ ^[a-zA-Z0-9-]+$ ]]
diagnostics="$PWD/.area51/diagnostics/ruflo/build"
mkdir -p "$diagnostics"
cleanup() { incus delete "$builder" --force >/dev/null 2>&1 || true; }
trap cleanup EXIT
incus launch images:debian/12/cloud "$builder" --vm -c limits.cpu=2 -c limits.memory=3GiB
ready=false
stopped_starts=0
vsock_restarts=0
for _ in $(seq 1 90); do
  if last_error="$(incus exec "$builder" -- true 2>&1)"; then ready=true; break; fi
  if [[ "$last_error" == *'Instance is not running'* && "$stopped_starts" -lt 2 ]]; then
    stopped_starts=$((stopped_starts + 1))
    echo "Stopped builder bootstrap recovery $stopped_starts of 2" | tee -a "$diagnostics/recovery.log"
    incus info "$builder" --show-log >> "$diagnostics/recovery.log" 2>&1 || true
    incus start "$builder" >> "$diagnostics/recovery.log" 2>&1 || true
  elif [[ "$last_error" == *vsock* && "$vsock_restarts" -lt 1 ]]; then
    vsock_restarts=$((vsock_restarts + 1))
    echo 'Builder vsock bootstrap recovery 1 of 1' | tee -a "$diagnostics/recovery.log"
    incus restart "$builder" --force >> "$diagnostics/recovery.log" 2>&1 || true
  fi
  sleep 2
done
if [[ "$ready" != true ]]; then
  incus info "$builder" --show-log > "$diagnostics/instance.log" 2>&1 || true
  incus console "$builder" --show-log > "$diagnostics/console.log" 2>&1 || true
  incus config show "$builder" --expanded > "$diagnostics/config.yaml" 2>&1 || true
  incus exec "$builder" -- true > "$diagnostics/exec-error.log" 2>&1 || true
  cat "$diagnostics/instance.log" "$diagnostics/console.log" "$diagnostics/exec-error.log"
  echo 'Image builder guest agent did not become ready; Ruflo was not started.' >&2
  exit 1
fi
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
