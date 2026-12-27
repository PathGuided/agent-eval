# `@pathguided/agent-eval`

Standalone, zero-dependency, pure-ESM Node 22+ toolkit for **offline-reproducible coding-agent benchmarking**, **suite preflight verification**, **detached patch grading**, **sandboxed execution isolation**, and **paired statistical evaluation**.

Designed to work across Spec Gym, Modulator, and independent coding-agent evaluations with strict separation between public evaluation tooling and private benchmark suites.

## Features

- **Offline Multi-Stack Preflight (`agent-eval preflight` / `agent-eval-preflight`)**: Verifies pinned `base_sha`, clean repository state, SHA-256 digests (`spec`, `grader_file`, `reference_patch`), `base-fail`, and `N/N` deterministic `oracle-pass` under strict offline flags (`PIP_NO_INDEX=1`, `GOPROXY=off`, `CARGO_NET_OFFLINE=true`, `npm_config_offline=true`), writing `preflight-receipts.json`.
- **Benchmark Runner (`agent-eval run`)**: Runs coding and code review tasks with stock Pi, [Modulator](https://github.com/PathGuided/modulator) and a frontier model, each run in its own sandbox, then grades the results separately. No time limit unless you set one. See [Running Benchmarks](docs/running-benchmarks.md).
- **Detached Offline Grader (`agent-eval grade`)**: Exports a clean tree via `git archive`, applies a candidate patch, executes the task's acceptance grader offline, cross-validates `AB_CHECK_REPORT` and `__SPEC_GYM_GRADE__`, and outputs a normalized fail-closed JSON verdict. The grader has no time limit unless you set `--timeout-ms`.
- **Planned Comparison (`agent-eval analyze`)**: Compares arms by task with the baseline and margin that were fixed before the first run, and reports better, worse, no gain worth having, or not settled. See [Comparing arms](docs/running-benchmarks.md#comparing-arms).
- **Multi-Arm Paired Summarizer (`agent-eval summarize`)**: Aggregates `meta.json` and `result.json` files across arms, computing pass rates, Cost Per Passing Run (CPP), paired wins/losses/ties, two-sided Fisher's exact test and exact McNemar p-values (for tasks run once), wall time, and USD spend in text, Markdown, or JSON format.
- **Paired Full-Run Analyzer & Scorecards (`@pathguided/agent-eval/eval`)**: Seeded deterministic task-clustered bootstrap CIs, CPP ratio intervals, budget-substitution accounting, explicit verdicts (`benefit`, `harm`, `retire_no_practical_benefit`, `not_enough_runs`), and rule/pack funnel scorecards.
- **Execution Isolation Helpers (`@pathguided/agent-eval/sandbox`)**: macOS Seatbelt and Linux bubblewrap sandboxes, secret-scrubbed offline agent environment builder, and filtered provider-credential `agentDir` creator (`0600` permissions, zero hardcoded user paths).

## Requirements

- Node.js `>= 22.0.0` (zero npm runtime dependencies)
- `git` and `tar` on `PATH` (for clean `git archive` exports and `git apply`)
- [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) with an API key (only for `agent-eval run`)
- macOS `sandbox-exec` or [Linux `bubblewrap`](docs/running-benchmarks.md#linux-setup) (for `agent-eval run`, unless you isolate it yourself and pass `--no-sandbox`)

## CLI Usage

```sh
# 1. Verify a benchmark suite offline (3x base-fail + 3x oracle-pass determinism)
npx agent-eval preflight /path/to/suite
# or quick 1x check:
npx agent-eval preflight /path/to/suite --once
# standalone preflight binary:
npx agent-eval-preflight --suite /path/to/suite --repeats 3

# 2. Grade a candidate patch against a pinned task offline
npx agent-eval grade \
  --suite /path/to/suite \
  --task my-task-slug \
  --patch /path/to/candidate.patch \
  --pretty

# 3. Summarize multi-arm results (meta.json or result.json trees)
npx agent-eval summarize /path/to/results --baseline stock
npx agent-eval summarize /path/to/results --baseline stock --format markdown
npx agent-eval summarize /path/to/results --baseline stock --format json

# 4. Make the comparison that "agent-eval run" planned
npx agent-eval analyze /path/to/results
```

## Programmatic API

```js
import {
  analyzePairedRuns,
  computeScorecard,
  fisherExactTwoSided,
  renderPairedAnalysisMarkdown,
  summarizeResults,
} from '@pathguided/agent-eval/eval';

import { runPreflight } from '@pathguided/agent-eval/preflight';

import {
  buildOfflineAgentEnv,
  buildSeatbeltProfile,
  gradePatch,
  prepareFilteredAgentDir,
} from '@pathguided/agent-eval/runner';
```

## Documentation

- [Running Benchmarks](docs/running-benchmarks.md)
- [Temporary CubePath Hosts](docs/cubepath-hosts.md)
- [Authoring Real-World Coding-Agent Benchmarks](docs/authoring-benchmarks.md)
- [Suite, Grader, and Preflight Schemas](docs/suite-schema.md)
- [Contamination Prevention & Holdout Firewall](docs/holdout-firewall.md)

## Development & Tests

```sh
npm test
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
