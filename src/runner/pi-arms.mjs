// How each benchmark arm starts Pi. Modulator is an input: a snapshot of one of its commits, so
// this package does not depend on it. The arm names match Modulator's own A/B runner.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REVIEW_ANSWER_SHAPE } from './review.mjs';

export const ARMS = Object.freeze([
  'p0-stock',
  'p1-rules-only',
  'p1-quiet-compat',
  'p2-default-pack',
  'p2-quiet-recheck',
  'p2-quiet-verifier',
  'p2-quiet-concurrent',
  'p3-frontier',
  'p4-second-model',
]);
export const QUIET_ARMS = Object.freeze(['p1-quiet-compat', 'p2-quiet-recheck', 'p2-quiet-verifier', 'p2-quiet-concurrent']);
export const VERIFIER_MODE_BY_ARM = Object.freeze({
  'p2-quiet-recheck': 'generic-recheck',
  'p2-quiet-verifier': 'finish',
  'p2-quiet-concurrent': 'intake',
});
export const usesModulator = (arm) => ARMS.includes(arm) && arm !== 'p0-stock' && arm !== 'p3-frontier';

/** Pi's arguments and environment for one run. */
export function buildPiInvocation({
  arm, role, model, secondModel, thinking, prompt, specPath, modulatorDir, modulatorStacks,
  stateDir, sessionDir = null, sessionFile = null, sandboxed, appendPrompt = true,
}) {
  const sessionArgs = sessionFile
    ? ['--session', sessionFile]
    : sessionDir
      ? ['--session-dir', sessionDir]
      : ['--no-session'];
  const args = ['--mode', 'json', ...sessionArgs, '--no-extensions', '--no-skills', '--tools', '+grep,+find,+ls'];
  const env = {};
  if (usesModulator(arm)) {
    args.push('-e', join(modulatorDir, 'extensions', 'modulator.ts'));
    args.push('--modulator-engine', 'v2', '--modulator-mode', 'active', '--modulator-role', role);
    // Without the flag, Modulator detects the stacks of each task, as it does for its users.
    if (modulatorStacks && modulatorStacks !== 'auto') args.push('--modulator-stack', modulatorStacks);
    if (arm === 'p1-rules-only' || QUIET_ARMS.includes(arm)) args.push('--modulator-no-review');
    if (arm === 'p4-second-model') {
      for (const check of ['review-model', 'second-look', 'witness']) args.push(`--modulator-${check}`, secondModel);
    }
    if (specPath) args.push('--modulator-spec', specPath);
    Object.assign(env, {
      PI_MODULATOR_PRESERVE_TOOLS: '1',
      MODULATOR_STATE_DIR: stateDir,
      PI_MODULATOR_AB_STAGE: role, // Makes Modulator log its start and what its own reviews cost.
      ...(QUIET_ARMS.includes(arm) ? { PI_MODULATOR_AB_PRESET: 'quiet' } : {}),
      ...(VERIFIER_MODE_BY_ARM[arm] ? { PI_MODULATOR_AB_VERIFIER: VERIFIER_MODE_BY_ARM[arm] } : {}),
      ...(VERIFIER_MODE_BY_ARM[arm] && secondModel ? { PI_MODULATOR_AB_VERIFIER_MODEL: secondModel } : {}),
    });
  }
  args.push('--model', model);
  if (thinking) args.push('--thinking', thinking);

  if (appendPrompt) {
    const parts = [prompt];
    if (specPath) parts.push(`Read the specification at ${specPath}.`);
    // Agents write to /tmp out of habit and would lose a step to each blocked write.
    if (sandboxed) parts.push('Keep temporary files in $TMPDIR. You cannot write directly to /tmp.');
    if (role === 'review') {
      parts.push('The change to review is not committed: see `git status` and `git diff HEAD`. Give the file and line of each finding.');
      parts.push(
        usesModulator(arm)
          ? `End by calling modulator_complete_review with arguments of the exact shape \`${REVIEW_ANSWER_SHAPE}\`.`
          : `End your final response with a fenced \`\`\`json block of the exact shape \`${REVIEW_ANSWER_SHAPE}\`.`,
      );
    }
    args.push(parts.join('\n\n'));
  }
  return { args, env };
}

const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});

