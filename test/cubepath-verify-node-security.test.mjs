import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import {
  REMOTE_PROBE_SCRIPT,
  classifySocketAddress,
  evaluateHostFirewall,
  evaluateIpv4Outbound,
  evaluateListeningSockets,
  evaluateSecretHygiene,
  evaluateSecurityReport,
  evaluateHostPrereqs,
  evaluateSshDaemon,
  formatHumanReport,
  parseCliArgs,
  parseNftRuleset,
  parseRemoteProbeOutput,
  parseSocketAddress,
  parseSshdConfig,
  parseUfwStatus,
  probePublicPorts,
  probeTcpPort,
  runCli,
  validatePublicIp,
} from '../scripts/cubepath/verify-node-security.mjs';

const sshConfig = [
  'permitrootlogin no',
  'passwordauthentication no',
  'kbdinteractiveauthentication no',
  'pubkeyauthentication yes',
  'permitemptypasswords no',
  'authenticationmethods publickey',
  'allowusers agenteval',
].join('\n');

function makeCleanProbeOutput(overrides = {}) {
  const sections = {
    meta: [
      'OS=Linux',
      'ARCH=x86_64',
      'UID=1000',
      'USER=agenteval',
      'HOSTNAME=eval-us-01',
      'SHELL=/bin/bash',
      'LINGER=yes',
      'BWRAP=yes',
    ].join('\n'),
    ss: [
      'SS_EXIT=0',
      'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'udp   UNCONN 0      0      127.0.0.53%lo:53   0.0.0.0:*         users:(("systemd-resolve",pid=401,fd=14))',
      'tcp   LISTEN 0      4096   127.0.0.53%lo:53   0.0.0.0:*         users:(("systemd-resolve",pid=401,fd=15))',
      'tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*         users:(("sshd",pid=510,fd=3))',
      'tcp   LISTEN 0      128    [::]:22            [::]:*            users:(("sshd",pid=510,fd=4))',
    ].join('\n'),
    ssh_units: [
      'SSH_SERVICE_ACTIVE=active',
      'SSH_SERVICE_ENABLED=enabled',
      'SSH_SOCKET_ACTIVE=inactive',
      'SSH_SOCKET_ENABLED=disabled',
      'SSHD_INSTALLED=yes',
      'SSHD_CONFIG_SOURCE=sshd-T',
      sshConfig,
    ].join('\n'),
    ssh_operator: sshConfig,
    ssh_root: sshConfig,
    ufw: [
      'UFW_IPV6=yes',
      'UFW_INSTALLED=yes',
      'UFW_EXIT=0',
      'Status: active',
      'Logging: on (low)',
      'Default: deny (incoming), allow (outgoing), deny (routed)',
      'New profiles: skip',
      '',
      'To                         Action      From',
      '--                         ------      ----',
      '22/tcp                     ALLOW IN    203.0.113.10               # Operator SSH',
    ].join('\n'),
    nft: 'NFT_INSTALLED=no\nNFT_EXIT=127',
    ipv4: [
      'SKIPPED=no',
      'IPV4_DEFAULT_ROUTE=default via 198.51.100.1 dev ens3',
      'IPV4_GITHUB_HTTP=200',
    ].join('\n'),
    hygiene: [
      'CLOUD_INIT_SECRET_LEAK=no',
    ].join('\n'),
    ...overrides,
  };

  return Object.entries(sections)
    .map(([name, body]) => `===SECTION:${name}===\n${body}`)
    .join('\n') + '\n===SECTION:end===\n';
}

