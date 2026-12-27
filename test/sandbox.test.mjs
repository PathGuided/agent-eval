import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildBubblewrapArgs,
  buildOfflineAgentEnv,
  escapeSeatbeltString,
  prepareElixirHome,
  prepareFilteredAgentDir,
  sandboxCommand,
} from '../src/runner/sandbox.mjs';

describe('sandbox profile & offline environment helpers', () => {
  it('escapes Seatbelt paths safely and rejects injection characters', () => {
    assert.equal(escapeSeatbeltString('/tmp/foo "bar"\\baz'), '/tmp/foo \\"bar\\"\\\\baz');
    assert.throws(() => escapeSeatbeltString('/tmp/bad\n(allow default)'), RangeError);
    assert.throws(() => escapeSeatbeltString('/tmp/bad\0null'), RangeError);
  });

  // node --test --test-name-pattern='only the toolchains' test/sandbox.test.mjs
  it('gives an agent its own folder and only the toolchains of the home folder', { skip: !['darwin', 'linux'].includes(process.platform) }, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-eval-sandbox-test-')));
    try {
      const homeDir = join(root, 'home');
      const files = {
        own: join(root, 'run', 'a'), snapshot: join(root, 'snapshot', 'a'), toolchain: join(homeDir, '.cargo', 'registry', 'a'),
        login: join(homeDir, '.cargo', 'credentials.toml'), project: join(homeDir, 'Projects', 'a'), temporary: join(root, 'other-run', 'a'),
        suite: join(homeDir, 'go', 'pkg', 'suite', 'a'), composerLogin: join(homeDir, '.composer', 'auth.json'),
        composerConfig: join(homeDir, '.composer', 'config.json'),
        composerPackage: join(homeDir, '.composer', 'vendor', 'a'),
        composerCache: join(homeDir, '.composer', 'cache', 'a'),
        dotnetTool: join(homeDir, '.dotnet', 'tools', 'a'),
        privateKey: join(homeDir, '.dotnet', 'corefx', 'cryptography', 'key'),
        history: join(homeDir, '.local', 'share', 'powershell', 'PSReadLine', 'ConsoleHost_history.txt'),
      };
      if (process.platform === 'linux') {
        files.localBin = join(homeDir, '.local', 'bin', 'tool');
        files.cargoBin = join(homeDir, '.cargo', 'bin', 'tool');
        files.node = join(homeDir, '.nvm', 'versions', 'node', 'bin', 'node');
      }
      for (const file of Object.values(files)) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'start\n');
      }
      const inside = (command, args, options) => {
        const wrapped = sandboxCommand({
          command, args, workDir: join(root, 'run'), allowReadPaths: [join(root, 'snapshot')], extraDenyPaths: [dirname(files.suite)], homeDir,
        });
        return spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8', ...options });
      };
      const names = Object.keys(files);
      const readable = ['own', 'snapshot', 'toolchain', 'composerPackage', 'composerCache', 'dotnetTool'];
      if (process.platform === 'linux') readable.push('localBin', 'cargoBin', 'node');
      assert.deepEqual(names.filter((name) => inside('/bin/cat', [files[name]]).stdout === 'start\n'), readable);
      for (const name of names) inside('/bin/sh', ['-c', 'echo more >> "$1"', 'sh', files[name]]);
      assert.deepEqual(names.filter((name) => readFileSync(files[name], 'utf8').includes('more')), ['own', 'toolchain', 'composerCache']);

      // Modulator's reviewer clears the GIT_ variables, so Git looks for the blocked settings file.
      writeFileSync(join(homeDir, '.gitconfig'), '[user]\n');
      const git = inside('git', ['init', '--bare', join(root, 'run', 'review.git')], { env: { PATH: process.env.PATH, HOME: homeDir } });
      assert.equal(git.status, 0, git.stderr);

      // esbuild fails if a folder above the project seems to be missing.
      const list = inside('ls', [homeDir]);
      if (process.platform === 'darwin') assert.match(list.stderr, /not permitted/);
      else assert.deepEqual(list.stdout.split('\n').filter(Boolean), ['go']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // node --test --test-name-pattern='Linux writable mounts' test/sandbox.test.mjs
  it('limits Linux writable mounts to the project and caches outside the host PATH', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-eval-sandbox-test-')));
    const savedPath = process.env.PATH;
    try {
      const homeDir = join(root, 'home');
      const workDir = join(root, 'run');
      const bin = join(homeDir, '.local', 'bin');
      const registry = join(homeDir, '.cargo', 'registry');
      const cachedBin = join(homeDir, 'go', 'pkg', 'bin');
      const packages = join(homeDir, '.nuget', 'packages');
      const composerCache = join(homeDir, '.composer', 'cache');
      for (const dir of [workDir, bin, registry, cachedBin, packages, composerCache, join(homeDir, '.cargo', 'bin'), join(homeDir, '.dotnet'), join(homeDir, '.nvm')]) {
        mkdirSync(dir, { recursive: true });
      }
      symlinkSync(join(homeDir, '.nvm'), join(homeDir, '.cargo', 'git'));
      process.env.PATH = [bin, cachedBin, '/usr/bin'].join(':');
      const args = buildBubblewrapArgs({ homeDir, workDir });
      const writable = args.flatMap((flag, i) => flag === '--bind' ? [args[i + 1]] : []);
      assert.deepEqual(writable.sort(), [registry, packages, composerCache, workDir].sort());
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // node --test --test-name-pattern='through a program outside' test/sandbox.test.mjs
  it('cannot reach files through a program outside the sandbox', { skip: process.platform !== 'linux' }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-eval-sandbox-test-')));
    const server = createServer((connection) => connection.end('secret')).listen(join(root, 'service.sock'));
    try {
      await once(server, 'listening');
      mkdirSync(join(root, 'run'));
      const connect = `require('net').connect(process.argv[1]).on('error', (error) => console.log(error.code)).pipe(process.stdout)`;
      const { command, args } = sandboxCommand({ command: process.execPath, args: ['-e', connect, join(root, 'service.sock')], workDir: join(root, 'run') });
      assert.equal(spawnSync(command, args, { encoding: 'utf8' }).stdout, 'ENOENT\n');
      const processes = sandboxCommand({ command: 'sh', args: ['-c', 'ls -d /proc/[0-9]* /run/user'], workDir: join(root, 'run') });
      const listed = spawnSync(processes.command, processes.args, { encoding: 'utf8' }).stdout;
      assert.match(listed, /^\/proc\/1$/m);
      assert.equal(listed.includes('/run/user'), false);
      assert.equal(listed.split('\n').includes(`/proc/${process.pid}`), false);
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('buildOfflineAgentEnv enforces offline flags and strips host credential env vars', () => {
    const env = buildOfflineAgentEnv({
      workDir: '/tmp/run-02',
      homeDir: '/tmp/fake-home',
      sourceEnv: {
        HOME: '/tmp/fake-home',
        USER: 'tester',
        PATH: '/tmp/fake-home/private/bin:/tmp/fake-home/go/bin:/usr/bin:/bin',
        OPENAI_API_KEY: 'dummy-openai-value',
        OPENROUTER_API_KEY: 'dummy-openrouter-value',
        GITHUB_TOKEN: 'dummy-github-value',
      },
    });
    assert.equal(env.PATH.includes('/tmp/fake-home/private/bin'), false);
    assert.equal(env.PATH.endsWith('/tmp/fake-home/go/bin:/usr/bin:/bin'), true);
    assert.equal(env.GOPROXY, 'off');
    assert.equal(env.CARGO_NET_OFFLINE, 'true');
    assert.equal(env.PIP_NO_INDEX, '1');
    assert.equal(env.npm_config_offline, 'true');
    assert.equal(env.PI_CODING_AGENT_DIR, '/tmp/run-02/agent');
    assert.equal(env.TMPDIR, '/tmp/run-02/t');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.OPENROUTER_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
  });

  // node --test --test-name-pattern='copy of the Hex' test/sandbox.test.mjs
  it('gives a run its own copy of the Hex and Mix folders without the Hex login', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-sandbox-test-'));
    try {
      const homeDir = join(root, 'home');
      const files = { '.hex/packages/hexpm/a.tar': 0o644, '.hex/hex.config': 0o600, '.mix/elixir/1-20/rebar3': 0o755 };
      for (const [file, mode] of Object.entries(files)) {
        mkdirSync(dirname(join(homeDir, file)), { recursive: true });
        writeFileSync(join(homeDir, file), 'x', { mode });
      }
      const { HEX_HOME, MIX_HOME } = prepareElixirHome({ workDir: join(root, 'run'), homeDir });
      assert.equal(existsSync(join(HEX_HOME, 'packages', 'hexpm', 'a.tar')), true);
      assert.equal(existsSync(join(HEX_HOME, 'hex.config')), false);
      assert.equal(statSync(join(MIX_HOME, 'elixir', '1-20', 'rebar3')).mode & 0o111, 0o111);

      const empty = prepareElixirHome({ workDir: join(root, 'other-run'), homeDir: join(root, 'no-elixir') });
      assert.equal(existsSync(empty.MIX_HOME), true, 'an agent can install Hex there');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prepareFilteredAgentDir keeps only allowlisted providers with 0600 permissions and fails closed', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-sandbox-test-'));
    try {
      const src = join(root, 'src-agent');
      const dst = join(root, 'dst-agent');
      mkdirSync(src, { recursive: true });

      const auth = {
        openrouter: { type: 'api_key', key: 'placeholder-openrouter-value' },
        anthropic: { type: 'api_key', key: 'placeholder-anthropic-value' },
        openai: { type: 'api_key', key: 'placeholder-openai-value' },
      };
      writeFileSync(join(src, 'auth.json'), JSON.stringify(auth), 'utf8');
      writeFileSync(join(src, 'models.json'), JSON.stringify({ models: ['demo-1'] }), 'utf8');
      writeFileSync(join(src, 'sessions.jsonl'), 'should-not-copy\n', 'utf8');

      const res = prepareFilteredAgentDir({
        srcAgentDir: src,
        dstAgentDir: dst,
        allowProviders: ['openrouter'],
      });

      assert.deepEqual(res.providers, ['openrouter']);
      assert.deepEqual(res.copiedFiles, ['models.json']);

      const writtenAuth = JSON.parse(readFileSync(join(dst, 'auth.json'), 'utf8'));
      assert.deepEqual(Object.keys(writtenAuth), ['openrouter']);
      assert.equal(writtenAuth.anthropic, undefined);
      assert.equal(writtenAuth.openai, undefined);
      assert.equal(statSync(join(dst, 'auth.json')).mode & 0o777, 0o600);
      assert.equal(existsSync(join(dst, 'models.json')), true);
      assert.equal(existsSync(join(dst, 'sessions.jsonl')), false);

      // Fail closed when allowlisted provider is absent
      assert.throws(
        () =>
          prepareFilteredAgentDir({
            srcAgentDir: src,
            dstAgentDir: join(root, 'dst-missing'),
            allowProviders: ['nonexistent-provider'],
          }),
        /No matching provider credentials found/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
