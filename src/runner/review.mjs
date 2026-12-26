// Code review tasks: reading a reviewer's answer and grading it against the known defects.
// A finding matches a defect when it names the same file and a line inside the defect's range.
// That shows where the reviewer looked, not that its explanation is right.

import { posix } from 'node:path';

export const REVIEW_ANSWER_SHAPE =
  '{"verdict":"pass"|"needs-fix","summary":"...","findings":[{"severity":"HIGH"|"MED"|"LOW","file":"path","line":123,"summary":"...","actionable":true}]}';

/**
 * Throw if a review task cannot be graded.
 * @param {object} task
 */
export function validateReviewTask(task) {
  const fail = (message) => {
    throw new Error(`${task.name}: ${message}`);
  };
  if (!task.patch) fail('a review task needs "patch", the change to review');
  if (!['pass', 'needs-fix'].includes(task.expected_verdict)) {
    fail('a review task needs "expected_verdict": "pass" or "needs-fix"');
  }
  const defects = task.defects ?? [];
  if (!Array.isArray(defects)) fail('"defects" must be a list');
  if ((task.expected_verdict === 'needs-fix') !== defects.length > 0) {
    fail('list "defects" when the expected verdict is "needs-fix", and none when it is "pass"');
  }
  const ids = new Set();
  for (const defect of defects) {
    if (typeof defect?.id !== 'string' || !defect.id || ids.has(defect.id)) fail('each defect needs its own "id"');
    ids.add(defect.id);
    if (!Array.isArray(defect.locations) || defect.locations.length === 0) {
      fail(`defect "${defect.id}" needs at least one location`);
    }
    for (const { file, lines } of defect.locations) {
      const [from, to] = Array.isArray(lines) ? lines : [];
      if (typeof file !== 'string' || !file || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) {
        fail(`defect "${defect.id}" needs locations like {"file": "src/a.js", "lines": [10, 24]}`);
      }
    }
  }
}

function asReview(value) {
  const verdict = typeof value?.verdict === 'string' ? value.verdict.trim().toLowerCase() : null;
  if (verdict !== 'pass' && verdict !== 'needs-fix') return null;
  return {
    verdict,
    summary: typeof value.summary === 'string' ? value.summary : '',
    findings: Array.isArray(value.findings) ? value.findings.filter((f) => f && typeof f === 'object') : [],
  };
}

function parseReview(text) {
  try {
    return asReview(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Read the review from an agent's events: the last accepted `modulator_complete_review` call,
 * or else the JSON in the final reply. Returns null when there is no usable answer.
 *
 * @param {object[]} events Parsed `pi --mode json` events
 */
export function readReview(events) {
  let submitted = null;
  let refused = false;
  let reply = '';
  for (const { type, message } of events) {
    if (type !== 'message_end') continue;
    if (message?.role === 'toolResult' && message.toolName === 'modulator_complete_review') {
      const accepted = !message.isError && message.details?.ok === true ? asReview(message.details) : null;
      refused = !accepted;
      submitted = accepted ?? submitted;
    } else if (message?.role === 'assistant') {
      reply = message.stopReason === 'toolUse' || message.stopReason === 'error' ? '' : textOf(message.content);
    }
  }
  if (submitted) return submitted;
  if (refused) return null;
  const blocks = [...reply.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => parseReview(match[1]));
  return blocks.findLast(Boolean) ?? parseReview(reply);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}

const normalizePath = (file) => posix.normalize(String(file ?? '').trim().replaceAll('\\', '/')).replace(/^\.\//, '');

function matches(finding, defect) {
  const file = normalizePath(finding.file ?? finding.path);
  const line = Number(finding.line);
  return defect.locations.some(
    (at) => normalizePath(at.file) === file && line >= at.lines[0] && line <= at.lines[1],
  );
}

/**
 * Grade a review. It passes when the verdict is right and every known defect was found.
 * Findings that match no defect do not fail it, because they can be real. They are counted.
 *
 * @param {object} task Review task from tasks.json
 * @param {{ verdict: string, findings: object[] } | null} review
 */
export function gradeReview(task, review) {
  validateReviewTask(task);
  const defects = task.defects ?? [];
  const findings = review?.findings ?? [];
  const checks = [
    { id: 'verdict', ok: review?.verdict === task.expected_verdict },
    ...defects.map((defect) => ({ id: `defect:${defect.id}`, ok: findings.some((f) => matches(f, defect)) })),
  ];
  const bad = checks.filter((check) => !check.ok).map((check) => check.id);
  const ok = bad.length === 0;
  return {
    ok,
    outcome: ok ? 'passed' : 'failed',
    task: task.name,
    passed: checks.length - bad.length,
    total: checks.length,
    bad,
    reason: ok ? 'passed' : review ? 'checks-failed' : 'no-review',
    defects_found: checks.filter((check) => check.ok && check.id !== 'verdict').length,
    defects_total: defects.length,
    unmatched_findings: findings.filter((f) => !defects.some((defect) => matches(f, defect))).length,
  };
}
