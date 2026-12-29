// Counterfactual finish-state branching (`agent-eval branch-finish`).
// Reconstructs the pre-finish F0 working tree and Pi session leaf from a saved run
// (`--preserve-session`), executes matched finish treatments from that identical state,
// and grades both F0 and each branch's final patch offline.

import { execFileSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyPatchFile, createTaskCheckout, exportCleanBase, projectBins, resolveSuitePaths } from '../preflight/preflight.mjs';
import { runAgent } from './agent-process.mjs';
import { gradePatch } from './grader.mjs';
import { buildPiInvocation, readProviderLogin, writeAgentDir } from './pi-arms.mjs';
import { computeF0Transition } from './run-suite.mjs';
import { buildOfflineAgentEnv, prepareElixirHome, sandboxCommand } from './sandbox.mjs';
import { createWatchdog, WATCHDOG_LIMITS } from './watchdog.mjs';

export const BRANCH_FINISH_ARMS = Object.freeze([
  'f0-no-intervention',
  'f0-generic-recheck',
  'f0-verified-observation',
]);

const BRANCH_ARM_TO_INVOCATION = Object.freeze({
  'f0-generic-recheck': { piArm: 'p2-quiet-recheck', prompt: 'Continue and finish your build completion check.' },
  'f0-verified-observation': { piArm: 'p2-quiet-verifier', prompt: 'Continue and finish your build completion check.' },
});

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_AUTHOR_NAME: 'dev',
  GIT_AUTHOR_EMAIL: 'dev@example.invalid',
  GIT_COMMITTER_NAME: 'dev',
  GIT_COMMITTER_EMAIL: 'dev@example.invalid',
};

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/**
 * Truncate a Pi JSONL session file to the root-to-`leafId` path so every branched
 * arm resumes from the exact pre-finish conversation prefix.
 * If the target leaf is an assistant message with an unanswered toolCall (e.g.
 * `modulator_complete_build` intercepted mid-call), drops that unanswered assistant
 * leaf so the resumed session cleanly re-attempts finish on Turn F0+1 without
 * corrupted toolCall/toolResult pairing.
 */
