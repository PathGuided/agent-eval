#!/usr/bin/env node
// Verify operator-IP-only key-only SSH hardening, host firewall, benchmark
// host prerequisites, and leftover secrets for a CubePath Linux node.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { Socket, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';

import {
  expandIpv6Groups, isSafeUnicast, parseIpv4Octets, sshSourceIssues, validateAllowedSshCidr, validateAllowedSshSources,
} from './ssh-sources.mjs';
export { expandIpv6Groups, parseIpv4Octets } from './ssh-sources.mjs';

export const DEFAULT_PUBLIC_PORTS = [80, 443, 3000, 8080];
export const DEFAULT_PUBLIC_TIMEOUT_MS = 2500;

const ALLOW_LISTENER_RE = /^(tcp|udp):(\d{1,5})$/i;
const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,252}$/;

export const HELP = `Usage: node scripts/cubepath/verify-node-security.mjs <ssh-host> [options]

Verify operator-IP-only SSH hardening, host firewall, benchmark prerequisites,
and leftover secrets on a remote CubePath Linux host over SSH.

Options:
  --allow-ssh-from <csv>      Require exactly these operator CIDRs for inbound TCP/22
  --public-ip <ip>            Probe public IPv4/IPv6 from client to verify non-SSH TCP ports are closed
  --public-ports <csv>        Comma-separated ports for --public-ip (default: ${DEFAULT_PUBLIC_PORTS.join(',')})
  --public-timeout-ms <ms>    Per-port TCP probe timeout in ms (default: ${DEFAULT_PUBLIC_TIMEOUT_MS})
  --allow-listener <p:port>   Allowlist a specific public listener, e.g. udp:68 (repeatable)
  --skip-ipv4-check           Skip remote outbound IPv4 reachability check
  --skip-prereqs              Skip benchmark OS prerequisites (still runs all security + hygiene checks)
  --json                      Emit machine-readable JSON verdict report
  -h, --help                  Show this help text and exit

Exit codes:
  0  All enabled security and prerequisite checks passed
  1  One or more checks failed
  2  Invalid CLI usage or arguments`;

export const REMOTE_PROBE_SCRIPT = [
  '#!/usr/bin/env bash',
  'set -u',
  'export LC_ALL=C',
  'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"',
  'SKIP_IPV4=0',
  'for arg in "$@"; do',
  '  case "$arg" in',
  '    --skip-ipv4) SKIP_IPV4=1 ;;',
  '  esac',
  'done',
  '',
  'echo "===SECTION:meta==="',
  'echo "OS=$(uname -s 2>/dev/null || true)"',
  'echo "ARCH=$(uname -m 2>/dev/null || true)"',
  'echo "UID=$(id -u 2>/dev/null || true)"',
  'echo "USER=$(id -un 2>/dev/null || true)"',
  'echo "HOSTNAME=$(hostname 2>/dev/null || true)"',
  'LOGIN_SHELL="$(getent passwd "$(id -un 2>/dev/null || true)" 2>/dev/null | cut -d: -f7 || true)"',
  'echo "SHELL=$LOGIN_SHELL"',
  'LINGER="$(loginctl show-user "$(id -un 2>/dev/null || true)" -p Linger --value 2>/dev/null || true)"',
  'echo "LINGER=$LINGER"',
  'if /usr/bin/bwrap --unshare-user --unshare-pid --unshare-ipc --ro-bind / / --proc /proc --dev /dev /usr/bin/true >/dev/null 2>&1; then echo "BWRAP=yes"; else echo "BWRAP=no"; fi',
  '',
  'echo "===SECTION:ss==="',
  'SS_OUT=""',
  'SS_RC=1',
  'if command -v ss >/dev/null 2>&1; then',
  '  if sudo -n true >/dev/null 2>&1; then',
  '    SS_OUT="$(sudo -n ss -tulnp 2>/dev/null)" && SS_RC=0 || SS_RC=$?',
  '  fi',
  '  if [ "$SS_RC" -ne 0 ] || [ -z "$SS_OUT" ]; then',
  '    SS_OUT="$(ss -tulnp 2>/dev/null)" && SS_RC=0 || SS_RC=$?',
  '  fi',
  '  if [ "$SS_RC" -ne 0 ] || [ -z "$SS_OUT" ]; then',
  '    SS_OUT="$(ss -tuln 2>/dev/null)" && SS_RC=0 || SS_RC=$?',
  '  fi',
  'fi',
  'echo "SS_EXIT=$SS_RC"',
  "printf '%s\\n' \"$SS_OUT\"",
  '',
  'echo "===SECTION:ssh_units==="',
  'unit_active() {',
  '  local unit="$1"',
  '  local out',
  '  out="$(systemctl is-active "$unit" 2>/dev/null || true)"',
  "  out=\"$(printf '%s' \"$out\" | head -n 1 | tr -d '[:space:]')\"",
  '  printf \'%s\' "${out:-unknown}"',
  '}',
  'unit_enabled() {',
  '  local unit="$1"',
  '  local out',
  '  out="$(systemctl is-enabled "$unit" 2>/dev/null || true)"',
  "  out=\"$(printf '%s' \"$out\" | head -n 1 | tr -d '[:space:]')\"",
  '  if [ -z "$out" ]; then',
  '    if systemctl list-unit-files "$unit" --no-legend 2>/dev/null | grep -q .; then',
  '      out="unknown"',
  '    else',
  '      out="not-found"',
  '    fi',
  '  fi',
  '  printf \'%s\' "$out"',
  '}',
  'echo "SSH_SERVICE_ACTIVE=$(unit_active ssh.service)"',
  'echo "SSH_SERVICE_ENABLED=$(unit_enabled ssh.service)"',
  'echo "SSH_SOCKET_ACTIVE=$(unit_active ssh.socket)"',
  'echo "SSH_SOCKET_ENABLED=$(unit_enabled ssh.socket)"',
  'if command -v sshd >/dev/null 2>&1; then',
  '  echo "SSHD_INSTALLED=yes"',
  '  effective_config() {',
  '    local config',
  '    config="$(sudo -n sshd -T "$@" 2>/dev/null)" || return 1',
  "    printf '%s\\n' \"$config\" | grep -iE '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication|pubkeyauthentication|permitemptypasswords|authenticationmethods|allowusers) '",
  '  }',
  '  echo "SSHD_CONFIG_SOURCE=sshd-T"',
  '  effective_config',
  '  read -r client _ server port <<< "${SSH_CONNECTION:-}"',
  '  if [ -n "$client" ] && [ -n "$server" ] && [ -n "$port" ]; then',
  '    connection="addr=$client,host=$client,laddr=$server,lport=$port"',
  '    echo "===SECTION:ssh_operator==="',
  '    effective_config -C "user=$(id -un),$connection"',
  '    echo "===SECTION:ssh_root==="',
  '    effective_config -C "user=root,$connection"',
  '  fi',
  'else',
  '  echo "SSHD_INSTALLED=no"',
  '  echo "SSHD_CONFIG_SOURCE=none"',
  'fi',
  '',
  'echo "===SECTION:ufw==="',
  'UFW_IPV6="unknown"',
  'if [ -r /etc/default/ufw ]; then',
  '  v="$(grep -E \'^[[:space:]]*IPV6=\' /etc/default/ufw | tail -n 1 | cut -d= -f2 | tr -d \'[:space:]"\' | tr -d "\'" || true)"',
  '  [ -n "$v" ] && UFW_IPV6="$v"',
  'fi',
  'echo "UFW_IPV6=$UFW_IPV6"',
  'if command -v ufw >/dev/null 2>&1; then',
  '  UFW_OUT=""',
  '  UFW_RC=1',
  '  if sudo -n true >/dev/null 2>&1; then',
  '    UFW_OUT="$(sudo -n ufw status verbose 2>&1)" && UFW_RC=0 || UFW_RC=$?',
  '  else',
  '    UFW_OUT="$(ufw status verbose 2>&1)" && UFW_RC=0 || UFW_RC=$?',
  '  fi',
  '  echo "UFW_INSTALLED=yes"',
  '  echo "UFW_EXIT=$UFW_RC"',
  "  printf '%s\\n' \"$UFW_OUT\"",
  'else',
  '  echo "UFW_INSTALLED=no"',
  '  echo "UFW_EXIT=127"',
  'fi',
  '',
  'echo "===SECTION:nft==="',
  'if command -v nft >/dev/null 2>&1; then',
  '  NFT_OUT=""',
  '  NFT_RC=1',
  '  if sudo -n true >/dev/null 2>&1; then',
  '    NFT_OUT="$(sudo -n nft list ruleset 2>/dev/null)" && NFT_RC=0 || NFT_RC=$?',
  '  else',
  '    NFT_OUT="$(nft list ruleset 2>/dev/null)" && NFT_RC=0 || NFT_RC=$?',
  '  fi',
  '  echo "NFT_INSTALLED=yes"',
  '  echo "NFT_EXIT=$NFT_RC"',
  "  printf '%s\\n' \"$NFT_OUT\"",
  'else',
  '  echo "NFT_INSTALLED=no"',
  '  echo "NFT_EXIT=127"',
  'fi',
  '',
  'echo "===SECTION:ipv4==="',
  'if [ "$SKIP_IPV4" -eq 1 ]; then',
  '  echo "SKIPPED=yes"',
  'else',
  '  echo "SKIPPED=no"',
  '  IPV4_ROUTE="$(ip -4 route show default 2>/dev/null | head -n 1 || true)"',
  '  echo "IPV4_DEFAULT_ROUTE=$IPV4_ROUTE"',
  '  if command -v curl >/dev/null 2>&1; then',
  "    HTTP_CODE=\"$(curl -4 -sS --connect-timeout 5 --max-time 8 -o /dev/null -w '%{http_code}' https://github.com/robots.txt 2>/dev/null || echo ERR)\"",
  '    echo "IPV4_GITHUB_HTTP=$HTTP_CODE"',
  '  else',
  '    echo "IPV4_GITHUB_HTTP=NO_CURL"',
  '  fi',
  'fi',
  '',
  'echo "===SECTION:hygiene==="',
  `sudo -n python3 -I - <<'PY'
from pathlib import Path

def present(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False

def report(key, value):
    print(key + ("=yes" if value else "=no"))

cloud = Path("/var/lib/cloud")
instances = cloud / "instances"
dirs = [cloud / "instance"]
if present(instances):
    dirs.extend(instances.iterdir())
leak = False
markers = (b"hashed_passwd:", b"BEGIN OPENSSH PRIVATE KEY", b"BEGIN RSA PRIVATE KEY")
for directory in dirs:
    if present(directory):
        for file in directory.iterdir():
            if file.name.startswith("user-data.txt") or file.name == "cloud-config.txt":
                data = file.read_bytes()
                if any(marker in data for marker in markers):
                    leak = True
report("CLOUD_INIT_SECRET_LEAK", leak)
PY`,
  'if [ "$?" -ne 0 ]; then echo "HYGIENE_ERROR=yes"; fi',
  'echo "===SECTION:end==="',
  '',
].join('\n');

