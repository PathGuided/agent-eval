# Temporary CubePath Hosts

These scripts create an hourly [CubePath](https://cubepath.com) VM, lock it down, check it, and prepare it for a reusable snapshot. Run them from a checkout of this repository on your own computer, unless a step says otherwise. They need Node 22 or later, OpenSSH and Bash.

The setup includes the [Linux sandbox](running-benchmarks.md#linux-setup) that `agent-eval run` needs.

## 1. Set up CubePath once

1. Create an SSH key and register its public half with CubePath:

   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/cubepath_agent_eval -C cubepath-agent-eval
   ```

2. Create a firewall group in an hourly project. Allow inbound TCP/22 from your own address only, such as `203.0.113.10/32`, and allow all outbound traffic. To print this policy:

   ```sh
   node scripts/cubepath/render-cloud-init.mjs --firewall-spec
   ```

3. Save an API token in a file that only you can read (`chmod 600`), outside any repository.

## 2. Create a VM

`create-runner.mjs` checks the project, firewall, SSH key and price. It creates nothing without `--apply`.

```sh
MY_IP="$(curl -4 -fsS https://ifconfig.me/ip)/32"
args=(--key-file "$CUBEPATH_KEY_FILE" --project "$PROJECT_ID" --firewall "$FIREWALL_ID"
      --ssh-key "$SSH_KEY_ID" --location us-va-1 --plan gp.small --max-compute-hourly 0.03
      --allow-ssh-from "$MY_IP" --name agent-eval-1)

node scripts/cubepath/create-runner.mjs "${args[@]}"           # check only
node scripts/cubepath/create-runner.mjs "${args[@]}" --apply   # starts billing
```

- The price limit covers compute. IPv4 and taxes are extra.
- A new CubePath account can only create VMs up to a monthly price. It refuses larger plans with `tier.level_limit`. Use several small VMs from [one snapshot](#5-save-a-snapshot-optional) instead.
- Spot plans are refused, because losing the VM would end runs that you have paid for.
- If creation reports an error, look for the VM in the CubePath console before you try again.

## 3. Lock it down and check it

Add the VM to `~/.ssh/config`:

```sshconfig
Host agent-eval-1
    HostName <vm-public-ipv4>
    User agenteval
    IdentityFile ~/.ssh/cubepath_agent_eval
    IdentitiesOnly yes
```

Before you accept the host key, compare its fingerprint with the boot log in the CubePath console. Then finish the SSH settings and run the checks:

```sh
ssh agent-eval-1 'sudo -n cloud-init status --wait'
node scripts/cubepath/render-cloud-init.mjs --post-boot | ssh agent-eval-1 'sudo -n bash -se'
node scripts/cubepath/verify-node-security.mjs agent-eval-1 --allow-ssh-from "$MY_IP" --public-ip "$VM_IP"
```

The last command checks open ports, SSH settings, the firewall, outbound IPv4, the sandbox and leftover setup secrets. It exits with 0 only if every check passes. Do not copy a suite or any key to the VM before that.

## 4. Install the tools and the suite

On the VM, install Node 22 or later, Git, and the toolchains and package caches your suite needs. Copy the suite over SSH, then check it:

```sh
rsync -a ./suite/ agent-eval-1:suite/
ssh agent-eval-1 'git clone https://github.com/PathGuided/agent-eval.git && node agent-eval/bin/agent-eval.mjs preflight suite'
```

To run agents, also install Pi with npm and give it an API key with a spending limit. Prepare the suite's project files on the VM. Installed dependencies from macOS often do not work on Linux.

If the suite's tasks have [images](running-benchmarks.md#task-images), install Node, Podman and OpenShell with this script instead of a toolchain for each language. Then build the images on the VM, so that a snapshot includes them:

```sh
ssh agent-eval-1 'bash -s' < scripts/cubepath/setup-containers.sh
```

## 5. Save a snapshot (optional)

Take the snapshot after the tools are installed, and before you copy a private suite or a provider key. The script refuses if it finds logins or private keys in the usual places. It cannot recognise a private suite.

Keep user-level Cargo credential files, Gradle `gradle.properties`, Hex `hex.config`, Composer's global `auth.json` and `config.json`, LuaRocks `upload_config.lua` and `.npmrc` off the image. They can hold registry logins, so the audit refuses them even when they contain only settings. In Pi's `models.json`, use environment references for credentials and HTTP or HTTPS endpoints without user information, queries or fragments.

```sh
ssh agent-eval-1 'sudo agent-eval/scripts/cubepath/prepare-snapshot.sh --user agenteval'                     # check only
ssh agent-eval-1 'sudo agent-eval/scripts/cubepath/prepare-snapshot.sh --user agenteval --apply --poweroff'
```

Wait until the VM is off, then take the snapshot in the CubePath console. A VM made from it gets new SSH host keys. It keeps the old firewall addresses, so attach the same firewall group and repeat the check in step 3.

## 6. Stop paying

**A VM that is powered off is still billed.** Copy your results back, then destroy the VM and release its IPv4 address in the CubePath console. These scripts do not destroy VMs.
