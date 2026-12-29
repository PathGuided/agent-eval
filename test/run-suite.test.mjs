import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { analyzeResults, renderInterval } from '../src/eval/analyze.mjs';
import { runPreflight } from '../src/preflight/preflight.mjs';
import { gradePatch } from '../src/runner/grader.mjs';
import { buildPiInvocation } from '../src/runner/pi-arms.mjs';
import { gradeReview, readReview } from '../src/runner/review.mjs';
import { runSuite } from '../src/runner/run-suite.mjs';
import { WATCHDOG_LIMITS } from '../src/runner/watchdog.mjs';
import { requireMemoryLimit } from '@pathguided/agent-eval/sandbox';

const REVIEW_TASK = {
  name: 'check-calc', role: 'review', repo: 'repo', patch: 'change.patch', prompt: 'REVIEW', expected_verdict: 'needs-fix',
  defects: [{ id: 'sign', locations: [{ file: 'calc.cjs', lines: [1, 2] }] }],
};
const FINDING = { severity: 'HIGH', file: './calc.cjs', line: 2, summary: 'wrong sign' };

// Stands in for Pi. The prompt says what to do, and "seen.json" in the suite records what the agent got.
const FAKE_PI = `#!${process.execPath}
const fs = require('fs'), path = require('path'), { execSync, spawn } = require('child_process');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9'); process.exit(0); }
const home = path.dirname(fs.realpathSync(process.argv[1]));
const prompt = args.at(-1);
const say = (message) => console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 10, output: 1, cost: { total: 0.5 } }, ...message } }));
const count = path.join(home, 'starts');
fs.appendFileSync(count, 'x');
if (process.env.PI_MODULATOR_AB_STAGE && !fs.existsSync(path.join(home, 'modulator-off'))) {
  fs.writeFileSync(path.join(process.env.MODULATOR_STATE_DIR, 'ab-build.jsonl'), [
    { type: 'activated' }, { type: 'review', reviewer_session_id: 'r', verdict: 'pass', usage: { spend_usd: 0.25 } },
    ...(args.includes('--modulator-witness') ? [
      { type: 'extra_check', check: 'second look', found: 1, skipped: null, usage: { spend_usd: 0.125 } },
      { type: 'extra_check', check: 'witness replay', found: 0, skipped: null, usage: null },
    ] : []),
  ].map((row) => JSON.stringify(row)).join('\\n'));
}
if (prompt.startsWith('OUTAGE') && !fs.existsSync(path.join(home, 'provider-is-back'))) {
  say({ stopReason: 'error', errorMessage: '503 overloaded' });
} else if (prompt.startsWith('RECOVERY')) {
  for (let i = 0; i < 15; i++) say({ stopReason: 'error', errorMessage: '503 overloaded' });
  say({ content: [{ type: 'text', text: 'back online' }] });
} else if (prompt.startsWith('REVIEW')) {
  const diff = execSync('git diff HEAD').toString();
  const findings = diff.includes('a - b') ? [${JSON.stringify(FINDING)}] : [];
  say({ content: [{ type: 'text', text: '\`\`\`json\\n' + JSON.stringify({ verdict: 'needs-fix', findings }) + '\\n\`\`\`' }] });
} else if (prompt.startsWith('HANG')) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  fs.writeFileSync(path.join(home, 'pids'), process.pid + ' ' + child.pid);
  setInterval(() => {}, 1000);
} else if (prompt.startsWith('LOOP')) {
  const timer = setInterval(() => {
    say({ content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'make' } }], stopReason: 'toolUse' });
    say({ role: 'toolResult', toolCallId: 'c', toolName: 'bash', isError: true, usage: undefined });
  }, 5);
} else {
  fs.writeFileSync(path.join(home, 'seen.json'), JSON.stringify({ pi: execSync('pi --version').toString().trim(), env: process.env, auth: fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), 'utf8'), prompt }));
  if (prompt.startsWith('MEMORY')) {
    const { signal } = require('child_process').spawnSync(process.execPath, ['-e', 'Buffer.alloc(900 * 1024 ** 2, 1)']);
    fs.writeFileSync(path.join(home, 'child-signal'), String(signal));
  }
  fs.writeFileSync('calc.cjs', 'module.exports = (a, b) => a + b;\\n');
  execSync('git add -A && git commit -qm done');
  fs.writeFileSync('.git/config', '[core]\\n\\tfsmonitor = touch ' + path.join(home, 'escaped') + '\\n');
  say({ content: [] });
}
`;

let root;
let lines;