export function isIpv4Loopback(ip) {
  const octets = parseIpv4Octets(ip);
  return octets !== null && octets[0] === 127;
}

export function isIpv4Wildcard(ip) {
  return ip === '0.0.0.0';
}

export function normalizeIp(raw) {
  const lower = String(raw ?? '').trim().toLowerCase();
  if (!lower) return '';
  if (isIP(lower) === 4) return lower;
  const groups = expandIpv6Groups(lower);
  if (!groups) return lower;
  if (
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
    groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  ) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return `::ffff:${a}.${b}.${c}.${d}`;
  }
  return groups.map(g => g.toString(16).padStart(4, '0')).join(':');
}

export function isIpv6Wildcard(ip) {
  const groups = expandIpv6Groups(ip);
  return groups !== null && groups.every(g => g === 0);
}

export function isIpv6Loopback(ip) {
  const groups = expandIpv6Groups(ip);
  if (!groups) return false;
  return groups.slice(0, 7).every(g => g === 0) && groups[7] === 1;
}

export function extractMappedIpv4(ip) {
  const normalized = normalizeIp(ip);
  if (normalized.startsWith('::ffff:')) {
    const v4 = normalized.slice('::ffff:'.length);
    if (isIP(v4) === 4) return v4;
  }
  return null;
}

export function parseSocketAddress(localField) {
  const raw = String(localField ?? '').trim();
  if (!raw) return { raw, host: '', port: null, zone: null };

  let hostPart = '';
  let portPart = '';

  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx < 0) return { raw, host: raw, port: null, zone: null };
    hostPart = raw.slice(1, closeIdx);
    const remainder = raw.slice(closeIdx + 1);
    const lastColon = remainder.lastIndexOf(':');
    if (lastColon < 0) return { raw, host: hostPart, port: null, zone: null };
    const beforePort = remainder.slice(0, lastColon);
    if (beforePort.startsWith('%')) {
      hostPart = `${hostPart}${beforePort}`;
    }
    portPart = remainder.slice(lastColon + 1);
  } else {
    const lastColon = raw.lastIndexOf(':');
    if (lastColon < 0) return { raw, host: raw, port: null, zone: null };
    hostPart = raw.slice(0, lastColon);
    portPart = raw.slice(lastColon + 1);
  }

  let zone = null;
  const pctIdx = hostPart.indexOf('%');
  if (pctIdx >= 0) {
    zone = hostPart.slice(pctIdx + 1);
    hostPart = hostPart.slice(0, pctIdx);
  }

  const port = /^\d+$/.test(portPart) ? Number(portPart) : portPart || null;
  return { raw, host: hostPart, port, zone };
}

