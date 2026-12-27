// Memory limits for agent runs and graders, through systemd scopes on Linux.

import { spawnSync } from 'node:child_process';

// Not from PATH: agents can write to some folders on it, and this command runs outside their sandbox. OOMPolicy=continue: the default ends the whole run.
const MEMORY_SCOPE = Object.freeze([
  '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--property=MemorySwapMax=0', '--property=OOMPolicy=continue',
]);
const LITERAL_ARGS_OPTION = '--expand-environment=no';
let supportsLiteralArgs;

/**
 * Limit the memory of a command and everything it starts. Beyond the limit, Linux kills the largest process
 * in this group and no other, so a run's broken script cannot take memory from the other runs.
 *
 * @param {{ command: string, args: string[] }} invocation
 * @param {number} memoryGb
 */
export function limitMemory({ command, args }, memoryGb) {
  const [systemdRun, ...options] = MEMORY_SCOPE;
  // Older systemd versions may lack this option. Their scopes already pass arguments literally.
  supportsLiteralArgs ??= spawnSync(systemdRun, [LITERAL_ARGS_OPTION, '--version'], { env: {} }).status === 0;
  if (supportsLiteralArgs) options.push(LITERAL_ARGS_OPTION);
  return {
    command: systemdRun,
    // systemd-run needs these variables to find the user's systemd. The agent does not.
    args: [...options, `--property=MemoryMax=${Math.round(memoryGb * 1024)}M`, '--',
      '/usr/bin/env', '-u', 'XDG_RUNTIME_DIR', '-u', 'DBUS_SESSION_BUS_ADDRESS', command, ...args],
  };
}

/** The variables that `limitMemory` needs in the environment of its command. */
export const memoryLimitEnv = () => ({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` });

/** Say what is missing if this system cannot limit the memory of a run. */
export function requireMemoryLimit(platform = process.platform) {
  if (platform !== 'linux') throw new Error('--memory-gb needs Linux with systemd.');
  // A scope can start successfully even if its user manager cannot apply MemoryMax.
  const readScopeLimit = String.raw`
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const group = readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(\/[^\n]*)/m)?.[1];
    if (!group) throw new Error('No cgroup v2 scope is available.');
    process.stdout.write(readFileSync(join('/sys/fs/cgroup', group, 'memory.max'), 'utf8'));
  `;
  const { command, args } = limitMemory({ command: process.execPath, args: ['-e', readScopeLimit] }, 1);
  const probe = spawnSync(command, args, { encoding: 'utf8', env: memoryLimitEnv() });
  if (probe.status !== 0) {
    throw new Error(`--memory-gb uses systemd-run --user, which does not work here: ${(probe.stderr || probe.error?.message || '').trim()}`);
  }
  if (probe.stdout.trim() !== String(1024 ** 3)) {
    throw new Error('--memory-gb needs a systemd user scope that enforces its cgroup v2 memory limit.');
  }
}
