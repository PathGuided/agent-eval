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
| `p4-second-model` | The same rules, with the model from `--second-model` for Modulator's review, second look and witness check |

- **Modulator version:** `--modulator` names a checkout. Runs use a copy of its last commit, or of `--modulator-ref`. Uncommitted changes are left out.
- **Stack packs:** Modulator detects the languages of each task and loads their packs, as it does for its users. To give every task the same rules, pass `--modulator-stacks none` or a list such as `go,rust`. `plan.json` records the choice. A batch that an earlier version started has another default, so finish it with that version.
- **Review tasks:** `p1` and `p2` behave the same, because Modulator does not review a review. Use one of them.

## Limits

There is no limit on time, memory or spending unless you set one.

- `--timeout-min` stops a run and counts it as failed.
- `--memory-gb` limits the memory of each run and of its grader, on Linux with systemd. Beyond it, Linux kills the largest process of that run, and the agent goes on. Without it, a broken script of one agent can use all the memory of the machine and end the other runs.
- `--max-cost` starts no more runs once that much has been spent. Failed attempts count toward the limit, including on resume. A missing cost also pauses a capped batch. Runs in progress finish, so the total can go over.
- `--max-run-cost` ends a single run that costs more, and counts it as failed. Set it well above the cost of a normal run. It adds up the replies in Pi's events, so the cost of Modulator's own review is not included.

### Runs that cannot succeed

A slow run is left alone, however long it takes. A run ends early only for one of these reasons, which `result.json` records under `stop_reason`:

| `stop_reason` | When | Result |
| --- | --- | --- |
| `degenerate_loop` | The same tool call failed 20 times in a row, or 15 replies in a row failed or were empty. Automatic retries of one request count as one reply. | Failed. Repeated if the provider's errors caused it |
| `fatal_provider_error` | The provider refused 3 replies in a row because of the login or the balance | Repeated |
| `stalled_no_activity` | No activity for 3 hours while a shell command runs, or 30 minutes otherwise | Repeated if the model did not answer. Failed if a tool was running |
| `run_cost_cap` | The run went over `--max-run-cost` | Failed |
| `timeout` | The run went over `--timeout-min` | Failed |

Without `--timeout-min` and `--max-run-cost`, the last two never occur. A Modulator review, second look or witness search can report activity through its run’s `state/heartbeat` file while Pi is quiet. An unchanged file does not extend the deadline. Commits of Modulator before [#801](https://github.com/PathGuided/modulator/pull/801) report nothing while they review, so a review of more than 30 minutes looks stalled.

## Stopping and continuing

Run the same command again to continue. The saved plan includes the watchdog limits. Finish batches started before the three-hour command limit with the original evaluator, or use a new output directory for a new plan. Finished runs are kept. A run is repeated if it failed for reasons outside the agent, such as a provider error, and the earlier attempt moves to `.attempts/`. Pi first retries a failed request up to 20 times, for about 16 minutes, so a rate limit rarely ends a run. The waiting time counts in `wallMs`.

`plan.json` records the model, arms, seed, Pi version and Modulator commit. It also records each task’s repository commit and hashes of the manifest, specs, grader files and review patches. If any of them has changed, the command stops instead of mixing the results. To continue after Modulator has new commits, pass the recorded one with `--modulator-ref`.

## What the agent can reach

Each run gets a new folder with the project, the specification and the key for its own provider. A sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux) blocks the contents of:

- your home folder, except [language toolchains](../src/runner/sandbox.mjs). Packages that this machine downloaded are blocked too
- the temporary folders, where other runs and graders leave files
- the suite, the results and your Pi login, wherever they are

The sandbox has limits:

