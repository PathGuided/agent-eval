import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getFirewallSpec,
  isInsideGitRepo,
  parseCliArgs,
  parseSshAuthorizedKeyText,
  renderCloudInit,
  runCli,
  validateAllowedSshCidr,
  validateAllowedSshSources,
  validateConsolePasswordHash,
  validateHostname,
  validateSshPublicKey,
  validateUsername,
  writeCloudInitFile,
} from '../scripts/cubepath/render-cloud-init.mjs';

const SAMPLE_SHA512_HASH =
  '$6$saltsalt12345678$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./abcdefghijklmnopqrstuv';
const SAMPLE_YESCRYPT_HASH =
  '$y$j9T$abcdefghijklmno$0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
const SAMPLE_ED25519_PUB =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl operator@workstation';
const SAMPLE_IP = '203.0.113.10';
const SAMPLE_CIDR = '203.0.113.10/32';

function extractWriteFileContent(yaml, targetPath) {
  const lines = yaml.split('\n');
  const marker = `  - path: '${targetPath}'`;
  const idx = lines.indexOf(marker);
  assert.ok(idx >= 0, `expected write_files entry for ${targetPath}`);
  let contentIdx = idx + 1;
  while (contentIdx < lines.length && lines[contentIdx] !== '    content: |') {
    contentIdx += 1;
  }
  assert.equal(lines[contentIdx], '    content: |');
  const block = [];
  for (let i = contentIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === '') {
      block.push('');
    } else if (line.startsWith('      ')) {
      block.push(line.slice(6));
    } else {
      break;
    }
  }
  return `${block.join('\n')}\n`;
}

