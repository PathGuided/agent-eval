// An end-to-end check that costs nothing: one p2-default-pack build in the real sandbox, with a real
// Pi and Modulator, and a local server that plays the model. It skips unless these are given:
//   AGENT_EVAL_MODULATOR      a Modulator checkout (AGENT_EVAL_MODULATOR_REF selects a commit, default HEAD)
//   AGENT_EVAL_PI             Pi as installed by npm, where the sandbox can read it (default: `pi` on PATH)
//   AGENT_EVAL_PI_ON_PATH=1   leave `pi` on the run's PATH, to measure a Modulator that starts a second Pi
// Run: AGENT_EVAL_MODULATOR=../modulator node --test test/modulator-review.test.mjs

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { requireMemoryLimit } from '../src/runner/memory-limit.mjs';
import { runSuite } from '../src/runner/run-suite.mjs';
import { requireSandbox } from '../src/runner/sandbox.mjs';

const { AGENT_EVAL_MODULATOR: modulator, AGENT_EVAL_MODULATOR_REF: modulatorRef, AGENT_EVAL_PI: piName = 'pi' } = process.env;

function findPi() {
  try {
    return realpathSync(execFileSync('sh', ['-c', 'command -v -- "$1"', 'sh', piName], { encoding: 'utf8' }).trim());
  } catch {
    return null;
  }
}

function skipReason() {
  if (!modulator) return 'set AGENT_EVAL_MODULATOR to a Modulator checkout';
  if (!/\.[cm]?js$/.test(findPi() ?? '')) return 'needs Pi as installed by npm: put it on PATH or set AGENT_EVAL_PI';
  try {
    requireSandbox();
  } catch (error) {
    return error.message;
  }
  return false;
}

// Every Node process of a run notes itself and, at its end, its peak memory. On Linux that includes the
// peak of its cgroup, which holds the whole run when a memory limit is set.
const PROBE = `
import { appendFileSync, readFileSync } from 'node:fs';
const log = process.env.MODULATOR_STATE_DIR + '/node-processes.jsonl';
const note = (row) => { try { appendFileSync(log, JSON.stringify({ pid: process.pid, ...row }) + '\\n'); } catch {} };
note({ script: process.argv[1] });
process.on('exit', () => {
  let cgroupPeak;
  try {
    const group = /^0::(.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))[1];
    cgroupPeak = Number(readFileSync('/sys/fs/cgroup' + group + '/memory.peak', 'utf8'));
  } catch {}
  note({ maxRssKb: process.resourceUsage().maxRSS, cgroupPeak });
});
`;

/** Stands in for Pi's command: the same Pi, offline, with the probe, and by default without any `pi` on PATH. */
function piWrapper(entry) {
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  const hidePi = process.env.AGENT_EVAL_PI_ON_PATH ? '' : `
kept=
IFS=:
for dir in $PATH; do [ -x "$dir/pi" ] || kept="$kept\${kept:+:}$dir"; done
unset IFS
export PATH="$kept"`;
  return `#!/bin/sh${hidePi}
export PI_OFFLINE=1
export NODE_OPTIONS=${quote(`--import=data:text/javascript;base64,${Buffer.from(PROBE).toString('base64')}`)}
exec ${quote(process.execPath)} ${quote(entry)} "$@"
`;
}

const ADDED = 'module.exports = (a, b) => a + b;';
// Tokens of one request to the stub, different for each side so that the totals show what was counted.
const BUILD_TOKENS = { prompt_tokens: 1000, completion_tokens: 10 };
const REVIEW_TOKENS = { prompt_tokens: 70_000, completion_tokens: 300 };
const PRICE = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }; // US dollars per million tokens

/** The next step of the builder or the reviewer, told apart by the tools that Pi offers it. */
function reply({ tools = [], messages }, requests) {
  const offered = new Set(tools.map((tool) => tool.function.name));
  const reviewer = offered.has('modulator_review_diff');
  const answered = messages.filter((message) => message.role === 'tool').length;
  const call = (name, args) => ({ reviewer, name, args });
  if (requests > 12) return { reviewer }; // Something is wrong. Stop instead of looping.
  if (reviewer) {
    if (!answered) return call('modulator_review_diff', {});
    return call('modulator_complete_review', { verdict: 'pass', findings: [], summary: 'Adds the two numbers.' });
  }
  if (!answered) return call('write', { path: 'calc.cjs', content: `${ADDED}\n` });
  return call('modulator_complete_build', { summary: 'calc.cjs returns the sum of its arguments.' });
}

/** An OpenAI-compatible server that streams one tool call for each request. */
async function startModel() {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const received = JSON.parse(body);
    const { reviewer, name, args } = reply(received, requests.length + 1);
    requests.push({ reviewer, messages: received.messages });
    const usage = reviewer ? REVIEW_TOKENS : BUILD_TOKENS;
    const delta = name
      ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: 'Stopped.' };
    const chunk = (fields) => `data: ${JSON.stringify({ id: `r${requests.length}`, object: 'chat.completion.chunk', created: 0, model: 'model', ...fields })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      chunk({ choices: [{ index: 0, delta, finish_reason: null }] }) +
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }] }) +
      chunk({ choices: [], usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } }) +
      'data: [DONE]\n\n',
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function memoryLimitWorks() {
  try {
    requireMemoryLimit();
    return true;
  } catch {
    return false;
  }
}

it('reviews a default-pack build inside the sandbox, in the one Pi process', { skip: skipReason() }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'modulator-review-test-')));
  const model = await startModel();
  try {
    const repo = join(root, 'suite', 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    writeFileSync(join(repo, 'calc.cjs'), 'module.exports = () => 0;\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    writeFileSync(join(root, 'suite', 'grader.cjs'), `
