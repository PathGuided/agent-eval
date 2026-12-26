// Reusable macOS Seatbelt sandbox profile builder, offline agent environment builder,
// and filtered provider-credential `agentDir` helper.
// Zero hardcoded usernames or personal local paths; derives defaults from `os.homedir()`.
// Pure ESM, zero external dependencies.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OFFLINE_ENV_DEFAULTS } from '../preflight/preflight.mjs';

/**
 * Default paths relative to `os.homedir()` denied for reads inside agent sandboxes
 * to prevent accidental leakage of benchmarks, credentials, or sibling runs.
 */
export const DEFAULT_DENY_READ_SUBPATHS = Object.freeze([
  '.agents',
  'Documents',
  '.local/share/pathguided',
  '.local/state',
  '.claude',
  '.codex',
  '.gemini',
  '.ssh',
  '.aws',
  '.config',
  '.pi/agent/sessions',
  '.cache/spec-gym',
  '.Trash',
  'Backups',
  '.specs',
  'specs',
  '.worktrees',
  'conductor',
]);

const SAFE_PASSTHROUGH_ENV = Object.freeze(['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM']);

/**
 * Expand default deny-read paths relative to the supplied `homeDir` (plus `/private/tmp`).
 *
 * @param {string} [homeDir]
 * @returns {string[]}
 */
export function defaultDenyReadPaths(homeDir = homedir()) {
  const base = resolve(homeDir);
  return [...DEFAULT_DENY_READ_SUBPATHS.map((sub) => join(base, sub)), '/private/tmp'];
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

/**
 * Build a macOS `sandbox-exec` Seatbelt profile isolating an agent run to `workDir`.
 *
 * - Denies reads under `denyReadPaths` (defaults to `defaultDenyReadPaths(homeDir)`)
 * - Denies writes under `denyWritePaths` (defaults to `[join(homeDir, 'Documents'), '/private/tmp']`)
 * - Allows metadata reads on `/private/tmp` so tools can traverse temp directories
 * - Allows read + write strictly under `workDir`
 * - Allows read-only access under optional `allowReadPaths` (e.g., an immutable package snapshot)
 *
 * @param {object} options
 * @param {string} options.workDir Disposable per-run directory
 * @param {string[]} [options.allowReadPaths] Additional read-only subpaths (e.g., harness snapshot)
 * @param {string[]} [options.denyReadPaths] Custom deny-read paths (defaults to `defaultDenyReadPaths`)
 * @param {string[]} [options.extraDenyReadPaths] Additional paths appended to `denyReadPaths`
 * @param {string[]} [options.denyWritePaths] Custom deny-write paths
 * @param {string[]} [options.extraDenyWritePaths] Additional paths appended to `denyWritePaths`
 * @param {string} [options.homeDir] Override `os.homedir()` for testing or cross-host config
 * @returns {string}
 */
export function buildSeatbeltProfile({
  workDir,
  allowReadPaths = [],
  denyReadPaths = null,
  extraDenyReadPaths = [],
  denyWritePaths = null,
  extraDenyWritePaths = [],
  homeDir = homedir(),
} = {}) {
  if (typeof workDir !== 'string' || !workDir.trim()) {
    throw new TypeError('buildSeatbeltProfile: workDir is required');
  }
  const resolvedHome = resolve(homeDir);
  const resolvedWork = resolve(workDir);
  const readsToDeny = [
    ...(denyReadPaths ?? defaultDenyReadPaths(resolvedHome)),
    ...extraDenyReadPaths,
  ];
  const writesToDeny = [
    ...(denyWritePaths ?? [join(resolvedHome, 'Documents'), '/private/tmp']),
    ...extraDenyWritePaths,
  ];

  const clauses = ['(version 1)', '(allow default)'];
  if (readsToDeny.length > 0) {
    clauses.push(`(deny file-read* ${readsToDeny.map(subpathRule).join(' ')})`);
  }
  if (writesToDeny.length > 0) {
    clauses.push(`(deny file-write* ${writesToDeny.map(subpathRule).join(' ')})`);
  }
  clauses.push('(allow file-read-metadata (subpath "/private/tmp"))');
  clauses.push(`(allow file-read* file-write* ${subpathRule(resolvedWork)})`);
  for (const allowPath of allowReadPaths) {
    clauses.push(`(allow file-read* ${subpathRule(allowPath)})`);
  }
  return clauses.join('');
}

/**
 * Build a minimal, secret-scrubbed offline environment for an isolated agent subprocess.
 * Only forwards non-secret shell basics (`HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TERM`)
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
    sourceEnv.PATH || '/usr/bin:/bin',
  ].filter(Boolean);

  Object.assign(env, {
    PATH: pathParts.join(':'),
    TMPDIR: join(resolvedWork, 't'),
    PI_CODING_AGENT_DIR: agentDir ? resolve(agentDir) : join(resolvedWork, 'agent'),
    MODULATOR_STATE_DIR: stateDir ? resolve(stateDir) : join(resolvedWork, 'state'),
    MODULATOR_USER_CONFIG: '',
    GOCACHE: join(resolvedWork, 'gocache'),
    GOMODCACHE: join(resolvedHome, 'go', 'pkg', 'mod'),
    CARGO_TARGET_DIR: join(resolvedWork, 'cargo_target'),
    ...OFFLINE_ENV_DEFAULTS,
    ...extraEnv,
  });
  return env;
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
