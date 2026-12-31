// Tests for the node setup of a multi-node cluster (ARCHITECTURE.md,
// decision 117): setup-nodes.sh, and the firewall.sh and sshd.sh it runs on
// the nodes. ssh, nft, sshd, systemctl and systemd-run are stubs on PATH;
// nothing reaches a server. Run by `npm test` at the repository root; needs
// bash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stubs = mkdtempSync(join(tmpdir(), 'setup-nodes-stubs-'));
const stub = (name, body) => {
    writeFileSync(join(stubs, name), `#!/usr/bin/env bash\n${body}`);
    chmodSync(join(stubs, name), 0o755);
};

// ssh: the target is the first argument with an @. What each server answers
// to the check is in FACTS_<host>. Every script sent is kept whole in
// $SENT, numbered, its first line the command.
stub(
    'ssh',
    `for a in "$@"; do case $a in *@*) target=$a; break ;; esac; done
command="\${!#}"
script=$(cat)
n=$(ls "$SENT" | wc -l | tr -d ' ')
printf '%s %s\\n%s\\n' "$target" "$command" "$script" >"$SENT/$(printf '%03d' "$n")"
facts=FACTS_\${target#*@}
case $script in
  *"uname -m"*) [[ -n \${!facts} ]] || exit 255; echo "\${!facts}" ;;
  *"ping -c"*) echo "\${RTT:-4.1}" ;;
  *"server/token"*) echo "K10abc::server:secret" ;;
  *"k3s.yaml"*) printf 'clusters:\\n- cluster:\\n    server: https://127.0.0.1:6443\\n  name: default\\n' ;;
  *"nothing to confirm"*) [[ $command != *" confirm" || \${CONFIRM_FAILS:-} != 1 ]] || exit 255 ;;
esac
`,
);
stub('nft', 'echo "nft $*" >>"$STUB_LOG"\n');
// As the real one, it goes on writing after the settings the scripts look
// for, and fails when nobody reads on.
stub('sshd', 'set -e\n[[ $1 != -T ]] || { printf "%b" "$SSHD_T"; for i in {1..3000}; do echo "setting$i value"; done; }\n');
stub('systemctl', 'echo "systemctl $*" >>"$STUB_LOG"\n[[ $1 != is-active || ${RULES_GONE:-} != 1 ]]\n');
stub('systemd-run', 'echo "systemd-run $*" >>"$STUB_LOG"\n');

const facts = {
    FACTS_a: 'x86_64 ubuntu node-a 203.0.113.1 no none none',
    FACTS_b: 'x86_64 ubuntu node-b 203.0.113.2 no none none',
    FACTS_c: 'x86_64 debian node-c 203.0.113.3 no none none',
};
const setup = (env = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-nodes-'));
    const sent = join(dir, 'sent');
    mkdirSync(sent);
    const result = spawnSync('bash', [join(here, 'setup-nodes.sh')], {
        encoding: 'utf8',
        env: {
            HOME: dir,
            PATH: `${stubs}:${process.env.PATH}`,
            SENT: sent,
            NODES: 'root@a admin@b root@c',
            VOLUME_DEVICES: '/dev/vda4 /dev/sda4',
            ...facts,
            ...env,
        },
    });
    const scripts = readdirSync(sent)
        .sort()
        .map((file) => readFileSync(join(sent, file), 'utf8'));
    const kubeconfig = join(dir, '.config/openupstream/production/kubeconfig');
    return { ...result, dir, scripts, kubeconfig, k3s: scripts.filter((s) => s.includes('get.k3s.io')) };
};
const commands = (scripts) => scripts.map((s) => s.split('\n')[0]);
// The scripts after the checks and the volume groups change a node.
const changes = (scripts) => scripts.filter((s) => !s.includes('uname -m'));

test('sets up three fresh servers', () => {
    const { status, stderr, scripts, k3s, kubeconfig, stdout } = setup();
    assert.equal(status, 0, stderr);
    assert.equal(k3s.length, 3);
    const [first, second, third] = k3s;
    assert.match(first, /^root@a /);
    assert.match(first, /--cluster-init/);
    assert.match(first, /topology\.kubernetes\.io\/zone=site-1/);
    assert.match(first, /openupstream\.io\/default-site=true/);
    assert.doesNotMatch(first, /K3S_TOKEN/);
    for (const other of [second, third]) {
        assert.match(other, /--server https:\/\/203\.0\.113\.1:6443/);
        assert.match(other, /K3S_TOKEN='K10abc::server:secret'/);
        assert.doesNotMatch(other, /cluster-init|default-site/);
    }
    assert.match(second, /compute-site=true .*gvisor=true/);
    assert.match(third, /--node-taint openupstream\.io\/quorum-only=true:NoSchedule/);
    assert.doesNotMatch(third, /compute-site|gvisor/);
    // A token in a command line is readable by every user of the server.
    assert.ok(commands(scripts).every((c) => !c.includes('K10abc')));
    // Not root: through sudo.
    assert.ok(commands(scripts).filter((c) => c.startsWith('admin@b')).every((c) => c.startsWith('admin@b sudo -n env ')));
    assert.equal(scripts.filter((s) => s.includes('runsc') && s.includes('sha512')).length, 2);
    assert.ok(scripts.some((s) => /k3s kubectl apply -f -.*[\s\S]*kind: RuntimeClass/.test(s)));
    assert.ok(commands(scripts).some((c) => c.endsWith('-- openupstream-system deploy-source main')));
    // The API is closed: the kubeconfig goes through the tunnel.
    assert.match(readFileSync(kubeconfig, 'utf8'), /server: https:\/\/127\.0\.0\.1:16443\n {2}name: production/);
    assert.equal(statSync(kubeconfig).mode & 0o777, 0o600);
    assert.match(stdout, /ssh -N -L 16443:127\.0\.0\.1:6443 root@a/);
});

