// Reusable offline multi-stack suite preflight verifier.
// Verifies pinned base_sha, clean checkout, SHA-256 integrity of spec/grader/reference patch,
// base-fail, and N/N deterministic offline oracle-pass across Python, Go, Rust, and Node toolchains.
// Pure ESM, zero external dependencies.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { validateReviewTask } from '../runner/review.mjs';
import { normalizeTimeoutMs, runGrader } from '../runner/run-grader.mjs';
import { gradeInImage, inspectTaskImage } from '../runner/task-image.mjs';

export const OFFLINE_ENV_DEFAULTS = Object.freeze({
  GOPROXY: 'off',
  CARGO_NET_OFFLINE: 'true',
  PIP_NO_INDEX: '1',
  npm_config_offline: 'true',
});

// Tools that install packages outside the project. A suite's setup can put them in `.deps/<name>` of it.
const PROJECT_CACHES = { GOMODCACHE: 'go', CARGO_HOME: 'cargo', GRADLE_USER_HOME: 'gradle' };

/**
 * The package folders of one agent or grader: those that setup prepared in the project, and otherwise
 * empty ones in `cacheDir`. What this machine or another run downloaded must not change a result.
 *
 * @param {{ projectDir: string, cacheDir: string }} options
 * @returns {Record<string, string>}
 */
export function packageCacheEnv({ projectDir, cacheDir }) {
  const own = (name) => join(cacheDir, name);
  const env = {
    XDG_CACHE_HOME: cacheDir,
    GOCACHE: own('go-build'),
    npm_config_cache: own('npm'),
    npm_config_store_dir: own('pnpm'),
    pnpm_config_store_dir: own('pnpm'),
    YARN_CACHE_FOLDER: own('yarn'),
    BUN_INSTALL_CACHE_DIR: own('bun'),
    PIP_CACHE_DIR: own('pip'),
    UV_CACHE_DIR: own('uv'),
    NUGET_PACKAGES: own('nuget'),
    COMPOSER_CACHE_DIR: own('composer'),
    REBAR_CACHE_DIR: own('rebar3'),
    // A project's own -Dmaven.repo.local on the command line wins over this.
    MAVEN_OPTS: `-Dmaven.repo.local=${own('maven')}`,
  };
  for (const [name, folder] of Object.entries(PROJECT_CACHES)) {
    const prepared = join(projectDir, '.deps', folder);
    env[name] = existsSync(prepared) ? prepared : own(folder);
  }
  return env;
}

/**
 * Copy the user's Hex and Mix folders into a run, without the Hex login and downloaded packages, and return
 * the variables that select the copies. An agent can then install packages without changing the originals.
 *
 * @param {{ workDir: string, homeDir?: string }} options
 * @returns {{ HEX_HOME: string, HEX_CACHE_HOME: string, HEX_CONFIG_HOME: string, MIX_HOME: string, MIX_INSTALL_DIR: string }}
 */
export function prepareElixirHome({ workDir, homeDir = homedir() }) {
  const copy = (name) => {
    const target = join(resolve(workDir), name);
    mkdirSync(target, { recursive: true });
    const source = join(resolve(homeDir), `.${name}`);
    if (existsSync(source)) {
      const from = realpathSync(source);
      const skip = name === 'hex' ? ['hex.config', 'cache.ets', 'cache.bin', 'packages'] : ['installs'];
      cpSync(from, target, {
        recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
        filter: (path) => !skip.includes(relative(from, path)),
      });
    }
    return target;
  };
  const hex = copy('hex');
  const mix = copy('mix');
  return { HEX_HOME: hex, HEX_CACHE_HOME: hex, HEX_CONFIG_HOME: hex, MIX_HOME: mix, MIX_INSTALL_DIR: join(mix, 'installs') };
}

/** Programs of the project's prepared Python environment, which come before those of the machine. */
export function projectBins(projectDir) {
  return [join(projectDir, '.venv', 'bin')].filter((path) => existsSync(path));
}