function configuredKey(value, agentDir) {
  if (typeof value !== 'string' || !value) return null;
  if (value.startsWith('!')) {
    // Pi runs this command itself. Run it here, because the agent's sandbox hides the login it reads.
    return execFileSync('sh', ['-c', value.slice(1)], {
      encoding: 'utf8',
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  }
  const name = /^\$?\{?([A-Z][A-Z0-9_]*)\}?$/.exec(value)?.[1];
  return name ? process.env[name] : value;
}

/**
 * Read one provider's API key and model settings from Pi's own configuration.
 * @param {{ provider: string, agentDir: string }} options
 */
export function readProviderLogin({ provider, agentDir }) {
  const saved = readJson(join(agentDir, 'auth.json'))[provider];
  if (saved?.type === 'oauth') {
    // A refresh replaces the token, so a run with a copy would sign the user out.
    throw new Error(`"${provider}" uses a subscription login, which runs cannot share safely. Use a provider with an API key.`);
  }
  const { apiKey, ...settings } = readJson(join(agentDir, 'models.json')).providers?.[provider] ?? {};
  const key = configuredKey(saved?.key, agentDir) || configuredKey(apiKey, agentDir);
  if (!key) throw new Error(`No API key for "${provider}" in Pi's configuration (${agentDir})`);
  return { provider, key, settings };
}

// Keep the endpoint and routing settings in the plan. Credentials can also occur in
// URL userinfo, query parameters and fragments. Leave the live Pi settings untouched.
function publicSettings({ headers, apiKey, baseUrl, ...rest }) {
  if (baseUrl === undefined) return rest;
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return rest;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return rest;
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return { ...rest, baseUrl: url.href };
}

// Modulator interprets a final thinking level separately from the model ID.
export const modelName = (reference) => reference.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '');

// Built-in Pi first-party provider endpoints used when models.json does not override baseUrl.
const BUILTIN_PROVIDER_URLS = Object.freeze({
  anthropic: 'https://api.anthropic.com',
  deepseek: 'https://api.deepseek.com',
  mistral: 'https://api.mistral.ai',
  openai: 'https://api.openai.com',
  openrouter: 'https://openrouter.ai/api/v1',
  xai: 'https://api.x.ai',
});

export const builtinProviderUrl = (provider) => Object.hasOwn(BUILTIN_PROVIDER_URLS, provider) ? BUILTIN_PROVIDER_URLS[provider] : null;

// Pi tries literal chat IDs before thinking suffixes. Compose custom chat
// endpoints in declaration order, with the same ID and API precedence as Pi.
export function chatDefinition({ provider, settings }, model) {
  const builtinUrl = builtinProviderUrl(provider);
  const literal = model?.slice(provider.length + 1);
  if (!literal) return;
  const chats = new Map();
  for (const entry of settings?.models ?? []) {
    if ((entry.type ?? 'chat') !== 'chat') continue;
    const api = entry.api ?? settings.api;
    const previous = chats.get(entry.id);
    // Built-ins supply defaults before custom definitions are applied.
    let url = entry.baseUrl ?? settings.baseUrl ?? previous?.url ?? builtinUrl;
    if (!url) {
      const available = [...chats.values()];
      const defaults = (api && available.find(chat => chat.api === api))
        ?? available.find(chat => chat.api === 'openai-completions') ?? available[0];
      url = defaults?.url;
    }
    chats.set(entry.id, { entry, api: api ?? previous?.api, url });
  }
  const find = (id) => [...chats.values()].find(({ entry }) => entry.id.toLowerCase() === id.toLowerCase());
  const match = find(literal) ?? find(modelName(literal));
  if (!match) return;
  const { entry, url } = match;
  return entry.baseUrl == null && settings.baseUrl == null && url && url !== builtinUrl ? { ...entry, baseUrl: url } : entry;
}

export function describeModel({ provider, settings }, model) {
  const { models, modelOverrides, ...shared } = publicSettings(settings);
  const own = chatDefinition({ provider, settings }, model);
  const id = own?.id ?? modelName(model).slice(provider.length + 1);
  return {
    ...shared,
    ...(own && { model: publicSettings(own) }),
    ...(modelOverrides?.[id] && { override: publicSettings(modelOverrides[id]) }),
  };
}

/** Write a Pi configuration folder that holds these providers and nothing else from the user's setup. */
export function writeAgentDir(dir, logins) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });
  write('auth.json', Object.fromEntries(logins.map(({ provider, key }) => [provider, { type: 'api_key', key }])));
  // Pi waits up to a minute between retries. With its default of 3, a busy provider ends a long run after 14 seconds.
  write('settings.json', { retry: { maxRetries: 20 } });
  const configured = logins.filter(({ settings }) => Object.keys(settings).length > 0);
  if (configured.length) write('models.json', { providers: Object.fromEntries(configured.map(({ provider, settings }) => [provider, settings])) });
}
