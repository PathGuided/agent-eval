// The comparison `agent-eval run` was planned to make, from its results folder.
// The baseline, margin and thresholds come from plan.json, which was written before the first run.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { analyzePairedRuns, renderPairedOutcomeLines } from './paired-analyzer.mjs';
import { mean, pairedUpperBound95 } from './stats.mjs';
import { checkShare, classifyFinishVerification, isReviewed } from './summary.mjs';

/** `margin` is the smallest gain in pass rate that counts, as a share. */
export const ANALYSIS_DEFAULTS = Object.freeze({ margin: 0.05, min_tasks: 10, resamples: 10_000, seed: 20260401 });

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * Compare each arm with the planned baseline, for coding and for review tasks separately. Tasks are the
 * unit: repeats of a task are averaged first, because they are not independent evidence.
 *
 * @param {string} resultsDir Output folder of `agent-eval run`
 */
export function analyzeResults(resultsDir) {
  const dir = resolve(resultsDir);
  const planFile = join(dir, 'plan.json');
  if (!existsSync(planFile)) throw new Error(`${dir} has no plan.json. Only results of "agent-eval run" can be analyzed.`);
  const plan = readJson(planFile);
  if (!plan.analysis) throw new Error(`${planFile} does not say how to compare the arms. It was made by an older version.`);
  const { baseline, margin, min_tasks: minTasks, resamples, seed } = plan.analysis;

  const runs = [];
  const missing = [];
  const repeated = Object.fromEntries(plan.arms.map((arm) => [arm, 0]));
  const networkCommands = [];
  const roles = new Map(plan.task_inputs.map((task) => [task.name, task.role]));
  for (const task of plan.tasks) {
    const attempts = join(dir, task, '.attempts');
    for (const name of existsSync(attempts) ? readdirSync(attempts) : []) {
      const arm = plan.arms.find((candidate) => name.startsWith(`${candidate}-`));
      if (arm) repeated[arm] += 1;
    }
    for (const arm of plan.arms) {
      for (let repeat = 1; repeat <= plan.repeats; repeat += 1) {
        const file = join(dir, task, `${arm}-${repeat}`, 'result.json');
        const result = existsSync(file) ? readJson(file) : null;
        if (typeof result?.pass !== 'boolean') {
          missing.push(`${task} · ${arm} · run ${repeat}`);
          continue;
        }
        if (result.networkCommands?.length) networkCommands.push(`${task} · ${arm} · run ${repeat}: ${result.networkCommands.length}`);
        runs.push({
          task_id: task, role: roles.get(task), arm, repeat, pass: result.pass, spend_usd: result.costUsd, wall_ms: result.wallMs,
          check_share: checkShare(result), reviewed: isReviewed(result),
          finish_bucket: classifyFinishVerification(result),
          f0_transition: result.f0Transition ?? null,
        });
      }
    }
  }

  const comparisons = [];
  for (const role of [...new Set(roles.values())]) {
    const roleRuns = runs.filter((run) => run.role === role);
    const byRepeat = Map.groupBy(roleRuns, (run) => `${run.task_id}::${run.repeat}`);
    for (const arm of plan.arms.filter((name) => name !== baseline)) {
      const analysis = analyzePairedRuns({
        runs: roleRuns, armA: arm, armB: baseline,
        config: { resamples, seed, minTasks, practicalBenefitMargin: margin, repeats: plan.repeats, scheduleComplete: missing.length === 0 },
      });
      // Keep unmatched runs in the integrity checks above, but compare only the pairs used for pass rates.
      const paired = [];
      const pairedBaseline = [];
      for (const group of byRepeat.values()) {
        const run = group.find((r) => r.arm === arm);
        const reference = group.find((r) => r.arm === baseline);
        if (!run || !reference) continue;
        paired.push(run);
        pairedBaseline.push(reference);
      }
      comparisons.push({
        role, arm, primary: arm === plan.arms.find((name) => name !== baseline), analysis,
        reviews: countReviews(paired), baseline_reviews: countReviews(pairedBaseline),
        finish_outcomes: { arm: countFinishBuckets(paired), baseline: countFinishBuckets(pairedBaseline) },
        f0_transitions: { arm: summarizeF0Transitions(paired), baseline: summarizeF0Transitions(pairedBaseline) },
        check_share: { arm: checkShareByTask(paired), baseline: checkShareByTask(pairedBaseline) },
      });
    }
  }
  return { plan, missing, repeated_after_outside_failure: repeated, runs_with_network_commands: networkCommands, comparisons };
}

