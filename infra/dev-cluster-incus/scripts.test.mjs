// Tests for the Incus dev cluster scripts' own logic (ARCHITECTURE.md,
// decision 137): instance names with and without a remote, the VM address
// picked from the Incus API, and snapshot.sh's order of work. incus is a
// stub on PATH; nothing reaches an Incus host. Run by `npm test` at the
// repository root; needs bash and jq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stubs = mkdtempSync(join(tmpdir(), 'dev-cluster-incus-stubs-'));

// incus: every call goes to $STUB_LOG; the host lease is a file (below); `snapshot show` and `storage volume
// snapshot show` fail for the names in MISSING_STUB; a call containing
// FAIL_STUB fails.
writeFileSync(
    join(stubs, 'incus'),
    `#!/usr/bin/env bash
echo "incus $*" >>"$STUB_LOG"
# The host lease is the file $LEASE_STUB, when set: a profile that POST
# creates only once, PUT replaces, DELETE removes and GET prints.
if [[ -n \${LEASE_STUB:-} && "$*" == query*profiles* ]]; then
  case "$*" in
    "query -X POST -d "*) [[ ! -e $LEASE_STUB ]] || exit 1; printf '%s' "$5" >"$LEASE_STUB" ;;
    "query -X PUT -d "*) printf '%s' "$5" >"$LEASE_STUB" ;;
    "query -X DELETE "*) rm "$LEASE_STUB" ;;
    *) cat "$LEASE_STUB" 2>/dev/null || exit 1 ;;
  esac
  exit 0
fi
case "$*" in
  "query "*) printf '{"status":"%s"}\\n' "\${STATUS_STUB:-Stopped}" ;;
  "snapshot show "* | "storage volume snapshot show "*)
    for missing in \${MISSING_STUB:-}; do [[ " $* " == *" $missing "* ]] && exit 1; done ;;
esac
[[ -n \${FAIL_STUB:-} && "$*" == *"$FAIL_STUB"* ]] && exit 1
exit 0
`,
);
chmodSync(join(stubs, 'incus'), 0o755);
// kubectl: every call goes to $STUB_LOG; there are two Databases, db-2
// hibernated on purpose, db-1 marked as hibernated by snapshot.sh once it
// is; no Postgres pod is left, and the API is ready.
writeFileSync(
    join(stubs, 'kubectl'),
    `#!/usr/bin/env bash
echo "kubectl $*" >>"$STUB_LOG"
case "$*" in
  "get clusters.postgresql.cnpg.io -A -o name") echo cluster.postgresql.cnpg.io/db-1 ;;
  "get clusters.postgresql.cnpg.io -A -o json")
    echo '{"items":[{"metadata":{"namespace":"p","name":"db-1"}},{"metadata":{"namespace":"p","name":"db-2","annotations":{"cnpg.io/hibernation":"on"}}}]}' ;;
  "get clusters.postgresql.cnpg.io -A -l openupstream.io/snapshot-hibernated -o name") echo cluster.postgresql.cnpg.io/db-1 ;;
esac
exit 0
`,
);
chmodSync(join(stubs, 'kubectl'), 0o755);
const kubeconfig = join(stubs, 'kubeconfig');
writeFileSync(kubeconfig, '');
const noKubeconfig = join(stubs, 'missing-kubeconfig');

const run = (command, env = {}) => {
    const log = join(mkdtempSync(join(tmpdir(), 'dev-cluster-incus-log-')), 'log');
    writeFileSync(log, '');
    const result = spawnSync('bash', ['-c', command], {
        cwd: here,
        encoding: 'utf8',
        env: { PATH: `${stubs}:${process.env.PATH}`, HOME: process.env.HOME, STUB_LOG: log, KUBECONFIG: noKubeconfig, ...env },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, log: readFileSync(log, 'utf8') };
};

test("the state folder is the main checkout's, whichever worktree the scripts run in, unless STATE names another", () => {
    const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: here, encoding: 'utf8' }).stdout.trim();
    assert.equal(run('source ./lib.sh; state_dir').stdout, `${join(dirname(common), 'infra/dev-cluster-incus/.state')}\n`);
    assert.equal(run('source ./lib.sh; state_dir', { STATE: '/somewhere/else' }).stdout, '/somewhere/else\n');
});

