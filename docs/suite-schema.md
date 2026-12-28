# Suite, Grader, and Preflight Schemas

This document specifies the JSON contracts used by `@pathguided/agent-eval` across `preflight`, `grade`, and `summarize`.

## 1. Suite Manifest (`tasks.json`)

Paths inside `tasks.json` are resolved relative to the directory containing `tasks.json`.

```json
{
  "suite_id": "oss-multi-stack-example-v1",
  "suite_version": "1.0.0",
  "holdout_tier": "dev",
  "tasks": [
    {
      "name": "py-example-feature",
      "role": "build",
      "repo": "py-example-feature/repo",
      "base_sha": "0123456789abcdef0123456789abcdef01234567",
      "spec": "py-example-feature/spec.md",
      "spec_sha256": "<64-hex-sha256>",
      "prompt": "Implement the feature described in the specification and verify all offline tests and static checks pass.",
      "check": "node \"$AB_TASK_DIR/py-example-feature/graders/acceptance.mjs\"",
      "grader_file": "py-example-feature/graders/acceptance.mjs",
      "grader_sha256": "<64-hex-sha256>",
      "reference_patch": "py-example-feature/reference.patch",
      "reference_patch_sha256": "<64-hex-sha256>",
      "expected_check_ids": [
        "baseline-pytest",
        "mypy-check",
        "req-1-core-contract",
        "req-2-edge-cases"
      ],
      "timeout_min": 25,
      "budget_usd": 3.0
    }
  ]
}
```

### Suite-Level Fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `suite_id` | `string` | Yes | Stable identifier for the benchmark suite. |
| `suite_version` | `string` | Yes | Semver version string for the suite manifest. |
| `holdout_tier` | `string` | No | Isolation tier (`dev`, `dev-hard`, `holdout`, or `retired`). |
| `bundle_sha256` | `string` | No | Optional frozen manifest digest for sealed holdout bundles. |
| `tasks` | `Task[]` | Yes | Non-empty list of task definitions. |

