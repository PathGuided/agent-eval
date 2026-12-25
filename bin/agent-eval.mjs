#!/usr/bin/env node
// Main CLI for @pathguided/agent-eval.
// Subcommands:
//   agent-eval preflight <suite-dir> [--once] [--repeats <n>] [--task <name>] [--out <path>] [--json]
//   agent-eval grade --suite <dir> --task <name> --patch <patch-file> [--timeout-ms <ms>] [--pretty]
//   agent-eval summarize <results-dir> [--baseline <arm>] [--format text|markdown|json]

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectRunSummaries,
  renderSummaryMarkdown,
  renderSummaryText,
  summarizeResults,
} from '../src/eval/summary.mjs';
import { gradePatch } from '../src/runner/grader.mjs';
import { main as runPreflightCli } from './agent-eval-preflight.mjs';

const PKG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

function printHelp() {
  console.log(`Usage:
  agent-eval <command> [options]

Commands:
  preflight <suite-dir> [options]
      Verify pinned base_sha, SHA-256 digests, base-fail, and N/N offline oracle-pass.
      Options: --once, --repeats <n>, --task <name>, --out <path>, --no-write,
               --require-grade-marker, --timeout-ms <ms>, --json

  grade --suite <dir> --task <name> --patch <patch-file> [options]
      Export clean base via git archive, apply patch, run grader offline, and print JSON verdict.
      Options: --suite <dir>, --task <name>, --patch <file>, --timeout-ms <ms>,
               --no-verify-base-sha, --pretty

  summarize <results-dir> [options]
      Aggregate meta.json / result.json across arms with pass rates, paired W/L/T,
      two-sided Fisher exact p-value, McNemar p-value, wall time, and USD spend.
      Options: --baseline <arm>, --format text|markdown|json

Global options:
  -h, --help     Show help
  -v, --version  Show package version`);
}

function runGradeCli(argv) {
  let suiteDir = null;
  let taskName = null;
  let patchPath = null;
  let timeoutMs = 240_000;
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
      timeoutMs = Number.parseInt(argv[++i], 10);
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
  if (cmd === 'preflight') {
    return runPreflightCli(rest);
  }
  if (cmd === 'grade') {
    return runGradeCli(rest);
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
    process.exit(main());
  } catch (err) {
    console.error(`[agent-eval] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
