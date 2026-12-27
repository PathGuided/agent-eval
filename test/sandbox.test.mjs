import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildOfflineAgentEnv,
  buildSeatbeltProfile,
  escapeSeatbeltString,
  prepareFilteredAgentDir,
} from '../src/runner/sandbox.mjs';

describe('sandbox profile & offline environment helpers', () => {
  it('escapes Seatbelt paths safely and rejects injection characters', () => {
    assert.equal(escapeSeatbeltString('/tmp/foo "bar"\\baz'), '/tmp/foo \\"bar\\"\\\\baz');
    assert.throws(() => escapeSeatbeltString('/tmp/bad\n(allow default)'), RangeError);
    assert.throws(() => escapeSeatbeltString('/tmp/bad\0null'), RangeError);
  });

  // node --test --test-name-pattern='only the toolchains' test/sandbox.test.mjs
  it('gives an agent its own folder and only the toolchains of the home folder', { skip: process.platform !== 'darwin' }, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-eval-sandbox-test-')));
    try {
      const homeDir = join(root, 'home');
      const files = {
        own: join(root, 'run', 'a'), snapshot: join(root, 'snapshot', 'a'), toolchain: join(homeDir, '.cargo', 'registry', 'a'),
        login: join(homeDir, '.cargo', 'credentials.toml'), project: join(homeDir, 'Projects', 'a'), temporary: join(root, 'other-run', 'a'),
        suite: join(homeDir, 'go', 'pkg', 'suite', 'a'),
      };
      for (const file of Object.values(files)) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '');
      }
      const profile = buildSeatbeltProfile({
        workDir: join(root, 'run'), allowReadPaths: [join(root, 'snapshot')], extraDenyPaths: [dirname(files.suite)], homeDir,
      });
      const can = (flag, file) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', flag === 'r' ? ': < "$1"' : ': >> "$1"', 'sh', file]).status === 0;
      const reach = (flag) => Object.keys(files).filter((name) => can(flag, files[name]));
      assert.deepEqual(reach('r'), ['own', 'snapshot', 'toolchain']);
      assert.deepEqual(reach('w'), ['own', 'toolchain']);

      // Modulator's reviewer clears the GIT_ variables, so Git looks for the blocked settings file.
      writeFileSync(join(homeDir, '.gitconfig'), '[user]\n');
      const git = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'git', 'init', '--bare', join(root, 'run', 'review.git')], {
        env: { PATH: process.env.PATH, HOME: homeDir }, encoding: 'utf8',
      });
      assert.equal(git.status, 0, git.stderr);

      // esbuild fails if a folder above the project seems to be missing.
      const list = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'ls', homeDir], { encoding: 'utf8' });
      assert.match(list.stderr, /not permitted/);
    } finally {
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
