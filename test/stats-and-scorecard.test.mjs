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
  pairedUpperBound95,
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

  it('matches exact integer arithmetic for Fisher and McNemar', () => {
    const choose = [[1n]];
    for (let n = 1; n <= 80; n += 1) {
      choose[n] = Array.from({ length: n + 1 }, (_, k) => (choose[n - 1][k - 1] ?? 0n) + (choose[n - 1][k] ?? 0n));
    }
    const divide = (a, b) => Number((a * 10n ** 18n) / b) / 1e18;
    for (const [r1, r2] of [[12, 12], [40, 40], [7, 23], [30, 50]]) {
      for (let a = 0; a <= r1; a += 1) {
        for (let c = 0; c <= r2; c += 1) {
          const weight = (k) => choose[r1][k] * choose[r2][a + c - k];
          let sum = 0n;
          for (let k = Math.max(0, a + c - r2); k <= Math.min(r1, a + c); k += 1) {
            if (weight(k) <= weight(a)) sum += weight(k);
          }
          const expected = divide(sum, choose[r1 + r2][a + c]);
          const actual = fisherExactTwoSided(a, r1 - a, c, r2 - c);
          assert.ok(Math.abs(actual - expected) < 1e-9, `${[a, r1 - a, c, r2 - c]}: ${actual} != ${expected}`);
        }
      }
    }
    for (let n = 1; n <= 80; n += 1) {
      for (let b = 0; b <= n; b += 1) {
        let tail = 0n;
        for (let k = 0; k <= Math.min(b, n - b); k += 1) tail += choose[n][k];
        const expected = Math.min(1, divide(2n * tail, 2n ** BigInt(n)));
        assert.ok(Math.abs(mcnemarExactTwoSided(b, n - b) - expected) < 1e-9, `${b} vs ${n - b}`);
      }
    }
  });

  // node --test --test-name-pattern 'paired gain and loss' test/stats-and-scorecard.test.mjs
  it('accounts for the negative correlation of paired gain and loss shares', () => {
    // Without ties, the difference is twice the gain probability minus one.
    // The Wilson upper limit for 43 of 100 is 0.5278461045.
    const split = [...Array(43).fill(1), ...Array(57).fill(-1)];
    assert.equal(pairedUpperBound95(split), 0.055692);

    // With 25 gains, 25 losses and 50 ties, phi is -1/3 and both Wilson intervals
    // are [0.17545211, 0.34304464].
    const mixed = [...Array(25).fill(1), ...Array(25).fill(-1), ...Array(50).fill(0)];
    assert.equal(pairedUpperBound95(mixed), 0.137255);
  });

  it('bounds the gain that tied tasks cannot rule out', () => {
    const ties = (n) => pairedUpperBound95(new Array(n).fill(0));
    // Wilson upper limit for 0 of n is z^2 / (n + z^2), with z^2 = 3.841459.
    assert.ok(Math.abs(ties(10) - 3.841459 / 13.841459) < 1e-6);
    assert.ok(ties(72) > 0.05);
    assert.ok(ties(73) < 0.05);
    assert.equal(pairedUpperBound95([]), null);
    assert.ok(pairedUpperBound95([1, -1, 0, 0]) > pairedUpperBound95([0, -1, 0, 0]));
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