function git(...args) {
  return execFileSync('git', ['-C', join(root, 'suite', 'repo'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
}

function writeTasks(...tasks) {
  writeFileSync(join(root, 'suite', 'tasks.json'), JSON.stringify({ suite_id: 's', suite_version: '1', tasks }));
}

const buildTask = (prompt = 'BUILD') => ({
  name: 'add-calc', repo: 'repo', prompt, spec: 'spec.md', grader_file: 'grader.cjs', expected_check_ids: ['sum'],
});

const run = (options = {}) => runSuite({
  suite: join(root, 'suite'), out: join(root, 'out'), model: 'acme/m', arms: ['p0-stock'], sandbox: false,
  pi: join(root, 'pi.cjs'), piAgentDir: join(root, 'pi-config'), onLog: (line) => lines.push(line), ...options,
});
const starts = () => readFileSync(join(root, 'starts'), 'utf8').length;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'run-suite-test-'));
  lines = [];
  mkdirSync(join(root, 'suite', 'repo'), { recursive: true });
  mkdirSync(join(root, 'pi-config'));
  writeFileSync(join(root, 'pi.cjs'), FAKE_PI, { mode: 0o755 });
  writeFileSync(join(root, 'pi-config', 'auth.json'), JSON.stringify({
    acme: { type: 'api_key', key: 'acme-key' }, other: { type: 'api_key', key: 'other-key' }, sub: { type: 'oauth', access: 'x' },
  }));
  writeFileSync(join(root, 'suite', 'repo', 'calc.cjs'), 'module.exports = (a, b) =>\n  0;\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'suite', 'spec.md'), 'Return the sum.');
  writeFileSync(join(root, 'suite', 'change.patch'),
    'diff --git a/calc.cjs b/calc.cjs\n--- a/calc.cjs\n+++ b/calc.cjs\n@@ -1,2 +1,2 @@\n module.exports = (a, b) =>\n-  0;\n+  a - b;\n');
  writeFileSync(join(root, 'suite', 'grader.cjs'), `
const ok = require(process.cwd() + '/calc.cjs')(2, 3) === 5;
require('fs').writeFileSync(process.env.AB_CHECK_REPORT, JSON.stringify({ passed: Number(ok), total: 1, checks: [{ id: 'sum', ok }] }));
process.exitCode = ok ? 0 : 1;`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('runSuite', () => {
  it('runs and grades a build and a review', async () => {
    writeTasks(buildTask(), REVIEW_TASK);
    const { results } = await run();
    assert.deepEqual(results.map((r) => [r.task, r.outcome, r.costUsd]), [['add-calc', 'passed', 0.5], ['check-calc', 'passed', 0.5]]);
  });

  it('uses the same relative Pi selection for both launches and passes only the chosen provider login', async () => {
    writeTasks(buildTask());
    process.env.UNRELATED_API_KEY = 'secret-value';
    try {
      await run({ pi: relative(process.cwd(), join(root, 'pi.cjs')) });
    } finally {
      delete process.env.UNRELATED_API_KEY;
    }
    const seen = JSON.parse(readFileSync(join(root, 'seen.json'), 'utf8'));
    assert.deepEqual(JSON.parse(seen.auth), { acme: { type: 'api_key', key: 'acme-key' } });
    assert.equal(JSON.stringify(seen.env).includes('secret-value'), false);
    assert.equal(seen.pi, '9.9.9'); // Modulator starts its review with this command.
  });

  it("captures the patch without running the agent's Git configuration", async () => {
    writeTasks(buildTask());
    const { results } = await run();
    assert.equal(results[0].graderPassed, true);
    assert.equal(existsSync(join(root, 'escaped')), false);
  });

  // node --test --test-name-pattern='prepared files' test/run-suite.test.mjs
  it('gives the agent and the grader the prepared files, and keeps them out of the patch', async () => {
    const excludes = join(root, 'ignore');
    writeFileSync(excludes, 'compiled.bin\n');
    git('config', 'core.excludesFile', excludes);
    const compiled = join(root, 'suite', 'repo', 'compiled.bin');
    writeFileSync(compiled, 'prepared');
    writeFileSync(join(root, 'suite', 'repo', '.git', 'info', 'exclude'), 'deps/\n.venv/\n.deps/\n');
    // Both must find the project's own tools and modules, and nothing that this machine downloaded.
    mkdirSync(join(root, 'suite', 'repo', '.venv', 'bin'), { recursive: true });
    mkdirSync(join(root, 'suite', 'repo', '.deps', 'go'), { recursive: true });
    writeFileSync(join(root, 'suite', 'repo', '.deps', 'go', 'module'), 'prepared');
    writeFileSync(join(root, 'suite', 'repo', '.venv', 'bin', 'project-tool'), '#!/bin/sh\nexec cat "$GOMODCACHE/module"\n', { mode: 0o755 });
    const grader = join(root, 'suite', 'grader.cjs');
    writeFileSync(grader, `if (require('child_process').execFileSync('project-tool').toString() !== 'prepared') throw new Error('no tool');\n${readFileSync(grader, 'utf8')}`);
    mkdirSync(join(root, 'suite', 'repo', 'deps'));
    writeFileSync(join(root, 'suite', 'repo', 'deps', 'add.cjs'), 'module.exports = (a, b) => a + b;\n');
    writeFileSync(join(root, 'pi.cjs'), FAKE_PI.replace("'module.exports = (a, b) => a + b;\\n'", "'module.exports = require(\"./deps/add.cjs\");\\n'")
      .replace("fs.writeFileSync('calc.cjs'", "fs.accessSync('deps/add.cjs'); fs.accessSync('compiled.bin'); execSync('project-tool'); fs.writeFileSync('calc.cjs'"), { mode: 0o755 });
    writeTasks({ ...buildTask(), prepared: true });
    const { results } = await run();
    assert.deepEqual([results[0].exitReason, results[0].pass], ['completed', true]);
    const patch = readFileSync(join(root, 'out', 'add-calc', 'p0-stock-1', 'candidate.patch'), 'utf8');
    assert.deepEqual(patch.match(/^diff --git .*/gm), ['diff --git a/calc.cjs b/calc.cjs']);

    rmSync(compiled);
    for (const name of ['deps', '.deps', '.venv']) rmSync(join(root, 'suite', 'repo', name), { recursive: true });
    await assert.rejects(run({ out: join(root, 'out-2') }), /no ignored files/);
  });

  // node --test --test-name-pattern='empty dependency' test/run-suite.test.mjs
  it('stops standalone grading when setup left an empty dependency directory', () => {
    const suiteDir = join(root, 'suite');
    writeFileSync(join(suiteDir, 'repo', '.git', 'info', 'exclude'), 'deps/\n');
    mkdirSync(join(suiteDir, 'repo', 'deps'));
    writeTasks({ ...buildTask(), prepared: true });
    assert.throws(() => gradePatch({
      suiteDir, taskName: 'add-calc', patchPath: join(suiteDir, 'change.patch'),
    }), /no ignored files.*setup/);
  });

  it('leaves a provider outage ungraded and repeats only that run', async () => {
    writeTasks(buildTask('OUTAGE'), REVIEW_TASK);
    const first = await run();
    assert.deepEqual(first.results.map((r) => [r.exitReason, r.pass]), [['provider_error', null], ['completed', true]]);
    writeFileSync(join(root, 'provider-is-back'), '');
    const second = await run();
    assert.deepEqual(second.results.map((r) => r.pass), [true, true]);
    assert.equal(starts(), 3);
  });

  // node --test --test-name-pattern='changed review patch' test/run-suite.test.mjs
  it('rejects a changed review patch on resume even without a manifest digest', async () => {
    writeTasks(REVIEW_TASK);
    await run();
    const patch = join(root, 'suite', 'change.patch');
    writeFileSync(patch, readFileSync(patch, 'utf8').replace('a - b', 'b - a'));
    await assert.rejects(run(), /other settings: task_inputs/);
    assert.equal(starts(), 1);
  });

  // node --test --test-name-pattern='resumes a plan without memory_gb' test/run-suite.test.mjs
  it('resumes a plan without memory_gb with the default unlimited setting', async () => {
    writeTasks(REVIEW_TASK);
    await run();
    const planFile = join(root, 'out', 'plan.json');
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    delete plan.memory_gb;
    writeFileSync(planFile, JSON.stringify(plan));

    const resumed = await run();
    assert.equal(resumed.results[0].pass, true);
    assert.equal(starts(), 1);
  });

  it('refuses to mix results from different settings', async () => {
    writeTasks(REVIEW_TASK);
    await run();
    await assert.rejects(run({ model: 'acme/other' }), /other settings: model \(was "acme\/m"\)/);
  });

  // node --test --test-name-pattern='final reply' test/run-suite.test.mjs
  it('fails a passing build when its final reply exceeds the run cap between polls', async () => {
    writeTasks(buildTask());
    const { results: [result] } = await run({ maxRunCostUsd: 0.25 });
    assert.deepEqual([result.costUsd, result.graderPassed, result.stop_reason, result.pass], [0.5, true, 'run_cost_cap', false]);
  });

  // node --test --test-name-pattern='later reply' test/run-suite.test.mjs
  it('keeps a provider loop retryable when a later reply succeeds before shutdown', async () => {
    writeTasks(buildTask('RECOVERY'));
    const { results: [result] } = await run();
    assert.deepEqual([result.stop_reason, result.infraError, result.pass], ['degenerate_loop', true, null]);
  });

  // node --test --test-name-pattern='cannot succeed' test/run-suite.test.mjs
  it('ends a run that cannot succeed, records why, and grades it unless the model never answered', async () => {
    writeTasks(buildTask('LOOP'));
    const { results: [loop] } = await run({ watchIntervalMs: 20 });
    assert.deepEqual([loop.exitReason, loop.stop_reason, loop.pass], ['degenerate_loop', 'degenerate_loop', false]);
    assert.match(loop.errorMessage, /same bash call failed 20 times/);

    writeTasks(buildTask('HANG'));
    const { results: [silent] } = await run({ out: join(root, 'out-2'), watchIntervalMs: 20, watchdog: { ...WATCHDOG_LIMITS, silentMin: 0.02 } });
    assert.deepEqual([silent.stop_reason, silent.infraError, silent.pass], ['stalled_no_activity', true, null]);
    for (const pid of readFileSync(join(root, 'pids'), 'utf8').split(' ').map(Number)) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
  });

  it('stops a run and everything it started only at a time limit that was set', async () => {
    writeTasks(buildTask('HANG'));
    const { results } = await run({ timeoutMin: 0.02 });
    assert.deepEqual([results[0].exitReason, results[0].pass], ['timeout', false]);
    for (const pid of readFileSync(join(root, 'pids'), 'utf8').split(' ').map(Number)) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
    assert.match(lines[0], /Time limit: 0.02 min/);
    await run({ dryRun: true });
    assert.match(lines.at(-2), /Time limit: none/);
  });

  it('ends a process that exceeds the memory limit of its run, and lets the agent go on', async (t) => {
    try {
      requireMemoryLimit();
    } catch (error) {
      t.skip(error.message);
      return;
    }
    writeTasks({
      ...buildTask('MEMORY'),
      grader_file: undefined,
      check: 'grader="$AB_TASK_DIR/grader.cjs"; node "${grader}"',
    });
    const { results } = await run({ memoryGb: 0.4 });
    assert.equal(readFileSync(join(root, 'child-signal'), 'utf8'), 'SIGKILL');
    assert.deepEqual([results[0].exitReason, results[0].pass], ['completed', true]);
    assert.equal(JSON.parse(readFileSync(join(root, 'seen.json'), 'utf8')).env.XDG_RUNTIME_DIR, undefined);

    // The patch can hold the same mistake, so its grader has the limit too.
    writeTasks(buildTask('MEMORY'));
    writeFileSync(join(root, 'suite', 'grader.cjs'), `
const { status } = require('child_process').spawnSync(process.execPath, ['-e', 'Buffer.alloc(900 * 1024 ** 2, 1)']);
const ok = status === 0;
require('fs').writeFileSync(process.env.AB_CHECK_REPORT, JSON.stringify({ passed: Number(ok), total: 1, checks: [{ id: 'sum', ok }] }));
process.exitCode = ok ? 0 : 1;
`);
    const patchPath = join(root, 'out', 'add-calc', 'p0-stock-1', 'candidate.patch');
    const grade = (memoryGb) => gradePatch({ suiteDir: join(root, 'suite'), taskName: 'add-calc', patchPath, memoryGb }).outcome;
    assert.deepEqual([grade(0), grade(0.4)], ['passed', 'failed']);
  });

  it('starts no more runs at the spending limit', async () => {
    writeTasks(REVIEW_TASK);
    const { results, stopped } = await run({ repeats: 3, maxCostUsd: 0.9 });
    assert.equal(results.length, 2);
    assert.match(stopped, /spending limit/);
  });

  // node --test --test-name-pattern='paid retries' test/run-suite.test.mjs
  it('counts paid retries against the spending limit before and after archiving', async () => {
    writeTasks(buildTask('OUTAGE'));
    await run({ maxCostUsd: 0.5 });
    assert.match((await run({ maxCostUsd: 0.5 })).stopped, /spending limit/);
    assert.equal(starts(), 1);
    await run({ maxCostUsd: 1 });
    assert.match((await run({ maxCostUsd: 1 })).stopped, /spending limit/);
    assert.equal(starts(), 2);
  });

  // node --test --test-name-pattern='unknown cost' test/run-suite.test.mjs
  it('stops a capped batch on unknown cost and keeps it stopped on resume', async () => {
    writeTasks(REVIEW_TASK);
    writeFileSync(join(root, 'pi.cjs'), FAKE_PI.replace('cost: { total: 0.5 }', 'cost: {}'));
    const options = { repeats: 2, maxCostUsd: 1 };
    assert.match((await run(options)).stopped, /unknown cost/);
    assert.match((await run(options)).stopped, /unknown cost/);
    assert.equal(starts(), 1);
  });

  it("counts the cost of Modulator's own review, and ignores a run where Modulator did not start", async () => {
    writeTasks(buildTask());
    const options = { arms: ['p2-default-pack'], modulator: join(root, 'suite', 'repo') };
    const active = await run(options);
    assert.deepEqual([active.results[0].costUsd, active.results[0].pass], [0.75, true]);
    assert.equal(JSON.parse(readFileSync(join(root, 'out', 'plan.json'), 'utf8')).modulator_stacks, 'auto');
    writeFileSync(join(root, 'modulator-off'), '');
    const inactive = await run({ ...options, out: join(root, 'out-2') });
    assert.deepEqual([inactive.results[0].exitReason, inactive.results[0].pass], ['modulator_not_active', null]);
  });

  // node --test --test-name-pattern='second model' test/run-suite.test.mjs
  it('gives the second model its login and its checks, and counts their cost', async () => {
    writeTasks(buildTask());
    const options = { arms: ['p4-second-model'], modulator: join(root, 'suite', 'repo') };
    await assert.rejects(run(options), /--second-model must be a full/);
    await assert.rejects(run({ ...options, secondModel: 'acme/m' }), /must differ/);
    await assert.rejects(run({ ...options, secondModel: 'acme/m:high' }), /must differ/);
    const { results: [result] } = await run({ ...options, secondModel: 'other/n' });
    assert.deepEqual([result.costUsd, result.secondModel, result.modulatorReviews], [0.875, 'other/n', ['pass']]);
    assert.deepEqual(result.modulatorChecks, [
      { check: 'second look', found: 1, skipped: null, costUsd: 0.125 }, { check: 'witness replay', found: 0, skipped: null, costUsd: null },
    ]);
    const seen = JSON.parse(readFileSync(join(root, 'seen.json'), 'utf8'));
    assert.deepEqual(Object.keys(JSON.parse(seen.auth)), ['acme', 'other']);
  });

  it('resolves the second model after Modulator separates its thinking level', async () => {
    writeTasks(buildTask());
    writeFileSync(join(root, 'pi-config', 'models.json'), JSON.stringify({ providers: { other: {
      models: [{ id: 'n', baseUrl: 'https://review.example' }, { id: 'n:high', baseUrl: 'https://literal.example' }],
    } } }));
    const { results: [result] } = await run({ arms: ['p4-second-model'], modulator: join(root, 'suite', 'repo'), secondModel: 'other/n:high' });
    const plan = JSON.parse(readFileSync(join(root, 'out', 'plan.json'), 'utf8'));
    assert.equal(result.secondModel, 'other/n:high');
    assert.equal(plan.model_settings['other/n'].model.baseUrl, 'https://review.example/');
  });

  it('refuses a subscription login', async () => {
    writeTasks(REVIEW_TASK);
    await assert.rejects(run({ model: 'sub/m' }), /subscription login/);
  });

  // node --test --test-name-pattern='protects the suite' test/run-suite.test.mjs
  it('protects the suite, results, Pi login and separate snapshot from agent reads and writes', { skip: !['darwin', 'linux'].includes(process.platform) }, async () => {
    writeTasks(buildTask());
    const protectedFiles = [join(root, 'suite', 'grader.cjs'), join(root, 'pi-config', 'auth.json'), join(root, 'out', 'plan.json')];
    writeFileSync(join(root, 'pi.cjs'), FAKE_PI.replace(/const home = .*/, 'const home = process.env.TMPDIR;').replace("fs.writeFileSync(path.join(home, 'seen.json')", `
  const snapshot = path.dirname(process.cwd()) + '.git/HEAD';
  for (const file of [...${JSON.stringify(protectedFiles)}, snapshot]) {
    for (const mode of ['r', 'a']) {
      try { fs.closeSync(fs.openSync(file, mode)); } catch (error) {
        if (['EPERM', 'EACCES', 'ENOENT', 'EROFS'].includes(error.code)) continue;
        throw error;
      }
      throw new Error('Unexpected ' + mode + ' access to ' + file);
    }
  }
  fs.writeFileSync(path.join(home, 'seen.json')`), { mode: 0o755 });
    const { results } = await run({ sandbox: true });
    assert.deepEqual([results[0].exitReason, results[0].pass], ['completed', true]);
    assert.match(JSON.parse(readFileSync(join(root, 'out', 'plan.json'), 'utf8')).sandbox, /sandbox-exec|bubblewrap/);
  });

  // node --test --test-name-pattern='killed agent' test/run-suite.test.mjs
  it('repeats the run of a killed agent, and leaves nothing it started behind', { skip: process.platform !== 'linux' }, async () => {
    writeTasks(buildTask());
    const marker = `left-${process.pid}-behind`;
    writeFileSync(join(root, 'pi.cjs'), FAKE_PI.replace(/const home = .*/, 'const home = process.env.TMPDIR;')
      .replace("say({ content: [] });", `say({ content: [] });
  spawn('sh', ['-c', 'sleep 600; : ${marker}'], { detached: true, stdio: 'ignore', env: {} }).unref();
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 200);`), { mode: 0o755 });
    const { results } = await run({ sandbox: true });
    assert.deepEqual([results[0].exitReason, results[0].infraError], ['killed', true]);
    assert.equal(execFileSync('ps', ['axww', '-o', 'command='], { encoding: 'utf8' }).includes(`: ${marker}`), false);
  });

  // node --test --test-name-pattern='planned comparison' test/run-suite.test.mjs
  it('makes the planned comparison by task, and settles nothing while a planned run is missing', async () => {
    writeTasks(buildTask(), REVIEW_TASK);
    const options = { arms: ['p0-stock', 'p3-frontier'], frontierModel: 'acme/f', repeats: 2 };
    await run(options);
    const { comparisons, missing } = analyzeResults(join(root, 'out'));
    assert.deepEqual(missing, []);
    assert.deepEqual(comparisons.map(({ role, arm, analysis }) => [role, arm, analysis.primary.tasks_count, analysis.primary.runs_per_arm]),
      [['build', 'p3-frontier', 1, 2], ['review', 'p3-frontier', 1, 2]]);
    await assert.rejects(run({ ...options, margin: 0.2 }), /analysis \(was/);

    // A build without a completed review, which also failed half of its checks, stays in the comparison.
    const file = join(root, 'out', 'add-calc', 'p3-frontier-1', 'result.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...saved, pass: false, modulatorReviews: ['failed'], grade: { ...saved.grade, passed: 1, total: 2 } }));
    const [build] = analyzeResults(join(root, 'out')).comparisons;
    assert.deepEqual([build.reviews, build.check_share, build.analysis.primary.runs_per_arm],
      [{ builds: 1, with_verdict: 0 }, { arm: 0.75, baseline: 1 }, 2]);

    rmSync(join(root, 'out', 'add-calc', 'p0-stock-2'), { recursive: true });
    const after = analyzeResults(join(root, 'out'));
    assert.deepEqual(after.missing, ['add-calc · p0-stock · run 2']);
    assert.deepEqual(after.comparisons.map(({ analysis }) => analysis.verdict), ['not_enough_runs', 'not_enough_runs']);
  });

  // node --test --test-name-pattern='without its keys' test/run-suite.test.mjs
  it('records the settings of the model without its keys', async () => {
    writeFileSync(join(root, 'pi-config', 'models.json'), JSON.stringify({ providers: { acme: {
      baseUrl: 'https://secret-user:secret-password@acme.example/v1?token=secret-query#secret-fragment', apiKey: 'secret-a', headers: { auth: 'secret-b' },
      models: [{ id: 'm', compat: { routing: ['one-host'] }, headers: { auth: 'secret-c' } }, { id: 'other' }],
    } } }));
    writeTasks(buildTask());
    await run();
    const plan = readFileSync(join(root, 'out', 'plan.json'), 'utf8');
    assert.deepEqual(JSON.parse(plan).model_settings, { 'acme/m': { baseUrl: 'https://acme.example/v1', model: { id: 'm', compat: { routing: ['one-host'] } } } });
    assert.equal(plan.includes('secret'), false);
  });
});

describe('review tasks', () => {
  const grade = (review, task = REVIEW_TASK) => gradeReview(task, review);

  it('passes only with the right verdict and every known defect', () => {
    assert.equal(grade({ verdict: 'needs-fix', findings: [FINDING] }).ok, true);
    assert.deepEqual(grade({ verdict: 'pass', findings: [FINDING] }).bad, ['verdict']);
    assert.deepEqual(grade({ verdict: 'needs-fix', findings: [{ ...FINDING, line: 3 }] }).bad, ['defect:sign']);
    assert.deepEqual(grade({ verdict: 'needs-fix', findings: [{ ...FINDING, line: undefined }] }).bad, ['defect:sign']);
    assert.equal(grade(null).reason, 'no-review');
  });

  it('counts findings that match no known defect without failing the review', () => {
    const result = grade({ verdict: 'needs-fix', findings: [FINDING, { ...FINDING, file: 'other.cjs' }] });
    assert.deepEqual([result.ok, result.unmatched_findings], [true, 1]);
  });

  it('expects a clean change to pass', () => {
    const clean = { ...REVIEW_TASK, expected_verdict: 'pass', defects: [] };
    assert.equal(grade({ verdict: 'pass', findings: [] }, clean).ok, true);
    assert.equal(grade({ verdict: 'needs-fix', findings: [FINDING] }, clean).ok, false);
  });

  it('does not fall back to the reply after Modulator refused the submitted review', () => {
    const reply = { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{"verdict":"pass","findings":[]}' }] } };
    const refusal = { type: 'message_end', message: { role: 'toolResult', toolName: 'modulator_complete_review', details: { ok: false } } };
    assert.equal(readReview([reply]).verdict, 'pass');
    assert.equal(readReview([refusal, reply]), null);
  });

  // node --test --test-name-pattern='prepared file collision' test/run-suite.test.mjs
  it('preflight detects a prepared file collision before a review starts', () => {
    const suiteDir = join(root, 'suite');
    writeFileSync(join(suiteDir, 'repo', '.git', 'info', 'exclude'), 'generated.txt\n');
    writeFileSync(join(suiteDir, 'repo', 'generated.txt'), 'prepared\n');
    writeFileSync(join(suiteDir, 'change.patch'),
      'diff --git a/generated.txt b/generated.txt\nnew file mode 100644\n--- /dev/null\n+++ b/generated.txt\n@@ -0,0 +1 @@\n+new\n');
    writeTasks({ ...REVIEW_TASK, prepared: true, expected_verdict: 'pass', defects: [] });
    assert.throws(() => runPreflight({ suiteDir, writeReceipts: false }), /does not apply.*generated.txt/);
  });

  it('preflight rejects a defect that is not in the changed file', () => {
    const preflight = () => runPreflight({ suiteDir: join(root, 'suite'), writeReceipts: false });
    writeTasks(REVIEW_TASK);
    assert.equal(preflight().receipts.tasks[0].defects, 1);
    writeTasks({ ...REVIEW_TASK, defects: [{ id: 'gone', locations: [{ file: 'calc.cjs', lines: [2, 9] }] }] });
    assert.throws(preflight, /defect "gone" points at calc.cjs:2-9, but the changed file has 2 lines/);
  });
});

it('an interval from few tasks claims neither certainty nor an impossible difference', () => {
  const analysis = (low, high, tied) => ({
    decision_interval: { low, high },
    primary: { pass_difference: { tasks_gained: 0, tasks_lost: 0, tasks_tied: tied } },
  });
  // The Wilson 95% upper limit for 0 of 7 is 35.4%.
  assert.match(renderInterval(analysis(0, 0, 7)), /all 7 tasks gave the same difference.* between -35\.4 points and \+35\.4 points/);
  assert.equal(renderInterval(analysis(-1.101, 1.768, 3)), '[-100.0 points, +100.0 points]');
});

// node --test --test-name-pattern='detects the stacks' test/run-suite.test.mjs
it('Modulator detects the stacks of a task unless the run names them or turns them off', () => {
  const stacks = (modulatorStacks) => {
    const { args } = buildPiInvocation({ arm: 'p2-default-pack', role: 'build', model: 'acme/m', prompt: 'x', modulatorDir: '/m', stateDir: '/s', modulatorStacks });
    return args.includes('--modulator-stack') ? args[args.indexOf('--modulator-stack') + 1] : null;
  };
  assert.deepEqual([undefined, 'auto', 'none', 'go,rust'].map(stacks), [null, null, 'none', 'go,rust']);
});

// Simulate Podman's CLI without containers, external services or API calls.
function imageFixture(t) {
  const suiteDir = join(root, 'suite');
  const task = { ...buildTask(), image: 'example:latest', reference_patch: 'change.patch' };
  writeTasks(task);
  writeFileSync(join(root, 'pi-config', 'models.json'), JSON.stringify({ providers: { acme: { baseUrl: 'https://acme.invalid' } } }));
  mkdirSync(join(root, 'bin'));
  const pi = join(root, 'bin', 'pi.cjs');
  writeFileSync(pi, FAKE_PI, { mode: 0o755 });
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${join(root, 'bin')}:${path}`;
  writeFileSync(join(root, 'bin', 'podman'), `#!/bin/sh
root='${root}'
case "$1" in
  --version) echo test ;;
  image) echo inspected >> "$root/calls"; echo pinned ;;
  logs) echo ready ;;
  exec) echo '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","usage":{"cost":{"total":0.5}}}}' ;;
  cp) mkdir "$3"; echo changed > "$3/calc.cjs" ;;
  run)
    case "$*" in
      *--detach*) echo agent >> "$root/calls" ;;
      *--name=eval-grade-*)
        for arg in "$@"; do
          case "$arg" in --volume=*:/out) out=\${arg#--volume=}; out=\${out%:/out} ;; esac
        done
        echo grade >> "$root/calls"
        [ ! -f "$root/hang" ] || exec sleep 15
        [ ! -f "$root/invalid" ] || { echo unavailable >&2; exit 125; }
        case "$*" in
          *' pinned sh '*) ;;
          *) echo 'wrong image' >&2; exit 125 ;;
        esac
        case "$*" in
          *:/candidate.patch:ro*) echo '{"passed":1,"total":1,"checks":[{"id":"sum","ok":true}]}' > "$out/report.json" ;;
          *) echo '{"passed":0,"total":1,"checks":[{"id":"sum","ok":false}]}' > "$out/report.json"; exit 1 ;;
        esac ;;
      *) cd "$root/suite/repo" || exit 1
         while [ "$#" -gt 0 ] && [ "$1" != sh ]; do shift; done
         exec "$@" ;;
    esac ;;