const ok = require(process.cwd() + '/calc.cjs')(2, 3) === 5;
require('fs').writeFileSync(process.env.AB_CHECK_REPORT, JSON.stringify({ passed: Number(ok), total: 1, checks: [{ id: 'sum', ok }] }));
process.exitCode = ok ? 0 : 1;`);
    writeFileSync(join(root, 'suite', 'tasks.json'), JSON.stringify({
      suite_id: 's', suite_version: '1',
      tasks: [{ name: 'add', repo: 'repo', prompt: 'Make calc.cjs return the sum of its arguments.', grader_file: 'grader.cjs', expected_check_ids: ['sum'] }],
    }));

    const piAgentDir = join(root, 'pi-config');
    mkdirSync(piAgentDir);
    writeFileSync(join(piAgentDir, 'auth.json'), JSON.stringify({ stub: { type: 'api_key', key: 'stub-key' } }));
    writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify({
      providers: { stub: { baseUrl: model.baseUrl, api: 'openai-completions', models: [{ id: 'model', cost: PRICE }] } },
    }));

    const entry = findPi();
    const wrapper = join(root, 'pi');
    writeFileSync(wrapper, piWrapper(entry), { mode: 0o755 });

    const memoryGb = memoryLimitWorks() ? 4 : 0;
    const out = join(root, 'out');
    const { results: [result] } = await runSuite({
      suite: join(root, 'suite'), out, model: 'stub/model', arms: ['p2-default-pack'],
      modulator: resolve(modulator), modulatorRef, pi: wrapper, piAgentDir, memoryGb, onLog: (line) => t.diagnostic(line),
      timeoutMin: 3, // The stub answers at once, so a longer run is stuck.
    });

    const state = join(out, 'add', 'p2-default-pack-1', 'state');
    const jsonl = (name) => readFileSync(join(state, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const rows = jsonl('ab-build.jsonl');
    const processes = jsonl('node-processes.jsonl');
    const pis = processes.filter((row) => row.script === entry);
    const ends = pis.map(({ pid }) => processes.find((row) => row.pid === pid && row.maxRssKb)).filter(Boolean);
    t.diagnostic(`Pi processes: ${pis.length}; peak RSS of each: ${ends.map((row) => `${Math.round(row.maxRssKb / 1024)} MB`).join(', ')}`);
    const cgroupPeak = Math.max(0, ...ends.map((row) => row.cgroupPeak ?? 0));
    if (memoryGb && cgroupPeak) t.diagnostic(`Peak memory of the whole run (memory.peak): ${Math.round(cgroupPeak / 1024 ** 2)} MB`);

    const why = JSON.stringify({ error: result.errorMessage, finish: rows.filter((row) => row.type === 'finish') });
    assert.equal(result.exitReason, 'completed', why);
    assert.equal(result.pass, true, why);
    assert.deepEqual(result.modulatorReviews, ['pass'], why);

    const reviewRequests = model.requests.filter((request) => request.reviewer);
    const buildRequests = model.requests.length - reviewRequests.length;
    // The reviewer's diff tool read the builder's change from its copy.
    const diff = reviewRequests.at(-1).messages.find((message) => message.role === 'tool');
    assert.match(JSON.stringify(diff.content), /\+module\.exports = \(a, b\) => a \+ b;/);

    const spend = (tokens, count) => (count * (tokens.prompt_tokens * PRICE.input + tokens.completion_tokens * PRICE.output)) / 1e6;
    const [review, ...more] = rows.filter((row) => row.type === 'review');
    assert.equal(more.length, 0);
    assert.equal(review.verdict, 'pass');
    assert.equal(review.usage.input_tokens, reviewRequests.length * REVIEW_TOKENS.prompt_tokens);
    assert.equal(review.usage.output_tokens, reviewRequests.length * REVIEW_TOKENS.completion_tokens);
    assert.equal(review.usage.spend_usd.toFixed(6), spend(REVIEW_TOKENS, reviewRequests.length).toFixed(6));
    // The result counts the builder's requests and the reviewer's, each once.
    assert.equal(result.inputTokens, buildRequests * BUILD_TOKENS.prompt_tokens + review.usage.input_tokens);
    assert.equal(result.outputTokens, buildRequests * BUILD_TOKENS.completion_tokens + review.usage.output_tokens);
    assert.equal(result.costUsd.toFixed(6), (spend(BUILD_TOKENS, buildRequests) + spend(REVIEW_TOKENS, reviewRequests.length)).toFixed(6));

    assert.equal(pis.length, 1, 'Modulator started another Pi process for its review');
  } finally {
    model.server.closeAllConnections();
    model.server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
