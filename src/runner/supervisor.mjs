// Runs one grader command for `runGrader`, which blocks in spawnSync and so cannot do this itself.
// Usage: node supervisor.mjs <caller-pid> <timeout-ms, 0 for none> [--cancel-file path] <command> [args...]
// The command gets its own process group. The group is killed when the command ends, when the time
// limit passes, on Ctrl+C, and when the calling process dies. Prints one JSON result on stdout.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const OUTPUT_TAIL_BYTES = 16 * 1024 * 1024;
const [callerPid, limit, ...args] = process.argv.slice(2);
const cancelFile = args[0] === '--cancel-file' ? args.splice(0, 2)[1] : null;
const command = args.shift();
// The caller may already have died while Node was starting this supervisor.
const parent = Number(callerPid);
if (process.ppid !== parent) process.exit(1);
const result = { status: null, signal: null, timed_out: false, error: null };

if (cancelFile && existsSync(cancelFile)) {
  console.log(JSON.stringify({ ...result, error: 'Cancelled', stdout: '', stderr: '' }));
  process.exit(0);
}

const child = spawn(command, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

function killGroup() {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Every process in the group has already ended.
  }
}

// Read all output, so a chatty grader never blocks, but keep only the end: the grade line comes last.
function keepTail(stream) {
  const chunks = [];
  let bytes = 0;
  stream.on('data', (chunk) => {
    chunks.push(chunk);
    bytes += chunk.length;
    while (bytes - chunks[0].length >= OUTPUT_TAIL_BYTES) bytes -= chunks.shift().length;
  });
  return () => Buffer.concat(chunks).toString('utf8');
}
const stdout = keepTail(child.stdout);
const stderr = keepTail(child.stderr);

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  process.stdout.write(JSON.stringify({ ...result, stdout: stdout(), stderr: stderr() }), () => process.exit(0));
}

child.once('error', (err) => {
  result.error = err.message;
  finish();
});
child.once('exit', (status, signal) => {
  Object.assign(result, { status, signal });
  killGroup();
  // A process that left the group can hold the pipes open. Do not wait for it.
  setTimeout(finish, 2000);
});
child.once('close', finish);

if (Number(limit) > 0) {
  setTimeout(() => {
    result.timed_out = child.exitCode === null && child.signalCode === null;
    killGroup();
  }, Number(limit));
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    killGroup();
    if (cancelFile) result.error = 'Cancelled';
    else process.exit(1);
  });
}
setInterval(() => {
  if (cancelFile && existsSync(cancelFile)) {
    result.error = 'Cancelled';
    killGroup();
    return;
  }
  if (process.ppid === parent) return;
  killGroup();
  process.exit(1);
}, 1000);
