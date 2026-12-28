#!/usr/bin/env bash
# Install what tasks with an image need on an Ubuntu 24.04 x86_64 VM: Node and Podman.
# Run it as the user that will run agent-eval. It uses sudo for the system packages and Node.
set -euo pipefail

NODE_VERSION=24.21.0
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

echo "Ready: node $(node --version), $(podman --version)"
