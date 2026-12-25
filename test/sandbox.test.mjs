import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOfflineAgentEnv,
  buildSeatbeltProfile,
  defaultDenyReadPaths,
  escapeSeatbeltString,
  prepareFilteredAgentDir,
} from '../src/runner/sandbox.mjs';

describe('sandbox profile & offline environment helpers', () => {
  it('derives default deny-read paths from supplied homeDir with no hardcoded user', () => {
    const paths = defaultDenyReadPaths('/tmp/fake-home');
    assert.ok(paths.includes('/tmp/fake-home/.ssh'));
    assert.ok(paths.includes('/tmp/fake-home/Documents'));
    assert.ok(paths.includes('/private/tmp'));
  });

  it('escapes Seatbelt paths safely and rejects injection characters', () => {
    assert.equal(escapeSeatbeltString('/tmp/foo "bar"\\baz'), '/tmp/foo \\"bar\\"\\\\baz');
    assert.throws(() => escapeSeatbeltString('/tmp/bad\n(allow default)'), RangeError);
    assert.throws(() => escapeSeatbeltString('/tmp/bad\0null'), RangeError);
  });

  it('builds valid Seatbelt profile with custom deny/allow subpaths', () => {
    const profile = buildSeatbeltProfile({
      workDir: '/tmp/run-01',
      allowReadPaths: ['/tmp/pkg-snap'],
      extraDenyReadPaths: ['/tmp/secret-suite'],
      homeDir: '/tmp/fake-home',
    });
    assert.ok(profile.startsWith('(version 1)(allow default)'));
    assert.ok(profile.includes('(deny file-read* '));
    assert.ok(profile.includes('(subpath "/tmp/secret-suite")'));
    assert.ok(profile.includes('(deny file-write* (subpath "/tmp/fake-home/Documents") (subpath "/private/tmp"))'));
    assert.ok(profile.includes('(allow file-read-metadata (subpath "/private/tmp"))'));
    assert.ok(profile.includes('(allow file-read* file-write* (subpath "/tmp/run-01"))'));
    assert.ok(profile.includes('(allow file-read* (subpath "/tmp/pkg-snap"))'));
  });

  it('buildOfflineAgentEnv enforces offline flags and strips host credential env vars', () => {
    const env = buildOfflineAgentEnv({
      workDir: '/tmp/run-02',
      homeDir: '/tmp/fake-home',
      sourceEnv: {
        HOME: '/tmp/fake-home',
        USER: 'tester',
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'dummy-openai-value',
        OPENROUTER_API_KEY: 'dummy-openrouter-value',
        GITHUB_TOKEN: 'dummy-github-value',
      },
    });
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
