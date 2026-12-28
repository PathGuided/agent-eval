import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRequest, runCli, validateFirewallGroup } from '../scripts/cubepath/create-runner.mjs';

const operatorIp = '203.0.113.10/32';
const opts = {
  name: 'eval-example',
  project: 42,
  firewall: 3,
  'ssh-key': 5,
  plan: 'gp.small',
  location: 'us-va-1',
  'max-compute-hourly': '0.021',
  'allow-ssh-from': operatorIp,
};
const group = {
  id: 3,
  project_id: 42,
  enabled: true,
  rules: [{ direction: 'in', protocol: 'tcp', port: '22', source: operatorIp, comment: 'Operator SSH' }],
};
const plan = { plan_name: 'gp.small', spot: false, price_per_hour: '0.04', effective_price_per_hour: 0.02 };
const plans = p => ({ locations: [{ location_name: opts.location, clusters: [{ plans: [p] }] }] });
const state = {
  projects: [{ project: { id: 42, billing_type: 'hourly' }, vps: [] }],
  groups: [group],
  keys: { sshkeys: [{ id: 5 }] },
  plans: plans(plan),
};

test('create request binds operator-IP-only firewall, registered SSH key, and ssh-only cloud-init', () => {
  const { rate, allowSshFrom, body } = makeRequest(opts, state);
  assert.equal(rate, 0.02);
  assert.deepEqual(allowSshFrom, [operatorIp]);
  const { custom_cloudinit: yaml, ...api } = body;
  assert.deepEqual(api, {
    name: opts.name,
    user: 'agenteval',
    plan_name: opts.plan,
    location_name: opts.location,
    template_name: 'ubuntu-24',
    enable_backups: false,
    ipv4: true,
    ipv6: false,
    ssh_key_ids: [5],
    firewall_group_ids: [3],
  });
  assert.ok(yaml.includes("passwd -l 'agenteval'"));
  assert.ok(yaml.includes(`ufw allow from ${operatorIp} to any port 22 proto tcp`));
  assert.ok(!yaml.includes('systemctl mask ssh'));
});

test('preflight rejects unsafe firewall rules, broad CIDRs, price, project, and duplicate runner state', () => {
  const check = changes => makeRequest(opts, { ...state, ...changes });

  for (const override of [
    { enabled: false },
    { project_id: 123 },
    { rules: [] },
    { rules: [...group.rules, { ...group.rules[0], source: '198.51.100.5/32' }] },
    { rules: [{ direction: 'in', protocol: 'tcp', port: '22', source: '0.0.0.0/0' }] },
    { rules: [{ direction: 'in', protocol: 'tcp', port: '22', source: '::/0' }] },
    { rules: [{ direction: 'in', protocol: 'tcp', port: '443', source: operatorIp }] },
    { rules: [{ direction: 'in', protocol: 'udp', port: '22', source: operatorIp }] },
    { rules: [{ direction: 'in', protocol: 'tcp', port: '22', source: '198.51.100.5/32' }] },
    { rules: [{ direction: 'weird', protocol: 'tcp', port: '22', source: operatorIp }] },
  ]) {
    assert.throws(() => check({ groups: [{ ...group, ...override }] }), /firewall/i);
  }

  // Outbound rules alongside valid inbound SSH rule are permitted.
  assert.deepEqual(
    validateFirewallGroup(
      {
        ...group,
        rules: [
          ...group.rules,
          { direction: 'out', protocol: 'tcp', port: null, source: '0.0.0.0/0' },
        ],
      },
      42,
      [operatorIp],
    ),
    [operatorIp],
  );

  for (const override of [{ spot: true }, { effective_price_per_hour: null }, { effective_price_per_hour: 0 }]) {
    assert.throws(() => check({ plans: plans({ ...plan, ...override }) }), /ceiling/);
  }
  assert.throws(() => check({ projects: [] }), /hourly/);
  assert.throws(() => check({ keys: { sshkeys: [] } }), /SSH key/);
  assert.throws(() => check({ projects: [{ ...state.projects[0], vps: [{ name: opts.name }] }] }), /already/);
  assert.throws(() => makeRequest({ ...opts, 'allow-ssh-from': '0.0.0.0/0' }, state), /allow-ssh-from/);
});

test('the CLI runs preflight without creating a VM and creates a billable VM only on explicit --apply', async () => {
  const args = ['--key-file', 'private-token', ...Object.entries(opts).flatMap(([k, v]) => ['--' + k, String(v)])];
  const responses = new Map([
    ['/projects/', state.projects],
    ['/firewall/groups', state.groups],
    ['/sshkey/user/sshkeys', state.keys],
    ['/vps/plans', state.plans],
  ]);
  const posts = [];
  const output = [];
  const io = {
    loadToken: () => 'private-api-token',
    log: (...items) => output.push(items.join(' ')),
    request: async (url, options) => {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, 'https://api.cubepath.com');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer private-api-token');
      if (options.method === 'GET') return Response.json(responses.get(pathname));
      assert.equal(options.method, 'POST');
      assert.equal(pathname, '/vps/create/42');
      posts.push(JSON.parse(options.body));
      return Response.json({ vps_id: 72 });
    },
  };
  await runCli(args, io);
  responses.set('/firewall/groups', [{
    ...group, rules: [...group.rules, { ...group.rules[0], source: '198.51.100.5/32' }],
  }]);
  await assert.rejects(runCli([...args, '--apply'], io), /unexpected CIDR/);
  assert.equal(posts.length, 0);
  responses.set('/firewall/groups', state.groups);
  await runCli([...args, '--apply'], io);
  assert.deepEqual(posts, [makeRequest(opts, state).body]);
  assert.match(output.join('\n'), /Created VM 72/);
  assert.doesNotMatch(output.join('\n'), /private-api-token/);
});
