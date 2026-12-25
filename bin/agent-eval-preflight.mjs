#!/usr/bin/env node
// Standalone CLI for offline multi-stack suite preflight verification.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runPreflight } from '../src/preflight/preflight.mjs';

function printHelp() {
  console.log(`Usage:
  agent-eval-preflight --suite <dir> [options]
  agent-eval-preflight <suite-dir> [options]

Options:
  --suite <dir>            Suite directory containing tasks.json (or path to tasks.json)
  --repeats <n>            Number of base-fail and oracle-pass repeats per task (default: 3)
  --once                   Shorthand for --repeats 1
  --task <name>            Run preflight only for the named task (repeatable)
  --out <path>             Write receipts JSON to a custom path
  --no-write               Do not write preflight-receipts.json
  --require-grade-marker   Require __SPEC_GYM_GRADE__ stdout marker in addition to AB_CHECK_REPORT
  --timeout-ms <ms>        Per-command timeout in milliseconds (default: 240000)
  --json                   Print receipts JSON to stdout
  -h, --help               Show this help message`);
}

export function parsePreflightArgs(argv) {
  const opts = {
    suiteDir: null,
    repeats: 3,
    taskFilter: [],
    receiptsPath: null,
    writeReceipts: true,
    requireGradeMarker: false,
    timeoutMs: 240_000,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--suite') {
      opts.suiteDir = argv[++i];
    } else if (arg === '--repeats') {
      opts.repeats = Number.parseInt(argv[++i], 10);
    } else if (arg === '--once') {
      opts.repeats = 1;
    } else if (arg === '--task') {
      opts.taskFilter.push(argv[++i]);
    } else if (arg === '--out') {
      opts.receiptsPath = argv[++i];
    } else if (arg === '--no-write') {
      opts.writeReceipts = false;
    } else if (arg === '--require-grade-marker') {
      opts.requireGradeMarker = true;
    } else if (arg === '--timeout-ms') {
      opts.timeoutMs = Number.parseInt(argv[++i], 10);
    } else if (arg === '--json') {
      opts.json = true;
    } else if (!arg.startsWith('-') && !opts.suiteDir) {
      opts.suiteDir = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parsePreflightArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (!opts.suiteDir) {
    throw new Error('Missing required suite directory. Pass --suite <dir> or <suite-dir>.');
  }

  const { receipts } = runPreflight({
    suiteDir: opts.suiteDir,
    repeats: opts.repeats,
    receiptsPath: opts.receiptsPath,
    writeReceipts: opts.writeReceipts,
    taskFilter: opts.taskFilter.length > 0 ? opts.taskFilter : null,
    requireGradeMarker: opts.requireGradeMarker,
    timeoutMs: opts.timeoutMs,
    onLog: opts.json ? (line) => console.error(line) : (line) => console.log(line),
  });

  if (opts.json) {
    console.log(JSON.stringify(receipts, null, 2));
  }
  return 0;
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
    console.error(`[agent-eval-preflight] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
