#!/usr/bin/env bash
# Safely audit and sanitize a verified CubePath benchmark host BEFORE taking
# a CubePath golden snapshot. Runs in read-only DRY-RUN mode by default; pass
# --apply to execute destructive cleanup.
set -euo pipefail
unset CDPATH
export PATH="${PATH:-/usr/bin:/bin}:/usr/local/sbin:/usr/sbin:/sbin"

APPLY=0
POWER_OFF=0
TARGET_USER="${SUDO_USER:-$(id -un)}"
ROOT_DIR="/"

usage() {
  cat <<'EOF'
Usage: prepare-snapshot.sh [--apply [--poweroff]] [--user <name>] [--root <dir>] [--help]

Audit and sanitize a verified CubePath benchmark node BEFORE taking a CubePath
golden snapshot. Refuses if any Pi/provider credentials or private SSH keys
are present. Preserves the operator's public
authorized_keys and sshd/UFW hardening so VMs launched from the snapshot boot
directly into key-only SSH with regenerated unique SSH host keys.

Options:
  --apply                  Execute sanitization steps (requires root when --root is /)
  --poweroff               Power off cleanly after sanitization (live --apply only)
  --user <name>            Non-root user to inspect (default: $SUDO_USER or current user)
  --root <dir>             Alternate root filesystem prefix (for offline audit / testing)
  -h, --help               Show this help text and exit

Exit codes:
  0  Audit clean and local cleanup complete (or poweroff queued)
  1  Refused due to present credentials/secrets or sanitization error
  2  Invalid CLI arguments
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --poweroff)
      POWER_OFF=1
      shift
      ;;
    --apply)
      APPLY=1
      shift
      ;;
    --user)
      if [ "$#" -lt 2 ]; then
        echo "error: --user requires a value" >&2
        exit 2
      fi
      TARGET_USER="$2"
      shift 2
      ;;
    --user=*)
      TARGET_USER="${1#--user=}"
      shift
      ;;
    --root)
      if [ "$#" -lt 2 ]; then
        echo "error: --root requires a value" >&2
        exit 2
      fi
      ROOT_DIR="$2"
      shift 2
      ;;
    --root=*)
      ROOT_DIR="${1#--root=}"
      shift
      ;;
    *)
      echo "error: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ ! "$TARGET_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  echo "error: invalid --user value: '$TARGET_USER'" >&2
  exit 2
fi

if [ -z "$ROOT_DIR" ]; then
  echo "error: --root must not be empty" >&2
  exit 2
fi

# Resolve aliases before deciding whether this is the live system.
if ! ROOT_PREFIX="$(cd -P -- "$ROOT_DIR" && pwd -P)"; then
  echo "error: cannot open --root directory" >&2
  exit 2
fi
IS_REAL_ROOT=0
if [ "$ROOT_PREFIX" -ef / ]; then
  if [ "$ROOT_DIR" != / ]; then
    echo "REFUSED: --root resolves to the live filesystem." >&2
    exit 2
  fi
  if [ "$(id -u)" -ne 0 ]; then
    echo "REFUSED: use sudo to inspect all home directories on the live system." >&2
    exit 1
  fi
  ROOT_PREFIX=""
  IS_REAL_ROOT=1
fi

# Collect home directories to audit (/root, target user home, and all /home/* accounts).
HOME_DIRS=()
add_home_dir() {
  local dir="$1"
  [ -n "$dir" ] || return 0
  if [ "${#HOME_DIRS[@]}" -gt 0 ]; then
    local existing
    for existing in "${HOME_DIRS[@]}"; do
      if [ "$existing" = "$dir" ]; then
        return 0
      fi
    done
  fi
  HOME_DIRS+=("$dir")
}

add_home_dir "${ROOT_PREFIX}/root"
if [ "$TARGET_USER" != "root" ]; then
  add_home_dir "${ROOT_PREFIX}/home/${TARGET_USER}"
