import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPostBoot } from '../scripts/cubepath/render-cloud-init.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/cubepath/prepare-snapshot.sh', import.meta.url));

function makeMockNodeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cubepath-snapshot-test-'));
  mkdirSync(join(root, 'etc/ssh/sshd_config.d'), { recursive: true });
  mkdirSync(join(root, 'etc/systemd/system/ssh.service.d'), { recursive: true });
  writeFileSync(join(root, 'etc/systemd/system/ssh.service.d/00-hostkeys.conf'),
    renderPostBoot().split("<<'SSHKEYS'\n")[1].split('\nSSHKEYS')[0] + '\n');
  mkdirSync(join(root, 'var/lib/cloud/instances/i-12345'), { recursive: true });
  mkdirSync(join(root, 'var/lib/cloud/data'), { recursive: true });
  mkdirSync(join(root, 'var/lib/cloud/sem'), { recursive: true });
  mkdirSync(join(root, 'var/lib/dbus'), { recursive: true });
  mkdirSync(join(root, 'run'), { recursive: true });
  mkdirSync(join(root, 'root'), { recursive: true });
  mkdirSync(join(root, 'home/agenteval/.pi/agent'), { recursive: true });
  mkdirSync(join(root, 'home/agenteval/.ssh'), { recursive: true });
  mkdirSync(join(root, 'home/agenteval/agent-eval'), { recursive: true });

  writeFileSync(join(root, 'etc/machine-id'), '0123456789abcdef0123456789abcdef\n');
  writeFileSync(join(root, 'var/lib/dbus/machine-id'), '0123456789abcdef0123456789abcdef\n');
  writeFileSync(join(root, 'etc/ssh/ssh_host_ed25519_key'), 'PRIVATE HOST KEY');
  writeFileSync(join(root, 'etc/ssh/ssh_host_ed25519_key.pub'), 'ssh-ed25519 AAAA...');
  writeFileSync(join(root, 'etc/ssh/sshd_config.d/00-cubepath-hardening.conf'), 'PermitRootLogin no\n');
  writeFileSync(join(root, 'var/lib/cloud/instances/i-12345/user-data.txt'), '#cloud-config\n');
  symlinkSync('instances/i-12345', join(root, 'var/lib/cloud/instance'));
  writeFileSync(join(root, 'root/.bash_history'), 'ufw status verbose\n');
  writeFileSync(join(root, 'home/agenteval/.bash_history'), 'agent-eval preflight ./suite\n');
  writeFileSync(
    join(root, 'home/agenteval/.pi/agent/models.json'),
    JSON.stringify({ providers: { example: {
      apiKey: 'EXAMPLE_API_KEY', baseUrl: 'https://api.example/v1', headers: { auth: '$EXAMPLE_TOKEN' },
    } } }),
  );
  writeFileSync(join(root, 'home/agenteval/.ssh/authorized_keys'), 'ssh-ed25519 AAAA... operator@host\n');
  writeFileSync(join(root, 'home/agenteval/.ssh/id_ed25519.pub'), 'ssh-ed25519 AAAA... user@host\n');
  writeFileSync(join(root, 'home/agenteval/agent-eval/README.md'), '# keep repo\n');

  return root;
}

function runPrepare(args) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
  });
}

test('prepare-snapshot.sh passes bash -n syntax check and --help', () => {
  execFileSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  const res = runPrepare(['--help']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--apply/);
  assert.match(res.stdout, /authorized_keys/);
});