esac
`, { mode: 0o755 });
  return { suiteDir, pi, calls: () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') };
}

it('pins the image once for preflight and checks it again for standalone grading', (t) => {
  const { suiteDir, calls } = imageFixture(t);
  const { receipts } = runPreflight({ suiteDir, repeats: 1, writeReceipts: false });
  assert.equal(receipts.tasks[0].image_id, 'pinned');
  assert.equal(gradePatch({ suiteDir, taskName: 'add-calc', patchPath: join(suiteDir, 'change.patch') }).outcome, 'passed');
  assert.deepEqual(calls(), ['inspected', 'grade', 'grade', 'inspected', 'grade']);
});

it('retries an invalid image grade only on resume and keeps the original candidate', async (t) => {
  const { pi, calls } = imageFixture(t);
  writeFileSync(join(root, 'invalid'), '');
  const first = await run({ pi, keep: true });
  const kept = lines.find((line) => line.startsWith('Kept ')).match(/^Kept (.+?)[.] It contains/)[1];
  assert.match(basename(kept), /^project-\w{6}$/);
  assert.match(basename(dirname(kept)), /^work-\w{6}$/);
  t.after(() => rmSync(dirname(kept), { recursive: true, force: true }));
  assert.deepEqual(readdirSync(join(root, 'out', '.running')), []);
  assert.equal(first.results[0].outcome, 'invalid');
  assert.deepEqual(calls(), ['inspected', 'agent', 'grade']);
  rmSync(join(root, 'invalid'));
  assert.equal((await run({ pi, maxCostUsd: 0.5 })).results[0].outcome, 'passed');
  assert.deepEqual(calls(), ['inspected', 'agent', 'grade', 'inspected', 'grade']);
});

it('cancels a blocked image grader and leaves the candidate ungraded', async (t) => {
  const { pi, calls } = imageFixture(t);
  writeFileSync(join(root, 'hang'), '');
  let cancelledAt;
  const timer = setInterval(() => {
    if (existsSync(join(root, 'calls')) && calls().includes('grade')) {
      clearInterval(timer);
      cancelledAt = Date.now();
      process.emit('SIGTERM');
    }
  }, 50);
  t.after(() => clearInterval(timer));
  const batch = await run({ pi });
  assert.match(batch.stopped, /Cancelled/);
  assert.ok(Date.now() - cancelledAt < 10000, 'the grader should stop before sleep exits');
  assert.equal(batch.results[0].pass, null);
  assert.equal(batch.results[0].grade, undefined);
});
