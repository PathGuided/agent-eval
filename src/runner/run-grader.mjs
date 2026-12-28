import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { limitMemory, memoryLimitEnv } from './memory-limit.mjs';

const SUPERVISOR = fileURLToPath(new URL('./supervisor.mjs', import.meta.url));
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Check a time limit in milliseconds. `null`, `undefined` and 0 mean no limit.
 * @param {number | null | undefined} timeoutMs
 * @returns {number} 0 for no limit
 */
export function normalizeTimeoutMs(timeoutMs) {
  const value = timeoutMs ?? 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be a whole number of milliseconds from 0 (no limit) to ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

/**
 * Run a grader command and wait for it. There is no time limit unless `timeoutMs` sets one, and no
 * limit on output. Processes the grader leaves behind are killed.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string>, timeoutMs?: number | null, memoryGb?: number, cancelFile?: string }} options
 * @returns {{ status: number | null, signal: string | null, timed_out: boolean, error: string | null, stdout: string, stderr: string }}
 */
export function runGrader(command, args, { cwd, env, timeoutMs, cancelFile, memoryGb = 0 }) {
  const limit = normalizeTimeoutMs(timeoutMs);
  const grader = memoryGb ? limitMemory({ command, args }, memoryGb) : { command, args };
  const argsForSupervisor = [SUPERVISOR, String(process.pid), String(limit)];
  if (cancelFile) argsForSupervisor.push('--cancel-file', cancelFile);
  const res = spawnSync(process.execPath, [...argsForSupervisor, grader.command, ...grader.args], {
    cwd,
    env: memoryGb ? { ...env, ...memoryLimitEnv() } : env,
    encoding: 'utf8',
    maxBuffer: Infinity,
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error(`Grader supervisor failed: ${res.error?.message || res.stderr || `exit ${res.status}`}`);
  }
  return JSON.parse(res.stdout);
}
