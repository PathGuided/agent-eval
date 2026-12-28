#!/usr/bin/env bash
# Install what tasks with an image need on an Ubuntu 24.04 x86_64 VM: Node, Podman, and OpenShell with its gateway.
# Run it as the user that will run agent-eval. It uses sudo for the system packages and Node.
set -euo pipefail

NODE_VERSION=24.21.0
OPENSHELL_VERSION=0.1.8
[ "$(uname -sm)" = "Linux x86_64" ] || { echo "This script supports only Linux on x86_64." >&2; exit 1; }
[ "$(id -u)" = 1000 ] || { echo "Run this as the user with ID 1000, the ID of the user in task images." >&2; exit 1; }

sudo -n apt-get update -qq
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
  build-essential catatonit crun curl dbus-user-session fuse-overlayfs git jq passt podman rsync slirp4netns uidmap xz-utils zstd >/dev/null

temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
cd "$temp"

if [ "$(node --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
  archive="node-v$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$archive"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " $archive\$" | sha256sum -c --quiet -
  sudo -n tar -xJf "$archive" -C /usr/local --strip-components=1 --no-same-owner
fi

install_openshell() {
  local archive="$1-x86_64-unknown-linux-$2.tar.gz"
  curl -fsSLO "https://github.com/NVIDIA/OpenShell/releases/download/v$OPENSHELL_VERSION/$archive"
  echo "$3  $archive" | sha256sum -c --quiet -
  tar -xzf "$archive"
  sudo -n install -m 0755 "$1" "/usr/local/bin/$1"
}
install_openshell openshell musl 87f5c41d396dcd36b4c30a7b5e6f41643a656cb31a82b0edbb00319c9a719c2d
install_openshell openshell-gateway gnu d2e5e7f80811b7cfbad0d48f0b561ea5e301401d311e4402bbfc419b3d08cbd3

config="$HOME/.config/openshell"
mkdir -p "$config" "$HOME/.config/systemd/user"
chmod 700 "$config"
cat > "$config/gateway.toml" <<'TOML'
[openshell]
version = 2

[openshell.gateway]
name = "agent-eval"
bind_address = "127.0.0.1:17670"
compute_driver = "podman"

[openshell.drivers.podman]
allow_driver_config = true
enable_bind_mounts = true
userns = "keep-id"
image_pull_policy = "if_not_present"

[openshell.drivers.podman.resource_admission]
enabled = false
TOML
echo 'OPENSHELL_TELEMETRY_ENABLED=false' > "$config/gateway.env"
cat > "$HOME/.config/systemd/user/openshell-gateway.service" <<'UNIT'
[Unit]
Description=OpenShell gateway for task images
After=default.target podman.socket
Wants=podman.socket

[Service]
UMask=0077
StateDirectory=openshell/gateway
Environment=OPENSHELL_LOCAL_TLS_DIR=%h/.local/state/openshell/tls
EnvironmentFile=%h/.config/openshell/gateway.env
ExecStartPre=/usr/local/bin/openshell-gateway generate-certs --output-dir ${OPENSHELL_LOCAL_TLS_DIR} --server-san host.openshell.internal
ExecStart=/usr/local/bin/openshell-gateway
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
UNIT
mkdir -p -m 700 "$HOME/.local/state/openshell/tls"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
systemctl --user daemon-reload
systemctl --user enable --now -q podman.socket openshell-gateway.service
for _ in $(seq 1 30); do
  [ -s "$HOME/.local/state/openshell/tls/ca.crt" ] && systemctl --user is-active -q openshell-gateway.service && break
  sleep 1
done
openshell gateway add https://127.0.0.1:17670 --local --name agent-eval >/dev/null 2>&1 || true
openshell gateway select agent-eval >/dev/null
for _ in $(seq 1 30); do
  if NO_COLOR=1 openshell status 2>/dev/null | grep -q Connected; then
    echo "Ready: node $(node --version), $(podman --version), $(openshell --version)"
    exit 0
  fi
  sleep 1
done
NO_COLOR=1 openshell status >&2
journalctl --user -u openshell-gateway.service -n 20 --no-pager >&2
exit 1
