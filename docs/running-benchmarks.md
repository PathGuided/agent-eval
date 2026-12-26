# Running Benchmarks

`agent-eval run` gives each task to each arm, captures what the agent produced, and grades it separately. It runs [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) and handles both coding (`build`) and code review (`review`) tasks. Your model provider bills each run.

```sh
agent-eval preflight ./suite                 # check the suite first

agent-eval run \
  --suite ./suite \
  --out ./results \
  --model provider/model \
  --arms p0-stock,p2-default-pack \
  --modulator ../modulator \
  --repeats 3 \
  --dry-run                                  # check inputs and list the runs, without calling the model
```

Remove `--dry-run` to start. Pi must be installed and have an API key for the provider. Subscription logins are refused, because refreshing a copy of one would sign you out.

## Arms

| Arm | What runs |
| --- | --- |
| `p0-stock` | Pi without extensions or skills |
| `p1-rules-only` | Pi with [Modulator](https://github.com/PathGuided/modulator)'s rules, without its review |
| `p2-default-pack` | The same rules, with Modulator's own review of each build |
| `p3-frontier` | Stock Pi with the model from `--frontier-model` |

- **Modulator version:** `--modulator` names a checkout. Runs use a copy of its last commit, or of `--modulator-ref`. Uncommitted changes are left out.
- **Stack packs:** none load by default, so every task gets the same rules. Name them with `--modulator-stacks`.
- **Review tasks:** `p1` and `p2` behave the same, because Modulator does not review a review. Use one of them.

## Limits

There is no time limit and no spending limit unless you set one.

- `--timeout-min` stops a run and counts it as failed.
- `--max-cost` starts no more runs once that much has been spent. Failed attempts count toward the limit, including on resume. A missing cost also pauses a capped batch. Runs in progress finish, so the total can go over.

## Stopping and continuing

Run the same command again to continue. Finished runs are kept. A run is repeated if it failed for reasons outside the agent, such as a provider error, and the earlier attempt moves to `.attempts/`.

`plan.json` records the model, arms, seed, Pi version and Modulator commit. It also records each task’s repository commit and hashes of the manifest, specs, grader files and review patches. If any of them has changed, the command stops instead of mixing the results. To continue after Modulator has new commits, pass the recorded one with `--modulator-ref`.

## What the agent can reach

Each run gets a new folder with the project, the specification and the key for its own provider. On macOS, a sandbox blocks reads and writes to the suite, the results, other runs and your Pi login. It also blocks reads from the [default private folders](../src/runner/sandbox.mjs).

The sandbox has limits:

- **Network:** it stays open, because the agent has to reach its model.
- **Provider key:** the agent can read the key it runs with. Use one with a spending limit.
- **Home folder:** the agent can write to parts of it, such as package caches, and read what is not on the blocked list.

Other systems have no `sandbox-exec`. Isolate the whole command there, for example in a container, and pass `--no-sandbox`.

## Results

Each run has a folder `<out>/<task>/<arm>-<repeat>/`:

| File | Contents |
| --- | --- |
| `result.json` | Outcome, cost, tokens, time and why the run ended |
| `candidate.patch` or `review.json` | What was graded |
| `events.jsonl` | Pi's events, without partial messages |
| `state/` | Modulator's records, for `p1` and `p2` |

A run passes when the agent finished normally and the grader passed. Grading starts after all runs end, and the grader does not get the arm or the model.

Use `agent-eval summarize <out>` for the comparison. For an HTML report, use `npm run ab -- visualize <out>` in a Modulator checkout.