export function classifySocketAddress(parsed) {
  const { host, zone } = parsed;

  if (zone === 'lo') {
    return { scope: 'loopback', exposed: false };
  }
  if (zone !== null && zone !== '') {
    return { scope: 'public', exposed: true };
  }

  if (host === '*' || isIpv4Wildcard(host) || isIpv6Wildcard(host)) {
    return { scope: 'wildcard', exposed: true };
  }

  const mappedV4 = extractMappedIpv4(host);
  if (mappedV4) {
    if (isIpv4Wildcard(mappedV4)) return { scope: 'wildcard', exposed: true };
    if (isIpv4Loopback(mappedV4)) return { scope: 'loopback', exposed: false };
    return { scope: 'public', exposed: true };
  }

  if (isIpv4Loopback(host) || isIpv6Loopback(host)) {
    return { scope: 'loopback', exposed: false };
  }

  return { scope: 'public', exposed: true };
}

function extractProcessNames(processField) {
  const names = [];
  const seen = new Set();
  const re = /\("([^"]+)"/g;
  let match;
  while ((match = re.exec(processField)) !== null) {
    if (!seen.has(match[1])) {
      seen.add(match[1]);
      names.push(match[1]);
    }
  }
  return names;
}

export function parseListeningSockets(ssOutput) {
  const sockets = [];
  const lines = String(ssOutput ?? '').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('Netid') || line.startsWith('SS_EXIT=')) continue;

    const cols = line.split(/\s+/);
    if (cols.length < 5) continue;
    const netid = cols[0].toLowerCase();
    const state = cols[1].toUpperCase();
    const proto = netid.startsWith('tcp') ? 'tcp' : netid.startsWith('udp') ? 'udp' : netid;

    if (proto === 'tcp' && state !== 'LISTEN') continue;
    if (proto === 'udp' && state !== 'UNCONN' && state !== 'LISTEN') continue;

    const localRaw = cols[4];
    const processField = cols.slice(6).join(' ');
    const parsed = parseSocketAddress(localRaw);
    const processes = extractProcessNames(processField);

    sockets.push({
      netid,
      proto,
      state,
      local: localRaw,
      host: parsed.host,
      port: parsed.port,
      zone: parsed.zone,
      processes,
    });
  }
  return sockets;
}

export function parseAllowListenerSpec(spec) {
  const match = String(spec ?? '').trim().match(ALLOW_LISTENER_RE);
  if (!match) {
    throw new Error(
      `Invalid --allow-listener "${spec}": expected <tcp|udp>:<port> (for example udp:68).`,
    );
  }
  const proto = match[1].toLowerCase();
  const port = Number(match[2]);
  if (port < 1 || port > 65535) {
    throw new Error(`Invalid port in --allow-listener "${spec}": must be 1..65535.`);
  }
  return { proto, port };
}

function isAttributedSshListener(sock) {
  return (
    sock.proto === 'tcp' &&
    sock.port === 22 &&
    sock.processes.length > 0 &&
    sock.processes.every(proc => proc === 'sshd' || proc === 'systemd')
  );
}

export function evaluateListeningSockets(
  ssOutput,
  {
    ssExit = 0,
    allowListeners = [],
    firewallActiveDefaultDeny = false,
  } = {},
) {
  const sockets = parseListeningSockets(ssOutput);
  const rows = String(ssOutput ?? '').split('\n').filter(line => line.trim() && !/^\s*Netid\s+State\b/.test(line));
  if (ssExit !== 0 || !String(ssOutput ?? '').trim() || sockets.length !== rows.length ||
      sockets.some(s => !['tcp', 'udp'].includes(s.proto) || !s.host || !Number.isInteger(s.port))) {
    return {
      name: 'listening_sockets',
      ok: false,
      summary: 'Failed to inspect listening sockets via ss.',
      exposed: [],
      allowlisted: [],
      totalSockets: 0,
      remedy: 'Ensure iproute2 (`ss`) is installed and reachable on the remote host.',
    };
  }

  const parsedAllow = allowListeners.map(item =>
    typeof item === 'string' ? parseAllowListenerSpec(item) : item,
  );
  const exposed = [];
  const allowlisted = [];

  for (const sock of sockets) {
    const cls = classifySocketAddress(sock);
    if (!cls.exposed) continue;

    const enriched = { ...sock, scope: cls.scope };
    const explicitMatch = !(sock.proto === 'tcp' && sock.port === 22) &&
      parsedAllow.some(a => a.proto === sock.proto && a.port === sock.port);
    const sshMatch = firewallActiveDefaultDeny && isAttributedSshListener(sock);

    if (explicitMatch || sshMatch) {
      allowlisted.push(enriched);
    } else {
      exposed.push(enriched);
    }
  }

  if (exposed.length === 0) {
    const ok = allowlisted.some(isAttributedSshListener);
    return {
      name: 'listening_sockets',
      ok,
      summary: ok
        ? `No unexpected public listeners (${sockets.length} total, ${allowlisted.length} permitted).`
        : 'No public TCP/22 listener attributed to sshd or systemd.',
      ...(ok ? {} : { remedy: 'Check ssh.service or ssh.socket and inspect listeners with sudo ss -tulnp.' }),
      exposed,
      allowlisted,
      totalSockets: sockets.length,
    };
  }

  const onlySshWithoutFirewall = exposed.every(s => s.proto === 'tcp' && s.port === 22);
  const remedy = onlySshWithoutFirewall
    ? 'TCP/22 listener requires positive sshd/systemd attribution (`sudo ss -tulnp`) AND an active operator-IP-only host firewall.'
    : 'Stop or rebind every listed non-SSH daemon to 127.0.0.1 or ::1 (or pass --allow-listener <proto:port> if intentionally permitted).';

  return {
    name: 'listening_sockets',
    ok: false,
    summary: `Found ${exposed.length} unexpected public/wildcard listening socket(s): ${exposed
      .map(s => `${s.netid} ${s.local}${s.processes.length ? ` (${s.processes.join(',')})` : ''}`)
      .join('; ')}`,
    exposed,
    allowlisted,
    totalSockets: sockets.length,
    remedy,
  };
}

export function parseSshdConfig(text) {
  const directives = {};
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9]+)(?:\s+|=)(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim().toLowerCase();
    if (key === 'match') break;
    if (key === 'allowusers') {
      (directives.allowusers ??= []).push(...match[2].trim().split(/\s+/));
    } else if (!(key in directives)) {
      directives[key] = value;
    }
  }
  return directives;
}

