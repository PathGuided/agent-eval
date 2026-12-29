import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { describeModel } from '../src/runner/pi-arms.mjs';
import { inspectTaskImage, modelEndpoint, piMount, relayAddresses } from '../src/runner/task-image.mjs';

test('the names of the model hosts point to the relay in the container', () => {
  const endpoints = ['https://models.example/api/v1', 'https://models.example/v2', 'https://other.example/v1', 'http://models.example:8080/v1']
    .map((baseUrl) => modelEndpoint({ provider: 'router', settings: { baseUrl } }));
  assert.deepEqual(relayAddresses(endpoints), [
    { host: 'models.example', port: 443, address: '127.0.1.1' }, { host: 'other.example', port: 443, address: '127.0.1.2' },
    { host: 'models.example', port: 8080, address: '127.0.1.1' },
  ]);
  assert.deepEqual(modelEndpoint({ provider: 'deepseek', settings: {} }), { host: 'api.deepseek.com', port: 443 });
  assert.throws(() => modelEndpoint({ provider: 'router', settings: {} }), /Set "baseUrl" for "router"/);
});

test('selected chat models on one provider can use different relay hosts', () => {
  const settings = { models: [
    { id: 'team/one', baseUrl: 'https://first.example:8443/v1' },
    { id: 'team/one', type: 'image', baseUrl: 'https://images.example' },
    { id: 'two' },
  ] };
  const endpoint = (model) => modelEndpoint({ provider: 'deepseek', settings, model });
  assert.deepEqual(endpoint('deepseek/team/one:high'), { host: 'first.example', port: 8443 });
  assert.deepEqual(endpoint('deepseek/two'), { host: 'api.deepseek.com', port: 443 });
  settings.baseUrl = 'https://custom.example';
  assert.equal(endpoint('deepseek/team/one').host, 'first.example');
  assert.equal(endpoint('deepseek/two').host, 'custom.example');
});

test('Pi and the plan retain inherited chat URLs and prefer a literal thinking suffix', () => {
  const login = { provider: 'deepseek', settings: { models: [
    { id: 'team/x', baseUrl: 'https://proxy.example/v1' },
    { id: 'team/x', maxTokens: 2048 },
    { id: 'team/x:high', baseUrl: 'https://literal.example' },
  ] } };
  const model = 'deepseek/TEAM/X:low';
  assert.equal(modelEndpoint({ ...login, model }).host, 'proxy.example');
  assert.equal(describeModel(login, model).model.baseUrl, 'https://proxy.example/v1');
  assert.equal(modelEndpoint({ ...login, model: 'deepseek/team/x:high' }).host, 'literal.example');
  login.settings.baseUrl = 'https://provider.example';
  assert.equal(modelEndpoint({ ...login, model }).host, 'provider.example');
});

test('a custom provider inherits its first matching API endpoint across chat definitions', () => {
  const settings = { api: 'openai-completions', models: [
    { id: 'one', baseUrl: 'https://proxy.example' }, { id: 'two' }, { id: 'two', maxTokens: 2048 },
  ] };
  const login = { provider: 'custom', settings, model: 'custom/two' };
  assert.equal(modelEndpoint(login).host, 'proxy.example');
  assert.equal(describeModel(login, login.model).model.baseUrl, 'https://proxy.example/');
});

test('an explicit chat URL keeps its inherited API when an earlier model changes', () => {
  const settings = { models: [
    { id: 'first', api: 'openai-completions', baseUrl: 'https://one.example' },
    { id: 'second', baseUrl: 'https://two.example' },
    { id: 'first', api: 'anthropic-messages', baseUrl: 'https://three.example' },
    { id: 'third', api: 'openai-completions' },
  ] };
  const login = { provider: 'custom', settings, model: 'custom/third' };
  assert.equal(modelEndpoint(login).host, 'two.example');
  assert.equal(describeModel(login, login.model).model.baseUrl, 'https://two.example/');
});

test('Pi is mounted with the packages it needs', () => {
  assert.deepEqual(piMount('/opt/tools/node_modules/@scope/pi/dist/cli.js'), {
    source: '/opt/tools/node_modules', target: '/opt/pi/node_modules', executable: '/opt/pi/node_modules/@scope/pi/dist/cli.js',
  });
  assert.equal(piMount('/opt/pi-build/cli.js', ['/opt/pi-build-other']).executable, '/opt/pi/cli.js');
  assert.throws(() => piMount('/opt/cli.js', ['/opt/login']), /separate directory/);
  assert.throws(() => piMount('/opt/suite/bin/pi', ['/opt/suite']), /separate directory/);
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
    writeFileSync(join(dir, 'state'), `${state}\n\0/node_modules/\n`);
    return inspectTaskImage({ task: { name: 'task', image: 'example' }, checkoutDir: dir });
  };
  writeFileSync(join(dir, 'podman'), `#!/bin/sh\n[ "$1" = image ] && echo abc123 || cat '${dir}/state'\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;

  assert.deepEqual(inspect(tree), { id: 'abc123', excludes: '/node_modules/\n' });
  assert.throws(() => inspect('0'.repeat(40)), /is not the pinned one/);
  assert.throws(() => inspect(`${tree}\n M main.go`), /has changes:\n M main\.go/);
});
