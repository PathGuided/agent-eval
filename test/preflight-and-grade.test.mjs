import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPreflight, runTaskGrader, sha256File } from '../src/preflight/preflight.mjs';
import { gradePatch } from '../src/runner/grader.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_CLI = join(REPO_ROOT, 'bin', 'agent-eval.mjs');
const BIN_PREFLIGHT = join(REPO_ROOT, 'bin', 'agent-eval-preflight.mjs');

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout;
}

function createSyntheticSuite(root, { emitGradeMarker = true, flaky = false, checkOfflineEnv = true } = {}) {
  const suiteDir = join(root, 'suite');
  const taskDir = join(suiteDir, 'sample-math');
  const repoDir = join(taskDir, 'repo');
  const gradersDir = join(taskDir, 'graders');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(gradersDir, { recursive: true });

  writeFileSync(
    join(repoDir, 'math.mjs'),
    'export function add(a, b) {\n  return a + b;\n}\n',
    'utf8',
  );
  git(repoDir, ['init', '-q']);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'base commit']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']).trim();

  // Create reference patch by editing math.mjs, diffing, then resetting repo back to base
  writeFileSync(
    join(repoDir, 'math.mjs'),
    'export function add(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n',
    'utf8',
  );
  const refPatch = git(repoDir, ['diff']);
  git(repoDir, ['checkout', '--', 'math.mjs']);

  const patchPath = join(taskDir, 'reference.patch');
  writeFileSync(patchPath, refPatch, 'utf8');

  const specPath = join(taskDir, 'spec.md');
  writeFileSync(specPath, '# Spec\n\nExport `multiply(a, b)` returning `a * b`.\n', 'utf8');

  const markerFile = join(root, 'flaky-counter.txt');
  const graderCode = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cwd = process.cwd();
const reportPath = process.env.AB_CHECK_REPORT;
const checks = [];

${checkOfflineEnv ? `
const offlineOk =
  process.env.GOPROXY === 'off' &&
  process.env.CARGO_NET_OFFLINE === 'true' &&
  process.env.PIP_NO_INDEX === '1' &&
  process.env.npm_config_offline === 'true';
if (!offlineOk) {
  throw new Error('Offline env flags missing');
}
` : ''}

const mod = await import(pathToFileURL(join(cwd, 'math.mjs')).href);

checks.push({
  id: 'baseline-add',
  name: 'add(2, 3) === 5',
  ok: typeof mod.add === 'function' && mod.add(2, 3) === 5,
  duration_ms: 1,
  detail: 'ok',
});

let multOk = typeof mod.multiply === 'function' && mod.multiply(6, 7) === 42;
${flaky ? `
const counterFile = ${JSON.stringify(markerFile)};
const count = existsSync(counterFile) ? Number.parseInt(readFileSync(counterFile, 'utf8'), 10) : 0;
writeFileSync(counterFile, String(count + 1), 'utf8');
if (multOk && count % 2 === 1) multOk = false;
` : ''}

checks.push({
  id: 'req-1-multiply',
  name: 'multiply(6, 7) === 42',
  ok: multOk,
  duration_ms: 1,
  detail: multOk ? 'ok' : 'missing or wrong multiply()',
});