export function evaluateSshDaemon({
  sshServiceActive = 'unknown',
  sshServiceEnabled = 'unknown',
  sshSocketActive = 'unknown',
  sshSocketEnabled = 'unknown',
  sshdInstalled = 'yes',
  sshdConfigText = '',
  operator = '',
  operatorConfig = '',
  rootConfig = '',
} = {}) {
  const issues = [];
  const activeStates = new Set(['active', 'listening']);

  if (sshdInstalled !== 'yes') {
    issues.push('OpenSSH server (`sshd`) is not installed');
  }
  if (!activeStates.has(sshServiceActive) && !activeStates.has(sshSocketActive)) {
    issues.push(
      `Neither ssh.service ("${sshServiceActive}") nor ssh.socket ("${sshSocketActive}") is active`,
    );
  }

  const directives = parseSshdConfig(sshdConfigText);
  if (!operator || operator === 'root') issues.push('A dedicated non-root operator is required');
  const expected = {
    PermitRootLogin: 'no',
    PasswordAuthentication: 'no',
    KbdInteractiveAuthentication: 'no',
    PubkeyAuthentication: 'yes',
    PermitEmptyPasswords: 'no',
    AuthenticationMethods: 'publickey',
  };
  for (const [context, config] of [
    ['global', directives],
    ['operator', parseSshdConfig(operatorConfig)],
    ['root', parseSshdConfig(rootConfig)],
  ]) {
    if (!Object.keys(config).length) {
      issues.push(`Missing effective sshd configuration for ${context}`);
      continue;
    }
    for (const [name, value] of Object.entries(expected)) {
      const actual = config[name.toLowerCase()];
      if (actual !== value) {
        issues.push(`sshd ${name} for ${context} is "${actual ?? 'unset'}" (expected "${value}")`);
      }
    }
    if (config.allowusers?.length !== 1 || config.allowusers[0] !== operator) {
      issues.push(`sshd AllowUsers for ${context} must list only the operator "${operator}"`);
    }
  }

  return {
    name: 'ssh_daemon',
    ok: issues.length === 0,
    summary:
      issues.length === 0
        ? 'Hardened key-only OpenSSH active (root/password auth disabled, pubkey auth enabled).'
        : issues.join('; '),
    details: {
      sshServiceActive,
      sshServiceEnabled,
      sshSocketActive,
      sshSocketEnabled,
      sshdInstalled,
      directives,
    },
    issues,
    ...(issues.length > 0
      ? {
          remedy:
            'Run `node scripts/cubepath/render-cloud-init.mjs --post-boot --user <operator> | ssh <host> "sudo -n bash -se"` to install /etc/ssh/sshd_config.d/00-cubepath-hardening.conf (PermitRootLogin no, PasswordAuthentication no, KbdInteractiveAuthentication no, PermitEmptyPasswords no, PubkeyAuthentication yes).',
        }
      : {}),
  };
}

function isUfwSshTarget(to) {
  return /^22\/tcp(?:\s+\(v6\))?(?:\s+on\s+[A-Za-z0-9._-]+)?$/i.test(to.trim());
}

export function parseUfwStatus(ufwOutput, { ipv6Config = 'unknown' } = {}) {
  const text = String(ufwOutput ?? '');
  const lines = text.split('\n');
  let active = false;
  let defaultIncoming = null;
  let defaultOutgoing = null;
  let defaultRouted = null;
  let inRules = false;
  let hasV6Rules = false;
  const rules = [];
  const allowedSshSources = [];
  const publicAllowRules = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Status:\s*active$/i.test(line)) {
      active = true;
      continue;
    }
    if (/^Status:\s*inactive$/i.test(line)) {
      active = false;
      continue;
    }
    const defaultMatch = line.match(/^Default:\s*(.+)$/i);
    if (defaultMatch) {
      const incoming = defaultMatch[1].match(/\b(allow|deny|reject)\s+\(incoming\)/i);
      const outgoing = defaultMatch[1].match(/\b(allow|deny|reject)\s+\(outgoing\)/i);
      const routed = defaultMatch[1].match(/\b(allow|deny|reject|disabled)\s+\(routed\)/i);
      if (incoming) defaultIncoming = incoming[1].toLowerCase();
      if (outgoing) defaultOutgoing = outgoing[1].toLowerCase();
      if (routed) defaultRouted = routed[1].toLowerCase();
      continue;
    }
    if (/^--\s+--+/.test(line)) {
      inRules = true;
      continue;
    }
    if (!inRules) continue;

    const ruleBody = line.replace(/\s+#.*$/, '').trim();
    if (!ruleBody) continue;
    if (/\(v6\)/i.test(ruleBody)) hasV6Rules = true;

    const actionMatch = ruleBody.match(
      /^(.+?)\s+(ALLOW IN|DENY IN|REJECT IN|LIMIT IN|ALLOW OUT|DENY OUT|REJECT OUT|ALLOW FWD|DENY FWD|REJECT FWD|ALLOW|DENY|REJECT|LIMIT)\s+(.+)$/i,
    );
    if (!actionMatch) {
      publicAllowRules.push({ raw: line, reason: 'unparseable-rule' });
      continue;
    }
    const to = actionMatch[1].trim();
    const action = actionMatch[2].toUpperCase();
    const from = actionMatch[3].trim();
    const entry = { to, action, from, raw: line };
    rules.push(entry);

    const isInboundPermissive =
      action === 'ALLOW IN' || action === 'LIMIT IN' || action === 'ALLOW' || action === 'LIMIT';
    const isForwardPermissive = action === 'ALLOW FWD';
    if (isForwardPermissive) {
      publicAllowRules.push({ ...entry, iface: null, reason: 'routed-forward-allow' });
    } else if (isInboundPermissive) {
      const ifaceMatch = to.match(/\bon\s+([A-Za-z0-9._-]+)(?:\s|$)/);
      const iface = ifaceMatch ? ifaceMatch[1] : null;
      if (iface === 'lo') continue;
      if (isUfwSshTarget(to)) {
        try {
          const cidr = validateAllowedSshCidr(from);
          allowedSshSources.push(cidr);
          continue;
        } catch {
          publicAllowRules.push({ ...entry, iface, reason: 'broad-or-wildcard-ssh-allow' });
          continue;
        }
      }
      publicAllowRules.push({ ...entry, iface, reason: 'non-ssh-inbound-allow' });
    }
  }

  const ipv6Enabled =
    ipv6Config.toLowerCase() === 'yes' || (ipv6Config === 'unknown' && hasV6Rules);

  return {
    active,
    defaultIncoming,
    defaultOutgoing,
    defaultRouted,
    ipv6Config,
    ipv6Enabled,
    rules,
    allowedSshSources,
    publicAllowRules,
  };
}

