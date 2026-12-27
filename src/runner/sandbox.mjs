// Sandboxes for agent runs (macOS sandbox-exec, Linux bubblewrap), offline agent environment builder,
// and filtered provider-credential `agentDir` helper.
// Zero hardcoded usernames or personal local paths; derives defaults from `os.homedir()`.
// Pure ESM, zero external dependencies.

import { spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { OFFLINE_ENV_DEFAULTS } from '../preflight/preflight.mjs';

const READ_ONLY_TOOLCHAIN_INSTALLS = Object.freeze([
  '.composer/vendor', '.dotnet', '.luarocks', '.local/share/powershell/Modules',
]);

/**
 * Folders in the home folder that agents can use: language toolchains and their package caches.
 * Everything else in the home folder is blocked, so a new private folder needs no rule of its own.
 */
export const TOOLCHAIN_SUBPATHS = Object.freeze([
  '.asdf', '.bun', '.cargo', '.gradle', '.hex', '.m2/repository', '.mix', '.npm',
  '.nuget/packages', '.nvm', '.pyenv', '.rbenv', '.rustup', '.sdkman', '.volta', 'go/bin', 'go/pkg',
  '.cache/composer', '.cache/go-build', '.cache/node-gyp', '.cache/pip', '.cache/pnpm', '.cache/rebar3', '.cache/uv',
  '.local/bin', '.local/share/mise', '.local/share/pnpm', '.local/share/uv',
  // Keep Composer's global configuration and PowerShell's command history outside the sandbox.
  '.composer/cache', ...READ_ONLY_TOOLCHAIN_INSTALLS,
  'Library/Caches/composer', 'Library/Caches/go-build', 'Library/Caches/node-gyp', 'Library/Caches/pip', 'Library/Caches/pnpm',
  'Library/Caches/typescript', 'Library/pnpm',
]);

/** Files and folders inside those that hold registry logins or private keys. */
const TOOLCHAIN_SECRETS = Object.freeze([
  '.cargo/credentials', '.cargo/credentials.toml', '.dotnet/corefx', '.gradle/gradle.properties',
  '.hex/hex.config', '.luarocks/upload_config.lua',
]);

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
// Not from PATH: agents can write to some folders on it, and this command runs outside their sandbox.
const BWRAP = '/usr/bin/bwrap';
const BWRAP_BASE = Object.freeze(['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc']);

/** The Linux system folders an agent can read. /home, /root, /run, /srv, /tmp, /var and the rest do not exist for it. */
const LINUX_SYSTEM_PATHS = Object.freeze([
  '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/nix', '/sys',
]);

// The host still looks up commands such as ps and git after an agent exits.
// Share writes only to package caches, never to the surrounding tool installations.
const LINUX_WRITABLE_CACHES = new Set([
  '.cargo/registry', '.cargo/git', '.composer/cache', '.gradle/caches', '.m2/repository', '.npm/_cacache',
  '.nuget/packages', 'go/pkg', '.cache/composer', '.cache/go-build', '.cache/node-gyp', '.cache/pip', '.cache/pnpm', '.cache/rebar3', '.cache/uv',
]);

const SAFE_PASSTHROUGH_ENV = Object.freeze(['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'JAVA_HOME']);

/**
 * Folders an agent cannot read or change by default: the home folder and both temporary folders,
 * where other runs, graders and tools leave their files.
 *
 * @param {string} [homeDir]
 * @returns {string[]}
 */
export function defaultDenyPaths(homeDir = homedir()) {
  return [...new Set([resolve(homeDir), '/private/tmp', realpathSync(tmpdir())])];
}

/**
 * Escape a filesystem path for safe inclusion inside a Seatbelt SBPL quoted string.
 * Rejects NUL bytes and newlines to prevent profile injection.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapeSeatbeltString(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError('escapeSeatbeltString: expected non-empty path string');
  }
  if (/[\0\r\n]/.test(value)) {
    throw new RangeError('escapeSeatbeltString: path must not contain NUL or newline characters');
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function subpathRule(p) {
  return `(subpath "${escapeSeatbeltString(resolve(p))}")`;
}

// A blocked file reads as missing (error 2, "no such file"). Tools go on without a settings file that is
// missing, but many stop at one they may not open: Git does when a caller clears GIT_CONFIG_GLOBAL.
// A blocked folder reads as not permitted. esbuild lists every folder above a project, and cannot find
// the project's own files when one of those folders seems to be missing.
const deny = (rules) => `(deny file-read* ${rules} (with errno 2))` +
  `(deny file-read* (require-all (vnode-type DIRECTORY) (require-any ${rules})))(deny file-write* ${rules})`;

/**
 * Build a macOS `sandbox-exec` Seatbelt profile isolating an agent run to `workDir`.
 *
 * Later rules win, so the order is: block the default folders, allow the toolchains inside them,
 * protect read-only installations, block secrets and `extraDenyPaths`, then allow `workDir`.
 * Names, sizes and dates in the default folders stay visible because tools check the folders
 * above their own. Contents and listings stay hidden.
 *
 * @param {object} options
 * @param {string} options.workDir Disposable per-run directory
 * @param {string[]} [options.allowReadPaths] Additional read-only subpaths (e.g., harness snapshot)
 * @param {string[]} [options.denyPaths] Folders to block (defaults to `defaultDenyPaths(homeDir)`)
 * @param {string[]} [options.extraDenyPaths] More folders to block, even inside a toolchain folder
 * @param {string} [options.homeDir] Override `os.homedir()` for testing or cross-host config
 * @returns {string}
 */
export function buildSeatbeltProfile({
  workDir,
  allowReadPaths = [],
  denyPaths = null,
  extraDenyPaths = [],
  homeDir = homedir(),
} = {}) {
  if (typeof workDir !== 'string' || !workDir.trim()) {
    throw new TypeError('buildSeatbeltProfile: workDir is required');
  }
  const resolvedHome = resolve(homeDir);
  const inHome = (subpaths) => subpaths.map((path) => subpathRule(join(resolvedHome, path))).join(' ');
  const denied = (denyPaths ?? defaultDenyPaths(resolvedHome)).map(subpathRule).join(' ');
  return [
    '(version 1)(allow default)',
    denied && `${deny(denied)}(allow file-read-metadata ${denied})`,
    `(allow file-read* file-write* ${inHome(TOOLCHAIN_SUBPATHS)})`,
    `(deny file-write* ${inHome(READ_ONLY_TOOLCHAIN_INSTALLS)})`,
    deny([inHome(TOOLCHAIN_SECRETS), ...extraDenyPaths.map(subpathRule)].join(' ')),
    // Apple's compiler tools keep one lookup file here, whatever TMPDIR says, and warn on each call without it.
    `(allow file-read* file-write* (prefix "${escapeSeatbeltString(join(realpathSync(tmpdir()), 'xcrun_db'))}"))`,
    `(allow file-read* file-write* ${subpathRule(workDir)})`,
    ...allowReadPaths.map((path) => `(allow file-read* ${subpathRule(path)})`),
  ].filter(Boolean).join('');
}

const isInside = (folder, path) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);

/**
 * Build `bwrap` arguments that isolate an agent run to `workDir` on Linux.
 *
 * The agent gets a file tree that holds only what is listed here, so everything else is missing, not
 * just blocked. That includes sockets: through the one of systemd or Docker, a program outside the
 * sandbox would read any file for the agent. Rules that only limit file access do not stop that.
 *
 * @param {object} options
 * @param {string} options.workDir Disposable per-run directory
 * @param {string[]} [options.allowReadPaths] More files or folders to read, even inside a blocked one
 * @param {string[]} [options.extraDenyPaths] Folders to block, even inside a system or toolchain folder
 * @param {string} [options.homeDir] Override `os.homedir()` for testing
 * @returns {string[]}
 */
export function buildBubblewrapArgs({ workDir, allowReadPaths = [], extraDenyPaths = [], homeDir = homedir() } = {}) {
  if (typeof workDir !== 'string' || !workDir.trim()) {
    throw new TypeError('buildBubblewrapArgs: workDir is required');
  }
  const args = [...BWRAP_BASE];
  const shown = [];
  const masked = [];
  const real = (path) => realpathSync(path);
  const existing = (paths) => paths.filter((path) => existsSync(path));
  const denied = existing(extraDenyPaths).map(real);

  const show = (flag, path, source = real(path)) => {
    if (denied.some((folder) => isInside(folder, source))) return;
    args.push(flag, source, path);
    shown.push({ source, path });
  };
  // A folder can be shown at a path that differs from its real one, so hide each blocked path where it appears.
  const mask = (paths, places) => {
    for (const blocked of existing(paths).map(real)) {
      for (const { source, path } of places) {
        if (!isInside(source, blocked)) continue;
        const target = join(path, relative(source, blocked));
        if (masked.includes(target)) continue;
        if (statSync(blocked).isDirectory()) {
          args.push('--tmpfs', target);
          masked.push(target);
        } else {
          args.push('--dev-bind', '/dev/null', target);
        }
      }
    }
  };

  const home = resolve(homeDir);
  for (const path of existing(LINUX_SYSTEM_PATHS)) show('--ro-bind', path);
  mask([home, tmpdir(), ...denied], shown);
  args.push('--proc', '/proc', '--dev', '/dev');
  const system = shown.length;
  const hostBins = (process.env.PATH ?? '').split(':').map((dir) => existsSync(dir) ? real(dir) : resolve(dir));
  // Mount parents first so a cache inside a read-only toolchain can still take writes.
  for (const name of new Set([...TOOLCHAIN_SUBPATHS, ...LINUX_WRITABLE_CACHES])) {
    const path = join(home, name);
    if (!existsSync(path)) continue;
    const source = real(path);
    // Never follow a cache link into a different host folder or grant writes to a PATH entry.
    if (LINUX_WRITABLE_CACHES.has(name) && source !== join(real(home), name)) continue;
    const writable = LINUX_WRITABLE_CACHES.has(name) && !hostBins.some((dir) => isInside(source, dir));
    show(writable ? '--bind' : '--ro-bind', path, source);
  }
  mask([...TOOLCHAIN_SECRETS.map((name) => join(home, name)), ...denied], shown.slice(system));

  // Name lookup needs this file, which is often a link into /run.
  for (const path of ['/etc/resolv.conf', ...allowReadPaths]) {
    if (!existsSync(path)) continue;
    const visible = (file) => shown.some((place) => isInside(place.path, file)) && !masked.some((folder) => isInside(folder, file));
    const source = real(path);
    if (!visible(source)) {
      args.push('--ro-bind', source, source);
      shown.push({ source, path: source });
    }
    if (resolve(path) !== source && !visible(resolve(path))) args.push('--symlink', source, resolve(path));
  }
  args.push('--bind', resolve(workDir), resolve(workDir));
  // Last, because the steps above create folders in these.
  for (const path of ['/', ...masked]) args.push('--remount-ro', path);
  return args;
}

/** Name the sandbox this system has, or say what is missing. */
export function requireSandbox(platform = process.platform) {
  if (platform === 'darwin' && existsSync(SANDBOX_EXEC)) return 'macOS sandbox-exec';
  if (platform === 'linux') {
    const probe = spawnSync(BWRAP, [...BWRAP_BASE, '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '/usr/bin/true'], { encoding: 'utf8' });
    if (probe.status === 0) return 'Linux bubblewrap';
    const reason = probe.error?.code === 'ENOENT' ? `${BWRAP} is not installed` : `${BWRAP} does not work here: ${(probe.stderr || probe.error?.message || '').trim()}`;
    throw new Error(`Runs are isolated with bubblewrap, and ${reason}. See "Linux setup" in docs/running-benchmarks.md.`);
  }
  throw new Error('This system has no sandbox that runs can use. Isolate the whole command yourself, for example in a container, and pass --no-sandbox.');
}

/**
 * Wrap a command so that it runs in this system's sandbox.
 *
 * @param {object} options `workDir`, `allowReadPaths`, `extraDenyPaths` and `homeDir`, as above
 * @param {string[]} [options.metadataPaths] Blocked folders whose names, sizes and dates stay visible on macOS
 * @returns {{ command: string, args: string[] }}
 */
export function sandboxCommand({ command, args = [], metadataPaths = [], ...options }) {
  if (process.platform === 'linux') return { command: BWRAP, args: [...buildBubblewrapArgs(options), '--', command, ...args] };
  const profile = buildSeatbeltProfile(options) + metadataPaths.map((path) => `(allow file-read-metadata ${subpathRule(path)})`).join('');
  return { command: SANDBOX_EXEC, args: ['-p', profile, command, ...args] };
}

// Not from PATH, for the same reason as BWRAP. OOMPolicy=continue: the default ends the whole run.
const MEMORY_SCOPE = Object.freeze([
  '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--property=MemorySwapMax=0', '--property=OOMPolicy=continue',
]);

/**
 * Limit the memory of a command and everything it starts. Beyond the limit, Linux kills the largest process
 * in this group and no other, so a run's broken script cannot take memory from the other runs.
 *
 * @param {{ command: string, args: string[] }} invocation
 * @param {number} memoryGb
 */
export function limitMemory({ command, args }, memoryGb) {
  const [systemdRun, ...options] = MEMORY_SCOPE;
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

/**
 * Build a minimal, secret-scrubbed offline environment for an isolated agent subprocess.
 * Only forwards non-secret shell basics (`HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TERM`, `JAVA_HOME`)
 * and binds per-run caches, `TMPDIR`, `PI_CODING_AGENT_DIR`, and offline package flags.
 *
 * @param {object} options
 * @param {string} options.workDir Disposable per-run directory
 * @param {string} [options.agentDir] Filtered agent config dir (defaults to `<workDir>/agent`)
 * @param {string} [options.stateDir] Optional state dir (defaults to `<workDir>/state`)
 * @param {string[]} [options.pathPrefix] Additional PATH prefixes prepended before defaults
 * @param {Record<string, string>} [options.extraEnv] Additional explicit environment variables
 * @param {Record<string, string>} [options.sourceEnv] Source env to read basic shell vars from (defaults to `process.env`)
 * @param {string} [options.homeDir] Override `os.homedir()`
 * @returns {Record<string, string>}
 */
export function buildOfflineAgentEnv({
  workDir,
  agentDir = null,
  stateDir = null,
  pathPrefix = [],
  extraEnv = {},
  sourceEnv = process.env,
  homeDir = homedir(),
} = {}) {
  if (typeof workDir !== 'string' || !workDir.trim()) {
    throw new TypeError('buildOfflineAgentEnv: workDir is required');
  }
  const resolvedHome = resolve(homeDir);
  const resolvedWork = resolve(workDir);

  const env = {};
  for (const key of SAFE_PASSTHROUGH_ENV) {
    if (sourceEnv[key] != null) env[key] = sourceEnv[key];
  }
  if (!env.HOME) env.HOME = resolvedHome;

  const pathParts = [
    ...pathPrefix,
    join(resolvedHome, '.cargo', 'bin'),
    join(resolvedHome, '.local', 'bin'),
    '/opt/homebrew/bin',
    // A shell stops at a program it finds but cannot open, so leave out the folders the sandbox blocks.
    ...(sourceEnv.PATH || '/usr/bin:/bin').split(':').filter((dir) => !dir.startsWith(`${resolvedHome}/`) ||
      TOOLCHAIN_SUBPATHS.some((path) => `${dir}/`.startsWith(`${join(resolvedHome, path)}/`))),
  ].filter(Boolean);

  Object.assign(env, {
    PATH: pathParts.join(':'),
    TMPDIR: join(resolvedWork, 't'),
    PI_CODING_AGENT_DIR: agentDir ? resolve(agentDir) : join(resolvedWork, 'agent'),
    MODULATOR_STATE_DIR: stateDir ? resolve(stateDir) : join(resolvedWork, 'state'),
    MODULATOR_USER_CONFIG: '',
    // The sandbox blocks the user's own settings, and Git and npm stop when they cannot read them.
    GIT_CONFIG_GLOBAL: '/dev/null',
    npm_config_userconfig: '/dev/null',
    XDG_CONFIG_HOME: join(resolvedWork, 'config'),
    GOCACHE: join(resolvedWork, 'gocache'),
    GOMODCACHE: join(resolvedHome, 'go', 'pkg', 'mod'),
    CARGO_TARGET_DIR: join(resolvedWork, 'cargo_target'),
    ...OFFLINE_ENV_DEFAULTS,
    ...extraEnv,
  });
  return env;
}

/**
 * Copy the user's Hex and Mix folders into a run, without the Hex login, and return the variables that
 * select the copies. An agent can then install packages, `hex` and `rebar3` without changing the originals.
 *
 * @param {{ workDir: string, homeDir?: string }} options
 * @returns {{ HEX_HOME: string, MIX_HOME: string }}
 */
export function prepareElixirHome({ workDir, homeDir = homedir() }) {
  const copy = (name) => {
    const target = join(resolve(workDir), name);
    mkdirSync(target, { recursive: true });
    const source = join(resolve(homeDir), `.${name}`);
    if (existsSync(source)) {
      cpSync(realpathSync(source), target, {
        recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: (path) => basename(path) !== 'hex.config',
      });
    }
    return target;
  };
  return { HEX_HOME: copy('hex'), MIX_HOME: copy('mix') };
}

/**
 * Create a disposable `agentDir` containing ONLY the allowlisted provider credentials from
 * `<srcAgentDir>/auth.json` (written mode `0600`) plus optional non-secret model catalog files.
 * Fails closed if no allowlisted provider entry exists in the source `auth.json`.
 *
 * @param {object} options
 * @param {string} [options.srcAgentDir] Defaults to `<os.homedir()>/.pi/agent`
 * @param {string} options.dstAgentDir Destination disposable directory
 * @param {string | string[]} options.allowProviders Provider key(s) to keep (e.g. `['openrouter']`)
 * @param {string[]} [options.copyFiles] Non-secret companion files to copy if present
 * @param {string} [options.homeDir] Override `os.homedir()`
 * @returns {{ agentDir: string, providers: string[], copiedFiles: string[] }}
 */
export function prepareFilteredAgentDir({
  srcAgentDir = null,
  dstAgentDir,
  allowProviders,
  copyFiles = ['models.json', 'models-store.json'],
  homeDir = homedir(),
} = {}) {
  if (typeof dstAgentDir !== 'string' || !dstAgentDir.trim()) {
    throw new TypeError('prepareFilteredAgentDir: dstAgentDir is required');
  }
  const providersList = Array.isArray(allowProviders)
    ? allowProviders
    : typeof allowProviders === 'string' && allowProviders.trim()
      ? [allowProviders.trim()]
      : [];
  if (providersList.length === 0) {
    throw new TypeError('prepareFilteredAgentDir: allowProviders must specify at least one provider key');
  }

  const allowedSet = new Set(providersList);
  const resolvedSrc = srcAgentDir ? resolve(srcAgentDir) : join(resolve(homeDir), '.pi', 'agent');
  const resolvedDst = resolve(dstAgentDir);
  const srcAuthPath = join(resolvedSrc, 'auth.json');

  if (!existsSync(srcAuthPath)) {
    throw new Error(`Source auth.json not found: ${srcAuthPath}`);
  }

  const parsed = JSON.parse(readFileSync(srcAuthPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed auth.json at ${srcAuthPath}: expected JSON object`);
  }

  const filtered = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (allowedSet.has(key)) {
      filtered[key] = value;
    }
  }
  const keptProviders = Object.keys(filtered);
  if (keptProviders.length === 0) {
    throw new Error(
      `No matching provider credentials found in ${srcAuthPath} for allowProviders=[${providersList.join(', ')}]`,
    );
  }

  mkdirSync(resolvedDst, { recursive: true });
  const dstAuthPath = join(resolvedDst, 'auth.json');
  writeFileSync(dstAuthPath, JSON.stringify(filtered, null, 2), { encoding: 'utf8', mode: 0o600 });
  chmodSync(dstAuthPath, 0o600);

  const copiedFiles = [];
  for (const filename of copyFiles) {
    const srcFile = join(resolvedSrc, filename);
    if (existsSync(srcFile)) {
      copyFileSync(srcFile, join(resolvedDst, filename));
      copiedFiles.push(filename);
    }
  }

  return {
    agentDir: resolvedDst,
    providers: keptProviders,
    copiedFiles,
  };
}
