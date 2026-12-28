import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectRunSummaries,
  fisherExactTwoSided,
  renderSummaryMarkdown,
  renderSummaryText,
  summarizeResults,
} from '../src/eval/index.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_CLI = join(REPO_ROOT, 'bin', 'agent-eval.mjs');

function writeJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

describe('multi-arm summarize module and CLI', () => {
  it('reports completed reviews and checks passed, and counts builds without a review as they were graded', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-summarize-reviews-'));
    try {
      const write = (task, reviews, grade) => writeJson(join(root, task, 'p2-default-pack-1', 'result.json'), {
        task, arm: 'p2-default-pack', repeat: 1, outcome: grade.outcome, modulatorReviews: reviews, grade,
      });
      write('a', ['pass'], { outcome: 'passed', ok: true, passed: 4, total: 4 });
      write('b', ['failed'], { outcome: 'failed', ok: false, passed: 2, total: 4 });
      write('c', [], { outcome: 'failed', ok: false, passed: 0, total: 0 });
      writeJson(join(root, 'outage', 'p2-default-pack-1', 'result.json'), {
        task: 'outage', arm: 'p2-default-pack', pass: null, infraError: true, modulatorReviews: [],
      });
      const pick = () => {
        const [arm] = summarizeResults(collectRunSummaries(root)).arms;
        return [arm.passed, arm.failed, arm.reviewed, arm.reviewable, arm.check_share];
      };
      assert.deepEqual(pick(), [1, 2, 1, 3, 0.5]);
      write('d', ['pass'], { outcome: 'passed', ok: true });
      assert.deepEqual(pick(), [2, 2, 2, 4, null]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('aggregates meta.json directories with paired W/L/T, Fisher p-value, wall time, and spend', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-summarize-meta-'));
    try {
      // 10 paired runs: baseline passes 2/10, treatment passes 9/10
      // Paired: 7 wins, 0 losses, 2 ties_pass, 1 tie_fail
      for (let i = 1; i <= 10; i += 1) {
        const sid = `m__task-${i}__r1`;
        const baseOk = i <= 2;
        const treatOk = i <= 9;
        writeJson(join(root, 'stage2_main_review', sid, 'meta.json'), {
          arm: 'main_review',
          sid,
          task: `task-${i}`,
          after: { ok: baseOk, n: [baseOk ? 8 : 5, 8], bad: baseOk ? [] : ['req-6'] },
          min: 4.0,
          timeout: false,
          cost: 0.05,
        });
        writeJson(join(root, 'stage2_witness_cross', sid, 'meta.json'), {
          arm: 'witness_cross',
          sid,
          task: `task-${i}`,
          after: { ok: treatOk, n: [treatOk ? 8 : 6, 8], bad: treatOk ? [] : ['req-6'] },
          min: 5.5,
          timeout: false,
          cost: 0.08,
        });
      }

      const runs = collectRunSummaries(root);
      assert.equal(runs.length, 20);

      const summary = summarizeResults(runs, { baseline: 'main_review' });
      assert.equal(summary.baseline, 'main_review');
      assert.equal(summary.arms.length, 2);

      const baseArm = summary.arms.find((a) => a.arm === 'main_review');
      const treatArm = summary.arms.find((a) => a.arm === 'witness_cross');
      assert.equal(baseArm.passed, 2);
      assert.equal(baseArm.runs, 10);
      assert.equal(baseArm.mean_wall_ms, 240_000);
      assert.equal(baseArm.total_spend_usd, 0.5);
      assert.equal(baseArm.cpp_usd, 0.25);

      assert.equal(treatArm.passed, 9);
      assert.equal(treatArm.runs, 10);
      assert.equal(treatArm.mean_wall_ms, 330_000);
      assert.equal(treatArm.total_spend_usd, 0.8);

      assert.equal(summary.comparisons.length, 1);
      const cmp = summary.comparisons[0];
      assert.equal(cmp.treatment, 'witness_cross');
      assert.equal(cmp.paired_count, 10);
      assert.equal(cmp.wins, 7);
      assert.equal(cmp.losses, 0);
      assert.equal(cmp.ties_pass, 2);
      assert.equal(cmp.ties_fail, 1);
      assert.ok(Math.abs(cmp.fisher_p_two_sided - fisherExactTwoSided(9, 1, 2, 8)) < 1e-5);
      assert.ok(cmp.fisher_p_two_sided < 0.01);
      assert.ok(cmp.mcnemar_p_two_sided < 0.02);

      const txt = renderSummaryText(summary, { label: root });
      assert.match(txt, /PAIRED COMPARISONS VS main_review/);
      assert.match(txt, /7 \/ 0 \/ 3/);

      const md = renderSummaryMarkdown(summary, { label: root });
      assert.match(md, /## Paired Comparisons vs `main_review`/);

      // CLI smoke check across all 3 formats
      const cliJson = spawnSync(
        process.execPath,
        [BIN_CLI, 'summarize', root, '--baseline', 'main_review', '--format', 'json'],
        { encoding: 'utf8' },
      );
      assert.equal(cliJson.status, 0, cliJson.stderr);
      const parsed = JSON.parse(cliJson.stdout);
      assert.equal(parsed.comparisons[0].wins, 7);

      const cliMd = spawnSync(
        process.execPath,
        [BIN_CLI, 'summarize', root, '--baseline', 'main_review', '--format', 'markdown'],
        { encoding: 'utf8' },
      );
      assert.equal(cliMd.status, 0, cliMd.stderr);
      assert.match(cliMd.stdout, /witness_cross/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('aggregates ab-style result.json trees with inferred arm and repeat pairing', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-eval-summarize-result-'));
    try {
      for (const task of ['task-a', 'task-b', 'task-c']) {
        writeJson(join(root, task, 'p0-stock-1', 'result.json'), {
          task,
          passed: task === 'task-a',
          wallMs: 60_000,
          totalCostUsd: 0.12,
        });
        writeJson(join(root, task, 'p2-guided-1', 'result.json'), {
          task,
          passed: task !== 'task-c',
          wallMs: 75_000,
          totalCostUsd: 0.15,
        });
      }

      const runs = collectRunSummaries(root);
      const summary = summarizeResults(runs);
      assert.equal(summary.baseline, 'p0-stock');
      assert.equal(summary.comparisons.length, 1);
      assert.equal(summary.comparisons[0].treatment, 'p2-guided');
      assert.equal(summary.comparisons[0].wins, 1);
      assert.equal(summary.comparisons[0].losses, 0);
      assert.equal(summary.comparisons[0].ties, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe('incomplete data', () => {
    function summarizeTree(files, options = { baseline: 'stock' }) {
      const root = mkdtempSync(join(tmpdir(), 'agent-eval-summarize-gaps-'));
      try {
        for (const [path, content] of Object.entries(files)) writeJson(join(root, path, 'meta.json'), content);
        return summarizeResults(collectRunSummaries(root), options);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    function twoArms(count, stock, treat) {
      const files = {};
      for (let i = 1; i <= count; i += 1) {
        files[`stock/t${i}`] = { arm: 'stock', task: `t${i}`, cost: 1, ...stock(i) };
        files[`treat/t${i}`] = { arm: 'treat', task: `t${i}`, cost: 1, ...treat(i) };
      }
      return files;
    }

    it('counts an ungraded run as neither a pass nor a failure and withholds p-values', () => {
      const gaps = [{}, { ok: false, outcome: 'invalid' }, { pass: false, unrecovered_infra_error: true }];
      for (const gap of gaps) {
        const summary = summarizeTree(twoArms(10, () => ({ pass: true }), (i) => (i <= 5 ? { pass: true } : gap)));
        const treat = summary.arms[1];
        assert.deepEqual([treat.passed, treat.failed, treat.invalid, treat.pass_rate], [5, 0, 5, 1]);
        assert.equal(treat.cpp_usd, null);
        const [cmp] = summary.comparisons;
        assert.deepEqual([cmp.paired_count, cmp.losses], [5, 0]);
        assert.deepEqual([cmp.fisher_p_two_sided, cmp.paired_fisher_p_two_sided, cmp.mcnemar_p_two_sided], [null, null, null]);
        assert.equal(summary.warnings.length, 1);
      }
    });

    it('counts a nonzero grader exit as a failure even when the checks passed', () => {
      const summary = summarizeTree({
        'stock/t1': { task: 't1', outcome: 'failed', ok: false, grade: { ok: false } },
        'treat/t1': { task: 't1', outcome: 'failed', ok: false, reason: 'nonzero-exit', grade: { ok: true } },
      });
      const treat = summary.arms[1];
      assert.deepEqual([treat.passed, treat.failed, treat.invalid], [0, 1, 0]);
      assert.equal(summary.comparisons[0].ties_fail, 1);
    });

    it('withholds cost per pass when some runs have no cost', () => {
      const summary = summarizeTree(
        twoArms(10, () => ({ pass: true }), (i) => (i <= 2 ? { pass: true } : { pass: true, cost: undefined })),
      );
      const treat = summary.arms[1];
      assert.deepEqual([treat.total_spend_usd, treat.spend_runs, treat.mean_spend_usd, treat.cpp_usd], [2, 2, null, null]);
      assert.equal(summary.comparisons[0].mean_spend_delta_usd, null);
      assert.equal(summary.comparisons[0].fisher_p_two_sided, 1);
      assert.equal(summary.warnings.length, 1);
    });

    it('does not pair runs that share a task and repeat number', () => {
      const files = {};
      for (const arm of ['stock', 'treat']) {
        for (const k of ['a', 'b']) files[`${arm}/t1${k}`] = { arm, task: 't1', pass: k === 'a' };
      }
      const summary = summarizeTree(files);
      assert.equal(summary.comparisons[0].paired_count, 0);
      assert.equal(summary.comparisons[0].mcnemar_p_two_sided, null);
      assert.equal(summary.warnings.length, 2);
    });

    // node --test --test-name-pattern='over repeats' test/summarize.test.mjs
    it('gives no p-value over repeats of a task', () => {
      const files = {};
      for (const arm of ['stock', 'treat']) {
        for (const repeat of [1, 2]) files[`t1/${arm}-${repeat}`] = { arm, task: 't1', repeat, pass: arm === 'treat' };
      }
      const [cmp] = summarizeTree(files).comparisons;
      assert.deepEqual([cmp.wins, cmp.fisher_p_two_sided, cmp.mcnemar_p_two_sided], [2, null, null]);
    });

    it('reads the arm and task from folders in either order', () => {
      const names = (files) => {
        const root = mkdtempSync(join(tmpdir(), 'agent-eval-summarize-names-'));
        try {
          for (const [path, content] of Object.entries(files)) writeJson(join(root, path, 'meta.json'), content);
          return collectRunSummaries(root).map((r) => `${r.arm}|${r.pair_key}`);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      };
      assert.deepEqual(names({ 'stock/issue-7': { arm: 'stock' } }), ['stock|issue-7::r1']);
      assert.deepEqual(names({ 'stock/issue-7': { task: 'issue-7' } }), ['stock|issue-7::r1']);
      assert.deepEqual(names({ 'stage2_stock/issue-7': {} }), ['stage2_stock|issue-7::r1']);
      assert.deepEqual(names({ 'issue-7/stock-2': { task: 'issue-7' } }), ['stock|issue-7::r2']);
      assert.deepEqual(names({ 'issue-7/arm_a-2': { task: 'issue-7' } }), ['arm_a|issue-7::r2']);
      assert.deepEqual(names({ 'issue-7/stock-2': { arm: 'stock' } }), ['stock|issue-7::r2']);
      assert.throws(() => names({ 'stock/issue-7': { pass: true } }), /cannot tell the arm from the task/);
    });
  });
});