function assertBashSyntaxOk(scriptText) {
  execFileSync('bash', ['-n'], { input: scriptText, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

test('firewall-rules.json / --firewall-spec enforces operator-IP-only SSH policy', () => {
  const spec = getFirewallSpec();
  assert.equal(spec.provider, 'cubepath');
  assert.equal(spec.policy.inbound_default, 'deny');
  assert.equal(spec.policy.outbound_default, 'allow');
  assert.equal(spec.policy.inbound_rules.length, 1);
  assert.equal(spec.policy.inbound_rules[0].protocol, 'tcp');
  assert.equal(spec.policy.inbound_rules[0].port, '22');
  assert.equal(spec.invariants.public_ssh_port_22, 'operator-ip-only');
  assert.equal(spec.invariants.wildcard_inbound_allowed, false);
  assert.deepEqual(spec.invariants.public_non_ssh_inbound_ports, []);
  assert.equal(spec.invariants.dual_stack_ipv4_required, true);

  let out = '';
  const code = runCli(['--firewall-spec'], { stdout: s => { out += s; }, stderr: () => {} });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), spec);
});

test('renderCloudInit standalone mode enforces key-only SSH, operator-IP UFW, and valid bash bootstrap', () => {
  const keys = parseSshAuthorizedKeyText(`# comment line\n\n${SAMPLE_ED25519_PUB}\n`);
  const res = renderCloudInit({
    hostname: 'eval-eu-01',
    user: 'agenteval',
    allowSshFrom: [SAMPLE_IP],
    sshAuthorizedKeys: keys,
  });

  assert.equal(res.hasSecrets, false);
  assert.ok(res.yaml.startsWith('#cloud-config\n'));
  assert.match(res.yaml, /^hostname: 'eval-eu-01'$/m);
  assert.match(res.yaml, /^disable_root: true$/m);
  assert.match(res.yaml, /^ssh_pwauth: false$/m);
  assert.match(res.yaml, /^  - name: 'agenteval'$/m);
  assert.match(res.yaml, /^    shell: '\/bin\/bash'$/m);
  assert.match(res.yaml, /^    sudo: 'ALL=\(ALL\) NOPASSWD:ALL'$/m);
  assert.match(res.yaml, /^    lock_passwd: true$/m);
  assert.ok(res.yaml.includes(`      - '${SAMPLE_ED25519_PUB}'`));

  // Hardened key-only sshd drop-in
  const sshdConf = extractWriteFileContent(res.yaml, '/etc/ssh/sshd_config.d/00-cubepath-hardening.conf');
  assert.match(sshdConf, /^PermitRootLogin no$/m);
  assert.match(sshdConf, /^PasswordAuthentication no$/m);
  assert.match(sshdConf, /^KbdInteractiveAuthentication no$/m);
  assert.match(sshdConf, /^PermitEmptyPasswords no$/m);
  assert.match(sshdConf, /^PubkeyAuthentication yes$/m);
  assert.match(sshdConf, /^AuthenticationMethods publickey$/m);
  assert.match(sshdConf, /^AllowUsers agenteval$/m);

  // Snapshot-safe host key regeneration drop-in
  const hostkeysConf = extractWriteFileContent(res.yaml, '/etc/systemd/system/ssh.service.d/00-hostkeys.conf');
  assert.match(hostkeysConf, /ExecCondition=\/usr\/bin\/ssh-keygen -A/);

  // Sysctl & unattended-upgrades
  const sysctlConf = extractWriteFileContent(res.yaml, '/etc/sysctl.d/99-cubepath-hardening.conf');
  assert.match(sysctlConf, /net\.ipv4\.conf\.all\.accept_redirects = 0/);
  assert.match(sysctlConf, /net\.ipv6\.conf\.all\.accept_redirects = 0/);
  assert.match(sysctlConf, /net\.ipv4\.conf\.all\.accept_source_route = 0/);
  assert.match(sysctlConf, /net\.ipv6\.conf\.all\.accept_source_route = 0/);
  assert.match(sysctlConf, /net\.ipv4\.conf\.all\.rp_filter = 1/);

  const unattendedConf = extractWriteFileContent(res.yaml, '/etc/apt/apt.conf.d/51cubepath-unattended-upgrades');
  assert.match(unattendedConf, /Unattended-Upgrade::Automatic-Reboot "false";/);
  assert.match(unattendedConf, /DPkg::Lock::Timeout "60";/);

  // Bootstrap script checks
  const bootstrap = extractWriteFileContent(res.yaml, '/usr/local/sbin/cubepath-bootstrap.sh');
  assertBashSyntaxOk(bootstrap);
  assert.match(bootstrap, /passwd -l root/);
  assert.match(bootstrap, /rm -f \/root\/\.ssh\/authorized_keys/);
  assert.doesNotMatch(bootstrap, /systemctl mask ssh/);
  assert.match(bootstrap, /IPV6=yes/);
  assert.match(bootstrap, /ufw default deny incoming/);
  assert.match(bootstrap, /ufw default allow outgoing/);
  assert.match(bootstrap, /ufw default deny routed/);
  assert.match(bootstrap, new RegExp(`ufw allow from ${SAMPLE_CIDR} to any port 22 proto tcp`));
  assert.match(bootstrap, /loginctl enable-linger 'agenteval'/);
});

test('renderCloudInit supports console password hash in standalone mode and scrubs cloud-init metadata', () => {
  for (const hash of [SAMPLE_SHA512_HASH, SAMPLE_YESCRYPT_HASH]) {
    const res = renderCloudInit({
      hostname: 'eval-console',
      user: 'agenteval',
      allowSshFrom: [SAMPLE_CIDR],
      consolePasswordHash: hash,
      sudoNopasswd: false,
    });
    assert.equal(res.hasSecrets, true);
    assert.match(res.yaml, /^disable_root: true$/m);
    assert.match(res.yaml, /^ssh_pwauth: false$/m);
    assert.match(res.yaml, /^    lock_passwd: false$/m);
    assert.match(res.yaml, /^    sudo: 'ALL=\(ALL:ALL\) ALL'$/m);
    assert.ok(res.yaml.includes(`    hashed_passwd: '${hash}'`));
    const bootstrap = extractWriteFileContent(res.yaml, '/usr/local/sbin/cubepath-bootstrap.sh');
    assertBashSyntaxOk(bootstrap);
    assert.match(bootstrap, /trap scrub_bootstrap_secrets EXIT/);
    assert.match(bootstrap, /\/var\/lib\/cloud\/instances\/\*\/user-data\.txt/);
    assert.match(bootstrap, /chmod 0600 \/var\/log\/cloud-init\.log \/var\/log\/cloud-init-output\.log/);
    assert.match(bootstrap, /^scrub_bootstrap_secrets$/m);
  }

  assert.throws(
    () => runCli(['--allow-ssh-from', SAMPLE_CIDR, '--console-password-hash-stdin'], { readStdin: () => '' }),
    /Invalid console password hash/,
  );

  // Disabling sudo NOPASSWD without a password must fail to prevent sudo lockout
  assert.throws(
    () => renderCloudInit({ user: 'agenteval', allowSshFrom: [SAMPLE_CIDR], sshAuthorizedKeys: [SAMPLE_ED25519_PUB], sudoNopasswd: false }),
    /locks out sudo/i,
  );

  // Standalone mode without SSH keys or console password must fail to prevent lockout
  assert.throws(
    () => renderCloudInit({ user: 'agenteval', allowSshFrom: [SAMPLE_CIDR] }),
    /--ssh-authorized-key-file/i,
  );
});

test('strict validators reject invalid CIDRs, wildcards, and YAML/shell injection payloads', () => {
  assert.equal(validateAllowedSshCidr('203.0.113.10'), '203.0.113.10/32');
  assert.equal(validateAllowedSshCidr('203.0.113.0/24'), '203.0.113.0/24');
  assert.equal(validateAllowedSshCidr('2001:db8::1'), '2001:db8::1/128');
  assert.deepEqual(validateAllowedSshSources(['203.0.113.10,2001:db8::1/64']), ['203.0.113.10/32', '2001:db8::/64']);
  assert.deepEqual(validateAllowedSshSources(['2001:0DB8:0::abcd/65,2001:db8::/65']), ['2001:db8::/65']);
  assert.equal(validateAllowedSshCidr('203.0.113.250/28'), '203.0.113.240/28');
  assert.equal(validateAllowedSshCidr('2001:db8::ffff/121'), '2001:db8::ff80/121');

  for (const bad of [
    '',
    'Anywhere',
    '0.0.0.0/0',
    '0.0.0.0/32',
    '::/0',
    '::/128',
    '127.0.0.1/32',
    '::1/128',
    'fe80::1/128',
    'fe90::1',
    'febf::1/64',
    '0:0:0:0:0:0:0:1',
    '0:0:0:0:0:0:0:0',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '203.0.113.0/16',
    '203.0.113.10/33',
    '2001:db8::/48',
    '203.0.113.10;id',
    '2001:db8::1%eth0',
  ]) {
    assert.throws(() => validateAllowedSshCidr(bad), /allow-ssh-from/, `CIDR should fail: ${bad}`);
  }
  assert.throws(() => validateAllowedSshSources([]), /--allow-ssh-from/);

  for (const bad of [
    '',
    'UpperCase',
    '-leading',
    'trailing-',
    'host.with.dots',
    'host;rm -rf /',
    "host'injected",
    'host\nwrite_files:\n  - path: /etc/pwn',
    'a'.repeat(64),
  ]) {
    assert.throws(() => validateHostname(bad), /Invalid hostname/, `hostname should fail: ${bad}`);
  }

  for (const bad of [
    'root',
    'nobody',
    'sshd',
    'www-data',
    'UpperUser',
    '1user',
    'user;id',
    'user$(id)',
    "user'quote",
    'user\nsudo: ALL',
  ]) {
    assert.throws(() => validateUsername(bad), /Invalid username/, `username should fail: ${bad}`);
  }

  for (const bad of [
    'plaintext-password',
    '$1$weakmd5$abcdefghijklmnopqrstuv',
    `${SAMPLE_SHA512_HASH}\nwrite_files:`,
    `${SAMPLE_SHA512_HASH}'injected`,
    `${SAMPLE_SHA512_HASH} extra`,
  ]) {
    assert.throws(
      () => validateConsolePasswordHash(bad),
      /Invalid console password hash/,
      `hash should fail: ${bad}`,
    );
  }

  for (const bad of [
    'command="/bin/sh" ' + SAMPLE_ED25519_PUB,
    'ssh-dss AAAAB3NzaC1kc3MAAACBAP1234567890123456789012345678901234567890',
    'ssh-ed25519 shortkey',
    `${SAMPLE_ED25519_PUB};id`,
    `${SAMPLE_ED25519_PUB}\nsecond`,
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl bad'comment",
  ]) {
    assert.throws(() => validateSshPublicKey(bad), /SSH public key/, `ssh key should fail: ${bad}`);
  }
});

test('CLI refuses raw secret flags on argv and conflicting secret source flags', () => {
  assert.throws(() => parseCliArgs(['--console-password-hash', SAMPLE_SHA512_HASH]), /Refusing/i);
  assert.throws(() => parseCliArgs([`--console-password-hash=${SAMPLE_SHA512_HASH}`]), /Refusing/i);
  assert.throws(
    () => parseCliArgs(['--console-password-hash-stdin', '--console-password-hash-env', 'PW_HASH']),
    /Specify only one/i,
  );
});

test('writeCloudInitFile enforces mode 0600, rejects symlinks, and refuses writing secrets inside Git repos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cubepath-render-test-'));
  try {
    const outPath = join(dir, 'cloud-init.yaml');
    writeFileSync(outPath, 'old', { mode: 0o644 });
    chmodSync(outPath, 0o644);

    const rendered = renderCloudInit({
      allowSshFrom: [SAMPLE_CIDR],
      consolePasswordHash: SAMPLE_YESCRYPT_HASH,
    });
    writeCloudInitFile(outPath, rendered.yaml, { hasSecrets: true });
    const mode = statSync(outPath).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(readFileSync(outPath, 'utf8'), rendered.yaml);

    const liveLink = join(dir, 'live.yaml');
    symlinkSync(outPath, liveLink);
    assert.throws(
      () => writeCloudInitFile(liveLink, rendered.yaml, { hasSecrets: true }),
      /symlink/i,
    );

    const danglingLink = join(dir, 'dangling.yaml');
    symlinkSync(join(dir, 'does-not-exist.yaml'), danglingLink);
    assert.equal(lstatSync(danglingLink).isSymbolicLink(), true);
    assert.throws(
      () => writeCloudInitFile(danglingLink, rendered.yaml, { hasSecrets: false }),
      /symlink/i,
    );

    const repoDir = join(dir, 'fake-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    assert.equal(isInsideGitRepo(join(repoDir, 'cloud-init.yaml')), true);
    assert.throws(
      () => writeCloudInitFile(join(repoDir, 'cloud-init.yaml'), rendered.yaml, { hasSecrets: true }),
      /Git repository/i,
    );

    const wtDir = join(dir, 'fake-worktree');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, '.git'), 'gitdir: /some/git/dir\n');
    assert.equal(isInsideGitRepo(join(wtDir, 'nested', 'cloud-init.yaml')), true);
    assert.throws(
      () => writeCloudInitFile(join(wtDir, 'cloud-init.yaml'), rendered.yaml, { hasSecrets: true }),
      /Git repository/i,
    );

    const linkToRepo = join(dir, 'alias-to-repo');
    symlinkSync(repoDir, linkToRepo);
    assert.equal(isInsideGitRepo(join(linkToRepo, 'cloud-init.yaml')), true);
    assert.throws(
      () => writeCloudInitFile(join(linkToRepo, 'cloud-init.yaml'), rendered.yaml, { hasSecrets: true }),
      /Git repository/i,
    );

    const realParent = join(dir, 'real-parent');
    mkdirSync(realParent, { recursive: true });
    const symlinkParent = join(dir, 'symlink-parent');
    symlinkSync(realParent, symlinkParent);
    const viaSymlinkOut = join(symlinkParent, 'cloud-init.yaml');
    writeCloudInitFile(viaSymlinkOut, rendered.yaml, { hasSecrets: true });
    assert.equal(statSync(viaSymlinkOut).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(realParent, 'cloud-init.yaml'), 'utf8'), rendered.yaml);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CubePath API payload preserves CubePath SSH login and enforces operator-IP UFW + post-boot hardening', () => {
  const ips = '203.0.113.10,2001:db8::abcd';
  let yaml = '';
  runCli(['--cubepath-api', '--allow-ssh-from', ips, '--user', 'evaltest'], {
    stdout: text => { yaml += text; },
    stderr: () => {},
  });
  assert.doesNotMatch(yaml, /^(hostname|fqdn|manage_etc_hosts|preserve_hostname|disable_root|ssh_pwauth|users):/m);
  assert.doesNotMatch(yaml, /path: '\/etc\/(ssh|systemd)\//);
  assert.ok(Buffer.byteLength(yaml) < 16384);
  const script = extractWriteFileContent(yaml, '/usr/local/sbin/cubepath-bootstrap.sh');
  assertBashSyntaxOk(script);
  assert.match(script, /passwd -l 'evaltest'/);
  assert.match(script, /test -s "\$operator_home\/\.ssh\/authorized_keys"/);
  assert.match(script, /evaltest ALL=\(ALL\) NOPASSWD:ALL/);
  assert.doesNotMatch(script, /systemctl mask ssh/);
  assert.deepEqual(
    script.split('\n').filter(line => line.startsWith('ufw allow ')),
    [
      "ufw allow from 203.0.113.10/32 to any port 22 proto tcp comment 'Operator SSH'",
      "ufw allow from 2001:db8::abcd/128 to any port 22 proto tcp comment 'Operator SSH'",
    ],
  );

  let finish = '';
  runCli(['--post-boot', '--user', 'evaltest'], { stdout: text => { finish += text; } });
  assertBashSyntaxOk(finish);
  assert.match(finish, /AllowUsers evaltest/);
  assert.match(finish, /PermitRootLogin no/);
  assert.match(finish, /PubkeyAuthentication yes/);
  assert.match(finish, /AuthenticationMethods publickey/);
  assert.match(finish, /ExecCondition=\/usr\/bin\/ssh-keygen -A/);
});

test('CubePath API mode rejects unsupported credential combinations and extra --post-boot flags', () => {
  assert.throws(
    () => renderCloudInit({ cubepathApi: true, allowSshFrom: [SAMPLE_CIDR], consolePasswordHash: SAMPLE_YESCRYPT_HASH }),
    /CubePath API mode/,
  );
  assert.throws(
    () => renderCloudInit({ cubepathApi: true, allowSshFrom: [SAMPLE_CIDR], sshAuthorizedKeys: [SAMPLE_ED25519_PUB] }),
    /CubePath API mode/,
  );
  assert.throws(() => runCli(['--post-boot', '--cubepath-api']), /accepts only/);
});