- **Network:** it stays open, because the agent has to reach its model. [Task images](#task-images) limit it to that host. `result.json` lists shell commands that may have used it, such as `curl` or `git clone`, under `networkCommands`. The list can miss some, for example a script that opens a connection. Read it before you rely on a result.
- **Provider key:** the agent can read the key it runs with. Use one with a spending limit.
- **Grading:** the grader runs code from the patch without a sandbox. Do not grade patches from people you do not trust.

On Linux the sandbox mounts toolchains read-only. The sandbox shows the agent only system folders such as `/usr` and `/etc`, the toolchains, and its own project. It also hides other programs and their sockets, so the agent cannot ask systemd or Docker to read a file for it. A blocked file is missing or reads as empty.

On other systems, isolate the whole command yourself, for example in a container, and pass `--no-sandbox`.

### Packages

Agents and graders use the packages that the suite's setup [prepared in the project](authoring-benchmarks.md#prepare-the-dependencies). Each gets separate temporary package caches and a copy of `~/.mix` and `~/.hex` without the Hex login, downloaded packages or Mix installs. These folders are deleted after use.

Graders start with the runner's Node executable or the system shell. They can still use the project's `.venv/bin` tools. A grader that sets up its own environment must pass on the package paths. Graders run outside the sandbox and can still access host files directly.

### Linux setup

Install `bubblewrap`. Ubuntu 24.04 and later also block it until you load Ubuntu's own profile for it:

```sh
sudo apt-get install bubblewrap apparmor-profiles
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

Install Pi with npm. Pi's own installer puts it in `~/.pi`, which the sandbox hides. Put toolchains in a system folder or in one of the [toolchain folders](../src/runner/sandbox.mjs) in your home folder.

Do not mix macOS and Linux runs in one comparison. The tools differ, and so can the results.

## Task images

A task can name a container image in its [`image`](suite-schema.md#task-level-fields) field. Its agents and graders then start like a developer with a working checkout: tools and packages are installed, and the project has been built before. Every run starts from the same image, so runs cannot affect each other, and every machine with the image gives them the same tools.

Agents and graders run in rootless [Podman](https://podman.io) containers without a network. A relay lets an agent reach only the host of its model's `baseUrl` in Pi's `models.json`. Servers and tests can use `localhost` as usual.

A run with an image is graded as soon as it ends. Other runs are graded after every agent has ended, so no agent can see a grader's files.

This needs Linux with Podman. [`setup-containers.sh`](../scripts/cubepath/setup-containers.sh) installs it on Ubuntu 24.04. The other steps on this page still need `node` and `git`. The user that runs `agent-eval` needs user ID 1000, the ID of the image's user.

An image has:

- the project in `/work`, owned by user 1000, as the clean checkout that `createTaskCheckout` in `@pathguided/agent-eval/preflight` makes. Before it runs anything, `agent-eval` checks that this is the pinned commit without changes. Files that Git ignores, such as `node_modules`, can be there too.
- `node`, `git` and a shell, for Pi and the grader
- the home folder `/home/dev` and a folder `/cache`, both of which the agent can write to. Set tools to keep their caches in `/cache`, and build the project once in the image, at `/work`: some tools only reuse a build from the same path.

Install Pi in a dedicated directory away from the suite, output and login files. The container can read its entire installation directory, including the surrounding `node_modules` tree for an npm install.

Never put a specification, a grader or a reference patch in an image. The agent gets the specification when it starts, and Pi and Modulator come from this machine.

`plan.json` records the ID of each image, and the command stops if an image has changed since the first run. `--memory-gb` applies to the containers, and `--no-sandbox` does not affect them.

## Check Modulator's review without model calls

`test/modulator-review.test.mjs` runs one `p2-default-pack` build in the sandbox with your Pi and a Modulator checkout. A local server plays the model, so it costs nothing:

```sh
AGENT_EVAL_MODULATOR=../modulator node --test test/modulator-review.test.mjs
```

It passes when the review ends with a verdict, the result counts its tokens and cost once, and only one Pi process ran. It removes `pi` from the run's `PATH`, so a Modulator that starts a second Pi fails. To measure such a Modulator anyway, set `AGENT_EVAL_PI_ON_PATH=1`. It still fails on the process count, after printing the peak memory. On Linux with systemd it also prints the peak memory of the whole run.

`AGENT_EVAL_MODULATOR_REF` selects another commit, and `AGENT_EVAL_PI` another Pi. Pi must be installed by npm where the sandbox can read it, as described above.

## Results

Each run has a folder `<out>/<task>/<arm>-<repeat>/`:

| File | Contents |
| --- | --- |
| `result.json` | Outcome, cost, tokens, time and why the run ended |
| `candidate.patch` or `review.json` | What was graded |
| `events.jsonl` | Pi's events, without partial messages |
| `state/` | Modulator's records, for `p1` and `p2` |

A run passes when the agent finished normally and the grader passed. Grading starts after all runs end, and the grader does not get the arm or the model.

Use `agent-eval analyze <out>` for the comparison and `agent-eval summarize <out>` for a table of runs. For an HTML report, use `npm run ab -- visualize <out>` in a Modulator checkout.

## Comparing arms

Decide what would count as a gain before you start. `--baseline` names the arm to compare with (the first one by default) and `--margin` the smallest gain that matters (0.05, which is 5 points). Both go into `plan.json` before the first run, and a batch cannot continue with other values.

`agent-eval analyze` then makes that comparison:

- **By task.** Repeats of one task are averaged first. They show how much a result varies, but they are not independent evidence, so `summarize` gives no p-values when tasks repeat.
- **Builds without a review count.** A build that Modulator did not review stays in the pass rate, because its users get such builds too. The report shows review completion for each arm that uses Modulator, including the baseline. The pass rate, review counts and check averages use the same pairs of graded runs, matched by task and repeat.
- **Checks passed.** The mean share of the grader's checks that passed, for each arm. A pass needs every check, so on hard tasks this shows a difference that the pass rate misses. It does not decide the result.
- **Coding and review apart.** They are different questions, with a result for each.
- **One main comparison.** The first arm after the baseline. Others are marked as secondary.
- **Nothing from half a batch.** The result stays "not settled" until every planned run has a grade.

| Result | Meaning |
| --- | --- |
| better | The gain is at least the margin, and the 95% interval lies above zero |
| worse | The 95% interval lies below zero |
| no gain worth having | The interval is narrow and rules out a gain as large as the margin |
| not settled | Too few tasks or runs to say, or data is missing |

The interval is the wider of a Student-t interval over tasks and a bootstrap over tasks.

### How many tasks and repeats

This table comes from a simulation with 28 tasks, a baseline that passes 35% of runs, and gains that vary between tasks. It shows how often `analyze` would report "better":

| True gain | 1 repeat | 3 repeats | 5 repeats |
| --- | --- | --- | --- |
| none | 2% | 3% | 3% |
| 7 points | 7% | 18% | 24% |
| 13 points | 17% | 48% | 64% |
| 20 points | 34% | 74% | 90% |

A batch that is too small mostly ends in "not settled". When it does report a gain, the figure is likely to be too high. Extra repeats help, but new tasks help more.