test('instance names carry the remote only when INCUS_REMOTE is set', () => {
    const names = 'source ./lib.sh; instance site-1; volume_name site-2';
    assert.equal(run(names).stdout, 'oup-site-1\noup-site-2-lvm\n');
    assert.equal(run(names, { INCUS_REMOTE: 'mini' }).stdout, 'mini:oup-site-1\noup-site-2-lvm\n');
});

test('SITES chooses the VMs\' Site ids, the third one without a volume', () => {
    const sites = 'source ./lib.sh; echo "${SITES[*]} / $QUORUM_SITE"';
    assert.equal(run(sites).stdout, 'site-1 site-2 site-3 / site-3\n');
    assert.equal(run(sites, { SITES: 'home-a home-b home-c' }).stdout, 'home-a home-b home-c / home-c\n');
    const { log } = run('YES=1 SKIP_DNS=1 ./down.sh', { SITES: 'home-a home-b home-c', STATE: mkdtempSync(join(tmpdir(), 'incus-state-')) });
    assert.match(log, /incus delete --force oup-home-c/);
    assert.match(log, /storage volume delete default oup-home-b-lvm/);
    assert.doesNotMatch(log, /home-c-lvm/);
});

test('vm_ipv4 picks the global IPv4 address of the home network interface, not k3s\'s', () => {
    const state = {
        network: {
            lo: { addresses: [{ family: 'inet', address: '127.0.0.1', scope: 'local' }] },
            cni0: { addresses: [{ family: 'inet', address: '10.42.0.1', scope: 'global' }] },
            'flannel-wg': { addresses: [{ family: 'inet', address: '10.42.0.0', scope: 'global' }] },
            enp5s0: {
                addresses: [
                    { family: 'inet6', address: 'fe80::1', scope: 'link' },
                    { family: 'inet', address: '192.168.178.31', scope: 'global' },
                ],
            },
        },
    };
    const pick = (json) => run(`source ./lib.sh; vm_ipv4 <<<'${JSON.stringify(json)}'`).stdout;
    assert.equal(pick(state), '192.168.178.31\n');
    assert.equal(pick({ network: null }), '', 'nothing before the agent reports');
});

const calls = (log) =>
    log
        .trim()
        .split('\n')
        .filter((line) => line.startsWith('incus ') && !line.startsWith('incus query '))
        .map((line) => line.replace(/^incus /, ''));

test('snapshot.sh create stops all three VMs, snapshots them and the volumes, then starts them', () => {
    const { status, stderr, log } = run('./snapshot.sh create before-upgrade');
    assert.equal(status, 0, stderr);
    // The stops run in parallel, so in any order, but all before the snapshots.
    assert.deepEqual(calls(log).slice(0, 3).sort(), [
        'stop oup-site-1',
        'stop oup-site-2',
        'stop oup-site-3',
    ]);
    assert.deepEqual(calls(log).slice(3), [
        'snapshot create oup-site-1 before-upgrade',
        'snapshot create oup-site-2 before-upgrade',
        'snapshot create oup-site-3 before-upgrade',
        'storage volume snapshot create default oup-site-1-lvm before-upgrade',
        'storage volume snapshot create default oup-site-2-lvm before-upgrade',
        'start oup-site-1',
        'start oup-site-2',
        'start oup-site-3',
    ]);
});

