import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANALYSIS_DEFAULTS, analyzeResults } from '../src/eval/analyze.mjs';
import {
  analyzePairedRuns,
  createSeededRng,
  PAIRED_VERDICTS,
  renderAnalysisMarkdown,
  renderPairedAnalysisMarkdown,
  renderPairedOutcomeLines,
} from '../src/eval/index.mjs';

function makePairedDataset(count, { passA, passB, spendA = 0.5, spendB = 0.5, ruleA, ruleB } = {}) {
  const pairs = [];
  for (let i = 0; i < count; i += 1) {
    pairs.push({
      task_id: `task-${String(i + 1).padStart(2, '0')}`,
      repeat: 1,
      armA: {
        pass: typeof passA === 'function' ? passA(i) : passA,
        spend_usd: typeof spendA === 'function' ? spendA(i) : spendA,
        wall_ms: 120_000,
        ...(ruleA ? { active_rule_ids: ruleA } : {}),
      },
      armB: {
        pass: typeof passB === 'function' ? passB(i) : passB,
        spend_usd: typeof spendB === 'function' ? spendB(i) : spendB,
        wall_ms: 110_000,
        ...(ruleB ? { active_rule_ids: ruleB } : {}),
      },
    });
  }
  return pairs;
}

describe('paired full-run analyzer', () => {
  // node --test --test-name-pattern="paired repeats" test/paired-analyzer.test.mjs
  it('counts baseline reviews and checks only on paired repeats for each comparison', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'eval-pairs-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const baseline = 'p2-default-pack';
    const arms = ['p0-stock', baseline, 'p3-frontier'];
    writeFileSync(join(root, 'plan.json'), JSON.stringify({
      tasks: ['calc'], task_inputs: [{ name: 'calc', role: 'build' }], arms, repeats: 2,
      analysis: { ...ANALYSIS_DEFAULTS, baseline, resamples: 500 },
    }));
    function record(arm, repeat, passed, modulatorReviews) {
      const dir = join(root, 'calc', `${arm}-${repeat}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'result.json'), JSON.stringify({
        pass: passed === 2, costUsd: 1, grade: { passed, total: 2 }, modulatorReviews,
      }));
    }
    record(baseline, 1, 2, ['needs-fix']);
    record(baseline, 2, 0, []);
    record('p0-stock', 1, 2);
    record('p3-frontier', 2, 1);
    const [stock, frontier] = analyzeResults(root).comparisons;
    assert.deepEqual(stock.baseline_reviews, { builds: 1, with_verdict: 1 });
    assert.deepEqual(stock.check_share, { arm: 1, baseline: 1 });
    assert.deepEqual(frontier.baseline_reviews, { builds: 1, with_verdict: 0 });
    assert.deepEqual(frontier.check_share, { arm: 0.5, baseline: 0 });
  });

  it('classifies clear gain with bounded CPP as benefit and renders Markdown', () => {
    const pairs = makePairedDataset(20, {
      passA: (i) => i < 18, // 18/20 = 90%
      passB: (i) => i < 10, // 10/20 = 50%
      spendA: 0.55,
      spendB: 0.50,
    });
    const res = analyzePairedRuns({
      pairs,
      armA: 'treatment',
      armB: 'baseline',
      config: { resamples: 1000, seed: 1234, minTasks: 10, maxCppRatio: 1.0 },
    });

    assert.equal(res.verdict, PAIRED_VERDICTS.BENEFIT);
    assert.equal(res.primary.tasks_count, 20);
    assert.equal(res.primary.pass_difference.tasks_gained, 8);
    assert.equal(res.primary.pass_difference.tasks_lost, 0);
    assert.ok(res.primary.pass_difference.ci95.low > 0);
    assert.ok(res.primary.cost_comparison.cpp_ratio < 1.0);

    const md = renderPairedAnalysisMarkdown(res);
    assert.match(md, /Paired Full-Run Analysis \(treatment vs baseline\)/);
    assert.match(md, /`benefit`/);
    assert.ok(renderPairedOutcomeLines(res).length >= 5);
  });

  // node --test --test-name-pattern="reported pass intervals" test/paired-analyzer.test.mjs
  it('keeps reported pass intervals possible without changing the decision bounds', () => {
    function report(count, gains) {
      const pairs = makePairedDataset(count, { passA: (i) => i < gains, passB: false });
      const analysis = analyzePairedRuns({ pairs, config: { resamples: 500 } });
      const markdown = renderAnalysisMarkdown({
        plan: {
          tasks: pairs, arms: ['disabled', 'enabled'], repeats: 1, analysis: { baseline: 'disabled', margin: 0.05 },
          evaluator: { source_sha256: '' }, tasks_sha256: '',
        },
        comparisons: [{ role: 'build', arm: 'enabled', primary: true, analysis, reviews: { builds: 0 }, check_share: { arm: null, baseline: null } }],
        missing: [], repeated_after_outside_failure: {}, runs_with_network_commands: [],
      });
      return { analysis, markdown };
    }

    const tied = report(10, 0);
    assert.doesNotMatch(tied.markdown, /\[\+0\.0 pp, \+0\.0 pp\]/);
    assert.match(tied.markdown, /-27\.8 points and \+27\.8 points/);

    const gain = report(10, 9);
    assert.equal(gain.analysis.verdict, PAIRED_VERDICTS.BENEFIT);
    assert.ok(gain.analysis.decision_interval.high > 1);
    assert.doesNotMatch(gain.markdown, /\+112\.6/);
    assert.match(gain.markdown, /\+67\.4 pp, \+100\.0 pp/);
  });

  it('classifies clear regression as harm', () => {
    const pairs = makePairedDataset(12, {
      passA: (i) => i < 2,
      passB: (i) => i < 10,
      spendA: 0.5,
      spendB: 0.5,
    });
    const res = analyzePairedRuns({
      pairs,
      config: { resamples: 1000, seed: 1234, minTasks: 10 },
    });
    assert.equal(res.verdict, PAIRED_VERDICTS.HARM);
    assert.equal(res.verdict_order, 4);
  });

  it('retires a rule only when enough tasks tied to rule out a practical gain', () => {
    const tied = (count) =>
      analyzePairedRuns({
        pairs: makePairedDataset(count, { passA: (i) => i % 2 === 0, passB: (i) => i % 2 === 0 }),
        config: { resamples: 500, practicalBenefitMargin: 0.05 },
      });
    for (const count of [10, 20, 72]) {
      const res = tied(count);
      assert.equal(res.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS, `${count} tasks`);
      assert.match(res.verdict_reasons.join(' '), /too few to rule out that gain/);
    }
    const res = tied(73);
    assert.equal(res.verdict, PAIRED_VERDICTS.RETIRE_NO_PRACTICAL_BENEFIT);
    assert.equal(res.verdict_order, 6);
  });

  it('rarely retires a rule whose true gain equals the practical margin', () => {
    const rng = createSeededRng(11);
    for (const count of [10, 40, 73]) {
      let retired = 0;
      for (let trial = 0; trial < 300; trial += 1) {
        const gained = Array.from({ length: count }, () => rng() < 0.05);
        const res = analyzePairedRuns({
          pairs: makePairedDataset(count, { passA: (i) => gained[i] || i % 2 === 0, passB: (i) => !gained[i] && i % 2 === 0 }),
          config: { resamples: 200, practicalBenefitMargin: 0.05 },
        });
        if (res.verdict === PAIRED_VERDICTS.RETIRE_NO_PRACTICAL_BENEFIT) retired += 1;
      }
      assert.ok(retired / 300 <= 0.05, `${count} tasks: retired ${retired} of 300`);
    }
  });

  it('returns not_enough_runs when below minTasks or infra errors exceed threshold', () => {
    const tooFew = makePairedDataset(4, { passA: true, passB: false });
    const resSmall = analyzePairedRuns({ pairs: tooFew, config: { resamples: 500, minTasks: 10 } });
    assert.equal(resSmall.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(resSmall.verdict_order, 1);

    const degraded = makePairedDataset(10, { passA: true, passB: true });
    degraded[0].armA.infra_error = true; // 10% > 5% maxInfraErrorRate
    const resInfra = analyzePairedRuns({ pairs: degraded, config: { resamples: 500, minTasks: 10 } });
    assert.equal(resInfra.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(resInfra.integrity.infra_errors.enabled.degraded, undefined);
    assert.equal(resInfra.integrity.infra_errors.degraded, true);
  });

  it('tracks budget substitution across freed turn-cap slots', () => {
    const pairs = makePairedDataset(10, {
      passA: true,
      passB: true,
      ruleA: ['cand-rule', 'other-rule'],
      ruleB: ['other-rule'],
    });
    pairs[0].armA.records = [
      {
        record_id: 'r1',
        session_id: 'sA',
        phase: 'build',
        opportunity: { rule_id: 'cand-rule', turn: 2 },
        decision: { status: 'selected' },
        delivery: { status: 'delivered', injected_bytes: 120 },
      },
      {
        record_id: 'r2',
        session_id: 'sA',
        phase: 'build',
        opportunity: { rule_id: 'other-rule', turn: 2 },
        decision: {
          status: 'suppressed',
          suppression_reason: 'turn_budget_exhausted',
          budget_slot_consumer_rule_id: 'cand-rule',
        },
        delivery: { status: 'not_attempted', injected_bytes: 0 },
      },
    ];
    pairs[0].armB.records = [
      {
        record_id: 'r3',
        session_id: 'sB',
        phase: 'build',
        opportunity: { rule_id: 'other-rule', turn: 2 },
        decision: { status: 'selected' },
        delivery: { status: 'delivered', injected_bytes: 90 },
      },
    ];

    const res = analyzePairedRuns({
      pairs,
      candidateRuleId: 'cand-rule',
      config: { resamples: 500, minTasks: 10, maxCppRatio: 1.5 },
    });

    assert.equal(res.budget_substitution.total_direct_displacements, 1);
    assert.equal(res.budget_substitution.total_same_turn_substitutions, 1);
    assert.equal(res.budget_substitution.by_rule['other-rule'].extra_deliveries_when_disabled, 1);
  });
});