test('dry-run audits clean node, prints checklist, and modifies ZERO files', () => {
  const root = makeMockNodeRoot();
  try {
    const res = runPrepare(['--root', root, '--user', 'agenteval']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Credential\/secret audit: PASS/);
    assert.match(res.stdout, /Mode: DRY-RUN/);
    assert.match(res.stdout, /\[DRY-RUN\] Would remove .*SSH host key/);
    assert.match(res.stdout, /\[DRY-RUN\] Would truncate \(not delete\)/);
    assert.match(res.stdout, /Powering off does NOT stop billing on CubePath/);

    // Verify NOTHING was touched in dry-run mode
    assert.equal(existsSync(join(root, 'etc/ssh/ssh_host_ed25519_key')), true);
    assert.equal(readFileSync(join(root, 'etc/machine-id'), 'utf8'), '0123456789abcdef0123456789abcdef\n');
    assert.equal(existsSync(join(root, 'var/lib/cloud/instances/i-12345/user-data.txt')), true);
    assert.ok(readFileSync(join(root, 'home/agenteval/.bash_history'), 'utf8').length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// node --test --test-name-pattern='refuses snapshot' test/cubepath-prepare-snapshot.test.mjs
test('refuses snapshot before mutation when secrets remain or clone access is missing', () => {
  const secretFixtures = [
    ...[
      { baseUrl: 'https://snapshot-secret@api.example/v1' },
      { baseUrl: 'https://api.example/v1?token=snapshot-secret' },
      { baseUrl: 'https://api.example/v1#snapshot-secret' },
      { models: [{ id: 'm', headers: { Auth: 'snapshot-secret' } }] },
    ].map(settings => ({
      label: 'Pi provider credential in ' + Object.keys(settings)[0],
      setup: root => writeFileSync(
        join(root, 'home/agenteval/.pi/agent/models.json'),
        JSON.stringify({ providers: { example: { apiKey: 'EXAMPLE_API_KEY', ...settings } } }),
      ),
      expect: /models\.json/,
    })),
    ...[
      '.cargo/credentials', '.cargo/credentials.toml', '.gradle/gradle.properties', '.hex/hex.config', '.npmrc',
      '.composer/auth.json', '.composer/config.json', '.config/composer/auth.json', '.config/composer/config.json',
      '.luarocks/upload_config.lua',
    ]
      .map(file => ({
        label: 'Registry login in ' + file,
        setup: root => {
          const path = join(root, 'home/agenteval', file);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, 'token=snapshot-secret');
        },
        expect: /credential/,
      })),
    {
      label: 'Multi-line JSON with an unfamiliar token prefix',
      setup: root => writeFileSync(
        join(root, 'home/agenteval/.pi/agent/models.json'),
        '{"providers":{"example":{"apiKey":\n"custom-private-token"}}}',
      ),
      expect: /models\.json/,
    },
    {
      label: 'Uppercase literal credential',
      setup: root => writeFileSync(
        join(root, 'home/agenteval/.pi/agent/models.json'),
        '{"providers":{"example":{"apiKey":"AKIAEXAMPLE123456789"}}}',
      ),
      expect: /models\.json/,
    },
    {
      label: 'Malformed models file',
      setup: root => writeFileSync(join(root, 'home/agenteval/.pi/agent/models.json'), '{'),
      expect: /models\.json/,
    },
    {
      label: 'Unlocked console password',
      setup: root => writeFileSync(join(root, 'etc/shadow'), 'agenteval:unlocked:12345::::::\n'),
      expect: /lock the agenteval password/,
    },
    {
      label: 'Pi auth.json',
      setup: root => writeFileSync(join(root, 'home/agenteval/.pi/agent/auth.json'), '{"openrouter":{}}'),
      expect: /auth\.json/,
    },
    {
      label: 'Pi key file',
      setup: root => writeFileSync(join(root, 'home/agenteval/.pi/agent/exa-key.txt'), 'secret'),
      expect: /exa-key\.txt/,
    },
    {
      label: 'Inline API key in models.json (sk-)',
      setup: root => writeFileSync(
        join(root, 'home/agenteval/.pi/agent/models.json'),
        '{"providers":{"openai":{"apiKey":"sk-secret1234567890"}}}',
      ),
      expect: /models\.json/,
    },
    {
      label: 'Command in place of a key reference',
      setup: root => writeFileSync(
        join(root, 'home/agenteval/.pi/agent/models.json'),
        '{"providers":{"example":{"apiKey":"!echo sk-secret"}}}',
      ),
      expect: /models\.json/,
    },
    {
      label: 'Custom operator private key name',
      setup: root => writeFileSync(join(root, 'home/agenteval/.ssh/cubepath_agenteval_ed25519'),
        '-----BEGIN OPENSSH PRIVATE KEY-----\n'),
      expect: /SSH private key/,
    },
    {
      label: 'Missing host key generator',
      setup: root => rmSync(join(root, 'etc/systemd/system/ssh.service.d/00-hostkeys.conf')),
      expect: /host key generation/,
    },
    {
      label: 'Key generation after vendor validation',
      setup: root => writeFileSync(join(root, 'etc/systemd/system/ssh.service.d/00-hostkeys.conf'),
        '[Service]\nExecStartPre=/usr/bin/ssh-keygen -A\n'),
      expect: /host key generation/,
    },
    {
      label: 'No operator login',
      setup: root => writeFileSync(join(root, 'home/agenteval/.ssh/authorized_keys'), '# empty\n'),
      expect: /authorized_keys/,
    },
    {
      label: 'SSH private key',
      setup: root => writeFileSync(join(root, 'home/agenteval/.ssh/id_ed25519'), 'PRIVATE KEY'),
      expect: /id_ed25519/,
    },
    {
      label: 'Stray credential in another user account (/home/ubuntu)',
      setup: root => {
        mkdirSync(join(root, 'home/ubuntu/.pi/agent'), { recursive: true });
        writeFileSync(join(root, 'home/ubuntu/.pi/agent/auth.json'), '{}');
      },
      expect: /ubuntu\/\.pi\/agent\/auth\.json/,
    },
  ];

  for (const fixture of secretFixtures) {
    const root = makeMockNodeRoot();
    try {
      fixture.setup(root);
      for (const extraArgs of [[], ['--apply']]) {
        const res = runPrepare(['--root', root, '--user', 'agenteval', ...extraArgs]);
        assert.equal(res.status, 1, `expected refusal for ${fixture.label} (${extraArgs.join(' ')})`);
        assert.match(res.stderr, /REFUSED:/);
        assert.match(res.stderr, fixture.expect);
        assert.doesNotMatch(res.stdout + res.stderr, /snapshot-secret/);
        assert.ok(statSync(join(root, 'etc/machine-id')).size > 0);
        assert.ok(existsSync(join(root, 'etc/ssh/ssh_host_ed25519_key')));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('--apply sanitizes SSH host keys, machine-id (truncated), cloud-init, and histories while preserving authorized_keys', () => {
  const root = makeMockNodeRoot();
  try {
    const res = runPrepare(['--root', root, '--user', 'agenteval', '--apply']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Mode: APPLY/);
    assert.match(res.stdout, /Sanitization complete/);

    // SSH host keys removed, hardening drop-in and operator authorized_keys preserved
    assert.equal(existsSync(join(root, 'etc/ssh/ssh_host_ed25519_key')), false);
    assert.equal(existsSync(join(root, 'etc/ssh/ssh_host_ed25519_key.pub')), false);
    assert.equal(existsSync(join(root, 'etc/ssh/sshd_config.d/00-cubepath-hardening.conf')), true);
    assert.equal(existsSync(join(root, 'home/agenteval/.ssh/authorized_keys')), true);

    // /etc/machine-id MUST exist and be truncated to 0 bytes (NOT deleted!)
    assert.equal(existsSync(join(root, 'etc/machine-id')), true);
    assert.equal(lstatSync(join(root, 'etc/machine-id')).isFile(), true);
    assert.equal(statSync(join(root, 'etc/machine-id')).size, 0);
    assert.equal(existsSync(join(root, 'var/lib/dbus/machine-id')), false);

    // Cloud-init instance state cleaned
    assert.equal(existsSync(join(root, 'var/lib/cloud/instances/i-12345')), false);
    assert.equal(existsSync(join(root, 'var/lib/cloud/instance')), false);
    assert.equal(existsSync(join(root, 'var/lib/cloud/instances')), true);

    // Shell histories truncated
    assert.equal(statSync(join(root, 'root/.bash_history')).size, 0);
    assert.equal(statSync(join(root, 'home/agenteval/.bash_history')).size, 0);

    // Non-secret repo & public key preserved
    assert.equal(existsSync(join(root, 'home/agenteval/agent-eval/README.md')), true);
    assert.equal(existsSync(join(root, 'home/agenteval/.ssh/id_ed25519.pub')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('offline snapshot cannot follow a symlink outside the image or power off the host', t => {
  const image = makeMockNodeRoot();
  const outside = makeMockNodeRoot();
  for (const root of [image, outside]) t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(runPrepare(['--root', image, '--apply', '--poweroff']).status, 2);
  rmSync(join(image, 'etc'), { recursive: true });
  symlinkSync(join(outside, 'etc'), join(image, 'etc'));
  const result = runPrepare(['--root', image, '--apply']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /physical directory/);
  assert.ok(statSync(join(outside, 'etc/machine-id')).size > 0);
  assert.ok(existsSync(join(outside, 'etc/ssh/ssh_host_ed25519_key')));
});