export const SPEC_GYM_GRADE_MARKER = '__SPEC_GYM_GRADE__=';

/**
 * Compute hex SHA-256 digest of a file on disk.
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

// Names that usually hold credentials, such as OPENROUTER_API_KEY, GH_TOKEN or AWS_SECRET_ACCESS_KEY.
const SECRET_ENV_NAME =
  /(^|_)(API_?KEY|KEY|TOKEN|SECRET|(PG)?PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|AUTH|PAT|DSN)(_|$)|(DATABASE|REDIS|MONGO(DB)?|POSTGRES(QL)?)_URL$/i;
// A caller such as a Git hook sets these, and they would point git at another repository.
const GIT_LOCATION_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_NAMESPACE',
]);

/**
 * Build a deterministic offline environment suitable for Python, Go, Rust, and Node toolchains.
 * Uses `os.homedir()` and never hardcodes user paths. Graders run code from the patch, so variables
 * whose names look like credentials are left out. Pass one in `extraEnv` if a grader needs it.
 *
 * @param {Record<string, string>} [extraEnv]
 * @param {string} [homeDir]
 */
export function buildOfflineEnv(extraEnv = {}, homeDir = homedir()) {
  const pathParts = [
    join(homeDir, '.cargo', 'bin'),
    join(homeDir, '.local', 'bin'),
    process.env.PATH || '',
  ].filter(Boolean);

  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !SECRET_ENV_NAME.test(name) && !GIT_LOCATION_ENV.has(name)),
  );
  return {
    ...inherited,
    PATH: pathParts.join(':'),
    HOME: process.env.HOME || homeDir,
    TMPDIR: process.env.TMPDIR || tmpdir(),
    ...OFFLINE_ENV_DEFAULTS,
    ...extraEnv,
  };
}

function runCmd(cmd, args, opts = {}) {
  const { env: extraEnv, ...restOpts } = opts;
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    env: buildOfflineEnv(extraEnv),
    ...restOpts,
  });
}

/**
 * Resolve a suite directory or explicit tasks.json file path to `{ suiteDir, tasksPath }`.
 * @param {string} suitePath
 */
export function resolveSuitePaths(suitePath) {
  const abs = resolve(suitePath);
  if (!existsSync(abs)) {
    throw new Error(`Suite path does not exist: ${abs}`);
  }
  const st = statSync(abs);
  if (st.isFile()) {
    return { suiteDir: dirname(abs), tasksPath: abs };
  }
  const tasksPath = join(abs, 'tasks.json');
  if (!existsSync(tasksPath)) {
    throw new Error(`Missing tasks.json in suite directory: ${abs}`);
  }
  return { suiteDir: abs, tasksPath };
}

/**
 * Export a clean working tree from a pinned Git repository using `git archive` (no `.git` metadata).
 *
 * @param {string} repoDir
 * @param {string} destDir
 * @param {{ ref?: string }} [options]
 */
export function exportCleanBase(repoDir, destDir, options = {}) {
  const ref = options.ref ?? 'HEAD';
  mkdirSync(destDir, { recursive: true });
  const archive = runCmd('git', ['-C', repoDir, 'archive', '--format=tar', ref], {
    encoding: null,
  });
  if (archive.status !== 0) {
    throw new Error(`git archive failed for ${repoDir}: ${archive.stderr?.toString() || archive.error?.message || ''}`);
  }
  const untar = runCmd('tar', ['-xf', '-'], {
    cwd: destDir,
    input: archive.stdout,
  });
  if (untar.status !== 0) {
    throw new Error(`tar extract failed for ${destDir}: ${untar.stderr || untar.error?.message || ''}`);
  }
}

/**
 * Apply a patch to an exported tree. The ceiling stops git from finding a repository above the
 * tree: inside one, `git apply` skips every file and still exits 0.
 *
 * @param {string} workDir
 * @param {string} patchFile
 * @param {Record<string, string>} [extraEnv]
 */
