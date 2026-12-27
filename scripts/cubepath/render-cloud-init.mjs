#!/usr/bin/env node
// Render a hardened, operator-IP-only SSH #cloud-config YAML for a fresh
// CubePath Ubuntu 24.04 LTS or Debian 12/13 benchmark host.
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { validateAllowedSshSources } from './ssh-sources.mjs';
export { validateAllowedSshCidr, validateAllowedSshSources } from './ssh-sources.mjs';

export const DEFAULT_HOSTNAME = 'agent-eval-cubepath';
export const DEFAULT_USER = 'agenteval';

const FIREWALL_SPEC_PATH = fileURLToPath(new URL('./firewall-rules.json', import.meta.url));

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const USERNAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const CRYPT_SHA_HASH_RE = /^\$[56]\$(?:rounds=\d+\$)?[A-Za-z0-9./]{1,16}\$[A-Za-z0-9./]{43,86}$/;
const CRYPT_YESCRYPT_HASH_RE = /^\$y\$[A-Za-z0-9./]{1,16}\$[A-Za-z0-9./]{8,64}\$[A-Za-z0-9./]{22,128}$/;

const RESERVED_USERS = new Set([
  'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news',
  'uucp', 'proxy', 'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody',
  'sshd', 'messagebus', 'syslog', '_apt', 'systemd-network', 'systemd-resolve',
  'polkitd', 'chrony', 'tss', 'uuidd', 'landscape', 'pollinate', 'fwupd-refresh',
]);