test('snapshot.sh create hibernates the Databases before stopping and wakes them after starting', () => {
    const { status, stderr, log } = run('./snapshot.sh create x', { KUBECONFIG: kubeconfig });
    assert.equal(status, 0, stderr);
    const lines = log.trim().split('\n');
    const at = (text) => lines.findIndex((line) => line.includes(text));
    assert.ok(at('cnpg.io/hibernation=on') >= 0, log);
    assert.ok(at('cnpg.io/hibernation=on') < at('incus stop'), 'hibernated before the first stop');
    assert.ok(at('podRole=instance') < at('incus stop'), 'waited for Postgres to stop');
    assert.ok(at('incus start oup-site-3') < at('get --raw /readyz'), 'waits for the API after starting');
    assert.ok(at('get --raw /readyz') < at('cnpg.io/hibernation=off'), 'wakes after the API is back');
});

test('snapshot.sh hibernates and wakes only the Databases it marks, not one hibernated on purpose', () => {
    const { status, stderr, log } = run('./snapshot.sh create x', { KUBECONFIG: kubeconfig });
    assert.equal(status, 0, stderr);
    assert.match(log, /-n p label clusters.postgresql.cnpg.io db-1 openupstream.io\/snapshot-hibernated=true/);
    assert.doesNotMatch(log, /db-2/);
    assert.match(log, /annotate clusters.postgresql.cnpg.io -A -l openupstream.io\/snapshot-hibernated cnpg.io\/hibernation=off/);
    assert.match(log.trim().split('\n').at(-1), /label clusters.postgresql.cnpg.io -A -l openupstream.io\/snapshot-hibernated openupstream.io\/snapshot-hibernated-/);
});

test('snapshot.sh restore hibernates before stopping and wakes the restored Databases', () => {
    const { status, stderr, log } = run('./snapshot.sh restore x', { KUBECONFIG: kubeconfig });
    assert.equal(status, 0, stderr);
    const lines = log.trim().split('\n');
    const at = (text) => lines.findIndex((line) => line.includes(text));
    assert.ok(at('hibernation=on') < at('incus stop'), log);
    assert.ok(at('incus snapshot restore') < at('hibernation=off'), log);
});

test('snapshot.sh wakes the Databases again when a snapshot fails', () => {
    const { status, log } = run('./snapshot.sh create x', { KUBECONFIG: kubeconfig, FAIL_STUB: 'volume snapshot create' });
    assert.notEqual(status, 0);
    const lines = log.trim().split('\n');
    const at = (text) => lines.findIndex((line) => line.includes(text));
    assert.ok(at('volume snapshot create') < at('hibernation=off'), log);
});

test('snapshot.sh starts the VMs and wakes the Databases when a wait gives up', () => {
    // A wait that gives up exits; the EXIT trap must still recover.
    const { status, stderr, log } = run('./snapshot.sh create x', { KUBECONFIG: kubeconfig, STATUS_STUB: 'Running' });
    assert.notEqual(status, 0);
    assert.match(stderr, /did not stop/);
    assert.match(log, /incus start oup-site-3/);
    assert.match(log, /hibernation=off/);
});

test('snapshot.sh says nothing about recovering when restore stops before touching anything', () => {
    const { stderr } = run('./snapshot.sh restore x', { MISSING_STUB: 'oup-site-1' });
    assert.doesNotMatch(stderr, /starting the VMs/);
});

test('snapshot.sh restore stops nothing when a VM or volume lacks the snapshot', () => {
    const { status, stderr, log } = run('./snapshot.sh restore before-upgrade', {
        MISSING_STUB: 'oup-site-2-lvm',
    });
    assert.notEqual(status, 0);
    assert.match(stderr, /volume oup-site-2-lvm has no snapshot before-upgrade/);
    assert.ok(!calls(log).some((call) => call.startsWith('stop') || call.includes('restore')), log);
});

test('snapshot.sh restore uses the remote for VMs and pool', () => {
    const { status, stderr, log } = run('./snapshot.sh restore x', { INCUS_REMOTE: 'mini' });
    assert.equal(status, 0, stderr);
    assert.ok(calls(log).includes('snapshot restore mini:oup-site-3 x'), log);
    assert.ok(calls(log).includes('storage volume snapshot restore mini:default oup-site-1-lvm x'), log);
});