test('sends the AppArmor profile as a script that writes it unchanged', () => {
    const { scripts } = setup();
    const script = scripts.find((s) => s.includes("<<'PROFILE'"));
    const profile = readFileSync(join(here, '../apparmor/cri-containerd.apparmor.d'), 'utf8');
    assert.ok(script.includes(`<<'PROFILE'\n${profile}PROFILE\n`));
});

test('API_FROM opens the API and the kubeconfig goes straight to it; partitions become swap', () => {
    const { status, stderr, scripts, kubeconfig } = setup({ API_FROM: '198.51.100.7', SWAP: '/dev/vda3 file', DEPLOY_BRANCH: '' });
    assert.equal(status, 0, stderr);
    assert.match(readFileSync(kubeconfig, 'utf8'), /https:\/\/203\.0\.113\.1:6443/);
    const sent = commands(scripts);
    assert.ok(sent.some((c) => c.includes('apply 203.0.113.1\\ 203.0.113.2\\ 203.0.113.3 198.51.100.7')));
    assert.ok(sent.some((c) => c.startsWith('root@a') && c.endsWith('-- /dev/vda3')));
    assert.ok(sent.some((c) => c.startsWith('admin@b') && c.endsWith('-- --file')));
    assert.ok(!sent.some((c) => c.includes('deploy-source')));
});

test('run again, it installs k3s on no node that has it', () => {
    const { status, stderr, k3s } = setup({
        FACTS_a: 'x86_64 ubuntu node-a 203.0.113.1 running none none',
        FACTS_b: 'x86_64 ubuntu node-b 203.0.113.2 running none none',
        FACTS_c: 'x86_64 debian node-c 203.0.113.3 running none none',
    });
    assert.equal(status, 0, stderr);
    assert.equal(k3s.length, 0);
});

test('a new first server joins the cluster the others run', () => {
    const { status, stderr, k3s } = setup({
        FACTS_b: 'x86_64 ubuntu node-b 203.0.113.2 running none none',
        FACTS_c: 'x86_64 debian node-c 203.0.113.3 running none none',
    });
    assert.equal(status, 0, stderr);
    assert.equal(k3s.length, 1);
    assert.match(k3s[0], /^root@a /);
    assert.match(k3s[0], /--server https:\/\/203\.0\.113\.2:6443/);
    assert.doesNotMatch(k3s[0], /cluster-init/);
});

for (const [what, env, message] of [
    ['an ARM server', { FACTS_a: 'aarch64 ubuntu node-a 203.0.113.1 no none none' }, /x86_64/],
    ['another distribution', { FACTS_c: 'x86_64 almalinux node-c 203.0.113.3 no none none' }, /use Ubuntu or Debian/],
    ['a private address', { FACTS_b: 'x86_64 ubuntu node-b 172.20.0.4 no none none' }, /no public IPv4/],
    ['the same hostname twice', { FACTS_b: 'x86_64 ubuntu node-a 203.0.113.2 no none none' }, /different hostnames/],
    ['the same server twice', { FACTS_b: 'x86_64 ubuntu node-b 203.0.113.1 no none none' }, /same server twice/],
    ['an active ufw', { FACTS_b: 'x86_64 ubuntu node-b 203.0.113.2 no ufw none' }, /ufw is active/],
    ['swap that is not encrypted', { FACTS_a: 'x86_64 ubuntu node-a 203.0.113.1 no none /swap.img' }, /swaps to \/swap\.img/],
    ['a cluster that is down', { FACTS_b: 'x86_64 ubuntu node-b 203.0.113.2 stopped none none' }, /second cluster/],
    ['a server it cannot log in to', { FACTS_c: '' }, /cannot run commands as root on root@c/],
    ['no volume device', { VOLUME_DEVICES: '/dev/vda4' }, /VOLUME_DEVICES/],
    ['the same Site twice', { SITES: 'x x y' }, /three different ids/],
]) {
    test(`refuses ${what} before it changes anything`, () => {
        const { status, stderr, scripts } = setup(env);
        assert.notEqual(status, 0);
        assert.match(stderr, message);
        assert.deepEqual(commands(changes(scripts)), []);
    });
}