const ALLOWED_SSH_KEY_TYPES = new Set([
  'ssh-ed25519',
  'sk-ssh-ed25519@openssh.com',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa',
]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SSH_COMMENT_RE = /^[A-Za-z0-9._@:+/-]+$/;

export const HELP = `Usage: node scripts/cubepath/render-cloud-init.mjs [options]

Render a hardened, operator-IP-only SSH #cloud-config YAML for a fresh CubePath
Ubuntu 24.04 LTS or Debian 12/13 benchmark host.

Options:
  --allow-ssh-from <csv>            Allowed operator IP(s) or narrow CIDR(s) for UFW TCP/22 (required;
                                    e.g. 203.0.113.10/32; repeatable; refuses 0.0.0.0/0, ::/0, loopback)
  --cubepath-api                    Render for the CubePath API (omits directives CubePath rejects;
                                    uses the CubePath-registered SSH key and login)
  --post-boot                       Emit the root setup script to pipe over SSH after CubePath boots
  --hostname <name>                 Hostname (default: ${DEFAULT_HOSTNAME})
  --user <name>                     Dedicated non-root sudo user (default: ${DEFAULT_USER})
  --ssh-authorized-key-file <path>  SSH public key file for standalone YAML mode (repeatable)
  --console-password-hash-stdin     Read crypt hash ($y$/$6$/$5$) from stdin for local KVM console login
  --console-password-hash-env <VAR> Read crypt hash ($y$/$6$/$5$) from env var for local KVM console login
  --no-sudo-nopasswd                Require password for sudo (only allowed with --console-password-hash-*)
  --out <path>                      Write rendered YAML atomically with mode 0600 (refuses Git repos with secrets)
  --firewall-spec                   Print the CubePath Cloud Firewall Group JSON spec and exit
  -h, --help                        Show this help text and exit

Security notes:
  - Raw secret values are NEVER accepted as CLI arguments.
  - OpenSSH enforces key-only auth for the dedicated operator user (PermitRootLogin no,
    PasswordAuthentication no, KbdInteractiveAuthentication no, PubkeyAuthentication yes).
  - UFW denies all inbound IPv4 and IPv6 traffic except TCP/22 from --allow-ssh-from.
  - Pair with a CubePath Cloud Firewall Group (--firewall-spec) allowing TCP/22 only from your IP.`;

export function getFirewallSpec() {
  return JSON.parse(readFileSync(FIREWALL_SPEC_PATH, 'utf8'));
}

export function validateHostname(value) {
  if (typeof value !== 'string' || !HOSTNAME_RE.test(value)) {
    throw new Error(
      `Invalid hostname: must match ${HOSTNAME_RE} (lowercase letters, digits, hyphens, 1-63 chars).`,
    );
  }
  return value;
}

export function validateUsername(value) {
  if (typeof value !== 'string' || !USERNAME_RE.test(value) || RESERVED_USERS.has(value)) {
    throw new Error(
      `Invalid username: must match ${USERNAME_RE} and must not be root or a reserved system account.`,
    );
  }
  return value;
}

export function validateConsolePasswordHash(value) {
  if (typeof value !== 'string') {
    throw new Error('Console password hash must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (!CRYPT_SHA_HASH_RE.test(trimmed) && !CRYPT_YESCRYPT_HASH_RE.test(trimmed)) {
    throw new Error(
      'Invalid console password hash: expected a SHA-512 ($6$), SHA-256 ($5$), or yescrypt ($y$) hash (generate with `openssl passwd -6` or `mkpasswd -m yescrypt`; plaintext passwords are refused).',
    );
  }
  return trimmed;
}

export function validateSshPublicKey(line) {
  if (typeof line !== 'string' || /[\r\n\0]/.test(line)) {
    throw new Error('Invalid SSH public key: must be a single line without control characters.');
  }
  const trimmed = line.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2 || parts.length > 3) {
    throw new Error(
      'Invalid SSH public key: expected "<key-type> <base64-key> [comment]" (authorized_keys option prefixes are not allowed).',
    );
  }
  const [type, keyBody, comment] = parts;
  if (!ALLOWED_SSH_KEY_TYPES.has(type)) {
    throw new Error(
      `Unsupported or unsafe SSH public key type "${type}": allowed types are ${[...ALLOWED_SSH_KEY_TYPES].join(', ')}.`,
    );
  }
  if (keyBody.length < 32 || !BASE64_RE.test(keyBody)) {
    throw new Error('Invalid SSH public key body: expected valid base64 key material.');
  }
  if (comment !== undefined && !SSH_COMMENT_RE.test(comment)) {
    throw new Error(
      `Invalid SSH public key comment: only ${SSH_COMMENT_RE} characters are allowed.`,
    );
  }
  return comment !== undefined ? `${type} ${keyBody} ${comment}` : `${type} ${keyBody}`;
}

export function parseSshAuthorizedKeyText(text) {
  if (typeof text !== 'string') {
    throw new Error('SSH authorized key file content must be a string.');
  }
  const keys = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    keys.push(validateSshPublicKey(line));
  }
  if (keys.length === 0) {
    throw new Error('SSH authorized key file contains no public keys.');
  }
  return keys;
}

