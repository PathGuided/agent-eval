#!/usr/bin/env node
// Main CLI for @pathguided/agent-eval.
// Subcommands:
//   agent-eval run --suite <dir> --model <provider/model> --out <dir> [options]
//   agent-eval preflight <suite-dir> [--once] [--repeats <n>] [--task <name>] [--out <path>] [--json]
//   agent-eval grade --suite <dir> --task <name> --patch <patch-file> [--timeout-ms <ms>] [--pretty]
//   agent-eval analyze <results-dir> [--json]
//   agent-eval summarize <results-dir> [--baseline <arm>] [--format text|markdown|json]

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeResults, renderAnalysisMarkdown } from '../src/eval/analyze.mjs';
import {
  collectRunSummaries,
  isReviewed,
  renderSummaryMarkdown,
  renderSummaryText,
  summarizeResults,
} from '../src/eval/summary.mjs';
import { gradePatch } from '../src/runner/grader.mjs';
import { branchFinishFromRun } from '../src/runner/branch-finish.mjs';
import { runSuite } from '../src/runner/run-suite.mjs';
import { main as runPreflightCli } from './agent-eval-preflight.mjs';

const PKG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

function printHelp() {
  console.log(`Usage:
  agent-eval <command> [options]

Commands:
  run --suite <dir> --model <provider/model> --out <dir> [options]
      Run each task with each arm in a sandbox, then grade the results separately.
      Run the same command again to continue. Calls the model, which its provider bills.
      Options: --arms <list>             p0-stock, p1-rules-only, p1-quiet-compat, p2-default-pack,
                                         p2-quiet-recheck, p2-quiet-verifier, p2-quiet-concurrent,
                                         p3-frontier, p4-second-model
                                         (default: p0-stock,p2-default-pack)
               --modulator <checkout>    Modulator to test, needed for p1, p2 and p4
               --modulator-ref <ref>     Commit of that checkout (default: HEAD)
               --modulator-stacks <list> Stack packs to load, none, or auto to detect them for each task
                                         (default: auto)
               --frontier-model <name>   Model for p3-frontier
               --second-model <name>     Model that checks each build in p4-second-model (or optional verifier model)
               --baseline <arm>          Arm the others are compared with (default: the first)
               --margin <share>          Smallest gain in pass rate that counts (default: 0.05)
               --thinking <level>, --task <name> (repeatable), --repeats <n>, --seed <n>,
               --concurrency <n>, --timeout-min <n> (default: no limit), --max-cost <usd>,
               --max-run-cost <usd> per run, --memory-gb <n> per run (Linux, default: no limit),
               --preserve-session, --dry-run, --keep, --no-sandbox, --pi <path>

  branch-finish --suite <dir> --from <run-dir> --out <dir> [options]
      Replay matched finish treatments (f0-no-intervention, f0-generic-recheck,
      f0-verified-observation) from a saved pre-finish F0 snapshot and session leaf.

  preflight <suite-dir> [options]
      Verify pinned base_sha, SHA-256 digests, base-fail, and N/N offline oracle-pass.
      Options: --once, --repeats <n>, --task <name>, --out <path>, --no-write,
               --require-grade-marker, --timeout-ms <ms>, --json

  grade --suite <dir> --task <name> --patch <patch-file> [options]
      Export clean base via git archive, apply patch, run grader offline, and print JSON verdict.
      Options: --suite <dir>, --task <name>, --patch <file>, --timeout-ms <ms>,
               --no-verify-base-sha, --pretty

  analyze <results-dir> [--json]
      Compare the arms of a finished run as its plan.json set out before it started: by task, with
      95% intervals and one result for coding and one for review.

  summarize <results-dir> [options]
      Aggregate meta.json / result.json across arms with pass rates, paired W/L/T,
      two-sided Fisher exact p-value, McNemar p-value, wall time, and USD spend.
      Options: --baseline <arm>, --format text|markdown|json

Global options:
  -h, --help     Show help
  -v, --version  Show package version`);
}

