# Authoring Real-World Coding-Agent Benchmarks

This guide describes how to author high-signal, offline-reproducible coding benchmarks that discriminate meaningfully between models, harnesses, and runtime policies without suffering from ceiling collapse, flaky graders, or training-set memorization.

## 1. Choose a Substantial Real Open-Source Repository

Avoid toy greenfield templates or synthetic single-file puzzles. Prefer **large, actively engineered real open-source repositories** with:

1. **Permissive license** (MIT, Apache-2.0, BSD, ISC, or Unlicense) with clear attribution and distribution terms.
2. **Real multi-file architecture** — existing types, invariants, concurrency primitives, CLI wiring, persistence formats, or public API surfaces where a new feature must integrate cleanly without breaking existing behavior.
3. **100% offline build and test execution** — all runtime and dev dependencies can be [installed inside the project](#prepare-the-dependencies) so the full baseline test suite and static checks run cleanly under:
   - `PIP_NO_INDEX=1`
   - `GOPROXY=off`
   - `CARGO_NET_OFFLINE=true`
   - `npm_config_offline=true`
4. **Fast deterministic feedback** — baseline tests plus hidden acceptance checks complete in under 3 minutes on evaluation hardware with zero wall-clock flakes or external network dependencies.
5. **Pinned immutable base commit (`base_sha`)** — freeze the upstream repository at a specific 40-hex commit SHA and build a **net-new feature** rather than replaying an old upstream issue/PR that models may have memorized during pretraining.

### Prepare the dependencies

Agents and graders cannot use the package caches of the machine. Install what the project and its tests need inside `repo`, with fixed versions, and set [`prepared`](suite-schema.md) on the task. Every copy of the project then includes it.

| Tool | Where to install |
| --- | --- |
| npm, pnpm, Yarn | `node_modules`, from the lockfile |
| Python | `.venv`, with `uv venv --relocatable` and exact versions |
| Go | `.deps/go`: `GOMODCACHE="$PWD/.deps/go" go mod download -modcacherw` |
| Cargo | `.deps/cargo`: `CARGO_HOME="$PWD/.deps/cargo" cargo fetch --locked` |
| Gradle | `.deps/gradle`: run the build once with `GRADLE_USER_HOME="$PWD/.deps/gradle"` |

`GOMODCACHE`, `CARGO_HOME` and `GRADLE_USER_HOME` point to these `.deps` folders in each run if they exist, and `.venv/bin` comes first on `PATH`. A grader that builds its own environment has to pass these variables on. Add `.deps/`, and other folders that the project does not ignore, to `.git/info/exclude`. A project without dependencies needs no setup.

If a task's dependencies change, agents can do more or less than before. Measure its difficulty again.

## 2. Architect and Critique the Feature Specification

Use a structured multi-stage specification pipeline against the pinned base repository:

```text
spec-architect-initial  ──►  critics (architecture / edge-case / type-safety)  ──►  write
```

1. **`spec-architect-initial`**: Inspect the pinned repository's existing idioms, types, error hierarchy, lock/concurrency model, and test patterns. Draft a realistic, self-contained feature that belongs naturally in the library or tool.
2. **`critics`**: Run adversarial review passes over the draft specification to eliminate:
   - Ambiguous semantics (e.g., unclear return types, unspecified tie-breaking, undefined error precedence, or unspecified behavior on boundary inputs like `0`, empty sets, `None`/`nil`, or re-entrant calls).
   - Unspecified interactions with existing invariants (serialization, copy/clone, type stubs `.pyi`, `#![deny(missing_docs)]`, race safety under `-race`, persistence/AOF replay, or backward compatibility).
   - Over-coupled implementation prescriptions — specify **observable contracts and edge-case semantics**, not private helper names, so valid alternative implementations pass.
3. **`write`**: Freeze the unambiguous `spec.md` with clear numbered requirements (`REQ-1` … `REQ-N`) and explicit acceptance contracts.

## 3. Calibrate Difficulty with Compound Steps (30–60% Pass-1 Target)

A benchmark with 95% stock Pass-1 cannot measure harness or review improvements (ceiling collapse); a benchmark with 0% Pass-1 due to underspecification or excessive length wastes budget without signal (floor collapse). Aim for **30–60% Pass-1 discrimination** across target workhorse models.

When initial piloting shows individual architectural steps are too easy (stock models pass >75% on the first attempt):

- **Combine adjacent, interacting steps into a single compound step** rather than adding artificial trivia or vague requirements.
- Compound steps force the agent to preserve **cross-cutting invariants** simultaneously across the codebase — for example:
  - Combining transactional rollback semantics, conditional mutations, and resource quotas so aborting a nested unit of work restores secondary indexes, expirations, accounting state, and persistence logs atomically under concurrent access.
  - Combining capacity/eviction policies, grace windows, batch atomicity, and public wrapper/stub parity so typed callers and static checkers agree across every entry point.
  - Combining traversal limits, cycle/dedup handling, pre-descent filtering, and live telemetry across multiple iterator APIs while satisfying strict lint/documentation gates.
- Every requirement in a compound step must remain **100% explicit in `spec.md`** — difficulty should come from genuine engineering interactions and invariants, never from hidden guesswork.

## 4. Build the Reference Solution & Deterministic Offline Acceptance Grader

For each task:

1. **Author a clean `reference.patch`** (a standard `git diff` against `base_sha`) that implements `spec.md` completely and adds idiomatic repository tests.
2. **Author a deterministic offline acceptance grader (`graders/acceptance.mjs`)** that:
   - Runs the repository's full baseline test suite and static checks (`pytest`, `mypy`, `go test -race ./...`, `go vet ./...`, `cargo test --offline`, etc.).
   - Runs independent behavioral acceptance checks mapped 1-to-1 to the numbered requirements (`expected_check_ids` in `tasks.json`).
   - Executes strictly against the exported working tree in `process.cwd()` without reading any run metadata, arm labels, or external paths.
   - Emits **both**:
     1. A structured JSON report to `process.env.AB_CHECK_REPORT` (`{ ok, passed, total, checks: [...] }`).
     2. A final stdout marker line `__SPEC_GYM_GRADE__={"ok":...,"passed":...,"total":...,"bad":[...]}`.
   - Exits `0` if and only if every expected check passes; exits nonzero otherwise.

## 5. Run 3/3 Offline Preflight Before Any Paid Evaluation

Before running agents against a new or revised suite, freeze SHA-256 digests (`spec_sha256`, `grader_sha256`, `reference_patch_sha256`) in `tasks.json` and run 3-repeat offline preflight:

```sh
agent-eval preflight /path/to/suite --repeats 3
```

Preflight enforces all four mandatory gates fail-closed:

| Gate | Requirement |
| --- | --- |
| **Pinned & clean base** | `git rev-parse HEAD` equals `base_sha` and `git status --porcelain` is empty. |
| **Digest integrity** | SHA-256 of `spec`, `grader_file`, and `reference_patch` match `tasks.json`. |
| **Base-fail (3/3)** | Unpatched `git archive` export fails at least one acceptance check, emits every expected check ID, exits nonzero, and produces identical check outcomes across all 3 runs. |
| **Oracle-pass (3/3)** | Applying `reference_patch` to a fresh `git archive` export passes 100% of expected checks, exits `0`, and produces identical check outcomes across all 3 runs under strict offline environment variables. |

Commit the resulting `preflight-receipts.json` alongside `tasks.json` in your private benchmark repository. Never freeze or launch paid runs on a task that fails preflight.