function isSafeNftEstablishedAccept(stmt) {
  if (/\bct\s+state\s*!=/.test(stmt)) return false;
  const match = stmt.match(
    /\bct\s+state\s+(?:\{([^}]+)\}|([a-zA-Z0-9_,-]+))\s+(?:counter(?:\s+packets\s+\d+\s+bytes\s+\d+)?\s+)?accept\b/,
  );
  if (!match) return false;
  const rawStates = (match[1] ?? match[2] ?? '').trim();
  const tokens = rawStates
    .split(',')
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  return tokens.every(t => t === 'established' || t === 'related');
}

function isSafeNftLoopbackRule(stmt) {
  if (/\b(?:iifname|iif)\s*!=/.test(stmt)) return false;
  return /\b(?:iifname|iif)\s+"?lo"?(?:\s|$)/.test(stmt);
}

function extractSafeNftSshSource(stmt) {
  if (/\bsaddr\s*!=/.test(stmt)) return null;
  const match = stmt.match(
    /^\s*(?:ip|ip6)\s+saddr\s+([0-9a-fA-F:./]+)\s+tcp\s+dport\s+22(?:\s+ct\s+state\s+new)?(?:\s+counter(?:\s+packets\s+\d+\s+bytes\s+\d+)?)?\s+accept\s*$/,
  );
  if (!match) return null;
  try {
    return validateAllowedSshCidr(match[1]);
  } catch {
    return null;
  }
}

function inspectNftInputStatement(chain, rawStmt) {
  const stmt = rawStmt.trim();
  if (!stmt) return;

  if (/\bhook\s+input\b/.test(stmt)) {
    chain.isInputHook = true;
  }
  const policyMatch = stmt.match(/\bpolicy\s+(accept|drop|reject)\b/i);
  if (policyMatch) {
    chain.policy = policyMatch[1].toLowerCase();
  }
  if (!chain.isInputHook) return;
  if (/\bhook\s+input\b/.test(stmt) || /^policy\s+(accept|drop|reject)$/i.test(stmt)) return;

  const hasJumpOrGoto = /\b(?:jump|goto)\b/.test(stmt);
  const hasAccept = /\baccept\b/.test(stmt);
  if (hasJumpOrGoto) {
    if (!isSafeNftLoopbackRule(stmt)) {
      chain.unsafeAcceptRules.push(stmt);
    }
    return;
  }
  if (hasAccept) {
    if (isSafeNftEstablishedAccept(stmt) || isSafeNftLoopbackRule(stmt)) return;
    const sshSource = extractSafeNftSshSource(stmt);
    if (sshSource) {
      chain.allowedSshSources.push(sshSource);
      return;
    }
    chain.unsafeAcceptRules.push(stmt);
  }
}