async function runRunCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...Object.fromEntries(
        ['suite', 'out', 'model', 'arms', 'modulator', 'modulator-ref', 'modulator-stacks', 'frontier-model', 'second-model', 'thinking',
          'baseline', 'margin', 'repeats', 'seed', 'concurrency', 'timeout-min', 'memory-gb', 'max-cost', 'max-run-cost', 'pi'].map((name) => [name, { type: 'string' }]),
      ),
      task: { type: 'string', multiple: true },
      ...Object.fromEntries(['dry-run', 'keep', 'no-sandbox', 'preserve-session', 'help'].map((name) => [name, { type: 'boolean' }])),
    },
  });
  if (values.help) {
    printHelp();
    return 0;
  }
  if (!values.suite || (!values.out && !values['dry-run'])) throw new Error('run requires --suite <dir> and --out <dir>');
  const number = (name) => (values[name] === undefined ? undefined : Number(values[name]));
  const { results, planned, stopped } = await runSuite({
    suite: values.suite,
    out: values.out,
    model: values.model,
    arms: values.arms?.split(',').map((arm) => arm.trim()),
    modulator: values.modulator,
    modulatorRef: values['modulator-ref'],
    modulatorStacks: values['modulator-stacks'],
    frontierModel: values['frontier-model'],
    secondModel: values['second-model'],
    thinking: values.thinking,
    tasks: values.task,
    repeats: number('repeats'),
    seed: number('seed'),
    baseline: values.baseline,
    margin: number('margin'),
    concurrency: number('concurrency'),
    timeoutMin: number('timeout-min'),
    memoryGb: number('memory-gb'),
    maxCostUsd: number('max-cost'),
    maxRunCostUsd: number('max-run-cost'),
    dryRun: values['dry-run'],
    keep: values.keep,
    preserveSession: values['preserve-session'],
    sandbox: !values['no-sandbox'],
    pi: values.pi,
  });
  if (values['dry-run']) return 0;

  if (results.length) {
    process.stdout.write(renderSummaryText(summarizeResults(collectRunSummaries(values.out)), { label: values.out }));
  }
  const unreviewed = results.filter((r) => typeof r.pass === 'boolean' && isReviewed(r) === false);
  if (unreviewed.length) {
    console.log(`${unreviewed.length} build(s) finished without a Modulator review. They still count in the pass rate.`);
  }
  if (stopped) console.log(`${stopped}.`);
  const graded = results.filter((r) => r.pass !== null).length;
  if (graded === planned) {
    console.log(`Next: agent-eval analyze ${values.out}`);
    return 0;
  }
  console.log(`${graded} of ${planned} runs are graded. The rest failed for outside reasons or have not run: see "errorMessage" in result.json.`);
  return 1;
}

function runGradeCli(argv) {
  let suiteDir = null;
  let taskName = null;
  let patchPath = null;
  let timeoutMs = null;
  let verifyBaseSha = true;
  let pretty = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      return 0;
    } else if (arg === '--suite') {
      suiteDir = argv[++i];
    } else if (arg === '--task') {
      taskName = argv[++i];
    } else if (arg === '--patch') {
      patchPath = argv[++i];
    } else if (arg === '--timeout-ms') {
      timeoutMs = Number(argv[++i]);
    } else if (arg === '--no-verify-base-sha') {
      verifyBaseSha = false;
    } else if (arg === '--pretty') {
      pretty = true;
    } else {
      throw new Error(`Unknown grade option: ${arg}`);
    }
  }

  if (!suiteDir || !taskName || !patchPath) {
    throw new Error('grade requires --suite <dir> --task <name> --patch <patch-file>');
  }

  const verdict = gradePatch({
    suiteDir,
    taskName,
    patchPath,
    timeoutMs,
    verifyBaseSha,
  });
  console.log(JSON.stringify(verdict, null, pretty ? 2 : 0));
  return verdict.ok ? 0 : 1;
}

