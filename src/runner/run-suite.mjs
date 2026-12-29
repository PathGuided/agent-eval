// Run a suite's tasks with each arm, then grade every result apart from the run that made it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ANALYSIS_DEFAULTS } from '../eval/analyze.mjs';
import { createSeededRng } from '../eval/stats.mjs';
import { applyPatchFile, checkTaskInputs, createTaskCheckout, exportCleanBase, projectBins, resolveSuitePaths, sha256File } from '../preflight/preflight.mjs';
import { runAgent } from './agent-process.mjs';
import { gradePatch } from './grader.mjs';
import { ARMS, buildPiInvocation, describeModel, modelName, readProviderLogin, usesModulator, VERIFIER_MODE_BY_ARM, writeAgentDir } from './pi-arms.mjs';
import { gradeReview, readReview } from './review.mjs';
import { limitMemory, memoryLimitEnv, requireMemoryLimit } from './memory-limit.mjs';
import { CONTEXT_FULL, createWatchdog, WATCHDOG_LIMITS } from './watchdog.mjs';
import { buildOfflineAgentEnv, prepareElixirHome, requireSandbox, sandboxCommand } from './sandbox.mjs';
import { IMAGE_MODULATOR, IMAGE_RUN, modelEndpoint, piMount, requirePodman, startAgentSandbox } from './task-image.mjs';

// The network has to stay open for the model, so list commands that may have used it for someone to check.
const NETWORK_COMMAND = /\b(curl|wget|gh|ssh|scp)\s|\bgit\s+(clone|fetch|pull|ls-remote)\b|\b(npm|pnpm|yarn|pip3?|uv|cargo|go|mix|gem|brew)\s+(i|install|add|get|fetch|download|deps\.get)\b/;

// The user's Git settings and hooks must not change what an agent starts from or what is captured.
// The agent sees these names and the folder names below, so they do not mention an evaluation.
const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid',
  GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid',
};
const git = (args, options = {}) =>
  execFileSync('git', args, { env: GIT_ENV, maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'pipe'], ...options });

const commandPath = (name) => execFileSync('sh', ['-c', 'command -v -- "$1"', 'sh', name], { encoding: 'utf8' }).trim();
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const usd = (value) => (value === null ? 'unknown cost' : `$${value.toFixed(3)}`);

/** Identify this package by its version and code, because an edit to it can change what a result means. */
function describeEvaluator() {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const hash = createHash('sha256');
  for (const name of readdirSync(join(root, 'src'), { recursive: true }).filter((file) => file.endsWith('.mjs')).sort()) {
    hash.update(`${name}\0`).update(readFileSync(join(root, 'src', name)));
  }
  return { version: readJson(join(root, 'package.json')).version, source_sha256: hash.digest('hex') };
}

/** Every task with every arm, `repeats` times. The seed fixes the arm order inside each task. */
export function buildSchedule({ tasks, arms, repeats, seed }) {
  const random = createSeededRng(seed);
  const schedule = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    for (const task of tasks) {
      const order = [...arms];
      for (let i = order.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      for (const arm of order) schedule.push({ task, arm, repeat });
    }
  }
  return schedule;
}

/** Parse Pi's events, dropping the partial messages that repeat each reply many times over. */
async function readEvents(path, keepFile) {
  const events = [];
  const kept = [];
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line || line.startsWith('{"type":"message_update"')) continue;
    kept.push(line);
    try {
      events.push(JSON.parse(line));
    } catch {
      // Pi can print plain text before its first event.
    }
  }
  writeFileSync(keepFile, kept.length ? `${kept.join('\n')}\n` : '');
  return events;
}

