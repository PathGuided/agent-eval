// Standalone detached offline patch grader.
// Exports a clean base tree via `git archive`, applies a candidate patch, executes the
// task's acceptance grader offline, parses `__SPEC_GYM_GRADE__` and `AB_CHECK_REPORT`,
// and returns a normalized fail-closed JSON verdict.
// Pure ESM, zero external dependencies.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildOfflineEnv,
  exportCleanBase,
  parseSpecGymGrade,
  resolveSuitePaths,
  validateCheckReport,
} from '../preflight/preflight.mjs';

/**
 * Grade a candidate patch file against a pinned benchmark task offline.
 *
 * @param {object} options
 * @param {string} options.suiteDir Suite directory or tasks.json path
 * @param {string} options.taskName Name of task inside tasks.json
 * @param {string} options.patchPath Path to candidate unified diff patch
 * @param {number} [options.timeoutMs=240000] Grader execution timeout in milliseconds
 * @param {Record<string, string>} [options.extraEnv] Optional extra environment variables
 * @param {boolean} [options.verifyBaseSha=true] Verify pinned base_sha matches repo HEAD
 * @returns {object} Normalized fail-closed JSON verdict
 */
export function gradePatch({
  suiteDir,
  taskName,
  patchPath,
  timeoutMs = 240_000,
  extraEnv = {},
  verifyBaseSha = true,
} = {}) {
  if (!suiteDir) throw new Error('gradePatch: suiteDir is required');
  if (!taskName) throw new Error('gradePatch: taskName is required');
  if (!patchPath) throw new Error('gradePatch: patchPath is required');

  const resolvedPatch = resolve(patchPath);
  if (!existsSync(resolvedPatch)) {
    throw new Error(`Patch file does not exist: ${resolvedPatch}`);
  }

  const { suiteDir: resolvedSuiteDir, tasksPath } = resolveSuitePaths(suiteDir);
  const manifest = JSON.parse(readFileSync(tasksPath, 'utf8'));
  const task = Array.isArray(manifest.tasks)
    ? manifest.tasks.find((t) => t.name === taskName)
    : null;
  if (!task) {
    const names = Array.isArray(manifest.tasks) ? manifest.tasks.map((t) => t.name).join(', ') : '(none)';
    throw new Error(`Task "${taskName}" not found in ${tasksPath}. Available: ${names}`);
  }

  const repoDir = resolve(resolvedSuiteDir, task.repo);
  if (!existsSync(repoDir)) {
    throw new Error(`Task repo directory does not exist: ${repoDir}`);
  }

  if (verifyBaseSha && task.base_sha) {
    const rev = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (rev.status !== 0) {
      throw new Error(`Failed to resolve git HEAD for ${repoDir}: ${rev.stderr}`);
    }
    const headSha = rev.stdout.trim();
    if (headSha !== task.base_sha) {
      throw new Error(`${task.name}: repo HEAD ${headSha} != pinned base_sha ${task.base_sha}`);
    }
  }

  const expectedIds = Array.isArray(task.expected_check_ids) ? task.expected_check_ids : null;
  const expectedTotal = expectedIds ? expectedIds.length : null;
  const startedAt = Date.now();

  const patchSize = statSync(resolvedPatch).size;
  if (patchSize === 0 || readFileSync(resolvedPatch, 'utf8').trim().length === 0) {
    return {
      ok: false,
      suite_id: manifest.suite_id ?? null,
      task: task.name,
      exit_code: 1,
      passed: 0,
      total: expectedTotal ?? 0,
      bad: ['empty-patch'],
      duration_ms: Date.now() - startedAt,
      reason: 'empty-patch',
      grade: null,
      report: null,
    };
  }

  const scratch = mkdtempSync(join(tmpdir(), `agent-eval-grade-${task.name}-`));
  const work = join(scratch, 'work');
  const reportFile = join(scratch, 'check-report.json');

  try {
    exportCleanBase(repoDir, work, { timeoutMs });

    const applyRes = spawnSync('git', ['apply', '--whitespace=nowarn', resolvedPatch], {
      cwd: work,
      encoding: 'utf8',
      timeout: 60_000,
      env: buildOfflineEnv(extraEnv),
    });
    if (applyRes.status !== 0) {
      return {
        ok: false,
        suite_id: manifest.suite_id ?? null,
        task: task.name,
        exit_code: applyRes.status ?? 1,
        passed: 0,
        total: expectedTotal ?? 0,
        bad: ['patch-apply-failed'],
        duration_ms: Date.now() - startedAt,
        reason: 'patch-apply-failed',
        error: (applyRes.stderr || applyRes.stdout || '').trim().slice(0, 500),
        grade: null,
        report: null,
      };
    }

    const graderEnv = buildOfflineEnv({
      AB_CHECK_REPORT: reportFile,
      AB_TASK_DIR: resolvedSuiteDir,
      ...extraEnv,
    });

    let runRes;
    if (task.grader_file) {
      const graderFile = resolve(resolvedSuiteDir, task.grader_file);
      if (!existsSync(graderFile)) {
        throw new Error(`Grader file does not exist: ${graderFile}`);
      }
      runRes = spawnSync('node', [graderFile], {
        cwd: work,
        encoding: 'utf8',
        timeout: timeoutMs,
        env: graderEnv,
      });
    } else if (task.check) {
      runRes = spawnSync('sh', ['-c', task.check], {
        cwd: work,
        encoding: 'utf8',
        timeout: timeoutMs,
        env: graderEnv,
      });
    } else {
      throw new Error(`Task "${task.name}" has neither grader_file nor check configured`);
    }

    const combinedOutput = `${runRes.stdout || ''}\n${runRes.stderr || ''}`;
    let parsedGrade = null;
    let gradeParseError = null;
    try {
      parsedGrade = parseSpecGymGrade(combinedOutput, { required: false });
    } catch (err) {
      gradeParseError = err instanceof Error ? err.message : String(err);
    }

    let report = null;
    let reportParseError = null;
    if (existsSync(reportFile)) {
      try {
        report = JSON.parse(readFileSync(reportFile, 'utf8'));
      } catch (err) {
        reportParseError = err instanceof Error ? err.message : String(err);
      }
    }

    const durationMs = Date.now() - startedAt;

    if (gradeParseError || reportParseError) {
      return {
        ok: false,
        suite_id: manifest.suite_id ?? null,
        task: task.name,
        exit_code: runRes.status ?? 1,
        passed: 0,
        total: expectedTotal ?? 0,
        bad: ['malformed-grader-output'],
        duration_ms: durationMs,
        reason: 'malformed-grader-output',
        error: gradeParseError || reportParseError,
        grade: parsedGrade,
        report,
      };
    }

    if (report) {
      try {
        const normalized = validateCheckReport(report, parsedGrade, expectedIds, {
          wantPass: null,
          requireGradeMarker: false,
        });
        const ok = runRes.status === 0 && normalized.ok && normalized.total > 0;
        return {
          ok,
          suite_id: manifest.suite_id ?? null,
          task: task.name,
          exit_code: runRes.status ?? 1,
          passed: normalized.passed,
          total: normalized.total,
          bad: normalized.bad,
          duration_ms: durationMs,
          reason: ok ? 'passed' : runRes.status !== 0 && normalized.ok ? 'nonzero-exit' : 'checks-failed',
          grade: parsedGrade ?? normalized,
          report,
        };
      } catch (err) {
        return {
          ok: false,
          suite_id: manifest.suite_id ?? null,
          task: task.name,
          exit_code: runRes.status ?? 1,
          passed: typeof report.passed === 'number' ? report.passed : 0,
          total: typeof report.total === 'number' ? report.total : (expectedTotal ?? 0),
          bad: ['invalid-check-report'],
          duration_ms: durationMs,
          reason: 'invalid-check-report',
          error: err instanceof Error ? err.message : String(err),
          grade: parsedGrade,
          report,
        };
      }
    }

    if (parsedGrade && typeof parsedGrade === 'object') {
      const passed = Number.isSafeInteger(parsedGrade.passed) ? parsedGrade.passed : 0;
      const total = Number.isSafeInteger(parsedGrade.total) ? parsedGrade.total : (expectedTotal ?? 0);
      const bad = Array.isArray(parsedGrade.bad) ? parsedGrade.bad : [];
      const countMatchesExpected = expectedTotal === null || total === expectedTotal;
      const ok =
        runRes.status === 0 &&
        parsedGrade.ok === true &&
        total > 0 &&
        passed === total &&
        bad.length === 0 &&
        countMatchesExpected;
      return {
        ok,
        suite_id: manifest.suite_id ?? null,
        task: task.name,
        exit_code: runRes.status ?? 1,
        passed,
        total,
        bad: countMatchesExpected ? bad : [...bad, 'check-count-mismatch'],
        duration_ms: durationMs,
        reason: ok ? 'passed' : 'checks-failed',
        grade: parsedGrade,
        report: null,
      };
    }

    return {
      ok: false,
      suite_id: manifest.suite_id ?? null,
      task: task.name,
      exit_code: runRes.status ?? 1,
      passed: 0,
      total: expectedTotal ?? 0,
      bad: ['missing-grader-output'],
      duration_ms: durationMs,
      reason: 'missing-grader-output',
      error: combinedOutput.trim().slice(-500),
      grade: null,
      report: null,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