function runSummarizeCli(argv) {
  let resultsDir = null;
  let baseline = null;
  let format = 'text';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      return 0;
    } else if (arg === '--baseline') {
      baseline = argv[++i];
    } else if (arg === '--format') {
      format = argv[++i];
    } else if (arg === '--json') {
      format = 'json';
    } else if (arg === '--markdown' || arg === '--md') {
      format = 'markdown';
    } else if (!arg.startsWith('-') && !resultsDir) {
      resultsDir = arg;
    } else {
      throw new Error(`Unknown summarize option: ${arg}`);
    }
  }

  if (!resultsDir) {
    throw new Error('summarize requires <results-dir>');
  }
  if (!['text', 'markdown', 'json'].includes(format)) {
    throw new Error(`Unsupported --format "${format}"; expected text, markdown, or json`);
  }

  const runs = collectRunSummaries(resultsDir);
  if (runs.length === 0) {
    throw new Error(`No meta.json or result.json files found under ${resultsDir}`);
  }
  const summary = summarizeResults(runs, { baseline });

  if (format === 'json') {
    console.log(JSON.stringify(summary, null, 2));
  } else if (format === 'markdown') {
    process.stdout.write(renderSummaryMarkdown(summary, { label: resultsDir }));
  } else {
    process.stdout.write(renderSummaryText(summary, { label: resultsDir }));
  }
  return 0;
}

async function runBranchFinishCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...Object.fromEntries(
        ['suite', 'from', 'out', 'arms', 'task', 'model', 'second-model', 'thinking', 'modulator',
          'modulator-ref', 'modulator-stacks', 'timeout-min', 'max-run-cost', 'pi'].map((name) => [name, { type: 'string' }]),
      ),
      ...Object.fromEntries(['no-sandbox', 'help'].map((name) => [name, { type: 'boolean' }])),
    },
  });
  if (values.help) {
    printHelp();
    return 0;
  }
  if (!values.suite || !values.from || !values.out) {
    throw new Error('branch-finish requires --suite <dir> --from <run-dir> --out <dir>');
  }
  await branchFinishFromRun({
    suiteDir: values.suite,
    fromRunDir: values.from,
    outDir: values.out,
    arms: values.arms?.split(',').map((a) => a.trim()).filter(Boolean),
    taskName: values.task,
    model: values.model,
    secondModel: values['second-model'],
    thinking: values.thinking,
    modulator: values.modulator,
    modulatorRef: values['modulator-ref'],
    modulatorStacks: values['modulator-stacks'],
    timeoutMin: values['timeout-min'] === undefined ? undefined : Number(values['timeout-min']),
    maxRunCostUsd: values['max-run-cost'] === undefined ? undefined : Number(values['max-run-cost']),
    sandbox: !values['no-sandbox'],
    pi: values.pi,
  });
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') {
    printHelp();
    return 0;
  }
  if (cmd === '-v' || cmd === '--version') {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
    console.log(pkg.version);
    return 0;
  }
  if (cmd === 'run') {
    return runRunCli(rest);
  }
  if (cmd === 'branch-finish') {
    return runBranchFinishCli(rest);
  }
  if (cmd === 'preflight') {
    return runPreflightCli(rest);
  }
  if (cmd === 'grade') {
    return runGradeCli(rest);
  }
  if (cmd === 'analyze') {
    const { values, positionals } = parseArgs({ args: rest, options: { json: { type: 'boolean' } }, allowPositionals: true });
    if (positionals.length !== 1) throw new Error('analyze requires one <results-dir>');
    const analysis = analyzeResults(positionals[0]);
    process.stdout.write(values.json ? `${JSON.stringify(analysis, null, 2)}\n` : renderAnalysisMarkdown(analysis));
    return 0;
  }
  if (cmd === 'summarize') {
    return runSummarizeCli(rest);
  }
  throw new Error(`Unknown subcommand "${cmd}". Run "agent-eval --help" for usage.`);
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    process.exit(await main());
  } catch (err) {
    console.error(`[agent-eval] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