function countReviews(runs) {
  const reviewable = runs.filter((run) => run.reviewed !== null);
  return { builds: reviewable.length, with_verdict: reviewable.filter((run) => run.reviewed).length };
}

function countFinishBuckets(runs) {
  const tracked = runs.filter((run) => run.finish_bucket !== null);
  if (!tracked.length) return null;
  const counts = {
    builds: tracked.length,
    explicit_pass: 0,
    abstained_no_hold: 0,
    accepted_after_hold: 0,
    fault_or_skipped_bypass: 0,
    cutoff_or_incomplete: 0,
  };
  for (const run of tracked) {
    if (Object.hasOwn(counts, run.finish_bucket)) counts[run.finish_bucket] += 1;
  }
  return counts;
}

function summarizeF0Transitions(runs) {
  const withF0 = runs.filter((run) => run.f0_transition !== null && typeof run.f0_transition === 'object');
  if (!withF0.length) return null;
  let runsRescued = 0;
  let runsSpoiled = 0;
  let checksRescued = 0;
  let checksSpoiled = 0;
  for (const { f0_transition: t } of withF0) {
    const r = Array.isArray(t.checksRescued) ? t.checksRescued.length : 0;
    const s = Array.isArray(t.checksSpoiled) ? t.checksSpoiled.length : 0;
    checksRescued += r;
    checksSpoiled += s;
    if (!t.f0Ok && t.finalOk) runsRescued += 1;
    if (t.f0Ok && !t.finalOk) runsSpoiled += 1;
  }
  return {
    runs_with_f0: withF0.length,
    runs_rescued: runsRescued,
    runs_spoiled: runsSpoiled,
    checks_rescued: checksRescued,
    checks_spoiled: checksSpoiled,
  };
}

/** The mean share of checks passed, by task first. Null when a run does not count its checks. */
function checkShareByTask(runs) {
  if (!runs.length || runs.some((run) => run.check_share === null)) return null;
  return mean([...Map.groupBy(runs, (run) => run.task_id).values()].map((repeats) => mean(repeats.map((run) => run.check_share))));
}

const VERDICTS = {
  benefit: 'better', harm: 'worse', retire_no_practical_benefit: 'no gain worth having', not_enough_runs: 'not settled',
};
const percent = (share) => `${(share * 100).toFixed(1)}%`;
const pp = (share) => `${share >= 0 ? '+' : ''}${(share * 100).toFixed(1)} points`;

/** The interval behind the result, limited to differences that can exist. */
export function renderInterval({ decision_interval: { low, high }, primary: { pass_difference: diff } }) {
  if (low < high) return `[${pp(Math.max(low, -1))}, ${pp(Math.min(high, 1))}]`;
  // Equal differences have no spread to estimate from, which would read as certainty.
  const same = Array(diff.tasks_gained + diff.tasks_lost + diff.tasks_tied).fill(low);
  const least = -pairedUpperBound95(same.map((d) => -d));
  return `none, because all ${same.length} tasks gave the same difference. The true difference could still be between ${pp(least)} and ${pp(pairedUpperBound95(same))}`;
}