const passed = checks.filter((c) => c.ok).length;
const total = checks.length;
const bad = checks.filter((c) => !c.ok).map((c) => c.id);
const report = { ok: passed === total, passed, total, checks };
if (reportPath) {
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\\n', 'utf8');
}
${emitGradeMarker ? "console.log(`__SPEC_GYM_GRADE__=${JSON.stringify({ ok: passed === total, passed, total, bad })}`);" : ''}
process.exit(passed === total ? 0 : 1);
`;
  const graderPath = join(gradersDir, 'acceptance.mjs');
  writeFileSync(graderPath, graderCode, 'utf8');

  const manifest = {
    suite_id: 'synthetic-test-suite-v1',
    suite_version: '1.0.0',
    holdout_tier: 'dev',
    tasks: [
      {
        name: 'sample-math',
        role: 'build',
        repo: 'sample-math/repo',
        base_sha: baseSha,
        spec: 'sample-math/spec.md',
        spec_sha256: sha256File(specPath),
        prompt: 'Implement multiply(a, b).',
        grader_file: 'sample-math/graders/acceptance.mjs',
        grader_sha256: sha256File(graderPath),
        reference_patch: 'sample-math/reference.patch',
        reference_patch_sha256: sha256File(patchPath),
        expected_check_ids: ['baseline-add', 'req-1-multiply'],
      },
    ],
  };
  writeFileSync(join(suiteDir, 'tasks.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { suiteDir, repoDir, patchPath, specPath, graderPath, baseSha };
}

describe('preflight verification and detached grading on synthetic git fixtures', () => {
  it('launches the real grader with project tools and disposable caches', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'grade-env-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, '.venv', 'bin');
    mkdirSync(bin, { recursive: true });
    for (const name of ['node', 'sh']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    }
    const inherited = ['NODE_PATH', 'PYTHONPATH', 'GOCACHE', 'XDG_CACHE_HOME', 'HEX_HOME', 'HEX_CACHE_HOME', 'MIX_HOME'];
    const saved = process.env;
    process.env = { ...saved, HOME: root, ...Object.fromEntries(inherited.map((key) => [key, root])) };
    t.after(() => { process.env = saved; });
    writeFileSync(join(root, 'grade.cjs'), `
      const { PATH, TMPDIR, NODE_PATH, PYTHONPATH, GOCACHE, XDG_CACHE_HOME, HEX_HOME, HEX_CACHE_HOME, MIX_HOME } = process.env;
      console.log(JSON.stringify({ PATH, TMPDIR, NODE_PATH, PYTHONPATH, GOCACHE, XDG_CACHE_HOME, HEX_HOME, HEX_CACHE_HOME, MIX_HOME }));
    `);
    const grade = (task) => runTaskGrader({ suiteDir: root, task, workDir: root, reportFile: join(root, 'report') });
    const result = grade({ grader_file: 'grade.cjs' });
    assert.equal(result.status, 0, result.stderr);
    const env = JSON.parse(result.stdout);
    assert.equal(env.PATH.split(':')[0], bin);
    assert.equal(env.NODE_PATH, undefined);
    assert.equal(env.PYTHONPATH, undefined);
    for (const key of inherited.slice(2)) assert.ok(env[key].startsWith(dirname(env.TMPDIR) + '/'), key);
    assert.equal(existsSync(dirname(env.TMPDIR)), false);
    assert.equal(grade({ check: 'exit 0' }).status, 0);
  });

  it('runs 3/3 offline preflight, verifies digests & offline env, and writes receipts', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-preflight-test-'));
    try {
      const { suiteDir, baseSha } = createSyntheticSuite(root);
      const { receipts, receiptsPath } = runPreflight({
        suiteDir,
        repeats: 3,
        requireGradeMarker: true,
      });

      assert.equal(receipts.suite_id, 'synthetic-test-suite-v1');
      assert.equal(receipts.repeats, 3);
      assert.equal(receipts.tasks.length, 1);
      const t = receipts.tasks[0];
      assert.equal(t.base_sha, baseSha);
      assert.equal(t.deterministic, true);
      assert.equal(t.base_fail.passed, 1);
      assert.equal(t.base_fail.total, 2);
      assert.deepEqual(t.base_fail.grade.bad, ['req-1-multiply']);
      assert.equal(t.oracle_pass.passed, 2);
      assert.equal(t.oracle_pass.total, 2);
      assert.deepEqual(t.oracle_pass.grade.bad, []);
      assert.ok(existsSync(receiptsPath));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports graders emitting AB_CHECK_REPORT without __SPEC_GYM_GRADE__ unless required', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-preflight-nomarker-'));
    try {
      const { suiteDir } = createSyntheticSuite(root, { emitGradeMarker: false });
      const { receipts } = runPreflight({ suiteDir, repeats: 1 });
      assert.equal(receipts.tasks[0].oracle_pass.passed, 2);

      assert.throws(
        () => runPreflight({ suiteDir, repeats: 1, requireGradeMarker: true }),
        /missing __SPEC_GYM_GRADE__=/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects dirty repos, SHA-256 tampering, and non-deterministic graders', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-preflight-neg-'));
    try {
      const { suiteDir, repoDir, specPath } = createSyntheticSuite(root);

      // Dirty repo check
      writeFileSync(join(repoDir, 'untracked.txt'), 'dirty\n');
      assert.throws(() => runPreflight({ suiteDir, repeats: 1 }), /repo is dirty/);
      rmSync(join(repoDir, 'untracked.txt'));

      // Tampered spec digest check
      writeFileSync(specPath, '# Tampered Spec\n');
      assert.throws(() => runPreflight({ suiteDir, repeats: 1 }), /spec_sha256 mismatch/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    const rootFlaky = mkdtempSync(join(tmpdir(), 'agent-eval-preflight-flaky-'));
    try {
      const { suiteDir } = createSyntheticSuite(rootFlaky, { flaky: true });
      assert.throws(() => runPreflight({ suiteDir, repeats: 2 }), /Expected oracle pass|non-deterministic/);
    } finally {
      rmSync(rootFlaky, { recursive: true, force: true });
    }
  });

  it('grades valid, buggy, empty, and inapplicable patches cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-grade-test-'));
    try {
      const { suiteDir, repoDir, patchPath } = createSyntheticSuite(root);

      // Valid oracle patch passes
      const passVerdict = gradePatch({ suiteDir, taskName: 'sample-math', patchPath });
      assert.equal(passVerdict.ok, true);
      assert.equal(passVerdict.passed, 2);
      assert.equal(passVerdict.total, 2);
      assert.deepEqual(passVerdict.bad, []);

      // Buggy patch fails cleanly with failing check ID
      writeFileSync(
        join(repoDir, 'math.mjs'),
        'export function add(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a + b;\n}\n',
        'utf8',
      );
      const buggyPatchPath = join(root, 'buggy.patch');
      writeFileSync(buggyPatchPath, git(repoDir, ['diff']), 'utf8');
      git(repoDir, ['checkout', '--', 'math.mjs']);

      const failVerdict = gradePatch({ suiteDir, taskName: 'sample-math', patchPath: buggyPatchPath });
      assert.equal(failVerdict.ok, false);
      assert.equal(failVerdict.passed, 1);
      assert.equal(failVerdict.total, 2);
      assert.deepEqual(failVerdict.bad, ['req-1-multiply']);

      // Empty patch fails closed
      const emptyPatch = join(root, 'empty.patch');
      writeFileSync(emptyPatch, '', 'utf8');
      const emptyVerdict = gradePatch({ suiteDir, taskName: 'sample-math', patchPath: emptyPatch });
      assert.equal(emptyVerdict.ok, false);
      assert.equal(emptyVerdict.reason, 'empty-patch');

      // Inapplicable patch fails closed
      const badPatch = join(root, 'bad.patch');
      writeFileSync(badPatch, 'diff --git a/nope.js b/nope.js\n--- a/nope.js\n+++ b/nope.js\n@@ -1 +1 @@\n-foo\n+bar\n');
      const badVerdict = gradePatch({ suiteDir, taskName: 'sample-math', patchPath: badPatch });
      assert.equal(badVerdict.ok, false);
      assert.equal(badVerdict.reason, 'patch-apply-failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('invokes CLI binaries for preflight and grade end-to-end', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-cli-test-'));
    try {
      const { suiteDir, patchPath } = createSyntheticSuite(root);

      const pf1 = spawnSync(process.execPath, [BIN_PREFLIGHT, '--suite', suiteDir, '--once', '--json'], {
        encoding: 'utf8',
      });
      assert.equal(pf1.status, 0, pf1.stderr);
      const parsedPf = JSON.parse(pf1.stdout);
      assert.equal(parsedPf.tasks[0].oracle_pass.passed, 2);

      const pf2 = spawnSync(process.execPath, [BIN_CLI, 'preflight', suiteDir, '--once'], {
        encoding: 'utf8',
      });
      assert.equal(pf2.status, 0, pf2.stderr);
      assert.match(pf2.stdout, /oracle-pass=2\/2/);

      const gr = spawnSync(
        process.execPath,
        [BIN_CLI, 'grade', '--suite', suiteDir, '--task', 'sample-math', '--patch', patchPath, '--pretty'],
        { encoding: 'utf8' },
      );
      assert.equal(gr.status, 0, gr.stderr);
      const verdict = JSON.parse(gr.stdout);
      assert.equal(verdict.ok, true);
      assert.equal(verdict.passed, 2);
      assert.equal(verdict.total, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