export function applyPatchFile(workDir, patchFile, extraEnv = {}) {
  return runCmd('git', ['apply', '--whitespace=nowarn', patchFile], {
    cwd: workDir,
    env: { ...extraEnv, GIT_CEILING_DIRECTORIES: dirname(workDir) },
  });
}

/**
 * Run a task's grader in `workDir`. Each call gets its own TMPDIR: some projects' tests write to a fixed
 * name in it, so graders that share one can break each other's files and fail a correct patch. Packages
 * come from the project only, see `packageCacheEnv`.
 *
 * @param {{ suiteDir: string, task: object, workDir: string, reportFile: string, timeoutMs?: number | null, memoryGb?: number, extraEnv?: Record<string, string> }} options
 */
export function runTaskGrader({ suiteDir, task, workDir, reportFile, timeoutMs, memoryGb = 0, extraEnv = {} }) {
  let command;
  if (task.grader_file) {
    const graderFile = resolve(suiteDir, task.grader_file);
    if (!existsSync(graderFile)) {
      throw new Error(`Grader file does not exist: ${graderFile}`);
    }
    command = [process.execPath, [graderFile]];
  } else if (task.check) {
    command = ['/bin/sh', ['-c', task.check]];
  } else {
    throw new Error(`Task "${task.name}" has neither grader_file nor check configured`);
  }
  // Project tools belong on PATH, but the grader entry point must use the host launcher.
  const env = buildOfflineEnv();
  delete env.NODE_PATH;
  delete env.PYTHONPATH;
  // Not inside the task's scratch folder: macOS limits a socket path to 104 characters.
  const temp = mkdtempSync(join(tmpdir(), 'grade-'));
  try {
    mkdirSync(join(temp, 't'));
    return runGrader(...command, {
      cwd: workDir,
      timeoutMs,
      memoryGb,
      env: {
        ...env,
        PATH: [...projectBins(workDir), env.PATH].join(':'),
        AB_CHECK_REPORT: reportFile, AB_TASK_DIR: suiteDir, TMPDIR: join(temp, 't'),
        ...packageCacheEnv({ projectDir: workDir, cacheDir: join(temp, 'cache') }),
        ...prepareElixirHome({ workDir: temp }),
        ...extraEnv,
      },
    });
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A test can leave a folder that cannot be deleted. That must not discard the grade.
    }
  }
}

/**
 * Strip ANSI color sequences and parse the final `__SPEC_GYM_GRADE__={...}` line from grader output.
 * Returns `null` when absent unless `{ required: true }` is passed.
 *
 * @param {string} output
 * @param {{ required?: boolean }} [options]
 */
export function parseSpecGymGrade(output, options = {}) {
  const cleaned = String(output || '').replace(/\x1b\[[0-9;]*m/g, '');
  const lines = cleaned.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line.startsWith(SPEC_GYM_GRADE_MARKER)) {
      const payload = line.slice(SPEC_GYM_GRADE_MARKER.length);
      return JSON.parse(payload);
    }
  }
  if (options.required) {
    throw new Error(`Grader output missing ${SPEC_GYM_GRADE_MARKER} line:\n${cleaned.slice(-1000)}`);
  }
  return null;
}

/**
 * Validate `AB_CHECK_REPORT` JSON and optional `__SPEC_GYM_GRADE__` payload fail-closed.
 *
 * @param {object} report
 * @param {object | null} grade
 * @param {string[] | null} expectedCheckIds
 * @param {{ wantPass?: boolean | null, requireGradeMarker?: boolean }} [options]
 */
