import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildOfflineEnv, runPreflight } from '../src/preflight/preflight.mjs';
import { gradePatch } from '../src/runner/index.mjs';

const BIN_CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-eval.mjs');
const REPORT = `
const ok = require('fs').readFileSync('a.txt', 'utf8') === 'new\\n';
require('fs').writeFileSync(process.env.AB_CHECK_REPORT, JSON.stringify({ passed: Number(ok), total: 1, checks: [{ id: 'c', ok }] }));
process.exitCode = ok ? 0 : 1;
`;

let root;
let repo;
let patchPath;

function git(...args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    encoding: 'utf8',
  });
}

function writeTask(task) {
  writeFileSync(
    join(root, 'tasks.json'),
    JSON.stringify({ suite_id: 's', tasks: [{ name: 't', repo: 'repo', reference_patch: 'p.patch', ...task }] }),
  );
}

function useGrader(code) {
  writeFileSync(join(root, 'grader.cjs'), code);
  writeTask({ grader_file: 'grader.cjs' });
}

const grade = (options = {}) => gradePatch({ suiteDir: root, taskName: 't', patchPath, ...options });

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition) {
  for (let i = 0; i < 100 && !condition(); i += 1) await sleep(50);
  return condition();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-eval-limits-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'a.txt'), 'old\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  writeFileSync(join(repo, 'a.txt'), 'new\n');
  patchPath = join(root, 'p.patch');
  writeFileSync(patchPath, git('diff'));
  git('checkout', '--', 'a.txt');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('grader process handling', () => {
  it('passes a correct patch when the grader prints more than 1 MB', () => {
    useGrader(`process.stdout.write('x'.repeat(3 * 1024 * 1024) + '\\n');${REPORT}`);
    const verdict = grade();
    assert.equal(verdict.outcome, 'passed');
    assert.equal(verdict.ok, true);
  });

  it('reports a grader stopped by an explicit limit as invalid and leaves no process behind', async () => {
    const pidFile = join(root, 'pid');
    writeTask({ check: `sleep 60 & echo $! > '${pidFile}'; wait` });
    const verdict = grade({ timeoutMs: 1000 });
    assert.equal(verdict.outcome, 'invalid');
    assert.equal(verdict.reason, 'grader-timeout');
    assert.equal(verdict.ok, false);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.equal(await waitUntil(() => !isRunning(pid)), true);
  });

  it('returns when the grader exits and stops a server it left running', async () => {
    const pidFile = join(root, 'pid');
    useGrader(`
      const server = require('child_process').spawn('sleep', ['60'], { stdio: 'inherit' });
      server.unref();
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(server.pid));${REPORT}`);
    const verdict = grade();
    assert.equal(verdict.outcome, 'passed');
    assert.ok(verdict.duration_ms < 30_000, `took ${verdict.duration_ms} ms`);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.equal(await waitUntil(() => !isRunning(pid)), true);
  });

  it('skips launch when the caller died before supervisor startup', () => {
    const supervisor = fileURLToPath(new URL('../src/runner/supervisor.mjs', import.meta.url));
    const marker = join(root, 'started');
    // Supply a different caller PID to simulate reparenting without racing Node startup.
    const result = spawnSync(process.execPath, [supervisor, String(process.ppid), '0', 'touch', marker]);
    assert.equal(result.status, 1, result.stderr.toString());
    assert.equal(existsSync(marker), false);
  });

  it('stops the grader when the calling process is killed', async () => {
    const pidFile = join(root, 'pid');
    writeTask({ check: `echo $$ > '${pidFile}'; sleep 60` });
    const cli = spawn(process.execPath, [BIN_CLI, 'grade', '--suite', root, '--task', 't', '--patch', patchPath], {
      stdio: 'ignore',
    });
    assert.equal(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''), true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    cli.kill('SIGKILL');
    assert.equal(await waitUntil(() => !isRunning(pid)), true);
  });

  it('rejects a time limit that is not a whole number of milliseconds', () => {
    useGrader(REPORT);
    for (const timeoutMs of [Number.NaN, -1, 1.5, 2 ** 31]) assert.throws(() => grade({ timeoutMs }), RangeError);
  });
});

describe('grader environment', () => {
  it('gives each grader its own temporary folder and removes it', () => {
    const seen = join(root, 'seen.txt');
    useGrader(`
const fs = require('fs'), path = require('path'), os = require('os');
const fixed = path.join(os.tmpdir(), 'agent-eval-fixed-name');
fs.appendFileSync(${JSON.stringify(seen)}, os.tmpdir() + '\\n');
if (fs.existsSync(fixed)) throw new Error('found a file of another grader');
fs.writeFileSync(fixed, '');
${REPORT}`);
    runPreflight({ suiteDir: root, repeats: 1, writeReceipts: false });
    assert.equal(grade().outcome, 'passed');
    const folders = readFileSync(seen, 'utf8').trim().split('\n');
    assert.equal(new Set(folders).size, 3);
    assert.ok(folders.every((folder) => !existsSync(folder)));
  });

  const saved = {};
  function setEnv(name, value) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete saved[name];
    }
  });

  it('withholds credentials from the grader unless extraEnv passes them', () => {
    setEnv('OPENROUTER_API_KEY', 'fake');
    useGrader(`if (process.env.OPENROUTER_API_KEY) throw new Error('leaked');${REPORT}`);
    assert.equal(grade().outcome, 'passed');
    assert.equal(grade({ extraEnv: { OPENROUTER_API_KEY: 'fake' } }).outcome, 'failed');
  });

  it('separates credential names from similar ordinary names', () => {
    const secret = ['GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NPM_CONFIG__AUTH', 'PGPASSWORD', 'DATABASE_URL', 'SSH_AUTH_SOCK'];
    const ordinary = ['KEYBOARD', 'TOKENIZERS_PARALLELISM', 'GOPATH', 'NODE_PATH', 'GIT_AUTHOR_NAME', 'LANG'];
    for (const name of [...secret, ...ordinary]) setEnv(name, 'x');
    const env = buildOfflineEnv();
    assert.deepEqual(secret.filter((name) => name in env), []);
    assert.deepEqual(ordinary.filter((name) => !(name in env)), []);
  });

  it('applies the patch when the temp folder is inside a Git repository', () => {
    useGrader(REPORT);
    const nested = join(repo, 'tmp');
    mkdirSync(nested);
    setEnv('TMPDIR', nested);
    assert.equal(grade().outcome, 'passed');
  });

  it('ignores a repository location inherited from a Git hook', () => {
    useGrader(REPORT);
    setEnv('GIT_DIR', join(root, 'missing.git'));
    assert.equal(grade().outcome, 'passed');
  });

  it('applies the reference patch in preflight when the temp folder is inside a Git repository', () => {
    useGrader(REPORT);
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'tmp\n');
    mkdirSync(join(repo, 'tmp'));
    setEnv('TMPDIR', join(repo, 'tmp'));
    const { receipts } = runPreflight({ suiteDir: root, repeats: 1, writeReceipts: false });
    assert.equal(receipts.tasks[0].oracle_pass.passed, 1);
  });
});