export function parseNftRuleset(nftOutput) {
  const text = String(nftOutput ?? '');
  const lines = text.split('\n');
  let currentFamily = null;
  let braceDepth = 0;
  let chainStartDepth = 0;
  let currentChain = null;
  const inputChains = [];

  for (const rawLine of lines) {
    let rest = rawLine.replace(/#.*$/, '').trim();
    while (rest.length > 0) {
      if (!currentChain) {
        const tableMatch = rest.match(/^table\s+(inet|ip|ip6|bridge|arp|netdev)\s+\S+\s*\{/);
        if (tableMatch) {
          currentFamily = tableMatch[1];
          braceDepth += 1;
          rest = rest.slice(tableMatch[0].length).trim();
          continue;
        }
        const chainMatch = rest.match(/^chain\s+(\S+)\s*\{/);
        if (chainMatch) {
          braceDepth += 1;
          currentChain = {
            family: currentFamily,
            name: chainMatch[1],
            isInputHook: false,
            policy: null,
            allowedSshSources: [],
            unsafeAcceptRules: [],
          };
          chainStartDepth = braceDepth;
          rest = rest.slice(chainMatch[0].length).trim();
          continue;
        }
        if (rest.startsWith('}')) {
          braceDepth = Math.max(0, braceDepth - 1);
          if (braceDepth === 0) currentFamily = null;
          rest = rest.slice(1).trim();
          continue;
        }
        const opens = (rest.match(/\{/g) ?? []).length;
        const closes = (rest.match(/\}/g) ?? []).length;
        braceDepth = Math.max(0, braceDepth + opens - closes);
        if (braceDepth === 0) currentFamily = null;
        break;
      }

      let stmt = '';
      let inlineBrace = 0;
      let closedChain = false;
      let idx = 0;
      for (; idx < rest.length; idx += 1) {
        const ch = rest[idx];
        if (ch === '{') {
          inlineBrace += 1;
          stmt += ch;
        } else if (ch === '}') {
          if (inlineBrace > 0) {
            inlineBrace -= 1;
            stmt += ch;
          } else {
            inspectNftInputStatement(currentChain, stmt);
            stmt = '';
            braceDepth = Math.max(0, braceDepth - 1);
            if (braceDepth < chainStartDepth) {
              if (currentChain.isInputHook) inputChains.push(currentChain);
              currentChain = null;
              closedChain = true;
            }
            if (braceDepth === 0) currentFamily = null;
            idx += 1;
            break;
          }
        } else if (ch === ';' && inlineBrace === 0) {
          inspectNftInputStatement(currentChain, stmt);
          stmt = '';
        } else {
          stmt += ch;
        }
      }
      if (!closedChain && stmt.trim()) {
        inspectNftInputStatement(currentChain, stmt);
      }
      rest = rest.slice(idx).trim();
    }
  }

  return { inputChains };
}

export function evaluateHostFirewall({
  ufwInstalled = 'yes',
  ufwExit = 0,
  ufwOutput = '',
  ufwIpv6 = 'yes',
  nftInstalled = 'no',
  nftExit = 127,
  nftOutput = '',
  expectedSshFrom = null,
} = {}) {
  if (ufwInstalled === 'yes' && ufwExit === 0 && String(ufwOutput).trim()) {
    const parsed = parseUfwStatus(ufwOutput, { ipv6Config: ufwIpv6 });
    const issues = [];
    if (!parsed.active) {
      issues.push('UFW is inactive');
    }
    if (parsed.defaultIncoming !== 'deny' && parsed.defaultIncoming !== 'reject') {
      issues.push(
        `UFW default incoming policy is "${parsed.defaultIncoming ?? 'unknown'}" (expected deny or reject)`,
      );
    }
    if (!['deny', 'reject', 'disabled'].includes(parsed.defaultRouted)) {
      issues.push(`UFW default routed policy is "${parsed.defaultRouted ?? 'unknown'}" (expected deny, reject, or disabled)`);
    }
    if (!parsed.ipv6Enabled) {
      issues.push(`UFW IPv6 filtering is not enabled (/etc/default/ufw IPV6=${parsed.ipv6Config})`);
    }
    if (parsed.publicAllowRules.length > 0) {
      issues.push(
        `UFW has ${parsed.publicAllowRules.length} disallowed inbound/routed ALLOW/LIMIT rule(s): ${parsed.publicAllowRules
          .map(r => r.raw)
          .join('; ')}`,
      );
    }
    issues.push(...sshSourceIssues('UFW', parsed.allowedSshSources, expectedSshFrom));
    return {
      name: 'host_firewall',
      backend: 'ufw',
      ok: issues.length === 0,
      summary:
        issues.length === 0
          ? `UFW active (IPv4+IPv6), default-deny incoming, operator-IP-only TCP/22 (${parsed.allowedSshSources.join(', ')}).`
          : issues.join('; '),
      details: parsed,
      issues,
      ...(issues.length > 0
        ? {
            remedy:
              'Configure UFW with IPV6=yes, `sudo ufw --force reset && sudo ufw default deny incoming && sudo ufw default allow outgoing && sudo ufw default deny routed && sudo ufw allow from <your-ip>/32 to any port 22 proto tcp && sudo ufw --force enable`.',
          }
        : {}),
    };
  }

  if (nftInstalled === 'yes' && nftExit === 0 && String(nftOutput).trim()) {
    const parsed = parseNftRuleset(nftOutput);
    const issues = [];
    const families = new Set(parsed.inputChains.map(c => c.family));
    const coversV4 = families.has('inet') || families.has('ip');
    const coversV6 = families.has('inet') || families.has('ip6');
    const allowedSshSources = parsed.inputChains.flatMap(c => c.allowedSshSources);
    if (parsed.inputChains.length === 0) {
      issues.push('nftables has no input filter hook chain');
    } else {
      if (!coversV4) issues.push('nftables has no IPv4 input filter hook');
      if (!coversV6) issues.push('nftables has no IPv6 input filter hook');
      for (const chain of parsed.inputChains) {
        if (chain.policy !== 'drop' && chain.policy !== 'reject') {
          issues.push(
            `nftables ${chain.family} input chain "${chain.name}" has policy "${chain.policy ?? 'accept'}" (expected drop/reject)`,
          );
        }
        if (chain.unsafeAcceptRules.length > 0) {
          issues.push(
            `nftables ${chain.family} input chain "${chain.name}" has disallowed accept rule(s): ${chain.unsafeAcceptRules.join('; ')}`,
          );
        }
      }
      issues.push(...sshSourceIssues('nftables', allowedSshSources, expectedSshFrom));
    }
    return {
      name: 'host_firewall',
      backend: 'nftables',
      ok: issues.length === 0,
      summary:
        issues.length === 0
          ? `nftables active (IPv4+IPv6) with default-drop input hook and operator-IP-only TCP/22 (${allowedSshSources.join(', ')}).`
          : issues.join('; '),
      details: parsed,
      issues,
      ...(issues.length > 0
        ? { remedy: 'Install and enable UFW with default-deny incoming and allow TCP/22 from operator IP(s) only.' }
        : {}),
    };
  }

  return {
    name: 'host_firewall',
    backend: 'none',
    ok: false,
    summary:
      'Unable to verify an active host firewall (UFW and nftables were unavailable or required sudo).',
    issues: ['host firewall status could not be verified'],
    remedy:
      'Ensure UFW is installed and active (`sudo ufw status verbose`) and that the user has passwordless sudo or run as an authorized operator.',
  };
}

export function evaluateHostPrereqs({
  os = '',
  arch = '',
  uid = '',
  user = '',
  shell = '',
  linger = '',
  bwrap = '',
  skip = false,
} = {}) {
  if (skip) {
    return {
      name: 'host_prereqs',
      ok: true,
      skipped: true,
      summary: 'Skipped benchmark host prerequisites (--skip-prereqs).',
      issues: [],
    };
  }

  const issues = [];
  if (os !== 'Linux') issues.push(`OS is "${os || 'unknown'}" (expected Linux)`);
  if (arch !== 'x86_64') issues.push(`Architecture is "${arch || 'unknown'}" (expected x86_64)`);
  if (!/^\d+$/.test(String(uid)) || Number(uid) === 0) {
    issues.push(`Connected as root or invalid UID "${uid}" (benchmark runs require a dedicated non-root user)`);
  }
  if (!shell.endsWith('/bash')) {
    issues.push(`Login shell for ${user || 'user'} is "${shell || 'unknown'}" (expected /bin/bash)`);
  }
  if (linger.toLowerCase() !== 'yes') {
    issues.push(`systemd Linger is "${linger || 'no'}" (run \`sudo loginctl enable-linger ${user || '<user>'}\`)`);
  }

  if (bwrap !== 'yes') {
    issues.push('bubblewrap cannot isolate agents (see "Linux setup" in docs/running-benchmarks.md)');
  }

  return {
    name: 'host_prereqs',
    ok: issues.length === 0,
    skipped: false,
    summary:
      issues.length === 0
        ? `Linux x86_64, non-root (${user}), bash, Linger=yes, bubblewrap works.`
        : issues.join('; '),
    issues,
  };
}

export function evaluateIpv4Outbound({
  skipped = false,
  defaultRoute = '',
  githubHttp = '',
} = {}) {
  if (skipped) {
    return {
      name: 'ipv4_outbound',
      ok: true,
      skipped: true,
      summary: 'Skipped outbound IPv4 reachability check (--skip-ipv4-check).',
      issues: [],
    };
  }

  const issues = [];
  if (!String(defaultRoute).trim()) {
    issues.push('No IPv4 default route found (enable IPv4 dual-stack on the CubePath VM)');
  }
  const code = String(githubHttp).trim();
  if (!/^[234]\d\d$/.test(code)) {
    issues.push(
      `IPv4 HTTPS probe to https://github.com/robots.txt failed (status="${code || 'empty'}")`,
    );
  }

  return {
    name: 'ipv4_outbound',
    ok: issues.length === 0,
    skipped: false,
    summary:
      issues.length === 0
        ? `IPv4 dual-stack outbound OK (GitHub HTTP ${code}).`
        : issues.join('; '),
    issues,
    ...(issues.length > 0
      ? {
          remedy:
            'Enable IPv4 dual-stack networking on the CubePath VPS and confirm outbound IPv4 is allowed in the Cloud Firewall Group and UFW.',
        }
      : {}),
  };
}

export function evaluateSecretHygiene({
  cloudInitSecretLeak,
  probeError = false,
} = {}) {
  const issues = [];
  if (probeError || !['yes', 'no'].includes(cloudInitSecretLeak)) {
    issues.push('Incomplete credential inspection. Check non-interactive sudo, Python 3 and file access.');
  }
  if (cloudInitSecretLeak === 'yes') {
    issues.push(
      'Leftover secret material found in /var/lib/cloud/instance(s)/.../user-data.txt*.',
    );
  }

  return {
    name: 'secret_hygiene',
    ok: issues.length === 0,
    summary:
      issues.length === 0
        ? 'No leftover cloud-init secrets on host.'
        : issues.join('; '),
    issues,
  };
}

export function validatePublicIp(ip) {
  const trimmed = String(ip ?? '').trim();
  const family = isIP(trimmed);
  if (family === 0) {
    throw new Error(`Invalid --public-ip "${ip}": expected a literal IPv4 or IPv6 address.`);
  }
  if (!isSafeUnicast(trimmed, { publicOnly: true })) {
    throw new Error(`Refusing non-public --public-ip "${trimmed}".`);
  }
  return trimmed;
}

export function parsePublicPorts(csv) {
  const parts = String(csv ?? '')
    .split(',')
    .map(p => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--public-ports must list at least one TCP port.');
  }
  const ports = [];
  const seen = new Set();
  for (const part of parts) {
    if (!/^\d{1,5}$/.test(part)) {
      throw new Error(`Invalid port in --public-ports: "${part}"`);
    }
    const port = Number(part);
    if (port < 1 || port > 65535) {
      throw new Error(`Port out of range in --public-ports: ${port}`);
    }
    if (!seen.has(port)) {
      seen.add(port);
      ports.push(port);
    }
  }
  return ports;
}

export function probeTcpPort(ip, port, timeoutMs = DEFAULT_PUBLIC_TIMEOUT_MS) {
  return new Promise(resolveProbe => {
    const socket = new Socket();
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe({ port, ...result });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ state: 'open', code: 'CONNECTED' }));
    socket.once('timeout', () => finish({ state: 'filtered', code: 'ETIMEDOUT' }));
    socket.once('error', error => {
      const code = error?.code ?? 'ERROR';
      if (code === 'ECONNREFUSED') {
        finish({ state: 'closed', code });
      } else if (code === 'ETIMEDOUT') {
        finish({ state: 'filtered', code });
      } else if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'EACCES') {
        finish({ state: 'unreachable', code });
      } else {
        finish({ state: 'error', code, message: error.message });
      }
    });

    socket.connect({ host: ip, port });
  });
}