test('snapshot.sh refuses a name incus would not take, before stopping anything', () => {
    const { status, log } = run("./snapshot.sh create 'a b'");
    assert.equal(status, 2);
    assert.equal(log, '');
});

test('snapshot.sh starts the VMs again when a snapshot fails', () => {
    const { status, stderr, log } = run('./snapshot.sh create x', { FAIL_STUB: 'volume snapshot create' });
    assert.notEqual(status, 0);
    assert.match(stderr, /create failed; starting the VMs and waking the Databases again/);
    assert.deepEqual(calls(log).slice(-3), [
        'start oup-site-1',
        'start oup-site-2',
        'start oup-site-3',
    ]);
});

test('down.sh refuses to run without the install\'s domains, before deleting anything', () => {
    const { status, stderr, log } = run('YES=1 ./down.sh', { STATE: mkdtempSync(join(tmpdir(), 'dev-cluster-incus-state-')) });
    assert.equal(status, 1);
    assert.match(stderr, /set PLATFORM_DOMAIN and CUSTOMER_DOMAIN/);
    assert.equal(log, '');
});

test('down.sh with SKIP_DNS deletes the VMs and the compute volumes', () => {
    const { status, stderr, log } = run('YES=1 SKIP_DNS=1 ./down.sh', { STATE: mkdtempSync(join(tmpdir(), 'dev-cluster-incus-state-')) });
    assert.equal(status, 0, stderr);
    assert.ok(calls(log).includes('delete --force oup-site-3'), log);
    assert.ok(calls(log).includes('storage volume delete default oup-site-2-lvm'), log);
    assert.ok(!calls(log).some((call) => call.includes('site-3-lvm')), log);
});

const leaseFile = () => join(mkdtempSync(join(tmpdir(), 'incus-lease-')), 'lease');
const tempState = () => mkdtempSync(join(tmpdir(), 'incus-state-'));

test('the host lease has one holder at a time, who can take it again and release it', () => {
    const env = { LEASE_STUB: leaseFile() };
    assert.equal(run('./lease.sh show', env).stdout, 'free\n');
    assert.equal(run('./lease.sh take pr-1', env).status, 0);
    assert.match(run('./lease.sh show', env).stdout, /^pr-1 until /);
    const second = run('./lease.sh take pr-2', env);
    assert.equal(second.status, 3);
    assert.match(second.stderr, /held by pr-1 until/);
    assert.equal(run('./lease.sh take pr-1', env).status, 0, 'taking it again renews it');
    assert.equal(run('./lease.sh release pr-2', env).status, 1);
    assert.equal(run('./lease.sh release pr-1', env).status, 0);
    assert.equal(run('./lease.sh release pr-1', env).status, 0, 'a free lease needs no release');
    assert.equal(run('./lease.sh take pr-2', env).status, 0);
});

test('an expired lease is not taken over: its holder\'s cluster is removed first', () => {
    const env = { LEASE_STUB: leaseFile(), KUBECONFIG: kubeconfig, STATE: stubs };
    assert.equal(run('./lease.sh take pr-1', { ...env, LEASE_HOURS: '-1' }).status, 0);
    assert.match(run('./lease.sh show', env).stdout, /\(expired\)/);
    const taken = run('./lease.sh take pr-2', env);
    assert.equal(taken.status, 4);
    assert.match(taken.stderr, /load-test-cluster\.sh down pr-1/);
    assert.equal(run('SKIP_DNS=1 ./load-test-cluster.sh down pr-1', { ...env, TEST_STATE: tempState() }).status, 0);
    assert.equal(run('./lease.sh take pr-2', env).status, 0);
});

