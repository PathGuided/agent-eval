// Multi-arm run aggregation, paired win/loss/tie statistics, two-sided Fisher's exact test,
// exact McNemar test, wall time, and USD spend summarization for `meta.json` and `result.json` trees.
// Pure ESM, zero external dependencies.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  fisherExactTwoSided,
  mcnemarExactTwoSided,
  mean,
  median,
  roundTo,
} from './stats.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'repo', 'state', 'work', 'graded']);
const BASELINE_PATTERN = /^(baseline|stock|p0[-_]?stock|stage1[-_]?stock|vanilla|control|main[-_]?review)$/i;

function extractPass(raw, failOnTimeout) {
  const timedOut = Boolean(raw.timeout || raw.timed_out || raw.timedOut);
  const cancelled = raw.cancelled === true;
  const infraFail = raw.unrecovered_infra_error === true || raw.unrecoveredInfraError === true;
  const incomplete = raw.workflow_complete === false || raw.workflowComplete === false;
  const overBudget = raw.within_budget === false || raw.withinBudget === false;

  if (cancelled || infraFail || incomplete || overBudget) {
    return false;
  }
  if (failOnTimeout && timedOut) {
    return false;
  }

  if (typeof raw.after?.ok === 'boolean') return raw.after.ok;
  if (typeof raw.grade?.ok === 'boolean') return raw.grade.ok;
  if (typeof raw.passed === 'boolean') return raw.passed;
  if (typeof raw.pass === 'boolean') return raw.pass;
  if (raw.pass === 1 || raw.pass === 0) return raw.pass === 1;
  if (typeof raw.ok === 'boolean') return raw.ok;
  return false;
}

function extractWallMs(raw) {
  const msCandidates = [raw.wall_ms, raw.wallMs, raw.elapsed_ms, raw.elapsedMs, raw.duration_ms, raw.durationMs];
  for (const val of msCandidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  }
  const secCandidates = [raw.duration_sec, raw.durationSec, raw.wall_sec, raw.wallSec];
  for (const val of secCandidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val * 1000;
  }
  if (typeof raw.min === 'number' && Number.isFinite(raw.min) && raw.min >= 0) {
    return raw.min * 60_000;
  }
  return null;
}

function extractSpendUsd(raw) {
  const candidates = [
    raw.spend_usd,
    raw.spendUsd,
    raw.cost_usd,
    raw.costUsd,
    raw.total_cost_usd,
    raw.totalCostUsd,
    raw.cost,
  ];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  }
  return null;
}

function normalizeRunRecord(raw, filePath, rootDir, options = {}) {
  const relDir = relative(rootDir, dirname(filePath));
  const parts = relDir ? relDir.split(/[\\/]/).filter(Boolean) : [];
  const leafDir = parts[parts.length - 1] ?? '';

  let arm = typeof raw.arm === 'string' && raw.arm.trim() ? raw.arm.trim() : null;
  let task =
    (typeof raw.task === 'string' && raw.task.trim() && raw.task.trim()) ||
    (typeof raw.task_id === 'string' && raw.task_id.trim() && raw.task_id.trim()) ||
    (typeof raw.taskName === 'string' && raw.taskName.trim() && raw.taskName.trim()) ||
    null;

  if (!arm) {
    if (parts.length >= 2 && /^(stage\d+_|arm_)/i.test(parts[0])) {
      arm = parts[0];
    } else if (parts.length >= 2 && /-\d+$/.test(leafDir)) {
      arm = leafDir.replace(/-\d+$/, '');
    } else if (parts.length >= 2) {
      arm = parts[0];
    } else if (parts.length === 1) {
      arm = parts[0].replace(/-\d+$/, '') || 'default';
    } else {
      arm = 'default';
    }
  }

  if (!task) {
    if (parts.length >= 2 && /-\d+$/.test(leafDir)) {
      task = parts[parts.length - 2];
    } else if (parts.length >= 2) {
      task = leafDir;
    } else {
      task = 'unknown-task';
    }
  }

  let repeat = Number.isSafeInteger(raw.repeat) && raw.repeat >= 1 ? raw.repeat : null;
  if (repeat === null) {
    const repMatch = leafDir.match(/(?:__|[-_.]r?|-)(?<rep>\d+)$/i);
    if (repMatch?.groups?.rep) {
      const parsed = Number.parseInt(repMatch.groups.rep, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) repeat = parsed;
    }
  }

  const pairKey =
    (typeof raw.pair_key === 'string' && raw.pair_key.trim()) ||
    (typeof raw.sid === 'string' && raw.sid.trim()) ||
    `${task}::r${repeat ?? 1}`;

  const failOnTimeout = options.failOnTimeout ?? (raw.after == null);
  const timeout = Boolean(raw.timeout || raw.timed_out || raw.timedOut);

  return {
    arm,
    task,
    repeat: repeat ?? 1,
    pair_key: pairKey,
    pass: extractPass(raw, failOnTimeout),
    timeout,
    wall_ms: extractWallMs(raw),
    spend_usd: extractSpendUsd(raw),
    source_file: relative(rootDir, filePath),
  };
}

