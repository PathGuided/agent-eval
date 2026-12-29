// Counterfactual finish-state branching (`agent-eval branch-finish`).
// Reconstructs the pre-finish F0 working tree and Pi session leaf from a saved run
// (`--preserve-session`), executes matched finish treatments from that identical state,
// and grades both F0 and each branch's final patch offline.

import { execFileSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exportCleanBase, resolveSuitePaths } from '../preflight/preflight.mjs';
import { gradePatch } from './grader.mjs';
import { modelName, readProviderLogin } from './pi-arms.mjs';
import { computeF0Transition, runOne } from './run-suite.mjs';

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

function parseSession(text) {
  return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/** Keep only the conversation leading to the recorded pre-finish leaf. */
export function truncatePiSessionToLeaf(sessionJsonlText, leafId) {
  return sessionPrefix(parseSession(sessionJsonlText), leafId);
}

function sessionPrefix(entries, leafId) {
  const header = entries.find((entry) => entry.type === 'session');
  if (!header) throw new Error('Invalid Pi session JSONL: missing session header');
  const byId = new Map(entries.filter((e) => e.type !== 'session' && e.id).map((e) => [e.id, e]));
  if (!leafId || !byId.has(leafId)) throw new Error('Missing F0 leaf in Pi session');

  const chain = [];
  const seen = new Set();
  for (let id = leafId; id; ) {
    const entry = byId.get(id);
    if (!entry || seen.has(id)) throw new Error('Broken parent chain for F0 leaf');
    seen.add(id);
    chain.push(entry);
    id = entry.parentId;
  }

  // Walk backwards so a partially answered batch drops the whole interrupted
  // turn, including its results and any interleaved session metadata.
  const answered = new Set();
  const prefix = [];
  for (const entry of chain) {
    const message = entry.message;
    if (message?.role === 'toolResult') answered.add(message.toolCallId);
    if (message?.role === 'assistant' && Array.isArray(message.content) &&
        message.content.some((block) => block.type === 'toolCall' && !answered.has(block.id))) {
      prefix.length = 0;
      answered.clear();
      continue;
    }
    prefix.push(entry);
  }
  return `${[header, ...prefix.reverse()].map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function savedPrefix(fromDir, leafId) {
  if (!leafId) throw new Error('Live finish arms require a recorded F0 leaf');
  const direct = join(fromDir, 'session.jsonl');
  const files = existsSync(direct) ? [direct] : [];
  const sessionsDir = join(fromDir, 'sessions');
  if (existsSync(sessionsDir)) {
    for (const name of readdirSync(sessionsDir, { recursive: true })) {
      if (name.endsWith('.jsonl')) files.push(join(sessionsDir, name));
    }
  }
  let prefix = null;
  for (const file of files) {
    const entries = parseSession(readFileSync(file, 'utf8'));
    if (!entries.some((entry) => entry.type !== 'session' && entry.id === leafId)) continue;
    if (prefix) throw new Error('Multiple saved Pi sessions contain the F0 leaf');
    prefix = sessionPrefix(entries, leafId);
  }
  if (!prefix) throw new Error('No saved Pi session contains the F0 leaf. Run the source build with --preserve-session.');
  return prefix;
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
  if (needsLiveRun && task.image) {
    throw new Error('Live branch-finish arms do not support task images. Use f0-no-intervention for offline grading.');
  }
  if (needsLiveRun && !options.modulator) {
    throw new Error('--modulator <checkout> is required for live counterfactual finish arms');
  }
  if (needsLiveRun && !model) {
    throw new Error('--model <provider/model> is required when source result.json omits "model"');
  }

  let session = null;
  if (needsLiveRun) {
    const snapshotPath = join(fromDir, 'state', 'f0-snapshot.json');
    const leafId = sourceResult.f0Snapshot?.leafId ?? (existsSync(snapshotPath) && readJson(snapshotPath).leaf_id);
    session = savedPrefix(fromDir, leafId);
  }

  mkdirSync(options.outDir, { recursive: true });
  const outDir = realpathSync(options.outDir);
  const f0Grade = gradePatch({ suiteDir, taskName: task.name, patchPath: f0PatchPath });

  const root = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'branch-f0-')));
  const results = [];
  try {
    let batch;
    if (needsLiveRun) {
      const commit = execFileSync('git', ['-C', resolve(options.modulator), 'rev-parse', '--verify', `${options.modulatorRef}^{commit}`], {
        env: GIT_ENV, encoding: 'utf8',
      }).trim();
      const modulatorDir = join(root, 'modulator');
      exportCleanBase(resolve(options.modulator), modulatorDir, { ref: commit });
      const piCommand = resolve(execFileSync('sh', ['-c', 'command -v -- "$1"', 'sh', options.pi], { encoding: 'utf8' }).trim());
      const models = new Set([model, options.secondModel && modelName(options.secondModel)].filter(Boolean));
      const logins = new Map([...models].map((name) => [
        name, readProviderLogin({ provider: name.split('/')[0], agentDir: options.piAgentDir }),
      ]));
      batch = {
        suiteDir, outDir, root, modulatorDir, modulatorCommit: commit, logins,
        piCommand, piExecutable: realpathSync(piCommand), piAgentDir: realpathSync(options.piAgentDir),
        images: new Map(), signal: new AbortController().signal, onLog: options.onLog,
      };
    }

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

      const { piArm, prompt } = BRANCH_ARM_TO_INVOCATION[arm];
      const result = await runOne({
        entry: { task: { ...task, prompt }, arm: piArm, repeat: 1 },
        batch, dir: armOut,
        options: { ...options, model, thinking: options.thinking ?? sourceResult.thinking ?? null, keep: false },
        replay: { patchPath: join(armOut, 'f0.patch'), session },
      });
      const grade = result.infraError ? null : gradePatch({
        suiteDir, taskName: task.name, patchPath: join(armOut, 'candidate.patch'),
      });
      const f0Transition = computeF0Transition(f0Grade, grade);
      const outcome = !grade || grade.outcome === 'invalid' ? 'invalid'
        : grade.ok && result.exitReason === 'completed' ? 'passed' : 'failed';
      const rec = {
        ...result, arm, outcome,
        pass: outcome === 'invalid' ? null : outcome === 'passed',
        graderPassed: grade?.ok ?? null,
        f0Grade, grade, f0Transition,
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
