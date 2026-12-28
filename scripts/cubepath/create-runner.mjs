// Create one fresh, hourly Ubuntu runner with operator-IP-only key-only SSH.
// All resource IDs come from the operator. Default is preflight only.
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sshSourceIssues, validateAllowedSshCidr, validateAllowedSshSources } from './ssh-sources.mjs';
import {
  DEFAULT_USER,
  renderCloudInit,
  validateHostname,
  validateUsername,
} from './render-cloud-init.mjs';

const usage = `node scripts/cubepath/create-runner.mjs --key-file PATH --project ID --firewall ID --ssh-key ID
    --name HOST --location REGION --plan PLAN --max-compute-hourly USD --allow-ssh-from CIDR[,CIDR] [--user NAME] [--apply]
Default is preflight only. With --apply, creates one billable on-demand Ubuntu 24.04 VM.
The firewall group must be enabled and allow only TCP/22 from narrow operator CIDR(s) (never 0.0.0.0/0 or ::/0).
The ceiling covers compute only. IPv4 and taxes are additional. Destroy the VM to stop billing.`;

function readToken(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 8192) {
      throw new Error('Use a private regular API key file owned by the current user (mode 0600).');
    }
    const key = readFileSync(fd, 'utf8').trim();
    if (!/^[!-~]+$/.test(key)) throw new Error('Invalid API key file.');
    return key;
  } finally {
    closeSync(fd);
  }
}

export function validateFirewallGroup(group, projectId, allowedSshCidrs) {
  if (group?.enabled !== true || !Array.isArray(group.rules)) {
    throw new Error('Expected an enabled firewall group in this project.');
  }
  if (group.project_id !== projectId) {
    throw new Error('Expected an enabled firewall group in this project.');
  }
  const inbound = [];
  for (const rule of group.rules) {
    const dir = String(rule?.direction ?? '').toLowerCase();
    if (dir === 'out') continue;
    if (dir !== 'in') {
      throw new Error('Firewall group contains a rule with unrecognized direction.');
    }
    const proto = String(rule?.protocol ?? '').toLowerCase();
    const port = String(rule?.port ?? '').trim();
    if (proto !== 'tcp' || port !== '22') {
      throw new Error(`Firewall group allows non-SSH inbound traffic (${proto}:${port || 'any'}); only TCP/22 from operator IP(s) is permitted.`);
    }
    let normalizedSource;
    try {
      normalizedSource = validateAllowedSshCidr(String(rule?.source ?? ''));
    } catch {
      throw new Error(`Firewall group inbound SSH rule has unsafe source "${rule?.source ?? ''}"; use a narrow operator CIDR (never 0.0.0.0/0 or ::/0).`);
    }
    inbound.push(normalizedSource);
  }
  const issues = sshSourceIssues('Firewall group', inbound, allowedSshCidrs);
  if (issues.length) throw new Error(issues.join('; '));
  return inbound;
}

export function makeRequest(opts, state) {
  const name = validateHostname(opts.name);
  const user = validateUsername(opts.user ?? DEFAULT_USER);
  const allowSshFrom = validateAllowedSshSources(opts['allow-ssh-from']);
  const project = state.projects.find(row => row.project.id === opts.project);
  if (project?.project.billing_type !== 'hourly') throw new Error('Expected an hourly project.');
  if (project.vps.some(v => v.name === name)) {
    throw new Error('Runner name already in use.');
  }
  const group = state.groups.find(g => g.id === opts.firewall && g.project_id === opts.project);
  validateFirewallGroup(group, opts.project, allowSshFrom);
  if (!state.keys.sshkeys.some(k => k.id === opts['ssh-key'])) throw new Error('Unknown SSH key ID.');
  const plans = state.plans.locations.filter(l => l.location_name === opts.location)
    .flatMap(l => l.clusters).flatMap(c => c.plans).filter(p => p.plan_name === opts.plan && p.spot === false);
  const rate = Math.max(...plans.map(p => Number(p.effective_price_per_hour ?? p.price_per_hour)));
  const max = Number(opts['max-compute-hourly']);
  if (!Number.isFinite(max) || !(max > 0 && rate > 0 && rate <= max)) {
    throw new Error('No matching on-demand plan within the compute ceiling.');
  }
  const { yaml } = renderCloudInit({
    hostname: name,
    user,
    cubepathApi: true,
    allowSshFrom,
  });
  if (Buffer.byteLength(yaml) >= 16384) throw new Error('Cloud-init exceeds the provider limit.');
  return {
    rate,
    allowSshFrom,
    body: {
      name,
      user,
      plan_name: opts.plan,
      template_name: 'ubuntu-24',
      location_name: opts.location,
      ipv4: true,
      ipv6: true,
      enable_backups: false,
      ssh_key_ids: [opts['ssh-key']],
      firewall_group_ids: [opts.firewall],
      custom_cloudinit: yaml,
    },
  };
}

export async function runCli(args, {
  loadToken = readToken,
  request = fetch,
  log = console.log,
} = {}) {
  const requiredFields = ['project', 'firewall', 'ssh-key', 'key-file', 'name', 'plan', 'location', 'max-compute-hourly', 'allow-ssh-from'];
  const { values } = parseArgs({
    args,
    options: {
      ...Object.fromEntries(requiredFields.map(k => [k, { type: 'string' }])),
      user: { type: 'string' },
      apply: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return log(usage);
  if (requiredFields.some(k => !values[k])) throw new Error(usage);
  for (const k of ['project', 'firewall', 'ssh-key']) {
    if (!/^[1-9]\d*$/.test(values[k]) || !Number.isSafeInteger(Number(values[k]))) throw new Error('Invalid resource ID.');
    values[k] = Number(values[k]);
  }
  const token = loadToken(values['key-file']);
  async function api(path, body) {
    const response = await request('https://api.cubepath.com' + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(45000),
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      // The API explains a refusal, such as an account limit. Keep it short, and never repeat the request.
      const reason = (await response.text().catch(() => '')).replaceAll(token, '').slice(0, 300);
      throw new Error('CubePath ' + path + ' returned HTTP ' + response.status + (reason ? ': ' + reason + '.' : ''));
    }
    try { return await response.json(); } catch { throw new Error('Unexpected CubePath response.'); }
  }
  const [projects, groups, keys, plans] = await Promise.all(
    ['/projects/', '/firewall/groups', '/sshkey/user/sshkeys', '/vps/plans'].map(path => api(path)));
  const { body, rate, allowSshFrom } = makeRequest(values, { projects, groups, keys, plans });
  log(JSON.stringify({
    name: body.name,
    user: body.user,
    project: values.project,
    plan: values.plan,
    region: values.location,
    allowSshFrom,
    hourlyComputeUSD: rate,
    ipv4Extra: true,
    apply: Boolean(values.apply),
  }));
  if (!values.apply) return;
  try {
    const result = await api('/vps/create/' + values.project, body);
    if (!Number.isSafeInteger(result.vps_id)) throw new Error('Missing VM ID.');
    log('Created VM', result.vps_id, 'with login', body.user);
  } catch (error) {
    throw new Error(error.message + ' Check the project for this name before retrying.');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) runCli(process.argv.slice(2)).catch(error => {
  console.error(error.code?.startsWith('ERR_PARSE_ARGS') ? usage : error.message);
  process.exitCode = 1;
});
