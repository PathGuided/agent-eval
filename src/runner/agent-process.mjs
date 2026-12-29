// Start an agent, wait for it without a default time limit, and leave nothing running.

import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { watchOutput } from './watchdog.mjs';

const run = promisify(execFile);
const OUTPUT = { maxBuffer: 256 * 1024 * 1024 };

/** Processes started for a run, including ones that left its process group. They inherit its TMPDIR. */
async function runProcesses(runDir) {
  const { stdout } = await run('ps', ['axeww', '-o', 'pid=,command='], OUTPUT);
  const pids = stdout.split('\n').filter((line) => line.includes(`${runDir}/`)).map((line) => Number.parseInt(line, 10));
  if (process.platform !== 'darwin') return pids;
  // macOS hides the environment of its own programs, such as sleep, so look at working folders too.
  // lsof exits 1 when it could not read every process.
  const folders = await run('lsof', ['-w', '-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'], OUTPUT).catch((error) => error);
  let pid = null;
  for (const line of String(folders.stdout ?? '').split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith(`n${runDir}/`)) pids.push(pid);
  }
  return pids;
}

async function signalRun(child, runDir, signal) {
  for (const pid of [-child.pid, ...(await runProcesses(runDir))]) {
    try {
      process.kill(pid, signal);
    } catch {
      // It has already ended.
    }
  }
}

/**
 * @param {{ command: string, args: string[], cwd: string, env: object, runDir: string, stdoutFile: string, timeoutMs?: number, watchdog?: object, watchIntervalMs?: number, signal?: AbortSignal }} options
 *   `runDir` must be in the agent's environment, so that its processes can be found. `watchdog` can end the run
 *   early. See `createWatchdog`. The result then holds its verdict in `stopped`.
 */
export async function runAgent({ command, args, cwd, env, runDir, stdoutFile, activityPaths = [], timeoutMs = 0, watchdog, watchIntervalMs, signal }) {
  const started = performance.now();
  const fd = openSync(stdoutFile, 'w');
  let child;
  try {
    child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, 'pipe'] });
  } finally {
    closeSync(fd);
  }
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });

  let timedOut = false;
  let stopped = null;
  // Join shutdown before returning. The next finish treatment reuses runDir.
  let shutdown;
  const terminate = async () => {
    await signalRun(child, runDir, 'SIGTERM');
    await sleep(2000);
    await signalRun(child, runDir, 'SIGKILL');
  };
  const stop = () => {
    shutdown ??= terminate();
  };
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs)
    : null;
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
  const ended = new AbortController();
  const watching = watchdog && watchOutput(stdoutFile, watchdog, { signal: ended.signal, intervalMs: watchIntervalMs, activityPaths }).then((verdict) => {
    if (!verdict || timedOut || signal?.aborted) return;
    stopped = verdict;
    if (!ended.signal.aborted) stop();
  });

  try {
    const [code, exitSignal] = await new Promise((resolve, reject) => {
      child.once('error', reject);
      // Not "close": a process the agent left running can hold stderr open.
      child.once('exit', (...result) => resolve(result));
    });
    const wallMs = Math.round(performance.now() - started);
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    ended.abort();
    await watching;
    if (shutdown) await shutdown;
    else await signalRun(child, runDir, 'SIGKILL');
    return { code, signal: exitSignal, timedOut, stopped, stderr, wallMs };
  } finally {
    ended.abort();
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    child.stderr.destroy();
  }
}