export function renderAnalysisMarkdown({ plan, missing, repeated_after_outside_failure: repeated, runs_with_network_commands: network, comparisons }) {
  const { evaluator, analysis: rules } = plan;
  const lines = [
    `# ${plan.suite_id ?? 'Suite'}: comparison with ${rules.baseline}`, '',
    `Planned before the first run: ${plan.tasks.length} tasks × ${plan.arms.join(', ')} × ${plan.repeats}, and a gain of at least ${pp(rules.margin)} to count as better.`, '',
  ];
  for (const { role, arm, primary, analysis, reviews, baseline_reviews: baselineReviews, finish_outcomes: finish, f0_transitions: f0, check_share: share } of comparisons) {
    lines.push(`## ${role === 'review' ? 'Code review' : 'Coding'}: ${arm}${primary ? '' : ' (secondary)'}`, '');
    lines.push(`**Result: ${VERDICTS[analysis.verdict]}.** ${analysis.verdict_reasons.join('. ')}.`, '');
    if (analysis.primary) {
      lines.push(...renderPairedOutcomeLines(analysis), `**Interval used for the result:** ${renderInterval(analysis)}`, '');
    }
    for (const [name, counts] of [[arm, reviews], [rules.baseline, baselineReviews]]) {
      if (!counts?.builds) continue;
      lines.push(`**Reviews completed:** ${counts.with_verdict} of ${counts.builds} builds for ${name} (${percent(counts.with_verdict / counts.builds)}). ` +
        'The pass rate counts all paired builds, with or without a review.', '');
    }
    const sides = [['arm', arm], ['baseline', rules.baseline]];
    if (finish?.arm || finish?.baseline) {
      lines.push('### Finish verification', '',
        '| Arm | Builds | Explicit pass | Abstained | Accepted after hold | Fault or skipped | Cutoff or incomplete |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const [side, name] of sides) {
        const counts = finish[side];
        if (counts) lines.push(`| ${name} | ${counts.builds} | ${counts.explicit_pass} | ${counts.abstained_no_hold} | ${counts.accepted_after_hold} | ${counts.fault_or_skipped_bypass} | ${counts.cutoff_or_incomplete} |`);
      }
      lines.push('');
    }
    if (f0?.arm || f0?.baseline) {
      lines.push('### Pre-finish F0 -> final transitions', '',
        '| Arm | Snapshots | Runs rescued | Runs spoiled | Checks rescued | Checks spoiled |',
        '| --- | ---: | ---: | ---: | ---: | ---: |');
      for (const [side, name] of sides) {
        const counts = f0[side];
        if (counts) lines.push(`| ${name} | ${counts.runs_with_f0} | ${counts.runs_rescued} | ${counts.runs_spoiled} | ${counts.checks_rescued} | ${counts.checks_spoiled} |`);
      }
      lines.push('');
    }
    if (share.arm !== null && share.baseline !== null) {
      lines.push(`**Checks passed:** ${percent(share.arm)}, and ${percent(share.baseline)} with ${rules.baseline} (${pp(share.arm - share.baseline)}). ` +
        'This is the mean over tasks. It shows partial progress and does not decide the result.', '');
    }
    if (analysis.integrity.issues.length) lines.push(...analysis.integrity.issues.slice(0, 20).map((issue) => `- ${issue}`), '');
  }
  if (comparisons.length > 1) {
    lines.push('Each comparison has its own chance of a false result. Treat secondary ones as leads to test, not as findings.', '');
  }
  lines.push('## Checks', '');
  lines.push(missing.length ? `- ${missing.length} planned runs have no grade: ${missing.slice(0, 10).join('; ')}${missing.length > 10 ? '; …' : ''}` : '- Every planned run is graded.');
  lines.push(`- Runs repeated after a failure outside the agent: ${Object.entries(repeated).map(([arm, count]) => `${arm} ${count}`).join(', ')}.`);
  lines.push(network.length
    ? `- Commands that may have used the network, to check by hand in \`result.json\`: ${network.join('; ')}.`
    : '- No agent ran a command that is known to use the network.');
  lines.push(`- Isolation: ${plan.sandbox === true ? 'macOS sandbox' : plan.sandbox || 'none by this tool'}. Evaluator ${evaluator.version}, source \`${evaluator.source_sha256.slice(0, 12)}\`. Pi ${plan.pi_version}.`);
  lines.push(`- Models: ${[plan.model, plan.frontier_model, plan.second_model].filter(Boolean).join(', ')}. Modulator: ${plan.modulator_commit?.slice(0, 12) ?? 'not used'}. Suite manifest: \`${plan.tasks_sha256.slice(0, 12)}\`.`);
  return `${lines.join('\n')}\n`;
}