export function validateCheckReport(report, grade, expectedCheckIds, options = {}) {
  const { wantPass = null, requireGradeMarker = false } = options;
  if (!report || typeof report !== 'object' || !Array.isArray(report.checks)) {
    throw new Error('Missing or malformed check-report.json');
  }

  const hasExpected = Array.isArray(expectedCheckIds) && expectedCheckIds.length > 0;
  const expected = hasExpected ? new Set(expectedCheckIds) : null;
  if (hasExpected && expected.size !== expectedCheckIds.length) {
    throw new Error('Duplicate entries in task expected_check_ids');
  }

  if (hasExpected && (report.total !== expected.size || report.checks.length !== expected.size)) {
    throw new Error(
      `Check count mismatch: got total=${report.total}, checks=${report.checks.length}, expected=${expected.size}`,
    );
  }
  if (!hasExpected && report.total !== report.checks.length) {
    throw new Error(`Check count mismatch: report.total=${report.total} != checks.length=${report.checks.length}`);
  }

  const seen = new Set();
  for (const c of report.checks) {
    if (!c || typeof c.id !== 'string' || !c.id || typeof c.ok !== 'boolean') {
      throw new Error(`Malformed check entry: ${JSON.stringify(c)}`);
    }
    if (seen.has(c.id)) {
      throw new Error(`Duplicate check id: ${c.id}`);
    }
    if (expected && !expected.has(c.id)) {
      throw new Error(`Unexpected check id: ${c.id}`);
    }
    seen.add(c.id);
  }
  if (expected && seen.size !== expected.size) {
    const missing = [...expected].filter((id) => !seen.has(id));
    throw new Error(`Missing expected check ids: ${missing.join(', ')}`);
  }

  const actualPassed = report.checks.filter((c) => c.ok).length;
  const actualBad = report.checks.filter((c) => !c.ok).map((c) => c.id);
  if (report.passed !== actualPassed) {
    throw new Error(`report.passed (${report.passed}) != actual passed count (${actualPassed})`);
  }

  if (requireGradeMarker && !grade) {
    throw new Error(`Grader did not emit required ${SPEC_GYM_GRADE_MARKER} marker`);
  }

  const normalizedGrade = {
    ok: actualPassed === report.total,
    passed: actualPassed,
    total: report.total,
    bad: actualBad,
  };

  if (grade) {
    const gradeBad = Array.isArray(grade.bad) ? grade.bad : [];
    if (
      grade.ok !== normalizedGrade.ok ||
      grade.passed !== normalizedGrade.passed ||
      grade.total !== normalizedGrade.total ||
      JSON.stringify(gradeBad) !== JSON.stringify(normalizedGrade.bad)
    ) {
      throw new Error(
        `__SPEC_GYM_GRADE__ mismatch: grade=${JSON.stringify(grade)}, report=${JSON.stringify(normalizedGrade)}`,
      );
    }
  }

  if (wantPass === true && actualPassed !== report.total) {
    throw new Error(
      `Expected oracle pass (${report.total}/${report.total}), got ${actualPassed}/${report.total}: bad=${actualBad.join(',')}`,
    );
  }
  if (wantPass === false && actualPassed === report.total) {
    throw new Error(`Expected base failure, but all ${report.total} checks passed`);
  }

  return normalizedGrade;
}

/**
 * List what a prepared checkout holds besides its commit, such as installed packages and build output.
 * @param {string} repoDir
 * @param {object} task
 * @returns {string[]} Ignored files and folders, relative to `repoDir`
 */
function listPreparedFiles(repoDir, task) {
  // An image holds these itself.
  if (!task.prepared || task.image) return [];
  const res = runCmd('git', [
    '-C', repoDir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory',
  ]);
  if (res.status !== 0) {
    throw new Error(`git ls-files failed for ${repoDir}: ${res.stderr}`);
  }
  const files = res.stdout.split('\0').filter(Boolean);
  if (files.length === 0) {
    throw new Error(`${task.name}: "prepared" is set, but ${repoDir} has no ignored files. Run the suite's setup first`);
  }
  return files;
}

// The new checkout and patch snapshot do not inherit the project's core.excludesFile.
// Ignore only the copied paths, anchored to the root and quoted as literal names.
function preparedExclude(path) {
  if (/[\r\n]/.test(path)) throw new Error('Cannot represent a prepared path with a line break in Git excludes');
  return '/' + path.replace(/[\\*?[\] ]/g, '\\$&');
}