/**
 * Recursively collect normalized run records from `meta.json` and `result.json` files
 * under `resultsDir`.
 *
 * @param {string} resultsDir
 * @param {{ failOnTimeout?: boolean }} [options]
 */
export function collectRunSummaries(resultsDir, options = {}) {
  const absRoot = resolve(resultsDir);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`Results directory does not exist or is not a directory: ${absRoot}`);
  }

  const records = [];
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    const hasResult = entries.some((e) => e.isFile() && e.name === 'result.json');
    const hasMeta = entries.some((e) => e.isFile() && e.name === 'meta.json');
    const targetFile = hasResult ? 'result.json' : hasMeta ? 'meta.json' : null;
    if (targetFile) {
      const fullPath = join(dir, targetFile);
      const raw = JSON.parse(readFileSync(fullPath, 'utf8'));
      records.push(normalizeRunRecord(raw, fullPath, absRoot, options));
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name));
    }
  }

  walk(absRoot);
  return records;
}

/**
 * Aggregate normalized run summaries across arms and compute paired comparisons
 * against a baseline arm (wins/losses/ties, two-sided Fisher exact p-value,
 * exact McNemar p-value, wall time, and USD spend).
 *
 * @param {object[]} runs
 * @param {{ baseline?: string | null }} [options]
 */