test('gVisor is installed again unless its last step was done', () => {
    assert.ok(setup().scripts.some((s) => s.includes('[ ! -f /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl ]')));
});

test('stops when no connection comes through the new firewall', () => {
    const { status, stderr, k3s } = setup({ CONFIRM_FAILS: '1' });
    assert.notEqual(status, 0);
    assert.match(stderr, /taken out again within two minutes/);
    assert.equal(k3s.length, 0);
});

test('warns about compute Sites far apart', () => {
    assert.match(setup({ RTT: '24.9' }).stderr, /more than 10 ms/);
    assert.equal(setup({ RTT: '9.9' }).stderr, '');
});

const node = (script, args, { dir = mkdtempSync(join(tmpdir(), 'node-setup-')), ...env } = {}) => {
    const log = join(dir, 'log');
    writeFileSync(log, '');
    const result = spawnSync('bash', [join(here, script), ...args], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, STUB_LOG: log, FIREWALL_DIR: dir, UNIT_DIR: dir, SSHD_FILE: join(dir, 'sshd.conf'), SSHD_T: 'port 22\n', ...env },
    });
    return { ...result, dir, log: readFileSync(log, 'utf8') };
};

test('the firewall opens SSH where sshd listens, the web, and everything between the nodes', () => {
    const { status, stderr, dir, log } = node('firewall.sh', ['apply', '203.0.113.1 203.0.113.2', ''], { SSHD_T: 'port 22\nport 2222\n' });
    assert.equal(status, 0, stderr);
    const rules = readFileSync(join(dir, 'firewall.nft.new'), 'utf8');
    assert.match(rules, /policy drop;/);
    assert.match(rules, /tcp dport \{ 22, 2222, 80, 443 \} accept/);
    assert.match(rules, /ip saddr \{ 203\.0\.113\.1, 203\.0\.113\.2 \} accept/);
    assert.doesNotMatch(rules, /6443|flush ruleset/);
    // Checked, then the way back, then loaded.
    assert.match(log, /nft --check[\s\S]*systemd-run .*--on-active=120 .*delete table inet openupstream[\s\S]*nft --file/);
    assert.ok(!existsSync(join(dir, 'openupstream-firewall.service')), 'not kept before it is confirmed');
});

test('the firewall opens the API for the addresses given', () => {
    const { dir } = node('firewall.sh', ['apply', '203.0.113.1', '198.51.100.7 192.0.2.0/24']);
    assert.match(readFileSync(join(dir, 'firewall.nft.new'), 'utf8'), /ip saddr \{ 198\.51\.100\.7, 192\.0\.2\.0\/24 \} tcp dport 6443 accept/);
});

test('the firewall refuses what is no address', () => {
    assert.match(node('firewall.sh', ['apply', '203.0.113.1; drop', '']).stderr, /not an IPv4 address/);
    assert.match(node('firewall.sh', ['apply', '', '']).stderr, /no node addresses/);
});

test('confirming keeps the rules across reboots, unless they are gone already', () => {
    const { dir } = node('firewall.sh', ['apply', '203.0.113.1', '']);
    const gone = node('firewall.sh', ['confirm'], { dir, RULES_GONE: '1' });
    assert.notEqual(gone.status, 0);
    assert.ok(!existsSync(join(dir, 'openupstream-firewall.service')));
    const { status, stderr, log } = node('firewall.sh', ['confirm'], { dir });
    assert.equal(status, 0, stderr);
    assert.match(log, /stop openupstream-firewall-rollback\.timer/);
    assert.match(log, /enable --quiet openupstream-firewall\.service/);
    assert.ok(existsSync(join(dir, 'firewall.nft')));
    assert.match(readFileSync(join(dir, 'openupstream-firewall.service'), 'utf8'), /Before=network-pre\.target/);
    // Applied again, the way back is the confirmed rules, not no firewall.
    const again = node('firewall.sh', ['apply', '203.0.113.1', ''], { dir });
    assert.match(again.log, /systemd-run .*--file .*firewall\.nft$/m);
    assert.doesNotMatch(again.log, /systemd-run .*delete table/);
});

test('sshd takes keys only, and it fails where passwords stay allowed', () => {
    const off = 'passwordauthentication no\nkbdinteractiveauthentication no\n';
    const { status, stderr, dir, log } = node('sshd.sh', [], { SSHD_T: off });
    assert.equal(status, 0, stderr);
    assert.match(readFileSync(join(dir, 'sshd.conf'), 'utf8'), /^PasswordAuthentication no$/m);
    assert.match(log, /systemctl reload ssh/);
    const still = node('sshd.sh', [], { SSHD_T: 'passwordauthentication yes\nkbdinteractiveauthentication no\n' });
    assert.notEqual(still.status, 0);
    assert.match(still.stderr, /still allows passwords/);
});
