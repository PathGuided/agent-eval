// Standalone enums and lightweight structural record validation for evaluation scorecards.
// Pure ESM, zero external dependencies.

export const RECORD_MODES = Object.freeze(['active', 'silent', 'replay']);
export const RECORD_MODE_SET = new Set(RECORD_MODES);

export const DECISION_STATUSES = Object.freeze(['selected', 'suppressed']);
export const DECISION_STATUS_SET = new Set(DECISION_STATUSES);

export const SUPPRESSION_REASONS = Object.freeze([
  'cooldown',
  'session_limit',
  'turn_budget_exhausted',
  'start_budget_exhausted',
  'retry_limit_exhausted',
  'cost_budget_exhausted',
  'time_budget_exhausted',
  'conflict_refusal_precedence',
  'conflict_single_change_per_target',
  'conflict_combined_finish_refusal',
  'conflict_recursive_review',
  'facts_unavailable',
  'rule_disabled',
  'adapter_off',
  'unapproved_pack',
  'study_withheld',
]);
export const SUPPRESSION_REASON_SET = new Set(SUPPRESSION_REASONS);

export const DELIVERY_STATUSES = Object.freeze(['proposed', 'delivered', 'failed', 'not_attempted']);
export const DELIVERY_STATUS_SET = new Set(DELIVERY_STATUSES);

export const RESPONSE_STATUSES = Object.freeze([
  'within_window',
  'late_pass',
  'miss',
  'incomplete',
  'unknown',
  'unmeasured',
  'none',
]);
export const RESPONSE_STATUS_SET = new Set(RESPONSE_STATUSES);

export const INCOMPLETE_TRACE_REASONS = Object.freeze([
  'cancelled',
  'timeout',
  'truncated_output',
  'missing_observations',
  'unclosed_tool_call',
  'redacted',
  'adapter_crash',
  'replay_gap',
]);
export const INCOMPLETE_TRACE_REASON_SET = new Set(INCOMPLETE_TRACE_REASONS);

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Lightweight standalone structural validator for intervention records consumed by `computeScorecard`.
 * Does not depend on any specific runtime harness or product schema version.
 *
 * @param {unknown} record
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateRecord(record) {
  const errors = [];
  if (!isPlainObject(record)) {
    return { ok: false, errors: ['record: expected plain object'] };
  }

  if (typeof record.session_id !== 'string' || !record.session_id.trim()) {
    errors.push('record.session_id: expected non-empty string');
  }
  if (record.mode != null && !RECORD_MODE_SET.has(record.mode)) {
    errors.push(`record.mode: expected one of ${RECORD_MODES.join(', ')}`);
  }

  const opp = record.opportunity;
  if (!isPlainObject(opp)) {
    errors.push('record.opportunity: expected plain object');
  } else {
    if (typeof opp.rule_id !== 'string' || !opp.rule_id.trim()) {
      errors.push('record.opportunity.rule_id: expected non-empty string');
    }
    if (typeof opp.pack_id !== 'string' || !opp.pack_id.trim()) {
      errors.push('record.opportunity.pack_id: expected non-empty string');
    }
    if (typeof opp.seq !== 'number' || !Number.isSafeInteger(opp.seq) || opp.seq < 0) {
      errors.push('record.opportunity.seq: expected non-negative safe integer');
    }
  }

  const dec = record.decision;
  if (!isPlainObject(dec)) {
    errors.push('record.decision: expected plain object');
  } else {
    if (!DECISION_STATUS_SET.has(dec.status)) {
      errors.push(`record.decision.status: expected one of ${DECISION_STATUSES.join(', ')}`);
    }
    if (dec.status === 'suppressed' && !SUPPRESSION_REASON_SET.has(dec.suppression_reason)) {
      errors.push('record.decision.suppression_reason: suppressed decisions require a valid suppression_reason');
    }
    if (dec.status === 'selected' && dec.suppression_reason != null) {
      errors.push('record.decision.suppression_reason: selected decisions must have null or omitted suppression_reason');
    }
  }

  const deliv = record.delivery;
  if (!isPlainObject(deliv)) {
    errors.push('record.delivery: expected plain object');
  } else {
    if (!DELIVERY_STATUS_SET.has(deliv.status)) {
      errors.push(`record.delivery.status: expected one of ${DELIVERY_STATUSES.join(', ')}`);
    }
    if (typeof deliv.injected_bytes !== 'number' || !Number.isSafeInteger(deliv.injected_bytes) || deliv.injected_bytes < 0) {
      errors.push('record.delivery.injected_bytes: expected non-negative safe integer');
    }
    if (deliv.status === 'failed' && (typeof deliv.failure_reason !== 'string' || !deliv.failure_reason.trim())) {
      errors.push('record.delivery.failure_reason: failed delivery requires non-empty failure_reason');
    }
  }

  if (isPlainObject(dec) && isPlainObject(deliv)) {
    if (dec.status === 'suppressed' && deliv.status !== 'not_attempted') {
      errors.push('record.delivery.status: suppressed decision must have delivery.status = "not_attempted"');
    }
    if (dec.status === 'selected' && deliv.status === 'not_attempted') {
      errors.push('record.delivery.status: selected decision cannot have delivery.status = "not_attempted"');
    }
    if ((record.mode === 'silent' || record.mode === 'replay' || deliv.status !== 'delivered') && deliv.injected_bytes > 0) {
      errors.push('record.delivery.injected_bytes: must be 0 unless mode is "active" and delivery.status is "delivered"');
    }
  }

  const resp = record.response;
  if (!isPlainObject(resp)) {
    errors.push('record.response: expected plain object');
  } else if (!RESPONSE_STATUS_SET.has(resp.status)) {
    errors.push(`record.response.status: expected one of ${RESPONSE_STATUSES.join(', ')}`);
  }

  return { ok: errors.length === 0, errors };
}