test('REMOTE_PROBE_SCRIPT has valid Bash syntax, includes sbin in PATH, and checks cloud-init secret leaks', () => {
  execFileSync('bash', ['-n'], {
    input: REMOTE_PROBE_SCRIPT,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.match(
    REMOTE_PROBE_SCRIPT,
    /export PATH="\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin:\$\{PATH:-\}"/,
  );
  const root = mkdtempSync(join(tmpdir(), 'cloud-audit-'));
  try {
    const oldInstance = join(root, 'instances/old');
    mkdirSync(oldInstance, { recursive: true });
    const python = REMOTE_PROBE_SCRIPT.split("<<'PY'\n")[1].split('\nPY\n')[0]
      .replace('"/var/lib/cloud"', JSON.stringify(root));
    const audit = () => execFileSync('python3', ['-I', '-'], { input: python, encoding: 'utf8' });
    assert.match(audit(), /CLOUD_INIT_SECRET_LEAK=no/);
    for (const [file, content] of [
      ['user-data.txt', '-----BEGIN RSA PRIVATE KEY-----'],
      ['user-data.txt.i', 'hashed_passwd: $y$synthetic'],
      ['cloud-config.txt', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ]) {
      const path = join(oldInstance, file);
      writeFileSync(path, content);
      assert.match(audit(), /CLOUD_INIT_SECRET_LEAK=yes/);
      rmSync(path);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('incomplete evidence fails verification even when prerequisites are skipped', () => {
  const clean = parseRemoteProbeOutput(makeCleanProbeOutput());
  for (const override of [
    { hygiene: undefined },
    { hygiene: clean.hygiene.replace('SECRET_LEAK=no', 'SECRET_LEAK=unknown') },
    { hygiene: clean.hygiene + '\nHYGIENE_ERROR=yes' },
    { ss: clean.ss + '\ntcp LISTEN incomplete' },
    { ssh_units: clean.ssh_units.replace('sshd-T', 'files') },
    { ssh_operator: undefined },
    { ssh_root: sshConfig.replace('permitrootlogin no', 'permitrootlogin yes') },
    { ssh_operator: sshConfig.replace('authenticationmethods publickey', 'authenticationmethods any') },
    { ssh_units: clean.ssh_units + '\nallowusers another' },
    { ssh_operator: sshConfig.replace('allowusers agenteval', 'allowusers agenteval another') },
    { ufw: clean.ufw.replace(', deny (routed)', '') },
  ]) {
    assert.equal(
      evaluateSecurityReport({ ...clean, ...override }, { skipPrereqs: true }).ok,
      false,
      JSON.stringify(override),
    );
  }
});

test('clean hardened CubePath SSH-only node passes all checks', async () => {
  const raw = makeCleanProbeOutput();
  const sections = parseRemoteProbeOutput(raw);
  const report = evaluateSecurityReport(sections, {
    host: 'eval-us-01',
    expectedSshFrom: ['203.0.113.10/32'],
  });
  assert.equal(report.ok, true, formatHumanReport(report));
  assert.equal(report.failedCount, 0);
  assert.equal(report.passedCount, 6);

  let jsonOut = '';
  const code = await runCli(['eval-us-01', '--allow-ssh-from', '203.0.113.10', '--json'], {
    runRemoteProbe: () => raw,
    stdout: s => { jsonOut += s; },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(jsonOut).ok, true);
});

test('socket address parser and classifier catch IPv4/IPv6 wildcards, mapped IPv4, and interface bindings', () => {
  const safeCases = [
    '127.0.0.1:4319',
    '127.0.0.53%lo:53',
    '[::1]:4319',
    '[::1]%lo:53',
    '[::1%lo]:53',
    '::1:53',
    '[::ffff:127.0.0.1]:8080',
    '0.0.0.0%lo:53',
  ];
  for (const addr of safeCases) {
    const cls = classifySocketAddress(parseSocketAddress(addr));
    assert.equal(cls.exposed, false, `expected safe socket: ${addr}`);
  }

  const exposedCases = [
    '0.0.0.0:22',
    '*:22',
    '[::]:22',
    ':::22',
    '[::]:4175',
    '[0:0:0:0:0:0:0:0]:22',
    '[::ffff:0.0.0.0]:22',
    '[::ffff:203.0.113.10]:22',
    '203.0.113.10:22',
    '[2001:db8::10]:443',
    '0.0.0.0%eth0:68',
  ];
  for (const addr of exposedCases) {
    const cls = classifySocketAddress(parseSocketAddress(addr));
    assert.equal(cls.exposed, true, `expected exposed socket: ${addr}`);
  }
});

test('listening socket evaluator allows firewalled sshd/systemd on TCP/22 and rejects all other public listeners', () => {
  const sshOnlySs = [
    'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*         users:(("sshd",pid=900,fd=3))',
    'tcp   LISTEN 0      128    [::]:22            [::]:*            users:(("systemd",pid=1,fd=45))',
  ].join('\n');

  // Fails when firewall is not verified active
  assert.equal(evaluateListeningSockets(sshOnlySs, { firewallActiveDefaultDeny: false }).ok, false);
  // Passes when firewall is active default-deny and attributed to sshd/systemd
  assert.equal(evaluateListeningSockets(sshOnlySs, { firewallActiveDefaultDeny: true }).ok, true);

  // Fails when TCP/22 has no process attribution or non-SSH listener
  const unattributed = [
    'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*',
  ].join('\n');
  assert.equal(evaluateListeningSockets(unattributed, { firewallActiveDefaultDeny: true }).ok, false);

  for (const ss of [
    '', sshOnlySs.split('\n')[0], unattributed,
    sshOnlySs.replace('sshd', 'node'), sshOnlySs.replaceAll(':22 ', ':2222 '),
    unattributed.replace('0.0.0.0:22', '127.0.0.1:22'),
  ]) {
    assert.equal(evaluateListeningSockets(ss, {
      firewallActiveDefaultDeny: true, allowListeners: ['tcp:22', 'tcp:2222'],
    }).ok, false, ss);
  }

  // Fails on extra non-SSH public listener unless explicitly allowlisted
  const extraPublic = [
    'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*         users:(("sshd",pid=900,fd=3))',
    'tcp   LISTEN 0      128    [::]:4175          [::]:*            users:(("node",pid=901,fd=19))',
  ].join('\n');
  assert.equal(evaluateListeningSockets(extraPublic, { firewallActiveDefaultDeny: true }).ok, false);
  assert.equal(
    evaluateListeningSockets(extraPublic, {
      firewallActiveDefaultDeny: true,
      allowListeners: ['tcp:4175'],
    }).ok,
    true,
  );
});

test('SSH daemon evaluator verifies active key-only OpenSSH and honors OpenSSH first-match-wins', () => {
  const settings = {
    sshServiceActive: 'active',
    sshSocketActive: 'inactive',
    sshdInstalled: 'yes',
    operator: 'agenteval',
    sshdConfigText: sshConfig,
    operatorConfig: sshConfig,
    rootConfig: sshConfig,
  };
  assert.equal(evaluateSshDaemon(settings).ok, true);
  const socket = { ...settings, sshServiceActive: 'inactive' };
  assert.equal(evaluateSshDaemon({ ...socket, sshSocketActive: 'listening' }).ok, true);
  assert.equal(evaluateSshDaemon(socket).ok, false);
  const passwordFirst = 'PasswordAuthentication yes\n' + sshConfig;
  assert.equal(parseSshdConfig(passwordFirst).passwordauthentication, 'yes');
  assert.equal(evaluateSshDaemon({ ...settings, sshdConfigText: passwordFirst }).ok, false);
  assert.equal(evaluateSshDaemon({ ...settings, sshdConfigText: sshConfig + '\nPasswordAuthentication yes' }).ok, true);
  for (const invalid of [
    'pubkeyauthentication no', 'permitemptypasswords yes', 'kbdinteractiveauthentication yes',
    'authenticationmethods any', 'allowusers other',
  ]) {
    assert.equal(evaluateSshDaemon({ ...settings, operatorConfig: invalid + '\n' + sshConfig }).ok, false, invalid);
  }
});

test('host firewall evaluator requires operator-IP-scoped TCP/22 in UFW and nftables fallback', () => {
  const goodUfw = [
    'Status: active',
    'Default: deny (incoming), allow (outgoing), deny (routed)',
    'To                         Action      From',
    '--                         ------      ----',
    '22/tcp                     ALLOW IN    203.0.113.10               # Operator SSH',
  ].join('\n');
  const parsed = parseUfwStatus(goodUfw, { ipv6Config: 'yes' });
  assert.deepEqual(parsed.allowedSshSources, ['203.0.113.10/32']);
  assert.equal(parsed.publicAllowRules.length, 0);
  assert.equal(evaluateHostFirewall({ ufwOutput: goodUfw, ufwIpv6: 'yes' }).ok, true);

  const expectedSshFrom = ['203.0.113.10/32', '2001:db8::/64'];
  const dualStack = goodUfw + '\n22/tcp (v6) ALLOW IN 2001:0DB8::/64';
  assert.equal(evaluateHostFirewall({ ufwOutput: dualStack, expectedSshFrom }).ok, true);
  assert.equal(evaluateHostFirewall({ ufwOutput: goodUfw, expectedSshFrom }).ok, false);
  assert.equal(evaluateHostFirewall({ ufwOutput: goodUfw, ufwIpv6: 'no' }).ok, false);
  for (const ufwOutput of [
    goodUfw.replace('22/tcp', '22'),
    goodUfw.replace('Status: active', 'Status: inactive'),
    goodUfw.replace('deny (routed)', 'allow (routed)'),
    goodUfw + '\n22/tcp ALLOW IN Anywhere # on lo',
  ]) {
    assert.equal(evaluateHostFirewall({ ufwOutput }).ok, false, ufwOutput);
  }

  // Unexpected CIDR fails when --allow-ssh-from is specified
  assert.equal(
    evaluateHostFirewall({ ufwOutput: goodUfw, ufwIpv6: 'yes', expectedSshFrom: ['198.51.100.2/32'] }).ok,
    false,
  );

  // Wildcard Anywhere on 22/tcp fails
  const wildcardSsh = goodUfw.replace('203.0.113.10', 'Anywhere');
  assert.equal(evaluateHostFirewall({ ufwOutput: wildcardSsh, ufwIpv6: 'yes' }).ok, false);

  // Non-SSH port from operator IP fails
  const nonSsh = goodUfw + '\n443/tcp                    ALLOW IN    203.0.113.10\n';
  assert.equal(evaluateHostFirewall({ ufwOutput: nonSsh, ufwIpv6: 'yes' }).ok, false);

  // ALLOW FWD fails
  const fwd = goodUfw + '\nAnywhere                   ALLOW FWD   Anywhere\n';
  assert.equal(evaluateHostFirewall({ ufwOutput: fwd, ufwIpv6: 'yes' }).ok, false);

  // nftables fallback with scoped TCP/22 passes; unscoped TCP/22 fails
  const goodNft = `
table inet filter {
  chain input {
    type filter hook input priority 0; policy drop;
    iifname "lo" accept
    ct state { established, related } accept
    ip saddr 203.0.113.10/32 tcp dport 22 accept
  }
}`;
  assert.equal(parseNftRuleset(goodNft).inputChains[0].allowedSshSources[0], '203.0.113.10/32');
  assert.equal(
    evaluateHostFirewall({ ufwInstalled: 'no', ufwExit: 127, nftInstalled: 'yes', nftExit: 0, nftOutput: goodNft }).ok,
    true,
  );
  const nft = { ufwInstalled: 'no', nftInstalled: 'yes', nftExit: 0, nftOutput: goodNft };
  assert.equal(evaluateHostFirewall({ ...nft, expectedSshFrom }).ok, false);
  assert.equal(evaluateHostFirewall({ ...nft, nftOutput: goodNft.replace('inet', 'ip') }).ok, false);
  const inline = rule => 'table inet filter { chain input { type filter hook input priority 0; policy drop; ' +
    'ip saddr 203.0.113.10 tcp dport 22 accept; ' + rule + '; } }';
  assert.equal(evaluateHostFirewall({ ...nft, nftOutput: inline('ct state established,related accept') }).ok, true);
  for (const rule of [
    'jump allow_ssh', 'goto ufw-user-input', 'ct state established,related,untracked accept',
    'ct state { established, invalid } accept', 'ct state new,established accept',
    'iifname != "lo" accept', 'tcp dport 22 accept',
  ]) {
    assert.equal(evaluateHostFirewall({ ...nft, nftOutput: inline(rule) }).ok, false, rule);
  }
  const badNft = goodNft.replace('ip saddr 203.0.113.10/32 tcp dport 22 accept', 'tcp dport 22 accept');
  assert.equal(
    evaluateHostFirewall({ ufwInstalled: 'no', ufwExit: 127, nftInstalled: 'yes', nftExit: 0, nftOutput: badNft }).ok,
    false,
  );
});

test('benchmark prereqs, IPv4 outbound, and secret hygiene fail on every security defect', () => {
  assert.equal(
    evaluateHostPrereqs({
      os: 'Linux',
      arch: 'x86_64',
      uid: '1000',
      user: 'agenteval',
      shell: '/bin/bash',
      linger: 'yes',
      bwrap: 'yes',
    }).ok,
    true,
  );
  const bad = evaluateHostPrereqs({
    os: 'Darwin', uid: '0', linger: 'no', bwrap: 'no',
  });
  for (const issue of [/OS/, /root/, /Linger/, /bubblewrap/]) {
    assert.match(bad.summary, issue);
  }
  assert.equal(evaluateIpv4Outbound({ skipped: true }).skipped, true);
  assert.equal(evaluateIpv4Outbound({ defaultRoute: 'default via 198.51.100.1', githubHttp: '200' }).ok, true);
  assert.equal(evaluateIpv4Outbound({ defaultRoute: '', githubHttp: 'ERR' }).ok, false);
  assert.equal(evaluateSecretHygiene({ cloudInitSecretLeak: 'no' }).ok, true);
  assert.equal(evaluateSecretHygiene({ cloudInitSecretLeak: 'yes' }).ok, false);
});

test('public IP validator and probe enforce closed non-SSH ports and prevent false passes', async () => {
  assert.equal(validatePublicIp('203.0.113.10'), '203.0.113.10');
  assert.equal(validatePublicIp('2001:db8::42'), '2001:db8::42');
  for (const bad of ['127.0.0.1', '0.0.0.0', '::1', '::', 'not-an-ip', '100.80.1.2', 'fd7a:115c:a1e0::1',
    '::ffff:127.0.0.1', 'fe80::1%eth0', '192.168.1.5', '10.1.2.3', '172.16.5.4']) {
    assert.throws(() => validatePublicIp(bad), /Invalid|Refusing/);
  }

  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port: openPort } = server.address();
  try {
    const openResult = await probeTcpPort('127.0.0.1', openPort, 1000);
    assert.equal(openResult.state, 'open');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  const dark = await probePublicPorts('203.0.113.10', {
    ports: [80, 443],
    probe: async (_ip, port) => ({ port, state: 'filtered', code: 'ETIMEDOUT' }),
  });
  assert.equal(dark.ok, true);

  const leaky = await probePublicPorts('203.0.113.10', {
    ports: [80, 443],
    probe: async (_ip, port) => ({ port, state: port === 443 ? 'open' : 'filtered', code: port === 443 ? 'CONNECTED' : 'ETIMEDOUT' }),
  });
  assert.equal(leaky.ok, false);

  const unreachable = await probePublicPorts('203.0.113.10', {
    ports: [80],
    probe: async (_ip, port) => ({ port, state: 'unreachable', code: 'ENETUNREACH' }),
  });
  assert.equal(unreachable.ok, false);
});

test('CLI arg parsing validates host, flags, and returns exit 1 on failed check', async () => {
  assert.throws(() => parseCliArgs([]), /Missing required/);
  assert.throws(() => parseCliArgs(['--not-an-option', 'eval-host']), /Unknown option/);
  assert.throws(() => parseCliArgs(['eval-host', '--allow-ssh-from', '0.0.0.0/0']), /allow-ssh-from/);

  const badRaw = makeCleanProbeOutput({
    hygiene: 'CLOUD_INIT_SECRET_LEAK=yes',
  });
  let out = '';
  const code = await runCli(['eval-us-01'], {
    runRemoteProbe: () => badRaw,
    stdout: s => { out += s; },
  });
  assert.equal(code, 1);
  assert.match(out, /Verdict: FAIL/);
});
