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
});