fi
if [ -d "${ROOT_PREFIX}/home" ]; then
  for d in "${ROOT_PREFIX}/home"/*; do
    [ -d "$d" ] || continue
    add_home_dir "$d"
  done
fi

RUN_SYSTEM_CMDS=$IS_REAL_ROOT
if [ "$POWER_OFF" -eq 1 ] && { [ "$RUN_SYSTEM_CMDS" -ne 1 ] || [ "$APPLY" -ne 1 ]; }; then
  echo "error: --poweroff requires --apply on the live system" >&2
  exit 2
fi
if [ "$RUN_SYSTEM_CMDS" -eq 1 ] && [ "$POWER_OFF" -eq 1 ] && ! command -v systemctl >/dev/null; then
  echo "REFUSED: systemctl is required for --poweroff." >&2
  exit 1
fi

# Fail before any mutations, including on incomplete inspection.
SCRIPT_DIR="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"
python3 -I -B "$SCRIPT_DIR/snapshot-audit.py" "${ROOT_PREFIX:-/}" "$TARGET_USER" "${HOME_DIRS[@]}"
echo "Credential/secret audit: PASS (checked known credential paths)."

MODE_LABEL="DRY-RUN"
if [ "$APPLY" -eq 1 ]; then
  MODE_LABEL="APPLY"
  trap '' HUP
fi

echo "Mode: ${MODE_LABEL} (root=${ROOT_DIR}, user=${TARGET_USER})"

run_step() {
  local desc="$1"
  if [ "$APPLY" -eq 0 ]; then
    echo "[DRY-RUN] Would ${desc}"
  else
    echo "[APPLY] ${desc}"
  fi
}

# 1. Remove SSH host keys so cloned VMs regenerate unique host keys on first boot
#    (via /etc/systemd/system/ssh.service.d/00-hostkeys.conf ExecCondition=ssh-keygen -A).
SSH_HOST_KEYS=()
if [ -d "${ROOT_PREFIX}/etc/ssh" ]; then
  for f in "${ROOT_PREFIX}/etc/ssh"/ssh_host_*_key "${ROOT_PREFIX}/etc/ssh"/ssh_host_*_key.pub; do
    if [ -e "$f" ] || [ -L "$f" ]; then
      SSH_HOST_KEYS+=("$f")
    fi
  done
fi
if [ "${#SSH_HOST_KEYS[@]}" -gt 0 ]; then
  run_step "remove ${#SSH_HOST_KEYS[@]} SSH host key file(s) under ${ROOT_PREFIX}/etc/ssh/"
  if [ "$APPLY" -eq 1 ]; then
    rm -f -- "${SSH_HOST_KEYS[@]}"
  fi
else
  echo "[OK] No SSH host key files present under ${ROOT_PREFIX}/etc/ssh/"
fi

# 2. Clean cloud-init instance state so clones start with clean metadata.
CLOUD_DIR="${ROOT_PREFIX}/var/lib/cloud"
if [ -d "$CLOUD_DIR" ]; then
  run_step "clean cloud-init instance state under ${CLOUD_DIR} (instances, instance, data, sem)"
  if [ "$APPLY" -eq 1 ]; then
    if [ "$IS_REAL_ROOT" -eq 1 ] && command -v cloud-init >/dev/null 2>&1; then
      cloud-init clean --logs
    fi
    rm -rf -- "${CLOUD_DIR}/instance" "${CLOUD_DIR}/instances" "${CLOUD_DIR}/data" "${CLOUD_DIR}/sem"
    mkdir -p "${CLOUD_DIR}/instances"
  fi
else
  echo "[NOTE] ${CLOUD_DIR} not present."
fi

# 3. Truncate shell histories and vacuum journal logs.
for home_dir in "${HOME_DIRS[@]}"; do
  hist="${home_dir}/.bash_history"
  if [ -f "$hist" ] && [ ! -L "$hist" ]; then
    run_step "truncate shell history ${hist}"
    if [ "$APPLY" -eq 1 ]; then
      : > "$hist"
    fi
  fi
done
if [ "$IS_REAL_ROOT" -eq 1 ] && command -v journalctl >/dev/null 2>&1; then
  run_step "rotate and vacuum systemd journal logs"
  if [ "$APPLY" -eq 1 ]; then
    journalctl --rotate
    journalctl --vacuum-time=1s
  fi
fi

# 4. Truncate (NEVER delete) /etc/machine-id so systemd generates a unique ID on clone boot.
MACHINE_ID="${ROOT_PREFIX}/etc/machine-id"
if [ -e "$MACHINE_ID" ] && [ ! -L "$MACHINE_ID" ]; then
  run_step "truncate (not delete) ${MACHINE_ID}"
  if [ "$APPLY" -eq 1 ]; then
    : > "$MACHINE_ID"
  fi
else
  echo "[NOTE] ${MACHINE_ID} does not exist as a regular file (skipping truncate)."
fi

DBUS_MACHINE_ID="${ROOT_PREFIX}/var/lib/dbus/machine-id"
if [ -f "$DBUS_MACHINE_ID" ] && [ ! -L "$DBUS_MACHINE_ID" ]; then
  run_step "remove regular ${DBUS_MACHINE_ID} so D-Bus regenerates from /etc/machine-id"
  if [ "$APPLY" -eq 1 ]; then
    rm -f -- "$DBUS_MACHINE_ID"
  fi
fi

cat <<'CHECKLIST'

=== CubePath Golden Snapshot Checklist ===
1. Never capture after a failed audit or a cleanup error.
2. With --poweroff wait for automatic shutdown before capturing the snapshot.
3. Create the CubePath snapshot (~$0.03/GB/mo) once the VM state is powered off.
4. IMPORTANT: Powering off does NOT stop billing on CubePath — destroy the source VM
   after confirming the snapshot is ready.
5. When launching a new VM from the snapshot:
   - Choose an equal-or-larger disk plan (e.g., gp.large / gp.xlarge / dc.large; avoid Spot).
   - Enable IPv4 Dual-Stack networking.
   - Attach your operator-IP-only Cloud Firewall Group (TCP/22 from your IP only).
   - Connect via your registered SSH key and run `node scripts/cubepath/verify-node-security.mjs <host> --allow-ssh-from <operator-cidr> --public-ip <ip>`
     BEFORE pushing provider credentials.
CHECKLIST

if [ "$APPLY" -eq 0 ]; then
  echo ""
  echo "Dry-run complete (no files modified). Re-run with --apply to sanitize this node."
  exit 0
fi

if [ "$RUN_SYSTEM_CMDS" -eq 1 ]; then
  sync
fi

if [ "$RUN_SYSTEM_CMDS" -eq 1 ] && [ "$POWER_OFF" -eq 1 ]; then
  if command -v systemd-run >/dev/null 2>&1; then
    UNIT="cubepath-snapshot-poweroff-$$"
    echo "Dispatching detached poweroff unit ${UNIT}. Wait for VM shutdown before capturing snapshot."
    systemd-run --quiet --collect --unit="$UNIT" /bin/bash -euc 'sleep 1; sync; systemctl poweroff'
  else
    systemctl poweroff
  fi
  exit 0
fi

echo "Sanitization complete. Safe to power off and capture a CubePath golden snapshot."
