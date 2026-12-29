// Run agents and graders in a task's container image, which holds the project with its tools,
// packages and first build. Their containers have no network. An agent can reach only the hosts of its models,
// through a relay.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatDefinition, modelName } from './pi-arms.mjs';
import { openModelSockets } from './model-relay.mjs';
import { runGrader } from './run-grader.mjs';

/** Where an image keeps the project. Build tools store this path in their caches, so it cannot differ per run. */
export const IMAGE_PROJECT = '/work';
/** Where an agent finds its settings, its specification and its state. */
export const IMAGE_RUN = '/run/eval';
const IMAGE_PI = '/opt/pi';
export const IMAGE_MODULATOR = '/opt/modulator';
const IMAGE_RELAY = '/run/relay';
const HOME = '/home/dev';
const USER_ID = 1000;
const PLAIN = { NO_COLOR: '1' };

// Built-in Pi first-party provider endpoints used when models.json does not override baseUrl.
const BUILTIN_PROVIDER_URLS = Object.freeze({
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com',
  mistral: 'https://api.mistral.ai',
  openai: 'https://api.openai.com',
  openrouter: 'https://openrouter.ai/api/v1',
  xai: 'https://api.x.ai',
});

function run(command, args) {
  const res = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, env: { ...process.env, ...PLAIN } });
  if (res.error?.code === 'ENOENT') throw new Error(`This suite's tasks run in container images, and ${command} is not installed. See "Task images" in docs/running-benchmarks.md.`);
  if (res.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed: ${(res.stderr || res.stdout || String(res.error ?? '')).trim()}`);
  return res.stdout;
}

const inImage = (image, options, command) => ['run', '--rm', '--init', '--pull=never', '--network=none',
  `--userns=keep-id:uid=${USER_ID},gid=${USER_ID}`, `--env=HOME=${HOME}`, `--workdir=${IMAGE_PROJECT}`, ...options, image, ...command];

const memoryOptions = (gb) => (gb ? [`--memory=${gb}g`, `--memory-swap=${gb}g`] : []);

/**
 * Check that a task's image holds the pinned project, unchanged.
 *
 * @param {{ task: object, checkoutDir: string }} options `checkoutDir` is a clean checkout of the pinned commit
 * @returns {{ id: string, excludes: string }} the image's ID, and its rules for files that are no part of the project
 */
export function inspectTaskImage({ task, checkoutDir }) {
  const id = run('podman', ['image', 'inspect', '--format', '{{.Id}}', task.image]).trim();
  const script = `git rev-parse "HEAD^{tree}" && git status --porcelain && printf '\\0' && cat .git/info/exclude`;
  const output = run('podman', inImage(id, [], ['sh', '-c', script]));
  const [state, excludes] = output.split('\0');
  if (!id || excludes === undefined) throw new Error(`${task.name}: incomplete image inspection`);
  const [tree, ...changes] = state.trimEnd().split('\n');
  const wanted = run('git', ['-C', checkoutDir, 'rev-parse', 'HEAD^{tree}']).trim();
  if (tree !== wanted) throw new Error(`${task.name}: the project in image ${task.image} is not the pinned one. Build the image again.`);
  if (changes.length) throw new Error(`${task.name}: the project in image ${task.image} has changes:\n${changes.slice(0, 20).join('\n')}`);
  return { id, excludes };
}

/** The version of Podman, which runs the containers. */
export const requirePodman = () => run('podman', ['--version']).trim();

/** The host and port of a provider's API, from its settings in Pi's `models.json` or built-in defaults. */
export function modelEndpoint({ provider, settings, model }) {
  const id = model && modelName(model).slice(provider.length + 1);
  const own = id && chatDefinition(settings?.models, id);
  const baseUrl = own?.baseUrl ?? settings?.baseUrl ?? (Object.hasOwn(BUILTIN_PROVIDER_URLS, provider) ? BUILTIN_PROVIDER_URLS[provider] : null);
  if (!baseUrl) throw new Error(`Set "baseUrl" for "${provider}" in Pi's models.json. An agent in a task image can reach only the hosts of its models.`);
  const { protocol, hostname, port } = new URL(baseUrl);
  return { host: hostname, port: Number(port) || (protocol === 'http:' ? 80 : 443) };
}

/** The endpoints without repeats, each with the address that its name has inside the container. */
export function relayAddresses(endpoints) {
  const hosts = [...new Set(endpoints.map(({ host }) => host))];
  const unique = new Map(endpoints.map((endpoint) => [`${endpoint.host}:${endpoint.port}`, endpoint]));
  return [...unique.values()].map(({ host, port }) => ({ host, port, address: `127.0.1.${hosts.indexOf(host) + 1}` }));
}

/** Pi's files, and its command inside the image. Pi comes from this machine, so that one image serves every version. */
export function piMount(piExecutable, protectedPaths = []) {
  const parts = piExecutable.split(sep);
  const modules = parts.indexOf('node_modules');
  const source = modules > 0 ? parts.slice(0, modules + 1).join(sep) : dirname(piExecutable);
  // A read-only mount still exposes every file below it, including other providers' keys.
  const inside = (path, folder) => path === folder || path.startsWith(join(folder, sep));
  if (protectedPaths.some((path) => inside(path, source) || inside(source, path))) {
    throw new Error('Install Pi in a separate directory from the suite, output and Pi login before running task images.');
  }
  const target = modules > 0 ? `${IMAGE_PI}/node_modules` : IMAGE_PI;
  return { source, target, executable: target + piExecutable.slice(source.length) };
}

