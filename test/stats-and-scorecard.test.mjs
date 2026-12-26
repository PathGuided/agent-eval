import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCacheHitShare,
  computeScorecard,
  createSeededRng,
  fisherExactTwoSided,
  mcnemarExactTwoSided,
  mean,
  median,
  pairedTInterval95,
  renderScorecardMarkdown,
  renderScorecardText,
  sampleStdDev,
  sortedQuantile,
  tCritical95,
} from '../src/eval/index.mjs';

describe('stats utilities', () => {
  it('createSeededRng produces deterministic sequences', () => {
    const a = createSeededRng(42);
    const b = createSeededRng(42);
    const seqA = Array.from({ length: 10 }, () => a());
    const seqB = Array.from({ length: 10 }, () => b());
    assert.deepEqual(seqA, seqB);
    assert.ok(seqA.every((v) => v >= 0 && v < 1));
  });

  it('computes mean, median, sd, quantiles, t-critical, paired t-interval, and cache share', () => {
    assert.equal(mean([1, 2, 3, 4]), 2.5);
    assert.equal(mean([]), null);
    assert.equal(median([10, 2, 4]), 4);
    assert.equal(median([10, 2, 4, 8]), 6);
    assert.ok(Math.abs(sampleStdDev([2, 4, 4, 4, 5, 5, 7, 9]) - 2.13809) < 1e-4);
    assert.equal(sortedQuantile([1, 2, 3, 4, 5], 0.5), 3);
    assert.equal(tCritical95(10), 2.228139);
    assert.ok(Math.abs(tCritical95(60) - 2.0003) < 0.002);

    const ci = pairedTInterval95([0.1, 0.2, 0.3, 0.2, 0.2]);
    assert.equal(ci.available, true);
    assert.equal(ci.df, 4);
    assert.ok(ci.low > 0 && ci.high > ci.low);

    assert.equal(
      computeCacheHitShare({ input_tokens: 200, cache_read_tokens: 700, cache_write_tokens: 100 }),
      0.7,
    );
    assert.equal(computeCacheHitShare({ input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }), null);
  });

  it('computes exact two-sided Fisher exact p-values', () => {
    // 8/10 vs 1/10: exact two-sided p = 920 / 167960 = 0.00547749464...
    const p = fisherExactTwoSided(8, 2, 1, 9);
    assert.ok(Math.abs(p - 920 / 167960) < 1e-10, `expected ${920 / 167960}, got ${p}`);

    // Identical proportions -> p = 1.0
    assert.equal(fisherExactTwoSided(5, 5, 5, 5), 1);

    // Symmetric 1,3 / 3,1: P(1)=P(3)=16/70, P(0)=P(4)=1/70 -> 34/70
    const pSym = fisherExactTwoSided(1, 3, 3, 1);
    assert.ok(Math.abs(pSym - 34 / 70) < 1e-10, `expected ${34 / 70}, got ${pSym}`);

    // Degenerate zero-margin cases -> p = 1.0
    assert.equal(fisherExactTwoSided(0, 0, 0, 0), 1);
    assert.equal(fisherExactTwoSided(4, 0, 4, 0), 1);

    assert.throws(() => fisherExactTwoSided(-1, 2, 3, 4), RangeError);
    assert.throws(() => fisherExactTwoSided(1.5, 2, 3, 4), RangeError);
  });

  it('computes exact two-sided McNemar p-values', () => {
    assert.equal(mcnemarExactTwoSided(0, 0), 1);
    assert.ok(Math.abs(mcnemarExactTwoSided(6, 0) - 2 / 64) < 1e-12);
    assert.equal(mcnemarExactTwoSided(5, 5), 1);
    assert.throws(() => mcnemarExactTwoSided(-1, 2), RangeError);
  });
});