### Task-Level Fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | Yes | Unique task slug within the suite. |
| `role` | `string` | No | `"build"` (default) or [`"review"`](#review-tasks). |
| `repo` | `string` | Yes | Relative path to the clean pinned Git repository checkout. |
| `base_sha` | `string` | Yes (preflight) | Expected 40-hex commit SHA of `HEAD` in `repo`. |
| `prepared` | `boolean` | No | Set to `true` if the project needs files that Git ignores, such as installed packages or build output. Every copy of the project then includes the ignored files from `repo`. Without it, copies hold only the commit. |
| `image` | `string` | No | Container image with the project, its tools and its packages. The task's agents and graders then run in it. See [Task images](running-benchmarks.md#task-images). `prepared` has no effect on such a task, and review tasks cannot have an image. |
| `spec` | `string` | No | Relative path to `spec.md`. |
| `spec_sha256` | `string` | Recommended | Expected lowercase hex SHA-256 of `spec`. |
| `prompt` | `string` | Yes | Self-contained prompt supplied equally to all arms. |
| `grader_file` | `string` | Yes* | Relative path to a Node ESM acceptance grader executed via `node <grader_file>`. |
| `check` | `string` | Yes* | Fallback shell command executed via `sh -c` if `grader_file` is omitted. |
| `grader_sha256` | `string` | Recommended | Expected lowercase hex SHA-256 of `grader_file`. |
| `reference_patch` | `string` | Yes (preflight) | Relative path to reference unified diff patch (`git apply` compatible). |
| `reference_patch_sha256` | `string` | Recommended | Expected lowercase hex SHA-256 of `reference_patch`. |
| `expected_check_ids` | `string[]` | Recommended | Exact unique set of check IDs the grader must report on every run. |
| `timeout_min` | `number` | No | Suggested wall-time limit per run in minutes. No command here applies it. |
| `budget_usd` | `number` | No | Advisory spend cap per run in USD. |

\* Every build task must specify `grader_file` or `check` (or both).

### Review Tasks

A review task gives the agent a change and asks what is wrong with it. It has no grader or reference patch. It lists the known defects instead:

```json
{
  "name": "js-example-retry-review",
  "role": "review",
  "repo": "js-example-retry-review/repo",
  "base_sha": "0123456789abcdef0123456789abcdef01234567",
  "patch": "js-example-retry-review/change.patch",
  "patch_sha256": "<64-hex-sha256>",
  "prompt": "Review this change. It adds retries to the upload client.",
  "expected_verdict": "needs-fix",
  "defects": [
    {
      "id": "retries-forever",
      "locations": [{ "file": "src/upload.js", "lines": [40, 58] }]
    }
  ]
}
```

| Field | Required | Description |
| --- | --- | --- |
| `patch` | Yes | The change to review. The agent sees it as uncommitted changes. |
| `patch_sha256` | Recommended | Expected lowercase hex SHA-256 of `patch`. |
| `expected_verdict` | Yes | `"needs-fix"`, or `"pass"` for a change without defects. |
| `defects` | With `"needs-fix"` | Known defects. Each has an `id` and one or more `locations`, with line numbers in the changed file. |

A review passes when its verdict is right and a finding points into a location of every defect. To grade fairly:

- **List every place a good reviewer could name**, such as the faulty line and the caller it breaks. A range can cover a whole function.
- **Include changes without defects.** Otherwise an agent that always answers `needs-fix` looks good.
- **Read the findings before you draw conclusions.** A match shows that the agent pointed at the right lines, not that its explanation is right. `unmatched_findings` counts the findings that match no known defect. They can be false alarms or real problems you did not list.

`preflight` checks that the change applies and that each location exists in the changed file.

---

## 2. Grader Output Contracts

Graders run with `cwd` set to a clean `git archive` export (with candidate or reference patch applied) and with offline environment flags (`GOPROXY=off`, `CARGO_NET_OFFLINE=true`, `PIP_NO_INDEX=1`, `npm_config_offline=true`).

### `AB_CHECK_REPORT` JSON File

When `AB_CHECK_REPORT` is set in the environment, the grader writes UTF-8 JSON to that path:

```json
{
  "ok": true,
  "passed": 4,
  "total": 4,
  "checks": [
    {
      "id": "baseline-pytest",
      "name": "Full pytest suite passes offline",
      "ok": true,
      "duration_ms": 812,
      "detail": "120 passed in 0.62s"
    },
    {
      "id": "mypy-check",
      "name": "mypy passes with zero errors",
      "ok": true,
      "duration_ms": 440,
      "detail": "Success: no issues found"
    }
  ]
}
```

### `__SPEC_GYM_GRADE__` Stdout Marker

Graders should also emit a single-line JSON summary on stdout as their final output line:

```text
__SPEC_GYM_GRADE__={"ok":true,"passed":4,"total":4,"bad":[]}
```

Where:
- `ok`: `boolean` — `true` iff `passed === total` and `bad.length === 0`.
- `passed`: `integer` — count of checks with `ok === true`.
- `total`: `integer` — total number of checks executed.
- `bad`: `string[]` — ordered list of failing check IDs (`ok === false`).

### Fail-Closed Consistency Validation

Both `agent-eval preflight` and `agent-eval grade` enforce fail-closed validation:
1. If `expected_check_ids` is declared, every expected ID must appear **exactly once** (no missing, duplicate, or extra IDs).
2. `report.passed` must equal the exact count of `checks` with `ok === true`, and `report.total` must equal `checks.length`.
3. When both `AB_CHECK_REPORT` and `__SPEC_GYM_GRADE__` are present, `grade.ok`, `grade.passed`, `grade.total`, and `grade.bad` must match `report.checks` identically.
4. A candidate patch passes **only** when grader exit code is `0`, validation succeeds, `total > 0`, and `passed === total`.

---

## 3. Preflight Receipts (`preflight-receipts.json`)

Written by `agent-eval preflight <suite-dir>` (or `agent-eval-preflight --suite <dir>`):

```json
{
  "suite_id": "oss-multi-stack-example-v1",
  "suite_version": "1.0.0",
  "verified_at": "2026-12-25T18:42:51.822Z",
  "repeats": 3,
  "offline_env": {
    "GOPROXY": "off",
    "CARGO_NET_OFFLINE": "true",
    "PIP_NO_INDEX": "1",
    "npm_config_offline": "true"
  },
  "tasks": [
    {
      "name": "py-example-feature",
      "base_sha": "0123456789abcdef0123456789abcdef01234567",
      "grader_sha256": "<64-hex>",
      "spec_sha256": "<64-hex>",
      "reference_patch_sha256": "<64-hex>",
      "base_fail": {
        "runs": 3,
        "exit_code": 1,
        "passed": 2,
        "total": 4,
        "grade": { "ok": false, "passed": 2, "total": 4, "bad": ["req-1-core-contract", "req-2-edge-cases"] },
        "checks": []
      },
      "oracle_pass": {
        "runs": 3,
        "exit_code": 0,
        "passed": 4,
        "total": 4,
        "grade": { "ok": true, "passed": 4, "total": 4, "bad": [] },
        "checks": []
      },
      "deterministic": true
    }
  ]
}
```

---

## 4. Grading Verdicts (`agent-eval grade`)

`agent-eval grade` prints a verdict with `ok`, `reason` and one of three `outcome` values:

| `outcome` | Meaning |
| --- | --- |
| `passed` | Every expected check passed and the grader exited `0`. |
| `failed` | The patch is empty, does not apply, fails a check, or leaves the grader without a valid report. |
| `invalid` | The grader could not start, or reached a time limit you set. This says nothing about the patch: grade it again. |

How graders run:

- **Time:** there is no limit by default. `--timeout-ms` (or `timeoutMs`) sets one for `grade` and `preflight`.
- **Processes:** anything the grader leaves running in its process group is stopped when it ends, when you press Ctrl+C, or when the calling process dies.
- **Environment:** variables whose names look like credentials (such as `OPENROUTER_API_KEY` or `GH_TOKEN`) are withheld, because the grader runs code from the patch. Pass any the grader needs through `extraEnv`. Files in your home folder stay readable. To block those too, run the grader in a [sandbox](../README.md#features).

---

## 5. Run Result Files (`meta.json` / `result.json`) for `agent-eval summarize`

`agent-eval summarize <results-dir>` recursively scans `<results-dir>` for per-run `result.json` or `meta.json` files and normalizes both common layouts:

- **Study runner `meta.json`** (e.g., `<results-dir>/stage2_<arm>/<sid>/meta.json`):
  - `arm`, `sid` (used as `pair_key`), `task`, `after: { ok, n, bad }`, `min` (wall minutes), `cost` (USD), `timeout`.
- **A/B harness `result.json`** (e.g., `<results-dir>/<task>/<arm>-<rep>/result.json`):
  - `arm`, `task` / `task_id`, `repeat`, `passed` / `pass`, `wall_ms` / `wallMs` / `elapsed_ms`, `spend_usd` / `cost_usd` / `totalCostUsd`, `timed_out` / `timedOut`.

Paired comparisons match runs across arms by `pair_key` (`raw.pair_key`, else `raw.sid`, else `${task}::r${repeat}`) and compute:
- Pass rate, pass count, timeouts, mean/median wall time, total/mean USD spend, and Cost Per Passing Run (`CPP`, including failed attempts).
- `review_completion_rate`: the share of graded builds with `modulatorReviews` that received a verdict. Graded builds without a review stay in the pass rate.
- `check_share`: the mean share of the grader's checks that passed (`grade.passed` of `grade.total`).
- Paired `wins / losses / ties` vs `--baseline <arm>`.
- Two-sided Fisher's exact test p-value (`fisher_p_two_sided`) and exact two-sided McNemar p-value (`mcnemar_p_two_sided`).

`summarize` never guesses at missing data. It lists each gap under `warnings` and leaves out the figures that the gap would distort:

| Gap | Effect |
| --- | --- |
| A run has no grade, has `outcome: "invalid"`, or ended in an unrecovered infrastructure error | It counts as neither a pass nor a failure. The arm's cost per pass and all p-values against it are `null`. |
| A run has no cost | The arm's mean spend, spend difference and cost per pass are `null`. Total spend covers the runs that have a cost. |
| Some graded runs do not count their checks | The arm's `check_share` is `null`. |
| Tasks were run more than once | All p-values are `null`, because repeats of a task are not independent. Use [`agent-eval analyze`](running-benchmarks.md#comparing-arms). |
| Two runs in one arm share a pair key | Runs in that arm are not paired. Add `repeat` to each file. |
| Neither the file nor the folder names tell the arm from the task | The command stops and names the file. |
