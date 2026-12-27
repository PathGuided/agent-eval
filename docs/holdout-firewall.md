# Contamination Prevention & Holdout Firewall

Credible coding-agent benchmarks require a strict boundary between **open evaluation tooling**, **private development suites**, and **sealed holdout suites**. This document defines the firewall rules enforced by PathGuided evaluations.

## 1. Public Tooling vs. Private Benchmark Separation

Keep evaluation software and benchmark content in separate repositories:

| Repository Class | Visibility | Allowed Contents | Prohibited Contents |
| --- | --- | --- | --- |
| **Evaluation Toolkit** (e.g., `PathGuided/agent-eval`) | **Public** (Apache-2.0) | Preflight verifier, detached patch grader, sandbox profile builder, paired statistical analysis, scorecards, schemas, methodology docs, synthetic fixture tests. | Real benchmark `spec.md`, hidden `acceptance.mjs` graders, `reference.patch` files, study evidence logs, host-specific local paths, API keys or auth files. |
| **Benchmark Store** (e.g., `PathGuided/agent-eval-benchmarks`) | **Private** | `dev` / `dev-hard` specs, reference patches, acceptance graders, pinned upstream repo manifests (`repos.json`), `preflight-receipts.json`, sealed holdout repository slate (`HOLDOUT-SLATE.md`), study `FINDINGS.md` and runner scripts. | Unfiltered credentials (`auth.json`, tokens, `.env`), raw upstream `repo/` clones (materialize from pinned `base_sha` instead). |
| **Sealed Holdout Store** | **Private (coordinator-only)** | Holdout specs, reference patches, acceptance graders, `blind-map.json`, raw transcripts and run artifacts. | Exposure to harness, rule, or pack authors prior to formal retirement. |

### Zero-Leak Public Hygiene Rules

Before publishing or committing to the public toolkit repository:
- Verify zero credentials, API keys, bearer tokens, or provider auth payloads.
- Verify zero personal filesystem paths (derive host paths dynamically from `os.homedir()` and `os.tmpdir()`).
- Verify zero private benchmark task names, prompts, specs, graders, or study transcripts.

## 2. Whole-Repository Holdout Separation

Never split tasks inside a single repository into "tuning" and "holdout" subsets. Shared build scripts, directory conventions, error formats, and test harnesses leak repository-specific tuning into holdout scores.

| Tier | Purpose | Visibility to Harness / Rule Authors | Valid for Generalization Claims? |
| --- | --- | --- | --- |
| `dev` / `dev-hard` | Harness development, failure diagnosis, prompt/rule iteration, pre-registration calibration. | Full access to specs, graders, patches, and logs. | **No** — report as development/tuning evidence only. |
| `holdout` | Frozen final evaluations on completely disjoint upstream repositories and maintainers/orgs. | Aggregate scorecards only. | **Yes**, while unexposed and evaluated under blind grading. |
| `retired` | Post-study walkthroughs and cleared reproducible case studies. | Cleared artifacts only. | **No** — retirement is permanent and one-way. |

## 3. Execution Isolation Controls

Every evaluated agent subprocess must run inside a clean, isolated environment:

1. **Clean `git archive` export**: Export the pinned `base_sha` via `git archive` into a fresh disposable working directory and initialize a single synthetic base commit. Never expose upstream `.git` history, remotes, tags, or stashes.
2. **Filesystem read/write confinement (`sandbox.mjs`)**: On macOS, run agent subprocesses under `sandbox-exec` using `buildSeatbeltProfile`. It blocks the home folder except for language toolchains, both temporary folders, and any path you name, such as the benchmark store. The run's disposable `workDir` stays readable and writable. On Linux, `buildBubblewrapArgs` gives the agent a file tree without those folders, and hides other programs and their sockets.
3. **Filtered provider credentials (`prepareFilteredAgentDir`)**: Never expose the host's full `auth.json` or environment variables to the agent. Construct a per-run `agentDir` containing **only** the allowlisted provider key(s) for that run (written mode `0600`) and scrub host environment variables with `buildOfflineAgentEnv`.
4. **Offline package enforcement**: Set `GOPROXY=off`, `CARGO_NET_OFFLINE=true`, `PIP_NO_INDEX=1`, and `npm_config_offline=true` during both agent execution and detached grading so neither agent nor grader can pull unpinned packages or leak data via package registries.
5. **Detached grading**: Capture the candidate diff (`git diff --cached --binary HEAD`), destroy the agent workspace, export the pinned base afresh, apply the patch, and run the acceptance grader offline with `agent-eval grade`. Never execute hidden graders inside the live agent workspace or pass arm labels (`AB_RESULT_FILE`, `arm`) to the grader.

## 4. Author Firewall & Blind Custody

- Assign opaque `submission_id` values in a coordinator-only `blind-map.json` before grading holdout blocks.
- Keep active holdout prompts, patches, transcripts, and failure traces off-limits to rule and harness authors.
- Whenever a new failure class is hypothesized from aggregate holdout numbers, reproduce and iterate on a separate `dev` / `dev-hard` repository instead.
