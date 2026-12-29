// End a run that can no longer succeed, or that passed its own spending limit. There is no limit on how
// long a run may take: slow work is not a fault. The limits are high, so that a run which still makes
// progress is left alone.

import { open, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

export const WATCHDOG_LIMITS = {
  /** Minutes without any part of a reply from the model. */
  silentMin: 30,
  /** Minutes without output from a command. A long test run can be silent, for example when it is piped to `tail`. */
  silentToolMin: 180,
  /** The same tool call, with the same arguments, failing this many times in a row. */
  sameFailedCall: 20,
  /** Replies in a row that failed or held neither text nor a tool call. */
  emptyReplies: 15,
  /** Replies in a row that the provider refused because of the login or the balance. */
  refusedReplies: 3,
};

const REFUSED = /\b40[123]\b|unauthorized|forbidden|payment required|invalid.{0,10}api.?key|insufficient.{0,20}(balance|credit|quota|funds)|(balance|credits?|quota).{0,20}(exhausted|exceeded|too low)/i;
export const CONTEXT_FULL = /context.{0,20}(length|window|limit|overflow)|maximum.{0,20}tokens|prompt is too long/i;

/**
 * Follow the events of one run. `read(line)` takes one line of Pi's output and `idle(ms)` the time without
 * any. Both return null, or `{ reason, detail }` when the run should end.
 */
export function createWatchdog({ maxCostUsd = null, limits = WATCHDOG_LIMITS } = {}) {
  let costUsd = 0;
  let emptyReplies = 0;
  let lastReplyFailed = false;
  let refusedReplies = 0;
  let failedCall = null;
  let failedCalls = 0;
  const calls = new Map();
  const running = new Map();

  const readReply = ({ stopReason, errorMessage, content, usage }) => {
    costUsd += usage?.cost?.total ?? 0;
    if (maxCostUsd !== null && costUsd > maxCostUsd) {
      return { reason: 'run_cost_cap', detail: `This run cost $${costUsd.toFixed(3)}, above its limit of $${maxCostUsd}` };
    }
    const failed = stopReason === 'error';
    lastReplyFailed = failed;
    const blocks = Array.isArray(content) ? content : [];
    for (const block of blocks) if (block?.type === 'toolCall') calls.set(block.id, JSON.stringify([block.name, block.arguments]));
    refusedReplies = failed && REFUSED.test(errorMessage ?? '') ? refusedReplies + 1 : 0;
    if (refusedReplies >= limits.refusedReplies) {
      return { reason: 'fatal_provider_error', detail: `The provider refused ${refusedReplies} requests in a row: ${errorMessage}` };
    }
    const empty = !blocks.some((block) => block?.type === 'toolCall' || (block?.type === 'text' && block.text?.trim()));
    emptyReplies = failed || empty ? emptyReplies + 1 : 0;
    if (emptyReplies >= limits.emptyReplies) {
      return {
        reason: 'degenerate_loop',
        detail: `${emptyReplies} replies in a row failed or were empty`,
        providerFailed: failed && !CONTEXT_FULL.test(errorMessage ?? ''),
      };
    }
    return null;
  };

  const readToolResult = ({ toolCallId, toolName, isError }) => {
    const call = calls.get(toolCallId) ?? toolCallId;
    calls.delete(toolCallId);
    failedCalls = !isError ? 0 : call === failedCall ? failedCalls + 1 : 1;
    failedCall = isError ? call : null;
    if (failedCalls < limits.sameFailedCall) return null;
    return { reason: 'degenerate_loop', detail: `The same ${toolName} call failed ${failedCalls} times in a row` };
  };

  return {
    read(line) {
      if (!line || line.startsWith('{"type":"message_update"')) return null;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return null; // Pi can print plain text before its first event.
      }
      // Pi reports a failed message before announcing a retry of the same request.
      // Undo only that failure's loop count. Spending and refusal limits apply to every attempt.
      if (event?.type === 'auto_retry_start' && lastReplyFailed) {
        emptyReplies--;
        lastReplyFailed = false;
      }
      if (event?.type === 'tool_execution_start') running.set(event.toolCallId, event.toolName);
      if (event?.type === 'tool_execution_end') running.delete(event.toolCallId);
      if (event?.type !== 'message_end') return null;
      if (event.message?.role === 'assistant') return readReply(event.message);
      return event.message?.role === 'toolResult' ? readToolResult(event.message) : null;
    },
    idle(ms) {
      // A completion tool can wait on a model. Only shell commands need the long window.
      const command = [...running.values()].includes('bash');
      const minutes = command ? (limits.silentToolMin ?? limits.silentMin) : limits.silentMin;
      if (ms < minutes * 60_000) return null;
      return {
        reason: 'stalled_no_activity',
        detail: `No output for ${minutes} minutes while ${running.size ? 'a tool ran' : 'waiting for the model'}`,
        toolRunning: running.size > 0,
      };
    },
  };
}

/** Follow the file until a verdict. On exit, drain the remaining output before returning. */
export async function watchOutput(path, watchdog, { signal, intervalMs = 5000, activityPaths = [] }) {
  const file = await open(path, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(1024 * 1024);
  const lastMtime = new Map();
  let rest = '';
  let idleMs = 0;
  let last = performance.now();
  try {
    for (;;) {
      // Only an EOF read started after exit is final. Pi may exit during an earlier read.
      const exited = signal.aborted;
      let received = false;
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        received = true;
        const lines = (rest + decoder.write(buffer.subarray(0, bytesRead))).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          const verdict = watchdog.read(line);
          if (verdict) return verdict;
        }
      }
      for (const activityPath of activityPaths) {
        const info = await stat(activityPath).catch(() => null);
        const previous = lastMtime.get(activityPath);
        // Baseline existing files on startup. A first write after absence is progress.
        if (info && previous !== undefined && info.mtimeMs > previous) received = true;
        lastMtime.set(activityPath, info?.mtimeMs ?? -Infinity);
      }
      if (exited) return watchdog.read(rest + decoder.end());
      if (signal.aborted) continue;
      const now = performance.now();
      // A computer that slept or stopped this process does not count as silence of the agent.
      idleMs = received ? 0 : idleMs + Math.min(now - last, 2 * intervalMs);
      last = now;
      const verdict = watchdog.idle(idleMs);
      if (verdict) return verdict;
      await new Promise((done) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          done();
        };
        const timer = setTimeout(finish, intervalMs);
        signal.addEventListener('abort', finish);
      });
    }
  } finally {
    await file.close();
  }
}
