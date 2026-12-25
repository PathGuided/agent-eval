// Reusable offline multi-stack suite preflight verifier.
// Verifies pinned base_sha, clean checkout, SHA-256 integrity of spec/grader/reference patch,
// base-fail, and N/N deterministic offline oracle-pass across Python, Go, Rust, and Node toolchains.
// Pure ESM, zero external dependencies.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const OFFLINE_ENV_DEFAULTS = Object.freeze({
  GOPROXY: 'off',
  CARGO_NET_OFFLINE: 'true',
  PIP_NO_INDEX: '1',
  npm_config_offline: 'true',
});

export const SPEC_GYM_GRADE_MARKER = '__SPEC_GYM_GRADE__=';

/**
 * Compute hex SHA-256 digest of a file on disk.
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Build a deterministic offline environment suitable for Python, Go, Rust, and Node toolchains.
 * Uses `os.homedir()` and never hardcodes user paths.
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

  return {
    ...process.env,
    PATH: pathParts.join(':'),
    HOME: process.env.HOME || homeDir,
    TMPDIR: process.env.TMPDIR || tmpdir(),
    ...OFFLINE_ENV_DEFAULTS,
    ...extraEnv,
  };
}

function runCmd(cmd, args, opts = {}) {
  const { env: extraEnv, timeoutMs = 240_000, ...restOpts } = opts;
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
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
 * @param {{ ref?: string, timeoutMs?: number }} [options]
 */
export function exportCleanBase(repoDir, destDir, options = {}) {
  const ref = options.ref ?? 'HEAD';
  const timeoutMs = options.timeoutMs ?? 240_000;
  mkdirSync(destDir, { recursive: true });
  const archive = runCmd('git', ['-C', repoDir, 'archive', '--format=tar', ref], {
    encoding: null,
    maxBuffer: 512 * 1024 * 1024,
    timeoutMs,
  });
  if (archive.status !== 0) {
    throw new Error(`git archive failed for ${repoDir}: ${archive.stderr?.toString() || archive.error?.message || ''}`);
  }
  const untar = runCmd('tar', ['-xf', '-'], {
    cwd: destDir,
    input: archive.stdout,
    timeoutMs,
  });
  if (untar.status !== 0) {
    throw new Error(`tar extract failed for ${destDir}: ${untar.stderr || untar.error?.message || ''}`);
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

function runGraderOnce({ suiteDir, task, applyPatch, requireGradeMarker, timeoutMs }) {
  const scratch = mkdtempSync(join(tmpdir(), `agent-eval-preflight-${task.name}-`));
  const work = join(scratch, 'work');
  const reportFile = join(scratch, 'check-report.json');
  try {
    const repoDir = resolve(suiteDir, task.repo);
    exportCleanBase(repoDir, work, { timeoutMs });
    if (applyPatch) {
      const patchFile = resolve(suiteDir, task.reference_patch);
      const applied = runCmd('git', ['apply', '--whitespace=nowarn', patchFile], {
        cwd: work,
        timeoutMs,
      });
      if (applied.status !== 0) {
        throw new Error(`git apply failed: ${applied.stderr || applied.stdout}`);
      }
    }

    let res;
    if (task.grader_file) {
      const graderFile = resolve(suiteDir, task.grader_file);
      res = runCmd('node', [graderFile], {
        cwd: work,
        timeoutMs,
        env: { AB_CHECK_REPORT: reportFile, AB_TASK_DIR: suiteDir },
      });
    } else if (task.check) {
      res = runCmd('sh', ['-c', task.check], {
        cwd: work,
        timeoutMs,
        env: { AB_CHECK_REPORT: reportFile, AB_TASK_DIR: suiteDir },
      });
    } else {
      throw new Error(`${task.name}: task must define grader_file or check`);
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
 * Run offline multi-stack suite preflight verification and write `preflight-receipts.json`.
 *
 * @param {object} options
 * @param {string} options.suiteDir Path to suite directory (or tasks.json)
 * @param {number} [options.repeats=3] Number of base-fail and oracle-pass repetitions per task
 * @param {string | null} [options.receiptsPath] Custom output path (defaults to `<suiteDir>/preflight-receipts.json`)
 * @param {boolean} [options.writeReceipts=true] Whether to persist receipts JSON on disk
 * @param {string[] | null} [options.taskFilter] Optional subset of task names
 * @param {boolean} [options.requireGradeMarker=false] Require `__SPEC_GYM_GRADE__` stdout marker in addition to `AB_CHECK_REPORT`
 * @param {number} [options.timeoutMs=240000] Per-command timeout in ms
 * @param {(line: string) => void} [options.onLog] Optional logger callback
 */
export function runPreflight({
  suiteDir,
  repeats = 3,
  receiptsPath = null,
  writeReceipts = true,
  taskFilter = null,
  requireGradeMarker = false,
  timeoutMs = 240_000,
  onLog = () => {},
} = {}) {
  if (!suiteDir) {
    throw new Error('runPreflight: suiteDir is required');
  }
  if (!Number.isSafeInteger(repeats) || repeats < 1) {
    throw new RangeError('runPreflight: repeats must be a positive integer');
  }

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
    const repoDir = resolve(resolvedSuiteDir, task.repo);
    if (!existsSync(repoDir)) {
      throw new Error(`${task.name}: repo directory does not exist: ${repoDir}`);
    }
    const revRes = runCmd('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { timeoutMs });
    if (revRes.status !== 0) {
      throw new Error(`${task.name}: failed to read HEAD for ${repoDir}: ${revRes.stderr}`);
    }
    const headSha = revRes.stdout.trim();
    if (task.base_sha && headSha !== task.base_sha) {
      throw new Error(`${task.name}: HEAD ${headSha} != base_sha ${task.base_sha}`);
    }
    const dirty = runCmd('git', ['-C', repoDir, 'status', '--porcelain'], { timeoutMs }).stdout.trim();
    if (dirty) {
      throw new Error(`${task.name}: repo is dirty:\n${dirty}`);
    }

    let graderSha = null;
    if (task.grader_file) {
      const graderPath = resolve(resolvedSuiteDir, task.grader_file);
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
      const specPath = resolve(resolvedSuiteDir, task.spec);
      if (!existsSync(specPath)) {
        throw new Error(`${task.name}: missing spec file: ${specPath}`);
      }
      specSha = sha256File(specPath);
      if (task.spec_sha256 && specSha !== task.spec_sha256) {
        throw new Error(`${task.name}: spec_sha256 mismatch (expected ${task.spec_sha256}, got ${specSha})`);
      }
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
          task,
          applyPatch: false,
          requireGradeMarker,
          timeoutMs,
        }),
      );
      oracleRuns.push(
        runGraderOnce({
          suiteDir: resolvedSuiteDir,
          task,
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