// The user's Git settings and hooks must not change what an agent or a grader starts from.
// An agent sees these names, so they do not mention an evaluation.
const CHECKOUT_GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid',
  GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid',
};

/**
 * Create the checkout that a task's agent and grader both start from: a new Git repository with the task's
 * commit as its only commit, plus the task's prepared files if it has any.
 *
 * @param {{ suiteDir: string, task: object, destDir: string }} options
 * @returns {{ excludes: string }} The ignore rules that belong to the task's checkout instead of its commit
 */
export function createTaskCheckout({ suiteDir, task, destDir }) {
  const repoDir = resolve(suiteDir, task.repo);
  const prepared = listPreparedFiles(repoDir, task);
  const git = (cwd, ...args) => {
    const res = runCmd('git', args, { cwd, env: CHECKOUT_GIT_ENV });
    if (res.status !== 0) throw new Error(`${task.name}: git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout;
  };
  exportCleanBase(repoDir, destDir);
  git(destDir, 'init', '-q');
  git(destDir, 'add', '-A', '-f');
  // Otherwise Git packs a large commit in the background while the checkout is being copied.
  git(destDir, '-c', 'maintenance.auto=false', 'commit', '-q', '--allow-empty', '-m', 'Initial commit');

  const excludeFile = resolve(repoDir, git(repoDir, 'rev-parse', '--git-path', 'info/exclude').trim());
  const localRules = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
  const excludes = [localRules, ...prepared.map(preparedExclude)].join('\n');
  mkdirSync(join(destDir, '.git', 'info'), { recursive: true });
  writeFileSync(join(destDir, '.git', 'info', 'exclude'), excludes);
  // After the commit, so that they stay ignored. Build tools compare file times, so those are kept.
  for (const path of prepared) {
    cpSync(join(repoDir, path), join(destDir, path), {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
    });
  }
  return { excludes };
}

/**
 * Start from the task's project, apply a patch if there is one, and run the task's grader: in the task's
 * image if it has one, and otherwise in a new checkout at `workDir`.
 *
 * @returns {ReturnType<typeof runGrader> & { patchFailed: boolean }}
 */
export function gradeProject({ suiteDir, task, image, patchPath = null, workDir, reportFile, timeoutMs, memoryGb, extraEnv = {} }) {
  if (image || task.image) {
    // A standalone grade has no batch plan. Inspect once and use that ID even if the tag moves.
    const pinned = image ?? checkImage({ suiteDir, task });
    return gradeInImage({ suiteDir, task, image: pinned, patchPath, reportFile, timeoutMs, memoryGb, extraEnv });
  }
  createTaskCheckout({ suiteDir, task, destDir: workDir });
  if (patchPath) {
    const applied = applyPatchFile(workDir, patchPath, extraEnv);
    if (applied.status !== 0) return { ...applied, patchFailed: true };
  }
  return { ...runTaskGrader({ suiteDir, task, workDir, reportFile, timeoutMs, memoryGb, extraEnv }), patchFailed: false };
}

function runGraderOnce({ suiteDir, task, image, applyPatch, requireGradeMarker, timeoutMs }) {
  const scratch = mkdtempSync(join(tmpdir(), `agent-eval-preflight-${task.name}-`));
  const work = join(scratch, 'work');
  const reportFile = join(scratch, 'check-report.json');
  try {
    const repoDir = resolve(suiteDir, task.repo);
    const res = gradeProject({
      suiteDir, task, image, patchPath: applyPatch ? resolve(suiteDir, task.reference_patch) : null, workDir: work, reportFile, timeoutMs,
    });
    if (res.patchFailed) throw new Error(`git apply failed: ${res.stderr || res.stdout}`);
    if (res.timed_out) {
      throw new Error(`${task.name}: grader stopped at the ${timeoutMs} ms time limit`);
    }
    if (res.error) {
      throw new Error(`${task.name}: grader could not start: ${res.error}`);
    }

    if (!existsSync(reportFile)) {
      throw new Error(
        `Grader did not emit ${reportFile}; exit=${res.status}; output=${(res.stdout || '') + (res.stderr || '')}`,
      );
    }

    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    const rawGrade = parseSpecGymGrade(`${res.stdout || ''}\n${res.stderr || ''}`, {
      required: requireGradeMarker,
    });
    const normalizedGrade = validateCheckReport(report, rawGrade, task.expected_check_ids ?? null, {
      wantPass: applyPatch,
      requireGradeMarker,
    });

    if (applyPatch && res.status !== 0) {
      throw new Error(`Oracle grader exited ${res.status} despite passing report`);
    }
    if (!applyPatch && res.status === 0) {
      throw new Error('Base grader exited 0; expected nonzero');
    }

    return { exitCode: res.status, report, grade: rawGrade ?? normalizedGrade };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Check a task's inputs without running its grader: the pinned commit, a clean checkout, the recorded
 * digests and, for a review task, that the change applies and every known defect is in it.
 *
 * @param {{ suiteDir: string, task: object }} options
 */
export function checkTaskInputs({ suiteDir, task }) {
  const repoDir = resolve(suiteDir, task.repo);
  if (!existsSync(repoDir)) {
    throw new Error(`${task.name}: repo directory does not exist: ${repoDir}`);
  }
  const revRes = runCmd('git', ['-C', repoDir, 'rev-parse', 'HEAD']);
  if (revRes.status !== 0) {
    throw new Error(`${task.name}: failed to read HEAD for ${repoDir}: ${revRes.stderr}`);
  }
  const headSha = revRes.stdout.trim();
  if (task.base_sha && headSha !== task.base_sha) {
    throw new Error(`${task.name}: HEAD ${headSha} != base_sha ${task.base_sha}`);
  }
  const dirty = runCmd('git', ['-C', repoDir, 'status', '--porcelain']).stdout.trim();
  if (dirty) {
    throw new Error(`${task.name}: repo is dirty:\n${dirty}`);
  }

  // Build tasks also need this check during a dry run. Reviews create their checkout below.
  if (task.role !== 'review') listPreparedFiles(repoDir, task);

  let graderSha = null;
  if (task.grader_file) {
    const graderPath = resolve(suiteDir, task.grader_file);
    if (!existsSync(graderPath)) {
      throw new Error(`${task.name}: missing grader_file: ${graderPath}`);
    }
    graderSha = sha256File(graderPath);
    if (task.grader_sha256 && graderSha !== task.grader_sha256) {
      throw new Error(`${task.name}: grader_sha256 mismatch (expected ${task.grader_sha256}, got ${graderSha})`);
    }
  }

  let specSha = null;
  if (task.spec) {
    const specPath = resolve(suiteDir, task.spec);
    if (!existsSync(specPath)) {
      throw new Error(`${task.name}: missing spec file: ${specPath}`);
    }
    specSha = sha256File(specPath);
    if (task.spec_sha256 && specSha !== task.spec_sha256) {
      throw new Error(`${task.name}: spec_sha256 mismatch (expected ${task.spec_sha256}, got ${specSha})`);
    }
  }

  const reviewPatchSha = task.role === 'review' ? checkReviewInputs({ suiteDir, task }) : null;
  return { repoDir, headSha, graderSha, specSha, reviewPatchSha, image: task.image ? checkImage({ suiteDir, task }) : null };
}

function checkImage({ suiteDir, task }) {
  if (task.role === 'review') throw new Error(`${task.name}: review tasks cannot use an image`);
  const scratch = mkdtempSync(join(tmpdir(), 'agent-eval-image-'));
  try {
    const work = join(scratch, 'work');
    createTaskCheckout({ suiteDir, task, destDir: work });
    return inspectTaskImage({ task, checkoutDir: work });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checkReviewInputs({ suiteDir, task }) {
  validateReviewTask(task);
  const patchPath = resolve(suiteDir, task.patch);
  if (!existsSync(patchPath)) {
    throw new Error(`${task.name}: missing patch file: ${patchPath}`);
  }
  const patchSha = sha256File(patchPath);
  if (task.patch_sha256 && patchSha !== task.patch_sha256) {
    throw new Error(`${task.name}: patch_sha256 mismatch (expected ${task.patch_sha256}, got ${patchSha})`);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'agent-eval-review-'));
  try {
    const work = join(scratch, 'work');
    createTaskCheckout({ suiteDir, task, destDir: work });
    const applied = applyPatchFile(work, patchPath);
    if (applied.status !== 0) {
      throw new Error(`${task.name}: the change to review does not apply: ${applied.stderr || applied.stdout}`);
    }
    for (const { id, locations } of task.defects ?? []) {
      for (const { file, lines } of locations) {
        const path = join(work, file);
        const length = existsSync(path) ? readFileSync(path, 'utf8').replace(/\n$/, '').split('\n').length : 0;
        if (lines[1] > length) {
          throw new Error(`${task.name}: defect "${id}" points at ${file}:${lines.join('-')}, but the changed file has ${length} lines`);
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return patchSha;
}

/**
 * Run offline multi-stack suite preflight verification and write `preflight-receipts.json`.
 *
 * @param {object} options
 * @param {string} options.suiteDir Path to suite directory (or tasks.json)
 * @param {number} [options.repeats=3] Number of base-fail and oracle-pass repetitions per task
 * @param {string | null} [options.receiptsPath] Custom output path (defaults to `<suiteDir>/preflight-receipts.json`)
 * @param {boolean} [options.writeReceipts=true] Whether to persist receipts JSON on disk
 * @param {string[] | null} [options.taskFilter] Optional subset of task names
 * @param {boolean} [options.requireGradeMarker=false] Require `__SPEC_GYM_GRADE__` stdout marker in addition to `AB_CHECK_REPORT`
 * @param {number} [options.timeoutMs] Time limit for each grader run in ms. No limit unless set
 * @param {(line: string) => void} [options.onLog] Optional logger callback
 */
export function runPreflight({
  suiteDir,
  repeats = 3,
  receiptsPath = null,
  writeReceipts = true,
  taskFilter = null,
  requireGradeMarker = false,
  timeoutMs = null,
  onLog = () => {},
} = {}) {
  if (!suiteDir) {
    throw new Error('runPreflight: suiteDir is required');
  }
  if (!Number.isSafeInteger(repeats) || repeats < 1) {
    throw new RangeError('runPreflight: repeats must be a positive integer');
  }
  normalizeTimeoutMs(timeoutMs);

  const { suiteDir: resolvedSuiteDir, tasksPath } = resolveSuitePaths(suiteDir);
  const manifest = JSON.parse(readFileSync(tasksPath, 'utf8'));
  if (!manifest || !Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    throw new Error(`No tasks found in ${tasksPath}`);
  }

  let selectedTasks = manifest.tasks;
  if (Array.isArray(taskFilter) && taskFilter.length > 0) {
    const wanted = new Set(taskFilter);
    selectedTasks = manifest.tasks.filter((t) => wanted.has(t.name));
    const missing = taskFilter.filter((name) => !selectedTasks.some((t) => t.name === name));
    if (missing.length > 0) {
      throw new Error(`Unknown task(s) in filter: ${missing.join(', ')}`);
    }
  }

  const receipts = {
    suite_id: manifest.suite_id ?? 'unnamed-suite',
    suite_version: manifest.suite_version ?? '0.0.0',
    verified_at: new Date().toISOString(),
    repeats,
    offline_env: { ...OFFLINE_ENV_DEFAULTS },
    tasks: [],
  };

  for (const task of selectedTasks) {
    const { headSha, graderSha, specSha, reviewPatchSha, image } = checkTaskInputs({ suiteDir: resolvedSuiteDir, task });
    if (task.role === 'review') {
      onLog(`[preflight] ${task.name}: the change applies and its ${task.defects?.length ?? 0} known defect(s) are in place`);
      receipts.tasks.push({
        name: task.name,
        role: 'review',
        base_sha: headSha,
        spec_sha256: specSha,
        patch_sha256: reviewPatchSha,
        expected_verdict: task.expected_verdict,
        defects: task.defects?.length ?? 0,
      });
      continue;
    }

    if (!task.reference_patch) {
      throw new Error(`${task.name}: missing reference_patch field in tasks.json`);
    }
    const patchPath = resolve(resolvedSuiteDir, task.reference_patch);
    if (!existsSync(patchPath)) {
      throw new Error(`${task.name}: missing reference_patch file: ${patchPath}`);
    }
    const patchSha = sha256File(patchPath);
    if (task.reference_patch_sha256 && patchSha !== task.reference_patch_sha256) {
      throw new Error(
        `${task.name}: reference_patch_sha256 mismatch (expected ${task.reference_patch_sha256}, got ${patchSha})`,
      );
    }

    onLog(`[preflight] ${task.name}: running base (${repeats}x) and oracle (${repeats}x)...`);
    const baseRuns = [];
    const oracleRuns = [];
    for (let i = 0; i < repeats; i += 1) {
      baseRuns.push(
        runGraderOnce({
          suiteDir: resolvedSuiteDir,
          task, image,
          applyPatch: false,
          requireGradeMarker,
          timeoutMs,
        }),
      );
      oracleRuns.push(
        runGraderOnce({
          suiteDir: resolvedSuiteDir,
          task, image,
          applyPatch: true,
          requireGradeMarker,
          timeoutMs,
        }),
      );
    }

    const sig = (r) => r.report.checks.map((c) => `${c.id}:${c.ok}`).join(',');
    if (new Set(baseRuns.map(sig)).size !== 1) {
      throw new Error(`${task.name}: non-deterministic base runs across ${repeats} repeats`);
    }
    if (new Set(oracleRuns.map(sig)).size !== 1) {
      throw new Error(`${task.name}: non-deterministic oracle runs across ${repeats} repeats`);
    }

    const baseSummary = `${baseRuns[0].report.passed}/${baseRuns[0].report.total} (exit ${baseRuns[0].exitCode})`;
    const oracleSummary = `${oracleRuns[0].report.passed}/${oracleRuns[0].report.total} (exit ${oracleRuns[0].exitCode})`;
    onLog(
      `[preflight] ${task.name}: base-fail=${baseSummary}, oracle-pass=${oracleSummary} (${repeats}/${repeats} deterministic)`,
    );

    receipts.tasks.push({
      name: task.name,
      base_sha: headSha,
      grader_sha256: graderSha,
      spec_sha256: specSha,
      reference_patch_sha256: patchSha,
      ...(image && { image_id: image.id }),
      base_fail: {
        runs: baseRuns.length,
        exit_code: baseRuns[0].exitCode,
        passed: baseRuns[0].report.passed,
        total: baseRuns[0].report.total,
        grade: baseRuns[0].grade,
        checks: baseRuns[0].report.checks,
      },
      oracle_pass: {
        runs: oracleRuns.length,
        exit_code: oracleRuns[0].exitCode,
        passed: oracleRuns[0].report.passed,
        total: oracleRuns[0].report.total,
        grade: oracleRuns[0].grade,
        checks: oracleRuns[0].report.checks,
      },
      deterministic: true,
    });
  }

  const outPath = receiptsPath ? resolve(receiptsPath) : join(resolvedSuiteDir, 'preflight-receipts.json');
  if (writeReceipts) {
    writeFileSync(outPath, `${JSON.stringify(receipts, null, 2)}\n`, 'utf8');
    onLog(`[preflight] All ${receipts.tasks.length} task(s) passed preflight (${repeats}/${repeats}); wrote ${outPath}`);
  }

  return { receipts, receiptsPath: writeReceipts ? outPath : null };
}