describe('scorecard computation and rendering', () => {
  const sampleRecords = [
    // Initial snapshot superseded by later record_id snapshot
    {
      record_id: 'rec-1',
      session_id: 'sess-1',
      mode: 'active',
      opportunity: {
        rule_id: 'run-tests-before-finish',
        pack_id: 'core-pack',
        pack_layer: 'universal',
        pack_version: '1.0.0',
        seq: 1,
        event_type: 'finish',
        action_type: 'refuse',
        obligation_armed: true,
      },
      decision: { status: 'selected', suppression_reason: null },
      delivery: { status: 'delivered', injected_bytes: 240, proposed_bytes: 240, prompt_position: 'refusal' },
      response: { status: 'unknown', cleared_finish_gate: false },
      cost: {
        direct: { injected_bytes: 240, spend_usd: 0.002, elapsed_ms: 15 },
        total: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 3000, cache_write_tokens: 0, spend_usd: 0.04, elapsed_ms: 5000 },
      },
      trace: { incomplete: false, redacted: false, replayable: true },
    },
    // Updated snapshot for rec-1 after agent complied
    {
      record_id: 'rec-1',
      session_id: 'sess-1',
      mode: 'active',
      opportunity: {
        rule_id: 'run-tests-before-finish',
        pack_id: 'core-pack',
        pack_layer: 'universal',
        pack_version: '1.0.0',
        seq: 3,
        event_type: 'finish',
        action_type: 'refuse',
        obligation_armed: true,
      },
      decision: { status: 'selected', suppression_reason: null },
      delivery: { status: 'delivered', injected_bytes: 240, proposed_bytes: 240, prompt_position: 'refusal' },
      response: { status: 'within_window', turns_after_delivery: 1, cleared_finish_gate: true },
      cost: {
        direct: { injected_bytes: 240, spend_usd: 0.002, elapsed_ms: 15 },
        total: { input_tokens: 1000, output_tokens: 250, cache_read_tokens: 4000, cache_write_tokens: 0, spend_usd: 0.05, elapsed_ms: 7200 },
      },
      trace: { incomplete: false, redacted: false, replayable: true },
    },
    // Suppressed record
    {
      record_id: 'rec-2',
      session_id: 'sess-1',
      mode: 'active',
      opportunity: {
        rule_id: 'remind-narrow-diff',
        pack_id: 'core-pack',
        pack_layer: 'universal',
        pack_version: '1.0.0',
        seq: 4,
        event_type: 'tool_result',
        action_type: 'tell',
      },
      decision: { status: 'suppressed', suppression_reason: 'cooldown' },
      delivery: { status: 'not_attempted', injected_bytes: 0, proposed_bytes: 180 },
      response: { status: 'none' },
      cost: {
        direct: { injected_bytes: 0, spend_usd: 0, elapsed_ms: 1 },
      },
      trace: { incomplete: false, redacted: false, replayable: true },
    },
  ];

  it('deduplicates snapshots, computes funnel/cost metrics, and renders Markdown & text', () => {
    const card = computeScorecard(sampleRecords);
    assert.equal(card.overall.sessions_count, 1);
    assert.equal(card.overall.opportunities, 2);
    assert.equal(card.overall.selected, 1);
    assert.equal(card.overall.suppressed, 1);
    assert.equal(card.overall.suppressions_by_reason.cooldown, 1);
    assert.equal(card.overall.delivery.delivered, 1);
    assert.equal(card.overall.responses.within_window, 1);
    assert.equal(card.overall.finish_gates_cleared, 1);
    assert.equal(card.overall.injected_bytes.total, 240);
    assert.equal(card.overall.cost.total.spend_usd, 0.05);
    assert.equal(card.overall.cost.total.cache_hit_share, 0.8);

    const md = renderScorecardMarkdown(card);
    assert.match(md, /# Rule Measurement Scorecard/);
    assert.match(md, /run-tests-before-finish/);
    assert.match(md, /cooldown/);

    const txt = renderScorecardText(card);
    assert.match(txt, /RULE MEASUREMENT SCORECARD/);
    assert.match(txt, /SUPPRESSIONS BY REASON/);
  });

  it('accepts a reminder that a randomized study withheld', () => {
    const withheld = { ...sampleRecords[2], decision: { status: 'suppressed', suppression_reason: 'study_withheld' } };
    assert.equal(computeScorecard([withheld]).overall.suppressions_by_reason.study_withheld, 1);
  });

  it('rejects malformed records when validate=true', () => {
    assert.throws(
      () =>
        computeScorecard([
          {
            session_id: 's1',
            mode: 'active',
            opportunity: { rule_id: 'r1', pack_id: 'p1', seq: 0 },
            decision: { status: 'suppressed', suppression_reason: null },
            delivery: { status: 'not_attempted', injected_bytes: 0 },
            response: { status: 'none' },
          },
        ]),
      /suppressed decisions require a valid suppression_reason/,
    );
  });
});