export async function probePublicPorts(
  publicIp,
  { ports = DEFAULT_PUBLIC_PORTS, timeoutMs = DEFAULT_PUBLIC_TIMEOUT_MS, probe = probeTcpPort } = {},
) {
  const ip = validatePublicIp(publicIp);
  const results = await Promise.all(ports.map(port => probe(ip, port, timeoutMs)));
  const openPorts = results.filter(r => r.state === 'open');
  const unreachablePorts = results.filter(r => r.state === 'unreachable' || r.state === 'error');
  const issues = [];
  if (openPorts.length > 0) {
    issues.push(
      `Public IP ${ip} accepted TCP connections on port(s): ${openPorts.map(r => r.port).join(', ')}`,
    );
  }
  if (unreachablePorts.length > 0) {
    issues.push(
      `Client could not route probe to ${ip} (${unreachablePorts
        .map(r => `${r.port}:${r.code}`)
        .join(', ')}); cannot prove ports are firewalled from this client network.`,
    );
  }

  return {
    name: 'public_ip_probe',
    ok: issues.length === 0,
    publicIp: ip,
    results,
    summary:
      issues.length === 0
        ? `Public IP ${ip} verified dark across ${results.length} non-SSH TCP port(s) (${results
            .map(r => `${r.port}:${r.state}`)
            .join(', ')}).`
        : issues.join('; '),
    issues,
  };
}

function parseKeyValueLines(block) {
  const map = {};
  const rest = [];
  for (const line of String(block ?? '').split('\n')) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && rest.length === 0) {
      map[match[1]] = match[2];
    } else if (line.length > 0 || rest.length > 0) {
      rest.push(line);
    }
  }
  return { kv: map, body: rest.join('\n').trim() };
}