export function summarizeResults(runs, options = {}) {
  if (!Array.isArray(runs)) {
    throw new TypeError('summarizeResults: expected an array of run records');
  }

  const byArmMap = new Map();
  for (const run of runs) {
    const arm = run.arm || 'default';
    let list = byArmMap.get(arm);
    if (!list) {
      list = [];
      byArmMap.set(arm, list);
    }
    list.push(run);
  }

  const armNames = [...byArmMap.keys()].sort();
  let baselineArm = options.baseline ?? null;
  if (baselineArm !== null) {
    if (!byArmMap.has(baselineArm)) {
      throw new Error(
        `Baseline arm "${baselineArm}" not found. Available arms: ${armNames.join(', ') || '(none)'}`,
      );
    }
  } else if (armNames.length >= 2) {
    baselineArm = armNames.find((name) => BASELINE_PATTERN.test(name)) ?? armNames[0];
  }

  const orderedArms = baselineArm
    ? [baselineArm, ...armNames.filter((a) => a !== baselineArm)]
    : armNames;

  const arms = orderedArms.map((arm) => {
    const list = byArmMap.get(arm);
    const total = list.length;
    const passed = list.filter((r) => r.pass).length;
    const failed = total - passed;
    const timeouts = list.filter((r) => r.timeout).length;
    const walls = list.map((r) => r.wall_ms).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const spends = list.map((r) => r.spend_usd).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const totalSpend = spends.length ? roundTo(spends.reduce((s, v) => s + v, 0), 6) : null;
    const meanSpend = spends.length ? roundTo(mean(spends), 6) : null;
    const totalWall = walls.length ? roundTo(walls.reduce((s, v) => s + v, 0), 2) : null;

    return {
      arm,
      runs: total,
      passed,
      failed,
      pass_rate: total > 0 ? roundTo(passed / total, 6) : null,
      timeouts,
      mean_wall_ms: walls.length ? roundTo(mean(walls), 2) : null,
      median_wall_ms: walls.length ? roundTo(median(walls), 2) : null,
      total_wall_ms: totalWall,
      total_spend_usd: totalSpend,
      mean_spend_usd: meanSpend,
      spend_runs: spends.length,
      cpp_usd: totalSpend !== null && passed > 0 ? roundTo(totalSpend / passed, 6) : null,
    };
  });

  const armByName = new Map(arms.map((a) => [a.arm, a]));
  const comparisons = [];

  if (baselineArm) {
    const baseRuns = byArmMap.get(baselineArm);
    const baseStats = armByName.get(baselineArm);
    const baseByPair = new Map();
    for (const r of baseRuns) {
      if (!baseByPair.has(r.pair_key)) baseByPair.set(r.pair_key, r);
    }

    for (const arm of orderedArms) {
      if (arm === baselineArm) continue;
      const treatRuns = byArmMap.get(arm);
      const treatStats = armByName.get(arm);
      const treatByPair = new Map();
      for (const r of treatRuns) {
        if (!treatByPair.has(r.pair_key)) treatByPair.set(r.pair_key, r);
      }

      let wins = 0;
      let losses = 0;
      let tiesPass = 0;
      let tiesFail = 0;
      for (const [key, tRun] of treatByPair.entries()) {
        const bRun = baseByPair.get(key);
        if (!bRun) continue;
        if (tRun.pass && !bRun.pass) wins += 1;
        else if (!tRun.pass && bRun.pass) losses += 1;
        else if (tRun.pass && bRun.pass) tiesPass += 1;
        else tiesFail += 1;
      }

      const pairedCount = wins + losses + tiesPass + tiesFail;
      const pairedTreatPasses = wins + tiesPass;
      const pairedBasePasses = losses + tiesPass;

      const fisherAll = fisherExactTwoSided(
        treatStats.passed,
        treatStats.failed,
        baseStats.passed,
        baseStats.failed,
      );
      const fisherPaired = pairedCount > 0
        ? fisherExactTwoSided(
            pairedTreatPasses,
            pairedCount - pairedTreatPasses,
            pairedBasePasses,
            pairedCount - pairedBasePasses,
          )
        : null;
      const mcnemarPaired = pairedCount > 0 ? mcnemarExactTwoSided(wins, losses) : null;

      comparisons.push({
        treatment: arm,
        baseline: baselineArm,
        paired_count: pairedCount,
        wins,
        losses,
        ties: tiesPass + tiesFail,
        ties_pass: tiesPass,
        ties_fail: tiesFail,
        net_delta_passes: wins - losses,
        pass_rate_delta:
          treatStats.pass_rate !== null && baseStats.pass_rate !== null
            ? roundTo(treatStats.pass_rate - baseStats.pass_rate, 6)
            : null,
        paired_pass_rate_delta:
          pairedCount > 0
            ? roundTo((pairedTreatPasses - pairedBasePasses) / pairedCount, 6)
            : null,
        fisher_p_two_sided: roundTo(fisherAll, 6),
        paired_fisher_p_two_sided: fisherPaired !== null ? roundTo(fisherPaired, 6) : null,
        mcnemar_p_two_sided: mcnemarPaired !== null ? roundTo(mcnemarPaired, 6) : null,
        mean_spend_delta_usd:
          treatStats.mean_spend_usd !== null && baseStats.mean_spend_usd !== null
            ? roundTo(treatStats.mean_spend_usd - baseStats.mean_spend_usd, 6)
            : null,
        mean_wall_delta_ms:
          treatStats.mean_wall_ms !== null && baseStats.mean_wall_ms !== null
            ? roundTo(treatStats.mean_wall_ms - baseStats.mean_wall_ms, 2)
            : null,
      });
    }
  }

  return {
    total_runs: runs.length,
    arms_count: arms.length,
    baseline: baselineArm,
    arms,
    comparisons,
  };
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtPp(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`;
}

function fmtWall(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'n/a';
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function fmtUsd(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `$${v.toFixed(4)}`;
}

function fmtPval(p) {
  if (p == null || !Number.isFinite(p)) return 'n/a';
  if (p < 0.0001) return '<0.0001';
  return p.toFixed(4);
}

function renderTable(headers, rows, markdown) {
  if (markdown) {
    return [
      `| ${headers.join(' | ')} |`,
      `| ${headers.map(() => '---').join(' | ')} |`,
      ...rows.map((r) => `| ${r.join(' | ')} |`),
    ].join('\n');
  }
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? '').length)),
  );
  const pad = (val, i) => String(val ?? '').padEnd(widths[i], ' ');
  return [
    headers.map(pad).join('  '),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...rows.map((r) => r.map(pad).join('  ')),
  ].join('\n');
}

function buildSummaryReport(summary, { markdown = false, label = null } = {}) {
  const lines = [];
  const heading = label ? `Evaluation Summary (${basename(label)})` : 'Evaluation Summary';
  if (markdown) {
    lines.push(`# ${heading}`, '');
    lines.push(
      `Total runs: **${summary.total_runs}** | Arms: **${summary.arms_count}**${summary.baseline ? ` | Baseline: \`${summary.baseline}\`` : ''}`,
      '',
    );
    lines.push('## Arm Results', '');
  } else {
    lines.push(heading.toUpperCase());
    lines.push(
      `Total runs: ${summary.total_runs} | Arms: ${summary.arms_count}${summary.baseline ? ` | Baseline: ${summary.baseline}` : ''}`,
      '',
    );
  }

  const armHeaders = [
    'Arm',
    'Pass',
    'Rate',
    'Timeouts',
    'Mean Wall',
    'Median Wall',
    'Total Spend',
    'Mean Spend',
    'CPP',
  ];
  const armRows = summary.arms.map((a) => [
    a.arm,
    `${a.passed}/${a.runs}`,
    fmtPct(a.pass_rate),
    String(a.timeouts),
    fmtWall(a.mean_wall_ms),
    fmtWall(a.median_wall_ms),
    fmtUsd(a.total_spend_usd),
    fmtUsd(a.mean_spend_usd),
    fmtUsd(a.cpp_usd),
  ]);
  lines.push(renderTable(armHeaders, armRows, markdown));

  if (summary.comparisons.length > 0) {
    lines.push('');
    lines.push(markdown ? `## Paired Comparisons vs \`${summary.baseline}\`` : `PAIRED COMPARISONS VS ${summary.baseline}`);
    if (markdown) lines.push('');
    const cmpHeaders = [
      'Treatment',
      'Paired',
      'W / L / T',
      'Pass Delta',
      'Fisher p (2-sided)',
      'McNemar p',
      'Wall Delta',
      'Spend Delta',
    ];
    const cmpRows = summary.comparisons.map((c) => [
      c.treatment,
      String(c.paired_count),
      `${c.wins} / ${c.losses} / ${c.ties}`,
      fmtPp(c.pass_rate_delta),
      fmtPval(c.fisher_p_two_sided),
      fmtPval(c.mcnemar_p_two_sided),
      c.mean_wall_delta_ms == null
        ? 'n/a'
        : `${c.mean_wall_delta_ms >= 0 ? '+' : '-'}${fmtWall(Math.abs(c.mean_wall_delta_ms))}`,
      c.mean_spend_delta_usd == null
        ? 'n/a'
        : `${c.mean_spend_delta_usd >= 0 ? '+' : '-'}${fmtUsd(Math.abs(c.mean_spend_delta_usd))}`,
    ]);
    lines.push(renderTable(cmpHeaders, cmpRows, markdown));
  }

  return `${lines.join('\n')}\n`;
}

export function renderSummaryText(summary, options = {}) {
  return buildSummaryReport(summary, { ...options, markdown: false });
}

export function renderSummaryMarkdown(summary, options = {}) {
  return buildSummaryReport(summary, { ...options, markdown: true });
}
