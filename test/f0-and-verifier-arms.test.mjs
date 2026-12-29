import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { analyzeResults, renderAnalysisMarkdown } from '../src/eval/analyze.mjs';
import { classifyFinishVerification } from '../src/eval/summary.mjs';
import { branchFinishFromRun, truncatePiSessionToLeaf } from '../src/runner/branch-finish.mjs';
import { ARMS, buildPiInvocation, usesModulator } from '../src/runner/pi-arms.mjs';
import { computeF0Transition, runSuite } from '../src/runner/run-suite.mjs';

describe('quiet/verifier study arms, F0 differential grading, and session branching', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-eval-f0-test-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('configures quiet and verifier study arms cleanly in buildPiInvocation', () => {
    for (const arm of ['p1-quiet-compat', 'p2-quiet-recheck', 'p2-quiet-verifier', 'p2-quiet-concurrent']) {
      assert.equal(ARMS.includes(arm), true);
      assert.equal(usesModulator(arm), true);
    }

    const quiet = buildPiInvocation({
      arm: 'p1-quiet-compat',
      role: 'build',
      model: 'acme/m',
      prompt: 'implement x',
      modulatorDir: '/mod',
      stateDir: '/st',
    });
    assert.equal(quiet.args.includes('--modulator-no-review'), true);
    assert.equal(quiet.args.includes('--no-session'), true);
    assert.equal(quiet.env.PI_MODULATOR_AB_PRESET, 'quiet');
    assert.equal(quiet.env.PI_MODULATOR_AB_VERIFIER, undefined);

    const verifier = buildPiInvocation({
      arm: 'p2-quiet-verifier',
      role: 'build',
      model: 'acme/m',
      secondModel: 'other/v:low',
      prompt: 'implement x',
      modulatorDir: '/mod',
      stateDir: '/st',
      sessionDir: '/sessions',
    });
    assert.equal(verifier.args.includes('--no-session'), false);
    assert.deepEqual(verifier.args.slice(verifier.args.indexOf('--session-dir'), verifier.args.indexOf('--session-dir') + 2), ['--session-dir', '/sessions']);
    assert.equal(verifier.env.PI_MODULATOR_AB_PRESET, 'quiet');
    assert.equal(verifier.env.PI_MODULATOR_AB_VERIFIER, 'finish');
    assert.equal(verifier.env.PI_MODULATOR_AB_VERIFIER_MODEL, 'other/v:low');

    const concurrent = buildPiInvocation({
      arm: 'p2-quiet-concurrent',
      role: 'build',
      model: 'acme/m',
      prompt: 'implement x',
      modulatorDir: '/mod',
      stateDir: '/st',
    });
    assert.equal(concurrent.env.PI_MODULATOR_AB_VERIFIER, 'intake');

    const recheck = buildPiInvocation({
      arm: 'p2-quiet-recheck',
      role: 'build',
      model: 'acme/m',
      prompt: 'implement x',
      modulatorDir: '/mod',
      stateDir: '/st',
    });
    assert.equal(recheck.env.PI_MODULATOR_AB_VERIFIER, 'generic-recheck');
  });

  it('separates explicit passes from review-limit exhaustion, verifier abstentions, and fault bypasses', () => {
    assert.equal(classifyFinishVerification({ exitReason: 'completed', modulatorReviews: ['needs-fix', 'pass'] }), 'explicit_pass');
    assert.equal(classifyFinishVerification({ exitReason: 'completed', modulatorReviews: ['needs-fix', 'needs-fix', 'needs-fix'] }), 'accepted_after_hold');
    assert.equal(classifyFinishVerification({ exitReason: 'completed', modulatorReviews: ['needs-fix', 'failed'] }), 'fault_or_skipped_bypass');
    assert.equal(classifyFinishVerification({ exitReason: 'completed', modulatorVerifierOutcome: 'abstained_no_hold' }), 'abstained_no_hold');
    assert.equal(classifyFinishVerification({ exitReason: 'completed', modulatorVerifierOutcome: 'repaired_general' }), 'accepted_after_hold');
    assert.equal(classifyFinishVerification({ exitReason: 'completed', modulatorVerifierOutcome: 'verifier_fault_bypass' }), 'fault_or_skipped_bypass');
    assert.equal(classifyFinishVerification({ exitReason: 'timeout', timedOut: true }), 'cutoff_or_incomplete');
  });

  it('truncates a Pi v3 JSONL session tree to the root-to-leaf path without dangling toolCalls', () => {
    const entries = [
      { type: 'session', version: 3, id: 's1', timestamp: '2026-12-28T00:00:00Z', cwd: '/work' },
      { type: 'message', id: 'e1', parentId: null, timestamp: 't1', message: { role: 'user', content: 'build calc' } },
      {
        type: 'message', id: 'e2', parentId: 'e1', timestamp: 't2',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.js' } }], stopReason: 'toolUse' },
      },
      { type: 'message', id: 'e3', parentId: 'e2', timestamp: 't3', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'ok' }] } },
      {
        type: 'message', id: 'e4', parentId: 'e3', timestamp: 't4',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'cf0', name: 'modulator_complete_build', arguments: { summary: 'done' } }], stopReason: 'toolUse' },
      },
      { type: 'message', id: 'e5', parentId: 'e4', timestamp: 't5', message: { role: 'toolResult', toolCallId: 'cf0', toolName: 'modulator_complete_build', isError: true, content: [{ type: 'text', text: 'refused' }] } },
      { type: 'message', id: 'e6', parentId: 'e5', timestamp: 't6', message: { role: 'assistant', content: [{ type: 'text', text: 'repaired' }], stopReason: 'stop' } },
    ];
    const jsonl = entries.map((e) => JSON.stringify(e)).join('\n');
    // Truncating at e4 (the intercepted finish toolCall) strips e5/e6 AND pops the unanswered toolCall e4 so resuming is valid!
    const truncated = truncatePiSessionToLeaf(jsonl, 'e4').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(truncated.map((e) => (e.type === 'session' ? 'session' : e.id)), ['session', 'e1', 'e2', 'e3']);
  });

  // node --test --test-name-pattern='incomplete turn' test/f0-and-verifier-arms.test.mjs
  it('drops an incomplete turn with one of two results and refuses an unknown F0 leaf', () => {
    const entries = [
      { type: 'session', version: 3, id: 'session' },
      { type: 'message', id: 'start', parentId: null, message: { role: 'user', content: 'build' } },
      { type: 'message', id: 'calls', parentId: 'start', message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'a' }, { type: 'toolCall', id: 'b' },
      ] } },
      { type: 'message', id: 'partial', parentId: 'calls', message: { role: 'toolResult', toolCallId: 'a' } },
      { type: 'message', id: 'later', parentId: 'partial', message: { role: 'toolResult', toolCallId: 'b' } },
    ];
    const lines = entries.map((entry) => JSON.stringify(entry));
    const text = lines.join('\n');
    assert.equal(truncatePiSessionToLeaf(text, 'partial'), lines.slice(0, 2).join('\n') + '\n');
    assert.equal(truncatePiSessionToLeaf(text, 'later'), text + '\n');
    assert.throws(() => truncatePiSessionToLeaf(text, 'missing'), /F0 leaf/);
  });

  // node --test --test-name-pattern='live image' test/f0-and-verifier-arms.test.mjs
  it('rejects live image replay before grading or starting a host agent', async () => {
    writeFileSync(join(root, 'tasks.json'), JSON.stringify({ tasks: [{ name: 'calc', image: 'prepared' }] }));
    writeFileSync(join(root, 'f0.patch'), '');
    await assert.rejects(branchFinishFromRun({
      suiteDir: root, fromRunDir: root, outDir: join(root, 'out'), taskName: 'calc',
    }), /do not support task images/);
  });

  // node --test --test-name-pattern='grades state' test/f0-and-verifier-arms.test.mjs
  it('grades state/f0.patch alongside candidate.patch (checksRescued & checksSpoiled) and branches from F0', async () => {
    const suiteDir = join(root, 'suite');
    const repo = join(suiteDir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'calc.cjs'), 'exports.add = () => 0;\nexports.mul = () => 0;\n');
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');

    writeFileSync(join(suiteDir, 'spec.md'), 'Implement add and mul.');
    writeFileSync(join(suiteDir, 'grader.cjs'), `
const c = require(process.cwd() + '/calc.cjs');
const okAdd = c.add(2, 3) === 5;
const okMul = c.mul(2, 3) === 6;
const checks = [{ id: 'add', ok: okAdd }, { id: 'mul', ok: okMul }];
const passed = checks.filter(x => x.ok).length;
require('fs').writeFileSync(process.env.AB_CHECK_REPORT, JSON.stringify({ passed, total: 2, checks }));
process.exitCode = passed === 2 ? 0 : 1;
`);
    writeFileSync(join(suiteDir, 'tasks.json'), JSON.stringify({
      suite_id: 'f0-suite',
      suite_version: '1',
      tasks: [{ name: 'calc-two', repo: 'repo', prompt: 'Implement add and mul', spec: 'spec.md', grader_file: 'grader.cjs', expected_check_ids: ['add', 'mul'] }],
    }));

    mkdirSync(join(root, 'pi-config'));
    writeFileSync(join(root, 'pi-config', 'auth.json'), JSON.stringify({ acme: { type: 'api_key', key: 'k' } }));

    // Fake Pi that:
    // - in p0-stock: fixes `add` only (1/2)
    // - in p2-quiet-verifier: at F0 had `add` fixed (1/2), saves state/f0.patch + session file, and after verifier repairs `mul` too (2/2)!
    // - in branch-finish: if `PI_MODULATOR_AB_VERIFIER === 'generic-recheck'`, leaves F0 as-is (1/2); if `'finish'`, fixes `mul` (2/2)!
    const fakePi = join(root, 'fake-pi.cjs');
    writeFileSync(fakePi, `#!${process.execPath}
const fs = require('fs'), path = require('path'), { execSync } = require('child_process');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.12.0'); process.exit(0); }
const say = (msg) => console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 20, output: 5, cost: { total: 0.01 } }, ...msg } }));

const sessDirIdx = args.indexOf('--session-dir');
if (sessDirIdx !== -1) {
  fs.mkdirSync(args[sessDirIdx + 1], { recursive: true });
  fs.writeFileSync(path.join(args[sessDirIdx + 1], 's1.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-12-28T00:00:00Z', cwd: process.cwd() }),
    JSON.stringify({ type: 'message', id: 'e1', parentId: null, timestamp: 't1', message: { role: 'user', content: 'task' } }),
  ].join('\\n') + '\\n');
}

const verifier = process.env.PI_MODULATOR_AB_VERIFIER;
const sessFileIdx = args.indexOf('--session');

if (sessFileIdx !== -1) {
  // Branched finish run starting from F0 checkout (where add works and mul returns 0):
  const prefix = fs.readFileSync(args[sessFileIdx + 1], 'utf8').trim().split('\\n').map(JSON.parse);
  if (prefix[0].cwd !== process.cwd() || !fs.existsSync(prefix[0].cwd)) process.exit(1);
  if (prefix.at(-1).id !== 'e1') process.exit(1);
  const rows = [{ type: 'activated', preset: 'quiet' }];
  if (verifier === 'finish') rows.push({ type: 'extra_check', check: 'spec verifier', usage: { spend_usd: 0.007 } });
  fs.writeFileSync(path.join(process.env.MODULATOR_STATE_DIR, 'ab-build.jsonl'), rows.map(r => JSON.stringify(r)).join('\\n') + '\\n');
  if (verifier === 'finish') {
    fs.writeFileSync('calc.cjs', 'exports.add = (a, b) => a + b;\\nexports.mul = (a, b) => a * b;\\n');
  }
  say({ content: [{ type: 'text', text: 'done' }] });
  process.exit(0);
}

// Initial build at F0: add works, mul is broken
fs.writeFileSync('calc.cjs', 'exports.add = (a, b) => a + b;\\nexports.mul = () => 0;\\n');
if (process.env.PI_MODULATOR_AB_STAGE) {
  const f0Diff = execSync('git diff HEAD').toString();
  fs.writeFileSync(path.join(process.env.MODULATOR_STATE_DIR, 'f0.patch'), f0Diff);
  fs.writeFileSync(path.join(process.env.MODULATOR_STATE_DIR, 'f0-snapshot.json'), JSON.stringify({
    ok: true, turn: 3, leaf_id: 'e1', patch: 'f0.patch', bytes: f0Diff.length,
  }, null, 2) + '\\n');
  const rows = [
    { type: 'activated', preset: process.env.PI_MODULATOR_AB_PRESET || null },
  ];
  if (verifier === 'finish') {
    fs.writeFileSync('calc.cjs', 'exports.add = (a, b) => a + b;\\nexports.mul = (a, b) => a * b;\\n');
    rows.push({ type: 'extra_check', check: 'spec verifier', found: 1, skipped: null, classification: 'verified_hold', post_repair: 'repaired_general', usage: { spend_usd: 0.005 } });
    rows.push({ type: 'finish', accepted: true, verifier_outcome: 'repaired_general' });
  }
  fs.writeFileSync(path.join(process.env.MODULATOR_STATE_DIR, 'ab-build.jsonl'), rows.map(r => JSON.stringify(r)).join('\\n') + '\\n');
}
say({ content: [{ type: 'text', text: 'done' }] });
`, { mode: 0o755 });

    const outDir = join(root, 'results');
    const options = {
      suite: suiteDir,
      out: outDir,
      model: 'acme/m',
      arms: ['p0-stock', 'p2-quiet-verifier'],
      modulator: repo,
      sandbox: false,
      preserveSession: true,
      pi: fakePi,
      piAgentDir: join(root, 'pi-config'),
      onLog: () => {},
    };
    const { results } = await runSuite(options);
    await assert.rejects(runSuite({ ...options, preserveSession: undefined }), /preserve_session/);

    const stock = results.find((r) => r.arm === 'p0-stock');
    const ver = results.find((r) => r.arm === 'p2-quiet-verifier');
    assert.equal(stock.pass, false);
    assert.equal(ver.pass, true);
    assert.equal(ver.costUsd, 0.015);
    assert.deepEqual(ver.f0Transition, {
      f0Ok: false,
      finalOk: true,
      passedBefore: 1,
      passedAfter: 2,
      total: 2,
      checksRescued: ['mul'],
      checksSpoiled: [],
    });

    const analysis = analyzeResults(outDir);
    assert.equal(analysis.comparisons[0].f0_transitions.arm.runs_rescued, 1);
    assert.equal(analysis.comparisons[0].f0_transitions.arm.checks_rescued, 1);
    assert.equal(analysis.comparisons[0].finish_outcomes.arm.accepted_after_hold, 1);
    assert.match(renderAnalysisMarkdown(analysis), /Pre-finish F0 -> final transitions/);

    // Also test computeF0Transition spoilage direction (`Pass -> Fail`):
    const spoiled = computeF0Transition(
      { ok: true, outcome: 'passed', passed: 2, total: 2, report: { checks: [{ id: 'add', ok: true }, { id: 'mul', ok: true }] } },
      { ok: false, outcome: 'failed', passed: 1, total: 2, report: { checks: [{ id: 'add', ok: false }, { id: 'mul', ok: true }] } },
    );
    assert.deepEqual(spoiled.checksSpoiled, ['add']);

    // Test counterfactual branching from the saved p2-quiet-verifier run's F0 snapshot + session!
    const branchOut = join(root, 'branched');
    const fromRunDir = join(outDir, 'calc-two', 'p2-quiet-verifier-1');
    writeFileSync(join(fromRunDir, 'sessions', 'a.jsonl'), JSON.stringify({ type: 'session', id: 'other' }));
    const branchOptions = {
      suiteDir,
      fromRunDir,
      outDir: branchOut,
      arms: ['f0-no-intervention', 'f0-generic-recheck', 'f0-verified-observation'],
      modulator: repo,
      sandbox: false,
      pi: fakePi,
      piAgentDir: join(root, 'pi-config'),
      onLog: () => {},
    };
    const branched = await branchFinishFromRun(branchOptions);
    assert.deepEqual(branched.results.map((r) => r.costUsd), [0, 0.01, 0.017]);
    assert.deepEqual(
      branched.results.map((r) => [r.arm, r.pass, r.f0Transition.checksRescued]),
      [
        ['f0-no-intervention', false, []],
        ['f0-generic-recheck', false, []],
        ['f0-verified-observation', true, ['mul']],
      ],
    );
    assert.equal(existsSync(join(branchOut, 'f0-verified-observation', 'result.json')), true);

    // A passing patch cannot make a run without Modulator a successful treatment.
    writeFileSync(fakePi, `#!${process.execPath}
require('fs').writeFileSync('calc.cjs', 'exports.add = (a,b) => a+b; exports.mul = (a,b) => a*b;');
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }));
`);
    const inactive = await branchFinishFromRun({
      ...branchOptions, arms: ['f0-verified-observation'], outDir: join(root, 'inactive'),
    });
    const [attempt] = inactive.results;
    assert.deepEqual([attempt.exitReason, attempt.pass, attempt.f0Transition], ['modulator_not_active', null, null]);
  });
});