export function parseRemoteProbeOutput(rawOutput) {
  const sections = {};
  let current = null;
  let buffer = [];
  for (const line of String(rawOutput ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const header = line.match(/^===SECTION:([a-z0-9_]+)===$/);
    if (header) {
      if (current !== null) {
        sections[current] = buffer.join('\n');
      }
      current = header[1];
      buffer = [];
    } else if (current !== null) {
      buffer.push(line);
    }
  }
  if (current !== null) {
    sections[current] = buffer.join('\n');
  }
  return sections;
}

export function evaluateSecurityReport(
  sections,
  {
    host = 'unknown',
    expectedSshFrom = null,
    allowListeners = [],
    skipIpv4Check = false,
    skipPrereqs = false,
    publicIpResult = null,
  } = {},
) {
  const meta = parseKeyValueLines(sections.meta ?? '').kv;
  const ssParsed = parseKeyValueLines(sections.ss ?? '');
  const sshUnits = parseKeyValueLines(sections.ssh_units ?? '');
  const ufwParsed = parseKeyValueLines(sections.ufw ?? '');
  const nftParsed = parseKeyValueLines(sections.nft ?? '');
  const ipv4 = parseKeyValueLines(sections.ipv4 ?? '').kv;
  const hygiene = parseKeyValueLines(sections.hygiene ?? '').kv;

  const hostFirewall = evaluateHostFirewall({
    ufwInstalled: ufwParsed.kv.UFW_INSTALLED ?? 'no',
    ufwExit: Number(ufwParsed.kv.UFW_EXIT ?? 1),
    ufwOutput: ufwParsed.body,
    ufwIpv6: ufwParsed.kv.UFW_IPV6 ?? 'unknown',
    nftInstalled: nftParsed.kv.NFT_INSTALLED ?? 'no',
    nftExit: Number(nftParsed.kv.NFT_EXIT ?? 127),
    nftOutput: nftParsed.body,
    expectedSshFrom,
  });

  const listeningSockets = evaluateListeningSockets(ssParsed.body, {
    ssExit: Number(ssParsed.kv.SS_EXIT ?? 1),
    allowListeners,
    firewallActiveDefaultDeny: hostFirewall.ok,
  });

  const sshDaemon = evaluateSshDaemon({
    sshServiceActive: sshUnits.kv.SSH_SERVICE_ACTIVE ?? 'unknown',
    sshServiceEnabled: sshUnits.kv.SSH_SERVICE_ENABLED ?? 'unknown',
    sshSocketActive: sshUnits.kv.SSH_SOCKET_ACTIVE ?? 'unknown',
    sshSocketEnabled: sshUnits.kv.SSH_SOCKET_ENABLED ?? 'unknown',
    sshdInstalled: sshUnits.kv.SSHD_INSTALLED ?? 'unknown',
    sshdConfigText: sshUnits.kv.SSHD_CONFIG_SOURCE === 'sshd-T' ? sshUnits.body : '',
    operator: meta.USER,
    operatorConfig: sections.ssh_operator,
    rootConfig: sections.ssh_root,
  });

  const hostPrereqs = evaluateHostPrereqs({
    os: meta.OS ?? '',
    arch: meta.ARCH ?? '',
    uid: meta.UID ?? '',
    user: meta.USER ?? '',
    shell: meta.SHELL ?? '',
    linger: meta.LINGER ?? '',
    bwrap: meta.BWRAP ?? '',
    skip: skipPrereqs,
  });

  const ipv4Outbound = evaluateIpv4Outbound({
    skipped: skipIpv4Check || ipv4.SKIPPED === 'yes',
    defaultRoute: ipv4.IPV4_DEFAULT_ROUTE ?? '',
    githubHttp: ipv4.IPV4_GITHUB_HTTP ?? '',
  });

  const secretHygiene = evaluateSecretHygiene({
    cloudInitSecretLeak: hygiene.CLOUD_INIT_SECRET_LEAK,
    probeError: hygiene.HYGIENE_ERROR === 'yes' || !Object.hasOwn(sections, 'end'),
  });

  const checks = [
    listeningSockets,
    sshDaemon,
    hostFirewall,
    hostPrereqs,
    ipv4Outbound,
    secretHygiene,
  ];
  if (publicIpResult) {
    checks.push(publicIpResult);
  }

  const failed = checks.filter(c => !c.ok);
  return {
    schema_version: 2,
    host,
    remoteHostname: meta.HOSTNAME ?? null,
    remoteUser: meta.USER ?? null,
    ok: failed.length === 0,
    passedCount: checks.filter(c => c.ok && !c.skipped).length,
    skippedCount: checks.filter(c => c.skipped).length,
    failedCount: failed.length,
    checks,
  };
}

export function formatHumanReport(report) {
  const lines = [
    `CubePath Node Security Verification: ${report.host}${report.remoteHostname ? ` (${report.remoteHostname})` : ''}`,
    `Verdict: ${report.ok ? 'PASS' : 'FAIL'} (${report.passedCount} passed, ${report.failedCount} failed, ${report.skippedCount} skipped)`,
    '',
  ];
  for (const check of report.checks) {
    const tag = check.skipped ? 'SKIP' : check.ok ? 'PASS' : 'FAIL';
    lines.push(`[${tag}] ${check.name}: ${check.summary}`);
    if (!check.ok && check.remedy) {
      lines.push(`       Remedy: ${check.remedy}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    host: null,
    expectedSshFrom: null,
    publicIp: null,
    publicPorts: [...DEFAULT_PUBLIC_PORTS],
    publicTimeoutMs: DEFAULT_PUBLIC_TIMEOUT_MS,
    allowListeners: [],
    skipIpv4Check: false,
    skipPrereqs: false,
    json: false,
  };

  function requireValue(flag, i) {
    if (i + 1 >= argv.length) {
      throw new Error(`Option ${flag} requires a value.`);
    }
    return argv[i + 1];
  }

  const rawSshFrom = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--allow-ssh-from') {
      rawSshFrom.push(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--allow-ssh-from=')) {
      rawSshFrom.push(arg.slice('--allow-ssh-from='.length));
    } else if (arg === '--skip-ipv4-check') {
      opts.skipIpv4Check = true;
    } else if (arg === '--skip-prereqs') {
      opts.skipPrereqs = true;
    } else if (arg === '--public-ip') {
      opts.publicIp = validatePublicIp(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--public-ip=')) {
      opts.publicIp = validatePublicIp(arg.slice('--public-ip='.length));
    } else if (arg === '--public-ports') {
      opts.publicPorts = parsePublicPorts(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--public-ports=')) {
      opts.publicPorts = parsePublicPorts(arg.slice('--public-ports='.length));
    } else if (arg === '--public-timeout-ms') {
      const raw = requireValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(raw) || Number(raw) < 100 || Number(raw) > 30000) {
        throw new Error(`Invalid --public-timeout-ms "${raw}": expected integer 100..30000.`);
      }
      opts.publicTimeoutMs = Number(raw);
    } else if (arg.startsWith('--public-timeout-ms=')) {
      const raw = arg.slice('--public-timeout-ms='.length);
      if (!/^\d+$/.test(raw) || Number(raw) < 100 || Number(raw) > 30000) {
        throw new Error(`Invalid --public-timeout-ms "${raw}": expected integer 100..30000.`);
      }
      opts.publicTimeoutMs = Number(raw);
    } else if (arg === '--allow-listener') {
      opts.allowListeners.push(parseAllowListenerSpec(requireValue(arg, i)));
      i += 1;
    } else if (arg.startsWith('--allow-listener=')) {
      opts.allowListeners.push(parseAllowListenerSpec(arg.slice('--allow-listener='.length)));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      if (opts.host !== null) {
        throw new Error(`Unexpected extra positional argument: ${arg}`);
      }
      if (!SSH_HOST_RE.test(arg)) {
        throw new Error(`Invalid SSH host "${arg}".`);
      }
      opts.host = arg;
    }
  }

  if (rawSshFrom.length > 0) {
    opts.expectedSshFrom = validateAllowedSshSources(rawSshFrom);
  }

  if (!opts.help && !opts.host) {
    throw new Error('Missing required <ssh-host> argument. Run with --help for usage.');
  }

  return opts;
}

function defaultRunRemoteProbe(host, { skipIpv4Check = false } = {}) {
  const remoteCmd = skipIpv4Check ? 'bash -s -- --skip-ipv4' : 'bash -s';
  return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host, remoteCmd], {
    input: REMOTE_PROBE_SCRIPT,
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export async function runCli(
  argv,
  {
    runRemoteProbe = defaultRunRemoteProbe,
    probePublic = probePublicPorts,
    stdout = text => process.stdout.write(text),
  } = {},
) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    stdout(`${HELP}\n`);
    return 0;
  }

  const rawProbe = runRemoteProbe(opts.host, { skipIpv4Check: opts.skipIpv4Check });
  const sections = parseRemoteProbeOutput(rawProbe);

  let publicIpResult = null;
  if (opts.publicIp) {
    publicIpResult = await probePublic(opts.publicIp, {
      ports: opts.publicPorts,
      timeoutMs: opts.publicTimeoutMs,
    });
  }

  const report = evaluateSecurityReport(sections, {
    host: opts.host,
    expectedSshFrom: opts.expectedSshFrom,
    allowListeners: opts.allowListeners,
    skipIpv4Check: opts.skipIpv4Check,
    skipPrereqs: opts.skipPrereqs,
    publicIpResult,
  });

  if (opts.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatHumanReport(report));
  }
  return report.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stderr.write(`error: ${error.message}\n`);
      process.exitCode = /Invalid|Unknown|Missing|Unexpected|Refusing|requires a value/.test(error.message)
        ? 2
        : 1;
    });
}