function countUsage(events, modulatorRows, rawF0Snapshot = null) {
  const totals = { turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let costUsd = 0;
  let last = null;
  const servedModels = new Set();
  const networkCommands = [];
  for (const { type, message } of events) {
    if (type === 'turn_end') totals.turns += 1;
    if (type !== 'message_end' || message?.role !== 'assistant') continue;
    last = message;
    const usage = message.usage ?? {};
    const calls = Array.isArray(message.content) ? message.content.filter((block) => block?.type === 'toolCall') : [];
    totals.toolCalls += calls.length;
    for (const { arguments: input } of calls) {
      if (NETWORK_COMMAND.test(input?.command ?? '')) networkCommands.push(input.command.slice(0, 500));
    }
    if (message.model) servedModels.add(message.responseModel ?? message.model);
    totals.inputTokens += usage.input ?? 0;
    totals.outputTokens += usage.output ?? 0;
    totals.cacheReadTokens += usage.cacheRead ?? 0;
    totals.cacheWriteTokens += usage.cacheWrite ?? 0;
    costUsd += usage.cost?.total ?? NaN;
  }
  // Modulator's reviews and other checks run in their own sessions, so their cost is not in the events above.
  const reviews = new Map(modulatorRows.filter((row) => row.type === 'review').map((row) => [row.reviewer_session_id, row]));
  const checks = modulatorRows.filter((row) => row.type === 'extra_check');
  const lastFinish = modulatorRows.findLast((row) => row.type === 'finish');
  const f0Source = (rawF0Snapshot?.ok ? rawF0Snapshot : null) ?? modulatorRows.find((row) => row.type === 'f0_snapshot' && row.ok);
  const f0Snapshot = f0Source
    ? { turn: f0Source.turn ?? null, leafId: f0Source.leaf_id ?? null, patch: f0Source.patch ?? 'f0.patch', bytes: f0Source.bytes ?? 0, sha256: f0Source.sha256 ?? null }
    : null;
  for (const { usage } of [...reviews.values(), ...checks.filter((row) => row.usage)]) {
    totals.inputTokens += usage?.input_tokens ?? 0;
    totals.outputTokens += usage?.output_tokens ?? 0;
    totals.cacheReadTokens += usage?.cache_read_tokens ?? 0;
    totals.cacheWriteTokens += usage?.cache_write_tokens ?? 0;
    costUsd += usage?.spend_usd ?? NaN;
  }
  return {
    ...totals,
    costUsd: last && Number.isFinite(costUsd) ? Number(costUsd.toFixed(6)) : null,
    servedModels: [...servedModels],
    networkCommands,
    last,
    modulatorReviews: [...reviews.values()].map((row) => row.verdict),
    // Why the finished code has no self-review, or null.
    modulatorReviewSkipped: lastFinish?.skip_reason ?? null,
    ...(lastFinish?.verifier_outcome ? { modulatorVerifierOutcome: lastFinish.verifier_outcome } : {}),
    ...(f0Snapshot ? { f0Snapshot } : {}),
    modulatorChecks: checks.map(({ check, found, skipped, usage, classification, post_repair: postRepair, parse_error: parseError }) => ({
      check,
      found,
      skipped,
      costUsd: usage?.spend_usd ?? null,
      ...(classification !== undefined ? { classification } : {}),
      ...(postRepair !== undefined ? { postRepair } : {}),
      ...(parseError !== undefined ? { parseError } : {}),
    })),
  };
}

/** Why a run ended. `infra` means the agent never had a fair try, so the run counts for nothing. */
function classifyExit({ code, signal, timedOut, stopped }, last, { specChanged, modulatorMissing }) {
  if (timedOut) return { exitReason: 'timeout', infra: false };
  if (stopped) {
    const infra = {
      fatal_provider_error: true,
      degenerate_loop: stopped.providerFailed ?? false,
      // A command that never ends is the agent's own mistake. A model that never answers is not.
      stalled_no_activity: !stopped.toolRunning,
    }[stopped.reason] ?? false;
    return { exitReason: stopped.reason, infra };
  }
  if (last?.stopReason === 'error') {
    return CONTEXT_FULL.test(last.errorMessage ?? '')
      ? { exitReason: 'context_full', infra: false }
      : { exitReason: 'provider_error', infra: true };
  }
  if (!last) return { exitReason: 'no_response', infra: true };
  if (modulatorMissing) return { exitReason: 'modulator_not_active', infra: true };
  if (signal) return { exitReason: 'killed', infra: true };
  if (code !== 0) return { exitReason: 'nonzero_exit', infra: false };
  if (last.stopReason === 'length' || last.stopReason === 'aborted') return { exitReason: last.stopReason, infra: false };
  if (specChanged) return { exitReason: 'spec_changed', infra: false };
  return { exitReason: 'completed', infra: false };
}

export async function runOne({ entry, batch, dir, options, replay = null }) {
  const { task, arm, repeat } = entry;
  const { suiteDir, outDir, modulatorDir, logins, modulatorCommit, signal, onLog } = batch;
  const role = task.role ?? 'build';
  const model = arm === 'p3-frontier' ? options.frontierModel : options.model;
  // Sequential replays use the same absolute paths in every treatment.
  const runDir = replay ? join(batch.root, 'canonical-run') : mkdtempSync(join(batch.root, 'project-'));
  if (replay) mkdirSync(runDir);
  // Neither path is visible to the agent.
  const snapshotGit = `${runDir}.git`;
  const rawEvents = `${runDir}.jsonl`;
  const image = batch.images.get(task.name);
  // With an image, the agent works on the project in it. This checkout then only records the start.
  const work = image ? `${runDir}.base` : join(runDir, 'work');
  const stateDir = join(runDir, 'state');
  // Lets another program follow the run. Results appear only when it ends.
  const running = join(outDir, '.running', `${task.name}--${arm}-${repeat}.json`);
  let sandbox = null;
  try {
    mkdirSync(dirname(running), { recursive: true });
    writeJson(running, { task: task.name, arm, repeat, model, startedAt: new Date().toISOString(), events: rawEvents });
    const checkout = createTaskCheckout({ suiteDir, task, destDir: work });
    const { excludes } = image ?? checkout;
    // A second repository records the start, so nothing the agent does to its own can alter the patch.
    const snapshot = ['--git-dir', snapshotGit];
    git(['clone', '-q', '--bare', '--no-hardlinks', work, snapshotGit]);
    git([...snapshot, 'config', 'core.bare', 'false']);
    git([...snapshot, 'config', 'core.worktree', work]);
    git([...snapshot, 'read-tree', 'HEAD']);
    mkdirSync(join(snapshotGit, 'info'), { recursive: true });
    writeFileSync(join(snapshotGit, 'info', 'exclude'), `${excludes}\nnode_modules/\n__pycache__/\n.modulator/\n`);

    git(['config', 'user.name', 'dev'], { cwd: work });
    git(['config', 'user.email', 'dev@example.invalid'], { cwd: work });
    if (role === 'review') {
      const applied = applyPatchFile(work, resolve(suiteDir, task.patch));
      if (applied.status !== 0) throw new Error(`${task.name}: the change to review does not apply: ${applied.stderr}`);
    }

    const sessionFile = replay ? join(runDir, 'f0-branch.jsonl') : null;
    if (replay) {
      if (readFileSync(replay.patchPath, 'utf8').trim()) {
        const applied = applyPatchFile(work, replay.patchPath);
        if (applied.status !== 0) throw new Error(`Failed to apply f0.patch for ${arm}: ${applied.stderr}`);
      }
      const lines = replay.session.split("\n");
      if (lines[0]) {
        const header = JSON.parse(lines[0]);
        if (header.type === "session") lines[0] = JSON.stringify({ ...header, cwd: work });
      }
      writeFileSync(sessionFile, lines.join("\n"), { mode: 0o600 });
    }

    mkdirSync(join(runDir, 't'));
    mkdirSync(stateDir);
    const sessionDir = options.preserveSession ? join(runDir, 'sessions') : null;
    if (sessionDir) mkdirSync(sessionDir, { recursive: true });
    // Modulator starts its review with `pi`. Make that the Pi of this batch, also if it is not on PATH.
    const binDir = join(runDir, 'bin');
    mkdirSync(binDir);
    const protectedPaths = [batch.root, suiteDir, outDir, realpathSync(resolve(suiteDir, task.repo)), batch.piAgentDir];
    const piInImage = image && piMount(batch.piExecutable, protectedPaths);
    const piLine = image ? `node '${piInImage.executable}'` : `'${batch.piCommand.replaceAll("'", "'\\''")}'`;
    writeFileSync(join(binDir, 'pi'), `#!/bin/sh\nexec ${piLine} "$@"\n`, { mode: 0o755 });
    const agentDir = join(runDir, 'agent');
    const usesSecondModel = arm === 'p4-second-model' || (Boolean(VERIFIER_MODE_BY_ARM[arm]) && Boolean(options.secondModel));
    const runLogins = [...new Set([model, ...(usesSecondModel ? [modelName(options.secondModel)] : [])])].map((name) => logins.get(name));
    writeAgentDir(agentDir, runLogins);
    let specPath = null;
    if (task.spec) {
      specPath = join(runDir, 'spec.md');
      copyFileSync(resolve(suiteDir, task.spec), specPath);
      chmodSync(specPath, 0o444);
    }
    const specSha = specPath && sha256File(specPath);

    const { args, env } = buildPiInvocation({
      arm, role, model, secondModel: options.secondModel, thinking: options.thinking, prompt: task.prompt, modulatorStacks: options.modulatorStacks,
      ...(image
        ? {
            specPath: specPath && `${IMAGE_RUN}/spec.md`,
            modulatorDir: IMAGE_MODULATOR,
            stateDir: `${IMAGE_RUN}/state`,
            sessionDir: sessionDir && `${IMAGE_RUN}/sessions`,
            sandboxed: false,
          }
        : { specPath, modulatorDir, stateDir, sessionDir, sessionFile, sandboxed: options.sandbox }),
    });
    if (image) {
      sandbox = startAgentSandbox({
        image: image.id, runDir, endpoints: runLogins.map(modelEndpoint), memoryGb: options.memoryGb,
        mounts: [piInImage, ...(modulatorDir ? [{ source: modulatorDir, target: IMAGE_MODULATOR }] : [])],
      });
    }
    const pi = { command: batch.piCommand, args };
    // Keep package state local even when the caller provides the sandbox. A task image has its own caches.
    if (!image) Object.assign(env, prepareElixirHome({ workDir: runDir }));
    const hostInvocation = () => (options.sandbox ? sandboxCommand({
      ...pi,
      workDir: runDir,
      // A custom Pi executable can sit beside the suite or login directory. Never grant its parent.
      allowReadPaths: [batch.piCommand, batch.piExecutable, ...(modulatorDir ? [modulatorDir] : [])],
      extraDenyPaths: protectedPaths,
      // Node checks its output file and the folders above its own. Their contents stay hidden.
      metadataPaths: [batch.root],
    }) : pi);
    const run = await runAgent({
      ...(sandbox
        ? {
            ...sandbox.exec({
              command: 'pi', args,
              env: { PI_CODING_AGENT_DIR: `${IMAGE_RUN}/agent`, MODULATOR_STATE_DIR: `${IMAGE_RUN}/state`, MODULATOR_USER_CONFIG: '', ...env, GIT_TERMINAL_PROMPT: '0' },
            }),
            cwd: runDir,
            env: { ...process.env, NO_COLOR: '1' },
          }
        : {
            ...(options.memoryGb ? limitMemory(hostInvocation(), options.memoryGb) : hostInvocation()),
            cwd: work,
            env: buildOfflineAgentEnv({
              workDir: runDir, agentDir, stateDir, pathPrefix: [binDir, ...projectBins(work)],
              extraEnv: { ...env, ...(options.memoryGb ? memoryLimitEnv() : {}), PWD: work, GIT_TERMINAL_PROMPT: '0' },
            }),
          }),
      runDir,
      stdoutFile: rawEvents,
      activityPaths: usesModulator(arm) ? [join(stateDir, 'heartbeat')] : [],
      timeoutMs: options.timeoutMin * 60_000,
      watchdog: createWatchdog({ maxCostUsd: options.maxRunCostUsd, limits: options.watchdog }),
      watchIntervalMs: options.watchIntervalMs,
      signal,
    });
    if (signal.aborted) return null;
    // Linux sandboxes report a killed agent as an exit code above 128.
    if ((sandbox || options.sandbox) && process.platform === 'linux' && run.code > 128) run.signal ??= run.code - 128;
    if (sandbox) {
      const done = `${runDir}.done`;
      sandbox.copyProject(done);
      git([...snapshot, 'config', 'core.worktree', done]);
    }

    mkdirSync(dir, { recursive: true });
    const events = await readEvents(rawEvents, join(dir, 'events.jsonl'));
    const logFile = join(stateDir, `ab-${role}.jsonl`);
    const rows = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    const f0SnapshotFile = join(stateDir, 'f0-snapshot.json');
    const rawF0Snapshot = existsSync(f0SnapshotFile) ? readJson(f0SnapshotFile) : null;
    if (usesModulator(arm)) cpSync(stateDir, join(dir, 'state'), { recursive: true });
    if (sessionDir && existsSync(sessionDir)) cpSync(sessionDir, join(dir, 'sessions'), { recursive: true });
    const { last, modulatorReviews, modulatorReviewSkipped, modulatorVerifierOutcome, f0Snapshot, modulatorChecks, ...usage } = countUsage(events, rows, rawF0Snapshot);
    const { exitReason, infra } = classifyExit(run, last, {
      specChanged: specPath && (!existsSync(specPath) || sha256File(specPath) !== specSha),
      modulatorMissing: usesModulator(arm) && !rows.some((row) => row.type === 'activated'),
    });

    if (role === 'review') {
      writeJson(join(dir, 'review.json'), readReview(events));
    } else {
      git([...snapshot, 'add', '-A']);
      writeFileSync(join(dir, 'candidate.patch'), git([...snapshot, 'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD']));
    }
    const hasVerifierChecks = Boolean(VERIFIER_MODE_BY_ARM[arm]) || modulatorChecks.length > 0;
    const result = {
      task: task.name, role, arm, repeat, model, thinking: options.thinking, modulatorCommit: usesModulator(arm) ? modulatorCommit : null,
      sandboxed: Boolean(sandbox) || options.sandbox, pass: null, exitReason, infraError: infra, timedOut: run.timedOut,
      stop_reason: run.timedOut ? 'timeout' : run.stopped?.reason ?? null, piExitCode: run.code,
      errorMessage: run.stopped?.detail ?? last?.errorMessage ?? (infra ? run.stderr.trim() || null : null),
      wallMs: run.wallMs, ...usage,
      ...(['p2-default-pack', 'p4-second-model'].includes(arm) && role === 'build' ? { modulatorReviews, modulatorReviewSkipped } : {}),
      ...(arm === 'p4-second-model' || (usesSecondModel && options.secondModel) ? { secondModel: options.secondModel } : {}),
      ...(arm === 'p4-second-model' || hasVerifierChecks ? { modulatorChecks } : {}),
      ...(modulatorVerifierOutcome ? { modulatorVerifierOutcome } : {}),
      ...(f0Snapshot ? { f0Snapshot } : {}),
    };
    if (!replay) writeJson(join(dir, 'result.json'), result);
    onLog(`${task.name} · ${arm} · run ${repeat}: ${exitReason}, ${(run.wallMs / 60_000).toFixed(1)} min, ${usd(result.costUsd)}`);
    return result;
  } finally {
    sandbox?.remove();
    rmSync(running, { force: true });
    if (options.keep) onLog(`Kept ${runDir}. It contains the provider's API key.`);
    else for (const path of [runDir, `${runDir}.base`, `${runDir}.done`, snapshotGit, rawEvents]) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Compare the pre-finish F0 grade with the final post-repair grade check by check. */
export function computeF0Transition(f0Grade, finalGrade) {
  if (!f0Grade || !finalGrade || f0Grade.outcome === 'invalid' || finalGrade.outcome === 'invalid') return null;
  const f0Checks = new Map((f0Grade.report?.checks ?? []).map((c) => [c.id, Boolean(c.ok)]));
  const checksRescued = [];
  const checksSpoiled = [];
  for (const check of finalGrade.report?.checks ?? []) {
    if (!f0Checks.has(check.id)) continue;
    const before = f0Checks.get(check.id);
    const after = Boolean(check.ok);
    if (!before && after) checksRescued.push(check.id);
    else if (before && !after) checksSpoiled.push(check.id);
  }
  return {
    f0Ok: Boolean(f0Grade.ok),
    finalOk: Boolean(finalGrade.ok),
    passedBefore: f0Grade.passed ?? 0,
    passedAfter: finalGrade.passed ?? 0,
    total: finalGrade.total ?? f0Grade.total ?? 0,
    checksRescued,
    checksSpoiled,
  };
}

/** Grade one finished run. The grader gets the patch and the task, but not the arm or the model. */
export function gradeOne({ suiteDir, task, image, dir, memoryGb }) {
  const resultFile = join(dir, 'result.json');
  const result = readJson(resultFile);
  const grade = task.role === 'review'
    ? gradeReview(task, readJson(join(dir, 'review.json')))
    : gradePatch({ suiteDir, image, taskName: task.name, patchPath: join(dir, 'candidate.patch'), memoryGb });
  if (image?.cancelFile && existsSync(image.cancelFile)) return result;
  let f0Fields = {};
  const f0PatchPath = join(dir, 'state', 'f0.patch');
  if (task.role !== 'review' && existsSync(f0PatchPath)) {
    const f0Grade = gradePatch({ suiteDir, image, taskName: task.name, patchPath: f0PatchPath, memoryGb });
    if (image?.cancelFile && existsSync(image.cancelFile)) return result;
    const f0Transition = computeF0Transition(f0Grade, grade);
    f0Fields = { f0Grade, ...(f0Transition ? { f0Transition } : {}) };
  }
  const finished = result.exitReason === 'completed';
  const outcome = grade.outcome === 'invalid' ? 'invalid' : grade.ok && finished ? 'passed' : 'failed';
  const graded = { ...result, outcome, pass: outcome === 'invalid' ? null : outcome === 'passed', graderPassed: grade.ok, grade, ...f0Fields };
  writeJson(resultFile, graded);
  return graded;
}

function savedResult(dir) {
  const file = join(dir, 'result.json');
  return existsSync(file) ? readJson(file) : null;
}

/** Keep a run that failed for outside reasons, where summaries do not count it. */
function setAside(dir) {
  if (!existsSync(dir)) return;
  const attempts = join(dirname(dir), '.attempts');
  mkdirSync(attempts, { recursive: true });
  renameSync(dir, join(attempts, `${dir.slice(dirname(dir).length + 1)}.${readdirSync(attempts).length + 1}`));
}

function checkOptions(options) {
  const { arms, model, frontierModel, secondModel, modulator, repeats, concurrency, timeoutMin, memoryGb, maxCostUsd, maxRunCostUsd, seed, baseline, margin } = options;
  const unknown = arms.filter((arm) => !ARMS.includes(arm));
  if (!arms.length || unknown.length || new Set(arms).size !== arms.length) {
    throw new Error(`Choose arms from ${ARMS.join(', ')}, each once. Got: ${arms.join(', ') || 'none'}`);
  }
  for (const [flag, value, needed] of [
    ['--model', model, arms.some((arm) => arm !== 'p3-frontier')],
    ['--frontier-model', frontierModel, arms.includes('p3-frontier')],
    ['--second-model', secondModel, arms.includes('p4-second-model') || (Boolean(secondModel) && arms.some((arm) => Boolean(VERIFIER_MODE_BY_ARM[arm])))],
  ]) {
    if (needed && !/^[^/]+\/.+/.test(value ?? '')) throw new Error(`${flag} must be a full provider/model name`);
  }
  if (arms.includes('p4-second-model') && modelName(secondModel) === modelName(model)) throw new Error('--second-model must differ from --model');
  if (arms.some(usesModulator) && !modulator) throw new Error('--modulator <checkout> is needed for Modulator arms');
  for (const [flag, value] of [['--repeats', repeats], ['--concurrency', concurrency]]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${flag} must be a whole number of at least 1`);
  }
  if (!Number.isSafeInteger(seed)) throw new Error('--seed must be a whole number');
  if (baseline !== null && !arms.includes(baseline)) throw new Error(`--baseline must be one of the arms: ${arms.join(', ')}`);
  if (!(margin > 0 && margin < 1)) throw new Error('--margin must be a share between 0 and 1, such as 0.05 for 5 points');
  if (!Number.isFinite(timeoutMin) || timeoutMin < 0 || timeoutMin * 60_000 > 2_147_483_647) {
    throw new Error('--timeout-min must be a number of minutes from 0 (no limit) to 35791');
  }
  if (!Number.isFinite(memoryGb) || memoryGb < 0) throw new Error('--memory-gb must be a number of gigabytes, or 0 for no limit');
  for (const [flag, value] of [['--max-cost', maxCostUsd], ['--max-run-cost', maxRunCostUsd]]) {
    if (value !== null && !(value > 0)) throw new Error(`${flag} must be an amount in US dollars above 0`);
  }
}

/**
 * Run and grade a suite. Run the same command again to continue: finished runs are kept, and runs
 * that failed for outside reasons, such as a provider error, are repeated.
 *
 * @returns {Promise<{ results: object[], planned: number, stopped: string | null }>}
 */
export async function runSuite(input) {
  const options = {
    arms: ['p0-stock', 'p2-default-pack'], model: null, frontierModel: null, secondModel: null, modulator: null, modulatorRef: 'HEAD', modulatorStacks: 'auto',
    thinking: null, tasks: null, repeats: 1, seed: 1, baseline: null, margin: ANALYSIS_DEFAULTS.margin,
    timeoutMin: 0, memoryGb: 0, maxCostUsd: null, maxRunCostUsd: null, watchdog: WATCHDOG_LIMITS, concurrency: 1, sandbox: true, keep: false, preserveSession: false, dryRun: false, pi: 'pi', piAgentDir: process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), onLog: console.log,
    ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
  };
  checkOptions(options);
  const { onLog } = options;

  const paths = resolveSuitePaths(options.suite);
  const suiteDir = realpathSync(paths.suiteDir);
  const manifest = readJson(paths.tasksPath);
  const unknown = (options.tasks ?? []).filter((name) => !manifest.tasks.some((task) => task.name === name));
  if (unknown.length) throw new Error(`Unknown task(s): ${unknown.join(', ')}`);
  const tasks = manifest.tasks.filter((task) => !options.tasks || options.tasks.includes(task.name));
  const onHost = tasks.some((task) => !task.image);
  const sandboxName = [onHost && options.sandbox && requireSandbox(), tasks.some((task) => task.image) && requirePodman()].filter(Boolean).join(', ') || false;
  if (options.memoryGb && onHost) requireMemoryLimit();
  const images = new Map();
  const taskInputs = tasks.map((task) => {
    if (!/^[\w][\w.-]*$/.test(task.name)) throw new Error(`Task name cannot be a folder name: ${task.name}`);
    if (!['build', 'review'].includes(task.role ?? 'build')) throw new Error(`${task.name}: unknown role "${task.role}"`);
    const { headSha, graderSha, specSha, reviewPatchSha, image } = checkTaskInputs({ suiteDir, task });
    if (image) images.set(task.name, image);
    return {
      name: task.name, role: task.role ?? 'build', base_sha: headSha, grader_sha256: graderSha, spec_sha256: specSha, patch_sha256: reviewPatchSha,
      ...(image && { image_id: image.id }),
    };
  });

  const models = [...new Set(options.arms.flatMap((arm) =>
    arm === 'p3-frontier'
      ? [options.frontierModel]
      : (arm === 'p4-second-model' || (Boolean(VERIFIER_MODE_BY_ARM[arm]) && Boolean(options.secondModel)))
        ? [options.model, modelName(options.secondModel)]
        : [options.model]))];
  const logins = new Map(models.map((model) => [
    model, { model, ...readProviderLogin({ provider: model.split('/')[0], agentDir: options.piAgentDir }) },
  ]));
  if (images.size) for (const login of logins.values()) modelEndpoint(login);
  const modulatorCommit = options.arms.some(usesModulator)
    ? git(['-C', resolve(options.modulator), 'rev-parse', '--verify', `${options.modulatorRef}^{commit}`]).toString().trim()
    : null;
  const piCommand = resolve(commandPath(options.pi));
  const plan = {
    suite_id: manifest.suite_id ?? null,
    suite_version: manifest.suite_version ?? null,
    tasks_sha256: sha256File(paths.tasksPath),
    tasks: tasks.map((task) => task.name),
    task_inputs: taskInputs,
    arms: options.arms, repeats: options.repeats, seed: options.seed,
    model: options.model, frontier_model: options.frontierModel, second_model: options.secondModel, thinking: options.thinking,
    modulator_commit: modulatorCommit, modulator_stacks: options.modulatorStacks,
    timeout_min: options.timeoutMin, memory_gb: options.memoryGb, max_run_cost_usd: options.maxRunCostUsd, watchdog: options.watchdog, sandbox: sandboxName,
    preserve_session: Boolean(options.preserveSession),
    pi_version: execFileSync(piCommand, ['--version'], { encoding: 'utf8' }).trim(),
    model_settings: Object.fromEntries(models.map((model) => [model, describeModel(logins.get(model), model)])),
    evaluator: describeEvaluator(),
    analysis: { ...ANALYSIS_DEFAULTS, baseline: options.baseline ?? options.arms[0], margin: options.margin },
  };
  const schedule = buildSchedule({ tasks, arms: options.arms, repeats: options.repeats, seed: options.seed });
  onLog(`${schedule.length} runs: ${tasks.length} task(s) × ${options.arms.join(', ')} × ${options.repeats}. ` +
    `Time limit: ${options.timeoutMin ? `${options.timeoutMin} min` : 'none'}. ` +
    `Memory limit: ${options.memoryGb ? `${options.memoryGb} GB per run` : 'none'}. ` +
    `Spending limit: ${options.maxCostUsd ? `$${options.maxCostUsd}` : 'none'}` +
    `${options.maxRunCostUsd ? `, $${options.maxRunCostUsd} per run` : ''}.`);
  if (options.dryRun) {
    for (const { task, arm, repeat } of schedule) onLog(`${task.name} · ${arm} · run ${repeat}`);
    return { results: [], planned: schedule.length, stopped: null };
  }

  mkdirSync(options.out, { recursive: true });
  const outDir = realpathSync(options.out);
  const planFile = join(outDir, 'plan.json');
  if (existsSync(planFile)) {
    const saved = { memory_gb: 0, preserve_session: false, ...readJson(planFile) };
    const changed = Object.keys(plan).filter((key) => JSON.stringify(saved[key]) !== JSON.stringify(plan[key]));
    if (changed.length) {
      const list = changed.map((key) => `${key} (was ${JSON.stringify(saved[key])})`).join(', ');
      throw new Error(`${outDir} holds runs with other settings: ${list}. Use the same settings to continue, or another --out.`);
    }
  } else {
    if (readdirSync(outDir).length) throw new Error(`${outDir} is not empty and holds no plan.json. Choose another --out.`);
    writeJson(planFile, plan);
  }

  rmSync(join(outDir, '.running'), { recursive: true, force: true }); // Left by a batch that was killed.
  // The path has to be short: macOS limits a socket file to 104 characters, and test servers put theirs in $TMPDIR.
  const root = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'work-')));
  const stop = new AbortController();
  // A grading thread blocks in spawnSync. Its supervisor can still see this file and stop Podman.
  const cancelFile = join(root, 'cancel');
  if (images.size) stop.signal.addEventListener('abort', () => writeFileSync(cancelFile, ''));
  // Not once: a second Ctrl+C must not end this process while it stops the agents.
  const cancel = () => stop.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, cancel);
  const runDirOf = ({ task, arm, repeat }) => join(outDir, task.name, `${arm}-${repeat}`);
  const logGrade = ({ task, arm, repeat }, { outcome, grade }) =>
    onLog(`Graded ${task.name} · ${arm} · run ${repeat}: ${outcome}${grade.bad.length ? ` (${grade.bad.join(', ')})` : ''}`);
  let stopped = null;
  try {
    let modulatorDir = null;
    if (modulatorCommit) {
      modulatorDir = join(root, 'modulator');
      exportCleanBase(resolve(options.modulator), modulatorDir, { ref: modulatorCommit });
    }
    const batch = {
      suiteDir, outDir, root, modulatorDir, modulatorCommit, logins, images, onLog,
      piAgentDir: realpathSync(options.piAgentDir), piCommand, piExecutable: realpathSync(piCommand), signal: stop.signal,
    };
    // A failed attempt can still incur charges. Count it once, wherever it is now.
    let spentMicros = 0;
    const countSpend = (result) => {
      if (!result || spentMicros === null) return;
      spentMicros = Number.isFinite(result.costUsd) ? spentMicros + Math.round(result.costUsd * 1e6) : null;
    };
    const pendingGrades = [];
    const waiting = schedule.filter((entry) => {
      const result = savedResult(runDirOf(entry));
      countSpend(result);
      if (images.has(entry.task.name) && result?.pass === null && !result.infraError) pendingGrades.push(entry);
      return !result || result.infraError;
    });
    if (options.maxCostUsd !== null) {
      for (const task of tasks) {
        const attempts = join(outDir, task.name, '.attempts');
        if (!existsSync(attempts)) continue;
        for (const name of readdirSync(attempts)) countSpend(savedResult(join(attempts, name)));
      }
    }
    const worker = async () => {
      while ((pendingGrades.length || (waiting.length && !stopped)) && !stop.signal.aborted) {
        // Only retry invalid grades on resume. These candidates already incurred their model costs.
        if (pendingGrades.length) {
          const entry = pendingGrades.shift();
          const dir = runDirOf(entry);
          const image = { id: images.get(entry.task.name).id, cancelFile };
          const workerData = { suiteDir, task: entry.task, image, dir, memoryGb: options.memoryGb };
          await once(new Worker(new URL('./grade-thread.mjs', import.meta.url), { workerData }), 'exit');
          if (!stop.signal.aborted) logGrade(entry, readJson(join(dir, 'result.json')));
          continue;
        }
        if (options.maxCostUsd !== null && spentMicros === null) {
          stopped = 'Cannot enforce the spending limit because a run has unknown cost';
          break;
        }
        if (options.maxCostUsd !== null && spentMicros / 1e6 >= options.maxCostUsd) {
          stopped = `Stopped at the spending limit: $${(spentMicros / 1e6).toFixed(2)} of $${options.maxCostUsd}`;
          break;
        }
        const entry = waiting.shift();
        const dir = runDirOf(entry);
        setAside(dir);
        const result = await runOne({ entry, batch, dir, options });
        countSpend(result);
        // In containers, no agent can see a grader. On the host, grading waits until every agent has ended.
        if (images.has(entry.task.name) && result && !result.infraError) pendingGrades.push(entry);
      }
    };
    const workers = await Promise.allSettled(Array.from({ length: options.concurrency }, () => worker().catch((error) => {
      stop.abort(); // One broken run means a broken setup. Do not leave the others running.
      throw error;
    })));
    const failed = workers.find((outcome) => outcome.status === 'rejected');
    if (failed) throw failed.reason;
    if (stop.signal.aborted) stopped = 'Cancelled. Interrupted runs have no result';
  } finally {
    for (const name of signals) process.off(name, cancel);
    if (!options.keep) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }

  const results = [];
  for (const entry of schedule) {
    const dir = runDirOf(entry);
    if (!existsSync(join(dir, 'result.json'))) continue;
    let result = readJson(join(dir, 'result.json'));
    if (!images.has(entry.task.name) && !result.infraError && result.pass === null && !stopped?.startsWith('Cancelled')) {
      result = gradeOne({ suiteDir, task: entry.task, dir, memoryGb: options.memoryGb });
      logGrade(entry, result);
    }
    results.push(result);
  }
  return { results, planned: schedule.length, stopped };
}