test('the lease keeps the other clusters\' VMs stopped', () => {
    const env = { LEASE_STUB: leaseFile(), KUBECONFIG: kubeconfig };
    run('./lease.sh take pr-7', env);
    for (const command of ['./up.sh', './snapshot.sh create before', './power.sh start']) {
        const refused = run(command, env);
        assert.equal(refused.status, 1, command);
        assert.match(refused.stderr, /leased to pr-7 until .* for a load test/);
        assert.doesNotMatch(refused.log, /incus (start|stop|init)/, command);
    }
    assert.equal(run('./power.sh start', { ...env, LEASE_HOLDER: 'pr-7' }).status, 0, 'the holder gives the host back');
    for (const command of ['./snapshot.sh list', './snapshot.sh delete before']) assert.equal(run(command, env).status, 0, command);
    run('./lease.sh release pr-7', env);
    assert.equal(run('./power.sh start', env).status, 0);
});

test('a snapshot under way when a load test takes the host does not start the VMs again', () => {
    const env = { LEASE_STUB: leaseFile(), KUBECONFIG: kubeconfig };
    run('./lease.sh take pr-7', env);
    const { stderr, log } = run('source ./lib.sh; start_all; wake', env);
    assert.match(stderr, /not starting the VMs: the host is leased to pr-7/);
    assert.doesNotMatch(log, /incus start|kubectl/);
});

test('lease.sh says so when the host does not answer, instead of reading the lease as free', () => {
    for (const command of ['./lease.sh show', './lease.sh release pr-1', './lease.sh take pr-1']) {
        const { status, stderr } = run(command, { LEASE_STUB: leaseFile(), FAIL_STUB: 'query /1.0' });
        assert.equal(status, 1, command);
        assert.match(stderr, /does not answer/);
    }
});

test('load-test-cluster.sh up takes the lease, then stops the long-lived cluster before it creates VMs', () => {
    const env = { LEASE_STUB: leaseFile(), KUBECONFIG: kubeconfig, STATUS_STUB: 'Running', WAIT_SECONDS: '0', TEST_STATE: tempState(), STATE: stubs };
    // The stubbed VMs never stop or report an address, so the run gives up
    // on the way: what counts is the order before it.
    const { log } = run('./load-test-cluster.sh up pr-7', env);
    const order = log.trim().split('\n').filter((call) => /^incus (stop|init)/.test(call) || call.includes('-X POST'));
    assert.match(order[0], /-X POST/);
    assert.deepEqual(order.slice(1, 4).sort(), ['incus stop oup-site-1', 'incus stop oup-site-2', 'incus stop oup-site-3']);
    assert.match(run('./lease.sh show', env).stdout, /^pr-7 until/);
    const held = run('./load-test-cluster.sh up pr-8', env);
    assert.equal(held.status, 3);
    assert.doesNotMatch(held.log, /incus (stop|init)/);
});

test('load-test-cluster.sh down deletes its VMs, starts the long-lived cluster and releases the lease last', () => {
    const env = { LEASE_STUB: leaseFile(), KUBECONFIG: kubeconfig, TEST_STATE: tempState(), STATE: stubs };
    run('./lease.sh take pr-7', env);
    const other = run('SKIP_DNS=1 ./load-test-cluster.sh down pr-9', env);
    assert.equal(other.status, 1);
    assert.doesNotMatch(other.log, /incus delete/);
    const { status, log } = run('SKIP_DNS=1 ./load-test-cluster.sh down pr-7', env);
    assert.equal(status, 0);
    const order = log.trim().split('\n').filter((call) => /^incus (delete|start|query -X DELETE)/.test(call));
    assert.deepEqual(order.slice(0, 3), ['incus delete --force oup-pr-7-site-1', 'incus delete --force oup-pr-7-site-2', 'incus delete --force oup-pr-7-site-3']);
    assert.deepEqual(order.slice(3, 6), ['incus start oup-site-1', 'incus start oup-site-2', 'incus start oup-site-3']);
    assert.match(order.at(-1), /^incus query -X DELETE \/1\.0\/profiles\/oup-host-lease/);
    assert.equal(run('./lease.sh show', env).stdout, 'free\n');
});
