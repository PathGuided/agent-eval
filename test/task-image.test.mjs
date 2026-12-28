import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { buildAgentPolicy, inspectTaskImage, modelEndpoint, piMount } from '../src/runner/task-image.mjs';

test('an agent in an image can reach only the hosts of its models', () => {
  const endpoints = ['https://models.example/api/v1', 'https://other.example/v1'].map((baseUrl) => modelEndpoint({ provider: 'router', settings: { baseUrl } }));
  const { network_policies: rules } = buildAgentPolicy({ endpoints });
  assert.deepEqual(Object.values(rules).flatMap((rule) => rule.endpoints), [
    { host: 'models.example', port: 443, protocol: 'tcp' }, { host: 'other.example', port: 443, protocol: 'tcp' },
  ]);
  assert.equal(modelEndpoint({ provider: 'local', settings: { baseUrl: 'http://models.example:8080/v1' } }).port, 8080);
  assert.throws(() => modelEndpoint({ provider: 'router', settings: {} }), /Set "baseUrl" for "router"/);
});

test('Pi is mounted with the packages it needs', () => {
  assert.deepEqual(piMount('/opt/tools/node_modules/@scope/pi/dist/cli.js'), {
    source: '/opt/tools/node_modules', target: '/opt/pi/node_modules', executable: '/opt/pi/node_modules/@scope/pi/dist/cli.js',
  });
  assert.equal(piMount('/opt/pi-build/cli.js').executable, '/opt/pi/cli.js');
});

test('an image is refused unless it holds the pinned project without changes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'task-image-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const inspect = (state) => {
    writeFileSync(join(dir, 'state'), `${state}\n---\n/node_modules/\n`);
    return inspectTaskImage({ task: { name: 'task', image: 'example' }, checkoutDir: dir });
  };
  writeFileSync(join(dir, 'podman'), `#!/bin/sh\n[ "$1" = image ] && echo abc123 || cat '${dir}/state'\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;

  assert.deepEqual(inspect(tree), { id: 'abc123', excludes: '/node_modules/\n' });
  assert.throws(() => inspect('0'.repeat(40)), /is not the pinned one/);
  assert.throws(() => inspect(`${tree}\n M main.go`), /has changes:\n M main\.go/);
});