export function yamlSingleQuote(value) {
  if (typeof value !== 'string') {
    throw new Error('YAML scalar value must be a string.');
  }
  if (/[\0\r\n\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new Error('YAML scalar value contains disallowed control characters.');
  }
  return `'${value.replaceAll("'", "''")}'`;
}

export function shellSingleQuote(value) {
  if (typeof value !== 'string') {
    throw new Error('Shell scalar value must be a string.');
  }
  if (/[\0\r\n]/.test(value)) {
    throw new Error('Shell scalar value contains disallowed newline or NUL.');
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function yamlBlockLiteral(content, indentSpaces = 6) {
  if (/[\0\r]/.test(content)) {
    throw new Error('Block file content contains disallowed NUL or CR characters.');
  }
  const prefix = ' '.repeat(indentSpaces);
  const normalized = content.endsWith('\n') ? content.slice(0, -1) : content;
  return normalized
    .split('\n')
    .map(line => (line.length === 0 ? '' : `${prefix}${line}`))
    .join('\n');
}

function buildSshdHardeningConf({ user }) {
  return [
    '# Managed by CubePath benchmark cloud-init hardening.',
    '# Key-only SSH for the dedicated operator user; restrict network access via Cloud Firewall + UFW.',
    'PermitRootLogin no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PermitEmptyPasswords no',
    'PubkeyAuthentication yes',
    'AuthenticationMethods publickey',
    `AllowUsers ${user}`,
    'X11Forwarding no',
    'AllowAgentForwarding no',
    'MaxAuthTries 3',
    '',
  ].join('\n');
}

function buildSshHostKeyDropinConf() {
  return [
    '# Managed by CubePath benchmark cloud-init hardening.',
    '# Regenerate missing SSH host keys automatically on first boot from a golden snapshot.',
    '[Service]',
    // ExecCondition runs before the distribution's ExecStartPre=sshd -t.
    'ExecCondition=/usr/bin/ssh-keygen -A',
    '',
  ].join('\n');
}

function buildSysctlHardeningConf() {
  return [
    '# Managed by CubePath benchmark cloud-init hardening.',
    '# Disable IPv4 and IPv6 ICMP redirects and source routing.',
    'net.ipv4.conf.all.accept_redirects = 0',
    'net.ipv4.conf.default.accept_redirects = 0',
    'net.ipv4.conf.all.secure_redirects = 0',
    'net.ipv4.conf.default.secure_redirects = 0',
    'net.ipv4.conf.all.send_redirects = 0',
    'net.ipv4.conf.default.send_redirects = 0',
    'net.ipv4.conf.all.accept_source_route = 0',
    'net.ipv4.conf.default.accept_source_route = 0',
    'net.ipv6.conf.all.accept_redirects = 0',
    'net.ipv6.conf.default.accept_redirects = 0',
    'net.ipv6.conf.all.accept_source_route = 0',
    'net.ipv6.conf.default.accept_source_route = 0',
    '# SYN flood protection and reverse-path filtering.',
    'net.ipv4.tcp_syncookies = 1',
    'net.ipv4.conf.all.rp_filter = 1',
    'net.ipv4.conf.default.rp_filter = 1',
    '',
  ].join('\n');
}

function buildUnattendedUpgradesConf() {
  return [
    '// Managed by CubePath benchmark cloud-init hardening.',
    'APT::Periodic::Update-Package-Lists "1";',
    'APT::Periodic::Unattended-Upgrade "1";',
    'APT::Periodic::AutocleanInterval "7";',
    'DPkg::Lock::Timeout "60";',
    'Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";',
    'Unattended-Upgrade::Remove-Unused-Dependencies "true";',
    '// Keep Automatic-Reboot disabled so overnight runs are not interrupted.',
    'Unattended-Upgrade::Automatic-Reboot "false";',
    '',
  ].join('\n');
}

// CubePath owns the machine and login records and rejects SSH and systemd
// drop-ins in write_files. Finish those settings over authenticated SSH.
export function renderPostBoot(user = DEFAULT_USER) {
  validateUsername(user);
  return `#!/usr/bin/env bash
set -euo pipefail
test "$(id -u)" = 0
test "\${SUDO_USER:-}" = '${user}'
install -d -m 0755 /etc/ssh/sshd_config.d /etc/systemd/system/ssh.service.d /run/sshd
cat > /etc/ssh/sshd_config.d/00-cubepath-hardening.conf <<'SSHD'
${buildSshdHardeningConf({ user })}SSHD
sshd -t
cat > /etc/systemd/system/ssh.service.d/00-hostkeys.conf <<'SSHKEYS'
${buildSshHostKeyDropinConf()}SSHKEYS
systemctl daemon-reload
if systemctl is-active --quiet ssh.service; then
  systemctl reload ssh.service
elif systemctl is-active --quiet ssh.socket; then
  systemctl restart ssh.socket
fi
`;
}

function buildBootstrapScript({ user, allowSshFrom, hasConsolePasswordHash, cubepathApi }) {
  const qUser = shellSingleQuote(user);
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"',
    '',
  ];

  if (hasConsolePasswordHash) {
    lines.push(
      'scrub_bootstrap_secrets() {',
      '  rm -f /var/lib/cloud/instance/user-data.txt \\',
      '        /var/lib/cloud/instance/user-data.txt.i \\',
      '        /var/lib/cloud/instance/cloud-config.txt \\',
      '        /var/lib/cloud/instances/*/user-data.txt \\',
      '        /var/lib/cloud/instances/*/user-data.txt.i \\',
      '        /var/lib/cloud/instances/*/cloud-config.txt',
      '  chmod 0600 /var/log/cloud-init.log /var/log/cloud-init-output.log 2>/dev/null || true',
      '}',
      'trap scrub_bootstrap_secrets EXIT',
      '',
    );
  }

  lines.push(
    '# 1. Lock root account and remove any provider-injected root SSH keys.',
    'passwd -l root >/dev/null',
    'rm -f /root/.ssh/authorized_keys',
    '',
  );

  if (cubepathApi) {
    lines.push(
      '# 2. Harden the CubePath-created operator account while preserving its injected SSH public key.',
      `test "$(id -u ${qUser})" -gt 0`,
      `passwd -l ${qUser} >/dev/null`,
      `operator_home="$(getent passwd ${qUser} | cut -d: -f6)"`,
      '[[ "$operator_home" = /* && "$operator_home" != / ]]',
      'test -s "$operator_home/.ssh/authorized_keys"',
      `usermod -s /bin/bash -aG sudo,systemd-journal ${qUser}`,
      `echo '${user} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-cubepath-operator`,
      'chmod 0440 /etc/sudoers.d/90-cubepath-operator',
      'visudo -cf /etc/sudoers.d/90-cubepath-operator',
      '',
    );
  } else {
    lines.push(
      '# 2. Validate and reload hardened key-only OpenSSH configuration.',
      'sshd -t',
      'if systemctl is-active --quiet ssh.service; then',
      '  systemctl reload ssh.service',
      'elif systemctl is-active --quiet ssh.socket; then',
      '  systemctl restart ssh.socket',
      'fi',
      '',
    );
  }

  lines.push(
    '# 3. Apply kernel network hardening.',
    'sysctl --system >/dev/null 2>&1 || sysctl -p /etc/sysctl.d/99-cubepath-hardening.conf || true',
    '',
    '# 4. Enforce strict operator-IP-only SSH host firewall (IPv4 + IPv6).',
    'if [ -f /etc/default/ufw ]; then',
    '  if grep -Eq \'^IPV6=\' /etc/default/ufw; then',
    '    sed -i \'s/^IPV6=.*/IPV6=yes/\' /etc/default/ufw',
    '  else',
    '    printf \'\\nIPV6=yes\\n\' >> /etc/default/ufw',
    '  fi',
    'fi',
    'ufw --force reset',
    'ufw default deny incoming',
    'ufw default allow outgoing',
    'ufw default deny routed',
    ...allowSshFrom.map(cidr => `ufw allow from ${cidr} to any port 22 proto tcp comment 'Operator SSH'`),
    'ufw --force enable',
    '',
    '# 5. Let bubblewrap isolate agents. Ubuntu 24.04 blocks it until its own profile for it is loaded.',
    'if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then',
    '  install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict',
    '  apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict',
    'fi',
    '',
    '# 6. Let runs continue after the operator logs out.',
    'systemctl daemon-reload',
    `loginctl enable-linger ${qUser}`,
    'systemctl enable --now unattended-upgrades 2>/dev/null || true',
    '',
  );

  if (hasConsolePasswordHash) {
    lines.push('scrub_bootstrap_secrets', '');
  }

  return lines.join('\n');
}

export function renderCloudInit(options = {}) {
  const hostname = validateHostname(options.hostname ?? DEFAULT_HOSTNAME);
  const user = validateUsername(options.user ?? DEFAULT_USER);
  const cubepathApi = Boolean(options.cubepathApi);
  const allowSshFrom = validateAllowedSshSources(options.allowSshFrom ?? []);

  const consolePasswordHash = options.consolePasswordHash != null
    ? validateConsolePasswordHash(options.consolePasswordHash)
    : null;

  const sudoNopasswd = options.sudoNopasswd ?? true;
  if (!sudoNopasswd && !consolePasswordHash) {
    throw new Error(
      'Cannot disable sudo NOPASSWD (--no-sudo-nopasswd) when the user has no Unix password; doing so locks out sudo.',
    );
  }

  const sshAuthorizedKeys = (options.sshAuthorizedKeys ?? []).map(validateSshPublicKey);
  const hasBootstrapSshKeys = sshAuthorizedKeys.length > 0;
  const hasSecrets = Boolean(consolePasswordHash);

  if (cubepathApi && (consolePasswordHash || hasBootstrapSshKeys || !sudoNopasswd)) {
    throw new Error(
      'CubePath API mode uses the registered CubePath SSH key and passwordless sudo; omit console password and inline SSH keys.',
    );
  }
  if (!cubepathApi && !hasBootstrapSshKeys && !consolePasswordHash) {
    throw new Error(
      'Standalone cloud-init requires at least one --ssh-authorized-key-file (or --console-password-hash-*) so the operator can log in.',
    );
  }

  const warnings = [];
  if (cubepathApi) {
    warnings.push(`Set the API user to ${user} and name to ${hostname}. Run --post-boot over SSH before verification.`);
  }
  if (!sudoNopasswd) {
    warnings.push('WARNING: Keep the console password available for sudo. Automated verification requires non-interactive sudo.');
  }

  const writeFiles = [
    {
      path: '/etc/ssh/sshd_config.d/00-cubepath-hardening.conf',
      owner: 'root:root',
      permissions: '0644',
      content: buildSshdHardeningConf({ user }),
    },
    {
      path: '/etc/systemd/system/ssh.service.d/00-hostkeys.conf',
      owner: 'root:root',
      permissions: '0644',
      content: buildSshHostKeyDropinConf(),
    },
    {
      path: '/etc/sysctl.d/99-cubepath-hardening.conf',
      owner: 'root:root',
      permissions: '0644',
      content: buildSysctlHardeningConf(),
    },
    {
      path: '/etc/apt/apt.conf.d/51cubepath-unattended-upgrades',
      owner: 'root:root',
      permissions: '0644',
      content: buildUnattendedUpgradesConf(),
    },
    {
      path: '/usr/local/sbin/cubepath-bootstrap.sh',
      owner: 'root:root',
      permissions: '0700',
      content: buildBootstrapScript({
        user,
        allowSshFrom,
        hasConsolePasswordHash: Boolean(consolePasswordHash),
        cubepathApi,
      }),
    },
  ];

  const yamlLines = [
    '#cloud-config',
    '# Hardened operator-IP-only SSH CubePath benchmark host configuration.',
    '# Generated by scripts/cubepath/render-cloud-init.mjs',
    '# Pair with CubePath Cloud Firewall Group allowing TCP/22 only from operator IP(s).',
    ...(cubepathApi ? [] : [
      `hostname: ${yamlSingleQuote(hostname)}`,
      `fqdn: ${yamlSingleQuote(hostname)}`,
      'manage_etc_hosts: true',
      'preserve_hostname: false',
      'disable_root: true',
      'ssh_pwauth: false',
    ]),
    'package_update: true',
    'package_upgrade: true',
    'packages:',
    '  - apparmor-profiles',
    '  - bubblewrap',
    '  - ca-certificates',
    '  - curl',
    '  - gnupg',
    '  - ufw',
    '  - unattended-upgrades',
  ];
  if (!cubepathApi) yamlLines.push(
    'users:',
    `  - name: ${yamlSingleQuote(user)}`,
    `    gecos: ${yamlSingleQuote('benchmark Operator')}`,
    '    groups: [sudo, systemd-journal]',
    `    shell: ${yamlSingleQuote('/bin/bash')}`,
    `    sudo: ${yamlSingleQuote(sudoNopasswd ? 'ALL=(ALL) NOPASSWD:ALL' : 'ALL=(ALL:ALL) ALL')}`,
    `    lock_passwd: ${consolePasswordHash ? 'false' : 'true'}`,
  );

  if (consolePasswordHash) {
    yamlLines.push(`    hashed_passwd: ${yamlSingleQuote(consolePasswordHash)}`);
  }

  if (hasBootstrapSshKeys) {
    yamlLines.push('    ssh_authorized_keys:');
    for (const key of sshAuthorizedKeys) {
      yamlLines.push(`      - ${yamlSingleQuote(key)}`);
    }
  }

  yamlLines.push('write_files:');
  for (const file of writeFiles) {
    if (cubepathApi && (file.path.startsWith('/etc/ssh/') || file.path.startsWith('/etc/systemd/'))) continue;
    yamlLines.push(
      `  - path: ${yamlSingleQuote(file.path)}`,
      `    owner: ${yamlSingleQuote(file.owner)}`,
      `    permissions: ${yamlSingleQuote(file.permissions)}`,
      '    content: |',
      yamlBlockLiteral(file.content, 6),
    );
  }

  yamlLines.push(
    'runcmd:',
    `  - [${yamlSingleQuote('/usr/local/sbin/cubepath-bootstrap.sh')}]`,
    `final_message: ${yamlSingleQuote(`CubePath benchmark node ${hostname} finished cloud-init (ssh-only). Check cloud-init status and verify access before use.`)}`,
    '',
  );

  return {
    yaml: yamlLines.join('\n'),
    hasSecrets,
    warnings,
    config: {
      hostname,
      user,
      cubepathApi,
      allowSshFrom,
      sudoNopasswd,
      hasConsolePasswordHash: Boolean(consolePasswordHash),
      sshAuthorizedKeyCount: sshAuthorizedKeys.length,
    },
  };
}

export function isInsideGitRepo(targetPath) {
  const abs = resolve(targetPath);
  const dirsToCheck = new Set();

  let cursor = dirname(abs);
  while (true) {
    dirsToCheck.add(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  let existing = dirname(abs);
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  if (existsSync(existing)) {
    let realCursor = realpathSync(existing);
    while (true) {
      dirsToCheck.add(realCursor);
      const parent = dirname(realCursor);
      if (parent === realCursor) break;
      realCursor = parent;
    }
  }

  for (const dir of dirsToCheck) {
    if (existsSync(join(dir, '.git'))) return true;
  }
  return false;
}

export function writeCloudInitFile(targetPath, yaml, { hasSecrets = false } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('--out requires a non-empty file path.');
  }
  const absTarget = resolve(targetPath);

  if (hasSecrets && isInsideGitRepo(absTarget)) {
    throw new Error(
      `Refusing to write secret-bearing cloud-init inside a Git repository: ${absTarget}. Choose a private path outside Git (for example /tmp or a 0700 directory).`,
    );
  }

  let existingStat = null;
  try {
    existingStat = lstatSync(absTarget);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${absTarget}`);
    }
    if (existingStat.isDirectory()) {
      throw new Error(`Target --out path is a directory: ${absTarget}`);
    }
  }

  const parentDir = dirname(absTarget);
  if (!existsSync(parentDir)) {
    throw new Error(`Parent directory does not exist: ${parentDir}`);
  }
  const parentStat = statSync(parentDir);
  if (!parentStat.isDirectory()) {
    throw new Error(`Parent path is not a directory: ${parentDir}`);
  }

  const tmpPath = join(
    parentDir,
    `.cubepath-cloud-init.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  let fd = null;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    writeSync(fd, yaml, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, absTarget);
    return absTarget;
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    firewallSpec: false,
    cubepathApi: false,
    postBoot: false,
    hostname: DEFAULT_HOSTNAME,
    user: DEFAULT_USER,
    allowSshFrom: [],
    consolePasswordHashStdin: false,
    consolePasswordHashEnv: null,
    sshAuthorizedKeyFiles: [],
    sudoNopasswd: true,
    out: null,
  };

  function requireValue(flag, i) {
    if (i + 1 >= argv.length) {
      throw new Error(`Option ${flag} requires a value.`);
    }
    return argv[i + 1];
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--firewall-spec') {
      opts.firewallSpec = true;
    } else if (arg === '--cubepath-api') {
      opts.cubepathApi = true;
    } else if (arg === '--post-boot') {
      opts.postBoot = true;
    } else if (arg === '--hostname') {
      opts.hostname = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--hostname=')) {
      opts.hostname = arg.slice('--hostname='.length);
    } else if (arg === '--user') {
      opts.user = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--user=')) {
      opts.user = arg.slice('--user='.length);
    } else if (arg === '--allow-ssh-from') {
      opts.allowSshFrom.push(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--allow-ssh-from=')) {
      opts.allowSshFrom.push(arg.slice('--allow-ssh-from='.length));
    } else if (arg === '--console-password-hash' || arg.startsWith('--console-password-hash=')) {
      throw new Error(
        'Refusing --console-password-hash on the command line. Use --console-password-hash-stdin or --console-password-hash-env <VAR>.',
      );
    } else if (arg === '--console-password-hash-stdin') {
      opts.consolePasswordHashStdin = true;
    } else if (arg === '--console-password-hash-env') {
      opts.consolePasswordHashEnv = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--console-password-hash-env=')) {
      opts.consolePasswordHashEnv = arg.slice('--console-password-hash-env='.length);
    } else if (arg === '--ssh-authorized-key-file') {
      opts.sshAuthorizedKeyFiles.push(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--ssh-authorized-key-file=')) {
      opts.sshAuthorizedKeyFiles.push(arg.slice('--ssh-authorized-key-file='.length));
    } else if (arg === '--no-sudo-nopasswd') {
      opts.sudoNopasswd = false;
    } else if (arg === '--out') {
      opts.out = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.consolePasswordHashStdin && opts.consolePasswordHashEnv !== null) {
    throw new Error(
      'Specify only one of --console-password-hash-stdin or --console-password-hash-env.',
    );
  }

  return opts;
}

export function runCli(argv, {
  env = process.env,
  readStdin = () => readFileSync(0, 'utf8'),
  readFile = p => readFileSync(p, 'utf8'),
  writeOut = writeCloudInitFile,
  stdout = text => process.stdout.write(text),
  stderr = text => process.stderr.write(text),
} = {}) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    stdout(`${HELP}\n`);
    return 0;
  }
  if (opts.postBoot) {
    if (argv.some(arg => arg !== '--post-boot' && arg !== '--user' && arg !== opts.user && arg !== '--user=' + opts.user)) {
      throw new Error('--post-boot accepts only --user.');
    }
    stdout(renderPostBoot(opts.user));
    return 0;
  }
  if (opts.firewallSpec) {
    stdout(`${JSON.stringify(getFirewallSpec(), null, 2)}\n`);
    return 0;
  }

  let consolePasswordHash = null;
  if (opts.consolePasswordHashStdin) {
    consolePasswordHash = readStdin();
  } else if (opts.consolePasswordHashEnv !== null) {
    const varName = opts.consolePasswordHashEnv;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
      throw new Error(
        `Invalid environment variable name for --console-password-hash-env: ${varName}`,
      );
    }
    const val = env[varName];
    if (!val || !val.trim()) {
      throw new Error(`Environment variable ${varName} is unset or empty.`);
    }
    consolePasswordHash = val;
  }

  const sshAuthorizedKeys = [];
  for (const keyFile of opts.sshAuthorizedKeyFiles) {
    sshAuthorizedKeys.push(...parseSshAuthorizedKeyText(readFile(keyFile)));
  }

  const rendered = renderCloudInit({
    hostname: opts.hostname,
    cubepathApi: opts.cubepathApi,
    user: opts.user,
    allowSshFrom: opts.allowSshFrom,
    consolePasswordHash,
    sshAuthorizedKeys,
    sudoNopasswd: opts.sudoNopasswd,
  });

  for (const warning of rendered.warnings) {
    stderr(`${warning}\n`);
  }

  if (opts.out !== null) {
    const written = writeOut(opts.out, rendered.yaml, { hasSecrets: rendered.hasSecrets });
    stdout(`Wrote hardened cloud-init (mode 0600): ${written}\n`);
  } else {
    if (rendered.hasSecrets) {
      stderr(
        'WARNING: Rendered cloud-init contains secret material; do not redirect stdout into a Git repository or world-readable file (prefer --out with mode 0600 outside Git).\n',
      );
    }
    stdout(rendered.yaml);
  }
  return 0;
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    process.exitCode = 2;
  }
}
