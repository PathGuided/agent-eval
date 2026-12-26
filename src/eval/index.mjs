// Barrel exports for standalone evaluation analysis, scorecards, and summary reporting.

export {
  DECISION_STATUSES,
  DELIVERY_STATUSES,
  INCOMPLETE_TRACE_REASONS,
  RECORD_MODES,
  RESPONSE_STATUSES,
  SUPPRESSION_REASONS,
  validateRecord,
} from './constants.mjs';
export { latestRecords } from './records.mjs';
export {
  computeCacheHitShare,
  createSeededRng,
  fisherExactTwoSided,
  mcnemarExactTwoSided,
  mean,
  median,
  pairedTInterval95,
  pairedUpperBound95,
  roundTo,
  sampleStdDev,
  sortedQuantile,
  tCritical95,
} from './stats.mjs';
export {
  computeScorecard,
  renderScorecardMarkdown,
  renderScorecardText,
} from './scorecard.mjs';
export {
  analyzePairedRuns,
  PAIRED_VERDICTS,
  renderPairedAnalysisMarkdown,
  renderPairedOutcomeLines,
} from './paired-analyzer.mjs';
export {
  collectRunSummaries,
  renderSummaryMarkdown,
  renderSummaryText,
  summarizeResults,
} from './summary.mjs';
export { ANALYSIS_DEFAULTS, analyzeResults, renderAnalysisMarkdown } from './analyze.mjs';