export function truncatePiSessionToLeaf(sessionJsonlText, leafId = null) {
  const lines = String(sessionJsonlText ?? '').split(/\r?\n/).filter((l) => l.trim());
  const parsed = lines.map((line) => JSON.parse(line));
  const header = parsed.find((entry) => entry.type === 'session');
  if (!header) throw new Error('Invalid Pi session JSONL: missing session header');
  const entries = parsed.filter((entry) => entry.type !== 'session');
  if (entries.length === 0) return `${JSON.stringify(header)}\n`;

  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
  let target = leafId && byId.has(leafId) ? byId.get(leafId) : entries.at(-1);

  const chain = [];
  const seen = new Set();
  while (target && !seen.has(target.id)) {
    seen.add(target.id);
    chain.push(target);
    target = target.parentId ? byId.get(target.parentId) : null;
  }
  chain.reverse();

  // Ensure the final message entry does not leave an unanswered toolCall dangling.
  while (chain.length > 0) {
    const last = chain.at(-1);
    if (
      last.type === 'message' &&
      last.message?.role === 'assistant' &&
      Array.isArray(last.message.content) &&
      last.message.content.some((b) => b?.type === 'toolCall')
    ) {
      chain.pop();
      continue;
    }
    break;
  }

  return `${[header, ...chain].map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function findSavedSessionFile(fromDir) {
  const direct = join(fromDir, 'session.jsonl');
  if (existsSync(direct)) return direct;
  const sessionsDir = join(fromDir, 'sessions');
  if (!existsSync(sessionsDir)) return null;
  const files = readdirSync(sessionsDir, { recursive: true })
    .filter((f) => String(f).endsWith('.jsonl'))
    .sort();
  return files.length ? join(sessionsDir, files[0]) : null;
}

/**
 * Execute counterfactual finish arms starting from a saved F0 snapshot (`f0.patch` + Pi session JSONL).
 */
export async function branchFinishFromRun(input) {
  const options = {
    arms: [...BRANCH_FINISH_ARMS],
    secondModel: null,
    thinking: null,
    modulator: null,
    modulatorRef: 'HEAD',
    modulatorStacks: 'auto',
    timeoutMin: 0,
    maxRunCostUsd: null,
    sandbox: true,
    pi: 'pi',
    piAgentDir: process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'),
    onLog: console.log,
    ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
  };

  const unknown = options.arms.filter((a) => !BRANCH_FINISH_ARMS.includes(a));
  if (!options.arms.length || unknown.length) {
    throw new Error(`Choose branch-finish arms from ${BRANCH_FINISH_ARMS.join(', ')}. Got: ${options.arms.join(', ')}`);
  }

  const fromDir = resolve(options.fromRunDir);
  const sourceResultPath = join(fromDir, 'result.json');
  const sourceResult = existsSync(sourceResultPath) ? readJson(sourceResultPath) : {};
  const taskName = options.taskName ?? sourceResult.task;
  const model = options.model ?? sourceResult.model;
  if (!taskName) throw new Error('branch-finish requires --task <name> or a source result.json with "task"');

  const f0PatchPath = existsSync(join(fromDir, 'state', 'f0.patch'))
    ? join(fromDir, 'state', 'f0.patch')
    : join(fromDir, 'f0.patch');
  if (!existsSync(f0PatchPath)) {
    throw new Error(`No pre-finish f0.patch found in ${fromDir} (run source build with Modulator active first)`);
  }

  const { suiteDir: rawSuiteDir, tasksPath } = resolveSuitePaths(options.suiteDir);
  const suiteDir = realpathSync(rawSuiteDir);
  const manifest = readJson(tasksPath);
  const task = manifest.tasks.find((t) => t.name === taskName);
  if (!task) throw new Error(`Task "${taskName}" not found in ${tasksPath}`);

  const needsLiveRun = options.arms.some((a) => a !== 'f0-no-intervention');
  const sessionSourcePath = findSavedSessionFile(fromDir);
  if (needsLiveRun && !sessionSourcePath) {
    throw new Error(`No saved Pi session JSONL found in ${fromDir}. Run the source build with --preserve-session.`);
  }
  if (needsLiveRun && !options.modulator) {
    throw new Error('--modulator <checkout> is required for live counterfactual finish arms');
  }
  if (needsLiveRun && !model) {
    throw new Error('--model <provider/model> is required when source result.json omits "model"');
  }

  mkdirSync(options.outDir, { recursive: true });
  const outDir = realpathSync(options.outDir);
  const f0Grade = gradePatch({ suiteDir, taskName: task.name, patchPath: f0PatchPath });

  const f0SnapFile = join(fromDir, 'state', 'f0-snapshot.json');
  const f0SnapRecord = existsSync(f0SnapFile) ? readJson(f0SnapFile) : null;
  const leafId = sourceResult.f0Snapshot?.leafId ?? f0SnapRecord?.leaf_id ?? null;
  const truncatedSessionText = sessionSourcePath
    ? truncatePiSessionToLeaf(readFileSync(sessionSourcePath, 'utf8'), leafId)
    : null;

  const root = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'branch-f0-')));
  const results = [];
  try {
    let modulatorDir = null;
    if (needsLiveRun) {
      const commit = execFileSync('git', ['-C', resolve(options.modulator), 'rev-parse', '--verify', `${options.modulatorRef}^{commit}`], {
        env: GIT_ENV, encoding: 'utf8',
      }).trim();
      modulatorDir = join(root, 'modulator');
      exportCleanBase(resolve(options.modulator), modulatorDir, { ref: commit });
    }

    const piCommand = needsLiveRun
      ? resolve(execFileSync('sh', ['-c', 'command -v -- "$1"', 'sh', options.pi], { encoding: 'utf8' }).trim())
      : null;
    const piExecutable = piCommand ? realpathSync(piCommand) : null;
    const logins = needsLiveRun
      ? [model, ...(options.secondModel ? [options.secondModel] : [])].map((m) =>
          readProviderLogin({ provider: m.split('/')[0], agentDir: options.piAgentDir }))
      : [];

    for (const arm of options.arms) {
      const armOut = join(outDir, arm);
      mkdirSync(armOut, { recursive: true });
      copyFileSync(f0PatchPath, join(armOut, 'f0.patch'));

      if (arm === 'f0-no-intervention') {
        copyFileSync(f0PatchPath, join(armOut, 'candidate.patch'));
        const f0Transition = computeF0Transition(f0Grade, f0Grade);
        const rec = {
          task: task.name,
          arm,
          model: model ?? null,
          exitReason: 'completed',
          outcome: f0Grade.outcome === 'invalid' ? 'invalid' : f0Grade.ok ? 'passed' : 'failed',
          pass: f0Grade.outcome === 'invalid' ? null : Boolean(f0Grade.ok),
          graderPassed: Boolean(f0Grade.ok),
          costUsd: 0,
          wallMs: 0,
          turns: 0,
          f0Grade,
          grade: f0Grade,
          f0Transition,
        };
        writeJson(join(armOut, 'result.json'), rec);
        results.push(rec);
        continue;
      }

      // Use a canonical `run/work` slot inside `root` sequentially so every branched arm
      // shares the exact same working-directory path for KV-cache prefix stability.
      const runDir = join(root, 'canonical-run');
      const snapshotGit = `${runDir}.git`;
      const rawEvents = `${runDir}.jsonl`;
      rmSync(runDir, { recursive: true, force: true });
      rmSync(snapshotGit, { recursive: true, force: true });
      rmSync(rawEvents, { force: true });
      mkdirSync(runDir, { recursive: true });

      const work = join(runDir, 'work');
      const stateDir = join(runDir, 'state');
      const sessionsDir = join(runDir, 'sessions');
      mkdirSync(join(runDir, 't'));
      mkdirSync(stateDir);
      mkdirSync(sessionsDir);

      const { excludes } = createTaskCheckout({ suiteDir, task, destDir: work });
      const snapshot = ['--git-dir', snapshotGit];
      execFileSync('git', ['clone', '-q', '--bare', '--no-hardlinks', work, snapshotGit], { env: GIT_ENV });
      execFileSync('git', [...snapshot, 'config', 'core.bare', 'false'], { env: GIT_ENV });
      execFileSync('git', [...snapshot, 'config', 'core.worktree', work], { env: GIT_ENV });
      execFileSync('git', [...snapshot, 'read-tree', 'HEAD'], { env: GIT_ENV });
      mkdirSync(join(snapshotGit, 'info'), { recursive: true });
      writeFileSync(join(snapshotGit, 'info', 'exclude'), `${excludes}\nnode_modules/\n__pycache__/\n.modulator/\n`);

      if (readFileSync(f0PatchPath, 'utf8').trim().length > 0) {
        const applied = applyPatchFile(work, f0PatchPath);
        if (applied.status !== 0) throw new Error(`Failed to apply f0.patch for ${arm}: ${applied.stderr}`);
      }

      const forkedSessionFile = join(sessionsDir, 'f0-branch.jsonl');
      writeFileSync(forkedSessionFile, truncatedSessionText, { mode: 0o600 });

      const agentDir = join(runDir, 'agent');
      writeAgentDir(agentDir, logins);
      const binDir = join(runDir, 'bin');
      mkdirSync(binDir);
      writeFileSync(join(binDir, 'pi'), `#!/bin/sh\nexec '${piCommand.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o755 });

      let specPath = null;
      if (task.spec) {
        specPath = join(runDir, 'spec.md');
        copyFileSync(resolve(suiteDir, task.spec), specPath);
        chmodSync(specPath, 0o444);
      }

      const mapping = BRANCH_ARM_TO_INVOCATION[arm];
      const { args, env } = buildPiInvocation({
        arm: mapping.piArm,
        role: 'build',
        model,
        secondModel: options.secondModel,
        thinking: options.thinking ?? sourceResult.thinking ?? null,
        prompt: mapping.prompt,
        specPath,
        modulatorDir,
        modulatorStacks: options.modulatorStacks,
        stateDir,
        sessionFile: forkedSessionFile,
        sandboxed: options.sandbox,
      });
      Object.assign(env, prepareElixirHome({ workDir: runDir }));

      const protectedPaths = [root, suiteDir, outDir, realpathSync(resolve(suiteDir, task.repo)), realpathSync(options.piAgentDir)];
      // Allow runDir inside protected root by denying sibling directories only
      const denyPaths = [suiteDir, outDir, realpathSync(resolve(suiteDir, task.repo)), realpathSync(options.piAgentDir)];
      const piInv = { command: piCommand, args };
      const cmd = options.sandbox
        ? sandboxCommand({
            ...piInv,
            workDir: runDir,
            allowReadPaths: [piCommand, piExecutable, modulatorDir],
            extraDenyPaths: denyPaths,
            metadataPaths: [root],
          })
        : piInv;

      const run = await runAgent({
        ...cmd,
        cwd: work,
        env: buildOfflineAgentEnv({
          workDir: runDir,
          agentDir,
          stateDir,
          pathPrefix: [binDir, ...projectBins(work)],
          extraEnv: { ...env, PWD: work, GIT_TERMINAL_PROMPT: '0' },
        }),
        runDir,
        stdoutFile: rawEvents,
        timeoutMs: options.timeoutMin * 60_000,
        watchdog: createWatchdog({ maxCostUsd: options.maxRunCostUsd, limits: WATCHDOG_LIMITS }),
      });

      execFileSync('git', [...snapshot, 'add', '-A'], { env: GIT_ENV });
      const finalPatch = execFileSync('git', [...snapshot, 'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD'], {
        env: GIT_ENV, maxBuffer: Infinity,
      });
      const candidatePatchPath = join(armOut, 'candidate.patch');
      writeFileSync(candidatePatchPath, finalPatch);
      if (existsSync(stateDir)) cpSync(stateDir, join(armOut, 'state'), { recursive: true });
      if (existsSync(rawEvents)) copyFileSync(rawEvents, join(armOut, 'events.jsonl'));

      const grade = gradePatch({ suiteDir, taskName: task.name, patchPath: candidatePatchPath });
      const f0Transition = computeF0Transition(f0Grade, grade);
      const finished = run.code === 0 && !run.timedOut && !run.stopped;
      const outcome = grade.outcome === 'invalid' ? 'invalid' : grade.ok && finished ? 'passed' : 'failed';
      const rec = {
        task: task.name,
        arm,
        model,
        exitReason: run.timedOut ? 'timeout' : run.stopped?.reason ?? (run.code === 0 ? 'completed' : 'nonzero_exit'),
        outcome,
        pass: outcome === 'invalid' ? null : outcome === 'passed',
        graderPassed: Boolean(grade.ok),
        wallMs: run.wallMs,
        f0Grade,
        grade,
        f0Transition,
      };
      writeJson(join(armOut, 'result.json'), rec);
      options.onLog(`${task.name} · ${arm}: ${rec.outcome} (rescued: ${f0Transition?.checksRescued.length ?? 0}, spoiled: ${f0Transition?.checksSpoiled.length ?? 0})`);
      results.push(rec);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  return { task: task.name, f0Grade, results };
}