/**
 * Start a container for one agent from its task's image.
 *
 * @param {object} options
 * @param {string} options.image Image ID
 * @param {string} options.runDir The run's folder on this machine, shown as `IMAGE_RUN`
 * @param {{ source: string, target: string }[]} options.mounts Read-only folders
 * @param {{ host: string, port: number }[]} options.endpoints The only hosts that the agent can reach
 * @param {number} [options.memoryGb]
 */
export function startAgentSandbox({ image, runDir, mounts, endpoints, memoryGb = 0 }) {
  const name = `eval-agent-${randomBytes(6).toString('hex')}`;
  const relayDir = `${runDir}.relay`;
  const relayed = relayAddresses(endpoints);
  mkdirSync(relayDir);
  writeFileSync(join(relayDir, 'endpoints.json'), JSON.stringify(relayed));
  copyFileSync(fileURLToPath(new URL('./model-relay.mjs', import.meta.url)), join(relayDir, 'relay.mjs'));
  // The relay in the container is another user.
  for (const [path, mode] of [['', 0o755], ['endpoints.json', 0o644], ['relay.mjs', 0o644]]) chmodSync(join(relayDir, path), mode);
  const closeSockets = openModelSockets(relayDir, relayed);
  const remove = () => {
    spawnSync('podman', ['rm', '--force', '--ignore', '--time=0', name], { stdio: 'ignore' });
    closeSockets();
    rmSync(relayDir, { recursive: true, force: true });
  };
  try {
    // The relay runs as another user, so an agent that stops all of its processes cannot cut itself off.
    run('podman', inImage(image, [
      '--detach', `--name=${name}`, '--user=65534:65534', '--cap-drop=all', '--security-opt=no-new-privileges',
      '--sysctl=net.ipv4.ip_unprivileged_port_start=0', // The relay listens on port 443.
      ...new Set(relayed.map(({ host, address }) => `--add-host=${host}:${address}`)),
      `--volume=${relayDir}:${IMAGE_RELAY}:ro`, `--volume=${runDir}:${IMAGE_RUN}`,
      ...mounts.map(({ source, target }) => `--volume=${source}:${target}:ro`),
      ...memoryOptions(memoryGb),
    ], ['node', `${IMAGE_RELAY}/relay.mjs`, 'relay', IMAGE_RELAY]));
    run('sh', ['-c', 'for _ in $(seq 300); do podman logs "$1" 2>&1 | grep -q "^ready" && exit; sleep 0.1; done; podman logs "$1" >&2; exit 1', 'sh', name]);
  } catch (error) {
    remove();
    throw error;
  }
  return {
    remove,
    /** The command that runs `command` in the container. */
    exec: ({ command, args, env }) => ({
      command: 'podman',
      args: ['exec', `--user=${USER_ID}:${USER_ID}`, ...Object.entries(env).map(([key, value]) => `--env=${key}=${value}`), name,
        // The image's own PATH has its tools.
        'sh', '-c', `PATH=${IMAGE_RUN}/bin:$PATH exec "$@"`, 'sh', command, ...args],
    }),
    /** Stop everything in the container and copy the project out of it. */
    copyProject(destDir) {
      run('podman', ['pause', name]);
      run('podman', ['cp', `${name}:${IMAGE_PROJECT}`, destDir]);
    },
  };
}

/**
 * Apply a patch to the project in a task's image and grade it there.
 *
 * @returns {{ status: number | null, timed_out: boolean, error: string | null, stdout: string, stderr: string, patchFailed: boolean }}
 */
export function gradeInImage({ suiteDir, task, image, patchPath = null, reportFile, timeoutMs, memoryGb = 0, extraEnv = {} }) {
  const out = mkdtempSync(join(realpathSync(tmpdir()), 'agent-eval-image-'));
  const name = `eval-grade-${randomBytes(6).toString('hex')}`;
  try {
    mkdirSync(join(out, 'report'));
    chmodSync(join(out, 'report'), 0o777);
    const env = { ...extraEnv, AB_CHECK_REPORT: '/out/report.json', AB_TASK_DIR: '/suite' };
    const grade = task.grader_file ? ['node', `/suite/${task.grader_file}`] : ['/bin/sh', '-c', task.check];
    const options = [
      `--name=${name}`, `--volume=${realpathSync(resolve(suiteDir))}:/suite:ro`, `--volume=${join(out, 'report')}:/out`,
      ...(patchPath ? [`--volume=${realpathSync(patchPath)}:/candidate.patch:ro`] : []),
      ...memoryOptions(memoryGb),
      ...Object.entries(env).map(([key, value]) => `--env=${key}=${value}`),
    ];
    const script = `${patchPath ? 'git apply --binary --whitespace=nowarn /candidate.patch || { touch /out/patch-failed; exit 1; }; ' : ''}exec "$@"`;
    const res = runGrader('podman', inImage(image.id, options, ['sh', '-c', script, 'grade', ...grade]), {
      cwd: out, env: { ...process.env, ...PLAIN }, timeoutMs, cancelFile: image.cancelFile,
    });
    const report = join(out, 'report', 'report.json');
    if (existsSync(report)) writeFileSync(reportFile, readFileSync(report));
    // Podman reports its own failures with 125 to 127.
    const notStarted = res.status >= 125 && res.status <= 127 && !existsSync(report);
    return { ...res, error: res.error ?? (notStarted ? res.stderr.trim() : null), patchFailed: existsSync(join(out, 'report', 'patch-failed')) };
  } finally {
    spawnSync('podman', ['rm', '--force', '--ignore', name], { stdio: 'ignore' });
    rmSync(out, { recursive: true, force: true });
  }
}
