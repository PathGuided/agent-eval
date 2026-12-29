import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { createWatchdog, watchOutput } from '../src/runner/watchdog.mjs';

// node --test test/watchdog.test.mjs
const reply = (message) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }], ...message } });
const failedReply = (errorMessage) => reply({ stopReason: 'error', content: [], errorMessage });
const call = (command, isError = true) => [
  reply({ content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: { command } }] }),
  JSON.stringify({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'c', toolName: 'bash', isError } }),
];
const times = (count, ...lines) => Array.from({ length: count }, () => lines).flat(2);
/** The reason that ended the run and how many lines it took, or null. */
function watch(lines, options) {
  const watchdog = createWatchdog(options);
  for (const [index, line] of lines.entries()) {
    const verdict = watchdog.read(line);
    if (verdict) return [verdict.reason, index + 1];
  }
  return null;
}

it('ends a run on the same failing call, but not on different or passing ones', () => {
  assert.deepEqual(watch(times(30, call('make'))), ['degenerate_loop', 40]);
  assert.equal(watch(times(30, call('make'), call('make test'))), null);
  assert.equal(watch([...times(19, call('make')), ...call('make', false), ...times(19, call('make'))]), null);
  assert.equal(watch(times(30, call('make', false))), null);
});

it('ends a run on empty or failed replies in a row, but not when one of them has content', () => {
  const empty = reply({ content: [{ type: 'thinking', thinking: 'hm' }] });
  assert.deepEqual(watch([...times(7, empty), ...times(8, failedReply('503 overloaded'))]), ['degenerate_loop', 15]);
  assert.equal(watch([...times(14, empty), reply({}), ...times(14, empty)]), null);
});

// node --test --test-name-pattern='Pi retries' test/watchdog.test.mjs
it('allows recovery after 20 Pi retries without resetting the empty reply limit', () => {
  const retries = Array.from({ length: 20 }, (_, i) => [
    failedReply('429 temporarily rate-limited upstream'),
    JSON.stringify({ type: 'auto_retry_start', attempt: i + 1, maxAttempts: 20 }),
  ]).flat();
  const empty = reply({ content: [] });
  assert.equal(watch([...retries, reply({})]), null);
  assert.deepEqual(watch([...times(7, empty), ...retries, ...times(8, empty)]), ['degenerate_loop', 55]);
});

it('ends a run when the provider keeps refusing the login or the balance, but not on a passing fault', () => {
  for (const error of ['402 Payment Required', '401: invalid api key', 'Insufficient credits']) {
    assert.deepEqual(watch(times(5, failedReply(error))), ['fatal_provider_error', 3], error);
  }
  assert.equal(watch(times(5, failedReply('429 rate limited'))), null);
  assert.equal(watch([...times(2, failedReply('403')), reply({}), ...times(2, failedReply('403'))]), null);
});

it('ends a run above its own spending limit, and has no such limit unless one is set', () => {
  const paid = times(5, reply({ usage: { cost: { total: 0.5 } } }));
  assert.deepEqual(watch(paid, { maxCostUsd: 1 }), ['run_cost_cap', 3]);
  assert.equal(watch(paid), null);
});

it('gives a silent tool more time than a silent model', () => {
  const watchdog = createWatchdog();
  const minutes = (count) => watchdog.idle(count * 60_000);
  assert.equal(minutes(29), null);
  assert.deepEqual([minutes(30).reason, minutes(30).toolRunning], ['stalled_no_activity', false]);
  watchdog.read(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c' }));
  assert.equal(minutes(179), null);
  assert.deepEqual([minutes(180).reason, minutes(180).toolRunning], ['stalled_no_activity', true]);
  watchdog.read(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'review', toolName: 'modulator_complete_build' }));
  assert.equal(minutes(30), null);
  watchdog.read(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c' }));
  assert.equal(minutes(30).toolRunning, true);
  watchdog.read(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'review' }));
  assert.equal(minutes(30).toolRunning, false);
});

it('uses the original silence limit for commands when a custom configuration omits the new limit', () => {
  const watchdog = createWatchdog({ limits: { silentMin: 1 } });
  watchdog.read(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c' }));
  assert.equal(watchdog.idle(59_999), null);
  assert.equal(watchdog.idle(60_000).toolRunning, true);
});

it('counts subsession heartbeat updates as live activity while an in-process review or witness check runs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'watchdog-heartbeat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stdoutFile = join(dir, 'events.jsonl');
  const heartbeatFile = join(dir, 'heartbeat');
  writeFileSync(stdoutFile, JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c', toolName: 'modulator_complete_build' }) + '\n');

  const watchdog = createWatchdog({ limits: { silentMin: 0.001, silentToolMin: 0.002 } });
  const idle = [];
  const stalled = await watchOutput(stdoutFile, {
    read: watchdog.read,
    idle(ms) {
      idle.push(ms);
      // Write after specific polls so the test does not race a separate timer.
      if (idle.length === 2) writeFileSync(heartbeatFile, '1');
      if (idle.length === 4) utimesSync(heartbeatFile, new Date(), new Date(Date.now() + 5000));
      return watchdog.idle(ms);
    },
  }, { signal: AbortSignal.timeout(3000), intervalMs: 10, activityPaths: [heartbeatFile] });
  assert.deepEqual(idle.slice(0, 5).map(ms => ms === 0), [true, false, true, false, true]);
  assert.equal(stalled?.reason, 'stalled_no_activity');
  assert.equal(stalled?.toolRunning, true);
  assert.ok(idle.at(-1) >= 60);
});
