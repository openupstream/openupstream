// Tests for the dev-cluster scripts' own logic (ARCHITECTURE.md, decision
// 109): the recorded layout, the Sites' node labels (ADR-0007), the entry
// scripts' node checks, the check of the repository's build and dns.sh's records, and the Hetzner down.sh's teardown. kubectl, curl and hcloud are stubs on PATH; nothing reaches a cluster or
// bunny.net. Run by `npm test` at the repository root; needs bash and jq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stubs = mkdtempSync(join(tmpdir(), 'dev-cluster-stubs-'));

// kubectl: the layout from LAYOUT_STUB (KUBECTL_FAIL=1 fails every call),
// the branch the cluster is installed from, if any, from DEPLOY_SOURCE_STUB,
// whether a node has the gVisor label from LABELED_STUB, the nodes as JSON
// from NODES_JSON_STUB. Writes, node labels and annotations included (which
// check_sites must never make), go to
// $STUB_LOG.
writeFileSync(
    join(stubs, 'kubectl'),
    `#!/usr/bin/env bash
[[ \${KUBECTL_FAIL:-} == 1 ]] && { echo "connection refused" >&2; exit 1; }
args="$*"
case $args in
  *"get configmap cluster-layout"*clusterId*) [[ \${CLUSTER_ID_FAIL:-} == 1 ]] && exit 1; printf '%s' "\${CLUSTER_ID_STUB:-}" ;;
  *"get configmap cluster-layout"*) printf '%s' "\${LAYOUT_STUB:-}" ;;
  *"get configmap deploy-source"*) [[ \${DEPLOY_SOURCE_FAIL:-} == 1 ]] && exit 1; printf '%s' "\${DEPLOY_SOURCE_STUB:-}" ;;
  *"get configmap monitoring-settings"*) ;;
  *"create configmap"*) echo "configmap $args" >>"$STUB_LOG"; echo '{}' ;;
  *"create namespace"*) echo '{}' ;;
  "apply -f -") cat >/dev/null ;;
  "get nodes -o json") printf '%s' "\${NODES_JSON_STUB:-}" ;;
  "get nodes -l openupstream.io/compute-site=true -o json")
    printf '%s' "$NODES_JSON_STUB" | jq '.items |= map(select(.metadata.labels["openupstream.io/compute-site"] == "true"))' ;;
  *"openupstream.io/gvisor=true"*) [[ \${LABELED_STUB:-1} == 1 ]] && echo node/a ;;
  "label node "* | "annotate node "*) echo "$args" >>"$STUB_LOG" ;;
  *"get runtimeclass"*) echo runtimeclass.node.k8s.io/gvisor ;;
  *"wait --for=condition=Ready node"*) echo "node/mini condition met" ;;
  *"runtimeclass.yaml"*) echo "applied $args" >>"$STUB_LOG" ;;
  *) echo "unexpected: kubectl $args" >&2; exit 9 ;;
esac
`,
);
// git: the repository root from ROOT_STUB when set; everything else is the
// real git.
writeFileSync(
    join(stubs, 'git'),
    `#!/usr/bin/env bash
[[ -n \${ROOT_STUB:-} && $* == "rev-parse --show-toplevel" ]] && { echo "$ROOT_STUB"; exit; }
exec "${spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()}" "$@"
`,
);
// curl: the bunny.net API with the zone dev.example.com (id 7) holding
// a stale record `home` and someone else's record `other`. PUT and DELETE
// are written to $STUB_LOG.
writeFileSync(
    join(stubs, 'curl'),
    `#!/usr/bin/env bash
method=GET body=
while [[ $# -gt 1 ]]; do case $1 in -X) method=$2; shift ;; -d) body=$2; shift ;; esac; shift; done
url=$1
case "$method $url" in
  "GET https://api.bunny.net/dnszone?search=dev.example.com") echo '{"Items":[{"Domain":"dev.example.com","Id":7},{"Domain":"a.dev.example.com","Id":8}]}' ;;
  "GET https://api.bunny.net/dnszone?search="*) echo '{"Items":[]}' ;;
  "GET https://api.bunny.net/dnszone/7") echo '{"Records":[{"Id":1,"Type":0,"Name":"home","Value":"10.0.0.9"},{"Id":2,"Type":0,"Name":"other","Value":"1.1.1.1"},{"Id":3,"Type":0,"Name":"api.home","Value":"10.0.0.9"},{"Id":4,"Type":0,"Name":"pub","Value":"203.0.113.0","MonitorType":0}]}' ;;
  PUT*) echo "PUT $(jq -c . <<<"$body")" >>"$STUB_LOG"; echo '{}' ;;
  DELETE*) echo "DELETE \${url##*/}" >>"$STUB_LOG" ;;
  *) echo "unexpected: curl $method $url" >&2; exit 9 ;;
esac
`,
);
// ssh: \`-G\` resolves the target to SSH_HOSTNAME_STUB (or its host part);
// K3S_INSTALLED_STUB=1 makes \`test -x /usr/local/bin/k3s\` succeed; the
// kubeconfig is k3s's own. Every remote command goes to $STUB_LOG, and a
// script piped to \`bash -s\` as \`script: sysctl\` or \`script: gvisor\`.
writeFileSync(
    join(stubs, 'ssh'),
    `#!/usr/bin/env bash
if [[ $1 == -G ]]; then target=$2; echo "hostname \${SSH_HOSTNAME_STUB:-\${target#*@}}"; exit 0; fi
args="$*"
echo "ssh $args" >>"$STUB_LOG"
case $args in
  *"test -x /usr/local/bin/k3s"*) [[ \${K3S_INSTALLED_STUB:-0} == 1 ]] ;;
  *"test -d /sys/kernel/security/apparmor"*) [[ \${APPARMOR_STUB:-1} == 1 ]] ;;
  *"apparmor_parser"*) echo "profile: $(grep -c '^profile cri-containerd.apparmor.d ')" >>"$STUB_LOG" ;;
  *"bash -s"*) script=$(cat); case $script in *fs.inotify*) echo "script: sysctl" ;; *runsc*) echo "script: gvisor" ;; esac >>"$STUB_LOG" ;;
  *"k3s kubectl get nodes"*) printf '%s' "\${EXTERNAL_IP_STUB:-}" ;;
  *"k3s.yaml"*) printf 'clusters:\n- cluster:\n    server: https://127.0.0.1:6443\n  name: default\n' ;;
esac
`,
);
// hcloud: every call goes to $STUB_LOG; no servers or volumes. Every call
// fails with HCLOUD_FAIL=1, volume listings with VOLUME_LIST_FAIL=1. The
// firewall exists unless FIREWALL_STUB=0, applied to FIREWALL_APPLIED_STUB
// (its JSON applied_to); as at Hetzner, deleting it fails while a label
// selector is still applied to it.
writeFileSync(
    join(stubs, 'hcloud'),
    `#!/usr/bin/env bash
args="$*"
echo "hcloud $args" >>"$STUB_LOG"
[[ \${HCLOUD_FAIL:-} != 1 ]] || { echo "hcloud: unable to authenticate (unauthorized)" >&2; exit 1; }
case $args in
  "volume list "*) [[ \${VOLUME_LIST_FAIL:-} != 1 ]] || { echo "hcloud: timeout" >&2; exit 1; } ;;
  "firewall describe "*)
    [[ \${FIREWALL_STUB:-1} == 1 ]] || { echo "hcloud: firewall not found" >&2; exit 1; }
    [[ $args != *"-o json" ]] || jq -n --argjson applied "\${FIREWALL_APPLIED_STUB:-[]}" '{applied_to: $applied}' ;;
  "firewall delete "*)
    applied=$(jq '[.[] | select(.type == "label_selector")] | length' <<<"\${FIREWALL_APPLIED_STUB:-[]}")
    removed=$(grep -c "^hcloud firewall remove-from-resource" "$STUB_LOG")
    [[ $removed -ge $applied ]] || { echo "hcloud: firewall with ID 1 is still in use (resource_in_use)" >&2; exit 1; } ;;
esac
exit 0
`,
);
chmodSync(join(stubs, 'ssh'), 0o755);
chmodSync(join(stubs, 'hcloud'), 0o755);
chmodSync(join(stubs, 'kubectl'), 0o755);
chmodSync(join(stubs, 'curl'), 0o755);
chmodSync(join(stubs, 'git'), 0o755);
const keyFile = join(stubs, 'bunny-api-key');
writeFileSync(keyFile, 'key\n');

const computeLabels = (site) => ({ 'topology.kubernetes.io/zone': site, 'openupstream.io/compute-site': 'true' });
const singleNodeJson = JSON.stringify({
    items: [
        {
            metadata: { labels: { ...computeLabels('hetzner-fsn1'), 'openupstream.io/default-site': 'true' } },
            status: {
                addresses: [
                    { type: 'InternalIP', address: 'fd00::5' },
                    { type: 'InternalIP', address: '192.168.1.50' },
                    { type: 'Hostname', address: 'mini' },
                ],
            },
        },
    ],
});
// Two compute nodes and a quorum-only node, which gets no record.
const multiNodeJson = JSON.stringify({
    items: ['hetzner-fsn1', 'ovh-lim', 'netcup-nbg'].map((site, i) => ({
        metadata: { labels: i < 2 ? computeLabels(site) : { 'topology.kubernetes.io/zone': site } },
        status: {
            addresses: [
                { type: 'InternalIP', address: `10.0.1.${i}` },
                { type: 'ExternalIP', address: `203.0.113.${i}` },
            ],
        },
    })),
});

/**
 * Nodes as `kubectl get nodes -o json` prints them, from
 * [name, site, { compute, default, tainted }]; a site of null
 * leaves out the zone label.
 */
const nodes = (...list) =>
    JSON.stringify({
        items: list.map(([name, site, { compute = false, default: isDefault = false, tainted = false } = {}]) => ({
            metadata: {
                name,
                labels: {
                    ...(site ? { 'topology.kubernetes.io/zone': site } : {}),
                    ...(compute ? { 'openupstream.io/compute-site': 'true' } : {}),
                    ...(isDefault ? { 'openupstream.io/default-site': 'true' } : {}),
                },
            },
            spec: tainted ? { taints: [{ key: 'openupstream.io/quorum-only', value: 'true', effect: 'NoSchedule' }] } : {},
        })),
    });

/** Runs a command in infra/dev-cluster with the stubs first on PATH; returns its status, stderr and stub log. */
const run = (command, env = {}) => {
    const log = join(mkdtempSync(join(tmpdir(), 'dev-cluster-log-')), 'log');
    writeFileSync(log, '');
    const result = spawnSync('bash', ['-c', command], {
        cwd: here,
        encoding: 'utf8',
        env: {
            PATH: `${stubs}:${process.env.PATH}`,
            HOME: stubs,
            BUNNY_API_KEY_FILE: keyFile,
            STUB_LOG: log,
            ...env,
        },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, log: readFileSync(log, 'utf8') };
};
const settings = 'set -euo pipefail; source ./lib.sh; load_layout; load_domains; echo "$LAYOUT $SITE_REPLICAS $CLUSTER_ISSUER $PLATFORM_DOMAIN $CUSTOMER_DOMAIN"';

test('multi-node defaults to the Hetzner dev zones and Let\'s Encrypt staging', () => {
    const { status, stdout } = run(settings, { LAYOUT_STUB: 'multi-node' });
    assert.equal(status, 0);
    assert.equal(stdout.trim(), 'multi-node 2 letsencrypt-staging dev.openupstream.com dev.openupstream.app');
});

test('single-node runs one replica, uses production certificates and needs both domains', () => {
    const ok = run(settings, { LAYOUT_STUB: 'single-node', PLATFORM_DOMAIN: 'a.example.com', CUSTOMER_DOMAIN: 'b.example.app' });
    assert.equal(ok.stdout.trim(), 'single-node 1 letsencrypt a.example.com b.example.app');
    const missing = run(settings, { LAYOUT_STUB: 'single-node', PLATFORM_DOMAIN: 'a.example.com' });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /set CUSTOMER_DOMAIN/);
});

test('a step refuses a cluster without a recorded layout, and says so when it cannot read one', () => {
    const none = run(settings);
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /no cluster layout recorded/);
    const unreachable = run(settings, { KUBECTL_FAIL: '1' });
    assert.notEqual(unreachable.status, 0);
    assert.match(unreachable.stderr, /is KUBECONFIG right/);
    assert.doesNotMatch(unreachable.stderr, /no cluster layout recorded/);
});

test('a recorded layout is never changed', () => {
    const changed = run('set -euo pipefail; source ./lib.sh; record_layout single-node', { LAYOUT_STUB: 'multi-node' });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /installed as multi-node/);
    assert.equal(changed.log, '');
    const same = run('set -euo pipefail; source ./lib.sh; record_layout multi-node', { LAYOUT_STUB: 'multi-node' });
    assert.equal(same.status, 0);
    assert.match(same.log, /layout=multi-node/);
});

test('the cluster id is generated once, kept, and never changed', () => {
    const fresh = run('set -euo pipefail; source ./lib.sh; record_layout multi-node');
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.match(fresh.log, /clusterId=\d{8}-[0-9a-f]{6}/);
    const kept = run('set -euo pipefail; source ./lib.sh; record_layout multi-node', { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1' });
    assert.match(kept.log, /clusterId=c1/);
    const chosen = run('set -euo pipefail; source ./lib.sh; record_layout multi-node', { CLUSTER_ID: 'production' });
    assert.match(chosen.log, /clusterId=production/);
    const changed = run('set -euo pipefail; source ./lib.sh; record_layout multi-node', { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1', CLUSTER_ID: 'c2' });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /id is c1; it cannot become c2/);
    const invalid = run('set -euo pipefail; source ./lib.sh; record_layout multi-node', { CLUSTER_ID: 'Prod/1' });
    assert.notEqual(invalid.status, 0);
    assert.equal(invalid.log, '');
});

test('a cluster id that cannot be read is never replaced by a new one', () => {
    for (const command of ['load_layout', 'record_layout multi-node']) {
        const { status, stderr, log } = run(`set -euo pipefail; source ./lib.sh; ${command}`, { LAYOUT_STUB: 'multi-node', CLUSTER_ID_FAIL: '1' });
        assert.notEqual(status, 0, command);
        assert.match(stderr, /cannot read the cluster id/);
        assert.equal(log, '', `${command} writes nothing`);
    }
});

test('a cluster installed without an id gets one on the next step, its layout kept', () => {
    const { status, stderr, log } = run('set -euo pipefail; source ./lib.sh; load_layout; echo "$CLUSTER_ID"', { LAYOUT_STUB: 'single-node' });
    assert.equal(status, 0, stderr);
    assert.match(log, /layout=single-node --from-literal=clusterId=\d{8}-[0-9a-f]{6}/);
    assert.match(stderr, /recorded the cluster id/);
});

test('platform.sh with SIGNUP=closed needs the website with the waitlist form, before it changes anything', () => {
    for (const env of [{}, { WEBSITE_URL: 'openupstream.com' }, { WEBSITE_URL: 'https://openupstream.com/waitlist' }]) {
        const { status, stderr, log } = run('./platform.sh', { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1', ROOT_STUB: repository(), SIGNUP: 'closed', MAIL: 'log', ...env });
        assert.notEqual(status, 0);
        assert.match(stderr, /SIGNUP=closed needs WEBSITE_URL, the website with the waitlist form/);
        assert.equal(log, '');
    }
});

test("platform.sh refuses a malformed WEBSITE_URL with sign-up open too, before it changes anything: the dashboard's legal links come from it (decision 226)", () => {
    for (const WEBSITE_URL of ['openupstream.com', 'https://openupstream.com/privacy']) {
        const { status, stderr, log } = run('./platform.sh', { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1', ROOT_STUB: repository(), SIGNUP: 'open', WEBSITE_URL });
        assert.notEqual(status, 0);
        assert.match(stderr, /WEBSITE_URL must be the website's address/);
        assert.equal(log, '');
    }
});

test('platform.sh refuses a malformed MAIL_HOST_DOMAIN before it changes anything (decision 245)', () => {
    for (const MAIL_HOST_DOMAIN of ['oupmail', 'https://oupmail.net']) {
        const { status, stderr, log } = run('./platform.sh', { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1', ROOT_STUB: repository(), MAIL_HOST_DOMAIN });
        assert.notEqual(status, 0);
        assert.match(stderr, /MAIL_HOST_DOMAIN must be a domain name/);
        assert.equal(log, '');
    }
});

test('platform.sh gives MAIL_HOST_DOMAIN to the control plane, not to madAuth (decision 245)', () => {
    const platform = readFileSync(join(here, 'platform.sh'), 'utf8');
    const written = (name) => platform.slice(platform.indexOf(`create configmap ${name}`)).split('| kubectl apply')[0];
    assert.match(written('control-plane-config'), /--from-literal=MAIL_HOST_DOMAIN="\$MAIL_HOST_DOMAIN" /);
    assert.doesNotMatch(written('madauth-config'), /MAIL_HOST_DOMAIN/);
});

test('platform.sh refuses a Functions runner too small for its pool, before it changes anything (decision 237)', () => {
    for (const FUNCTION_RUNNER_MEMORY_MB of ['1023', '512', '1.5', '2Gi', '02048']) {
        const { status, stderr, log } = run('./platform.sh', { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1', ROOT_STUB: repository(), FUNCTION_RUNNER_MEMORY_MB });
        assert.notEqual(status, 0, FUNCTION_RUNNER_MEMORY_MB);
        assert.match(stderr, /FUNCTION_RUNNER_MEMORY_MB must be a number of MiB, at least 1024/);
        assert.equal(log, '');
    }
});

test('platform.sh with DNS_NAMESERVERS needs the bunny.net key for DNS zones, before it changes anything (decision 256)', () => {
    const env = { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: 'c1', ROOT_STUB: repository(), DNS_NAMESERVERS: 'ns1.dns.example,ns2.dns.example' };
    const { status, stderr, log } = run('./platform.sh', { ...env, DNS_KEY_FILE: join(stubs, 'no-such-key') });
    assert.notEqual(status, 0);
    assert.match(stderr, /DNS_NAMESERVERS needs a bunny\.net API key for DNS zones in .*no-such-key/);
    assert.equal(log, '');
});

// platform.sh's filter over the runner's manifest, on its own.
const runnerMemory = (memoryMb, input = '../function-runner/function-runner.yaml') =>
    run(`set -euo pipefail; FUNCTION_RUNNER_MEMORY_MB=${memoryMb}; eval "$(sed -n '/^runner_memory() {/,/^}/p' platform.sh)"; runner_memory <${input}`);

test("the Functions runner's memory replaces the manifest's request, limit and pool, all but 512 MiB of it the pool (decision 237)", () => {
    for (const [memoryMb, pool] of [[2048, 1536], [1536, 1024], [1024, 512]]) {
        const { status, stdout, stderr } = runnerMemory(memoryMb);
        assert.equal(status, 0, stderr);
        assert.match(stdout, new RegExp(`requests: \\{cpu: 100m, memory: ${memoryMb}Mi\\}\\n +limits: \\{memory: ${memoryMb}Mi\\}`));
        assert.match(stdout, new RegExp(`\\{name: MEMORY_POOL_MB, value: "${pool}"\\}`));
        assert.doesNotMatch(stdout, memoryMb === 2048 ? /memory: 2Gi/ : /memory: 2Gi|value: "1536"/);
    }
});

test("the Functions runner's memory fails on a manifest whose lines it no longer finds, rather than applying production's", () => {
    const { status, stderr, stdout } = runnerMemory(1536, '../../operators/deploy/functions-operator.yaml');
    assert.notEqual(status, 0);
    assert.match(stderr, /in the runner's manifest to set/);
    assert.equal(stdout, '');
});

/**
 * A repository root as check_build reads it: `installed` adds node_modules
 * with the SDK and tsx, at `installedAt` seconds after package-lock.json,
 * `built` the SDK's build, at `builtAt` seconds after its source.
 */
function repository({ installed = true, installedAt = 60, built = true, builtAt = 60, root = mkdtempSync(join(tmpdir(), 'dev-cluster-root-')) } = {}) {
    mkdirSync(join(root, 'sdk/src'), { recursive: true });
    for (const [name, at] of [['index.ts', 1000], ['index.test.ts', 9000]]) {
        writeFileSync(join(root, 'sdk/src', name), '');
        utimesSync(join(root, 'sdk/src', name), at, at);
    }
    if (installed) {
        mkdirSync(join(root, 'node_modules/@openupstream/sdk'), { recursive: true });
        mkdirSync(join(root, 'node_modules/.bin'));
        writeFileSync(join(root, 'node_modules/.bin/tsx'), '');
        chmodSync(join(root, 'node_modules/.bin/tsx'), 0o755);
        for (const [name, at] of [['package-lock.json', 1000], ['node_modules/.package-lock.json', 1000 + installedAt]]) {
            writeFileSync(join(root, name), '');
            utimesSync(join(root, name), at, at);
        }
    }
    if (built) {
        mkdirSync(join(root, 'sdk/dist'));
        writeFileSync(join(root, 'sdk/dist/index.js'), '');
        utimesSync(join(root, 'sdk/dist/index.js'), 1000 + builtAt, 1000 + builtAt);
    }
    return root;
}
const checkBuild = (root) => run(`set -euo pipefail; source ./lib.sh; check_build '${root}'`);

test('check_build passes an installed repository whose SDK build is newer than its sources, tests aside', () => {
    const { status, stderr } = checkBuild(repository());
    assert.equal(status, 0, stderr);
});

test('check_build refuses a repository that is not installed, installed before its lockfile changed, not built or built before its sources changed', () => {
    const cases = [
        [repository({ installed: false }), /is not installed: run npm ci && npm run build/],
        [repository({ installedAt: -60 }), /node_modules is older than package-lock\.json: run npm ci && npm run build/],
        [repository({ built: false }), /sdk is not built: run npm run build/],
        [repository({ builtAt: -60 }), /sdk's build is older than sdk\/src\/index\.ts: run npm run build/],
    ];
    for (const [root, message] of cases) {
        const { status, stderr } = checkBuild(root);
        assert.notEqual(status, 0);
        assert.match(stderr, message);
    }
});

/**
 * A checkout whose origin has `main` with one commit: at that commit, or at
 * a commit of a branch that is not merged, or with an uncommitted change.
 */
function checkout({ onBranch = false, changed = false } = {}) {
    const base = mkdtempSync(join(tmpdir(), 'dev-cluster-origin-'));
    const git = (cwd, ...args) => {
        const result = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    };
    const root = join(base, 'checkout');
    git(base, 'init', '--bare', '--quiet', 'origin.git');
    git(base, 'clone', '--quiet', 'origin.git', 'checkout');
    writeFileSync(join(root, 'manifest.yaml'), 'replicas: 2\n');
    git(root, 'add', '.');
    git(root, 'commit', '--quiet', '-m', 'on main');
    git(root, 'push', '--quiet', 'origin', 'HEAD:main');
    const merged = git(root, 'rev-parse', 'HEAD');
    if (onBranch) {
        writeFileSync(join(root, 'manifest.yaml'), 'replicas: 3\n');
        git(root, 'commit', '--quiet', '-am', 'not merged');
    }
    if (changed) {
        writeFileSync(join(root, 'manifest.yaml'), 'replicas: 9\n');
    }
    return { root, merged, head: git(root, 'rev-parse', 'HEAD') };
}
const checkSource = (root, commit = '', env = {}) => run(`set -euo pipefail; source ./lib.sh; check_deploy_source '${root}' ${commit}`, env);

test('a cluster without a branch to install from takes any commit, and git is not asked', () => {
    const { status, stderr } = checkSource('/no/checkout/here');
    assert.equal(status, 0, stderr);
});

test('a cluster installed from main takes a checkout of main, and images of a commit of main', () => {
    const { root, merged } = checkout();
    const env = { DEPLOY_SOURCE_STUB: 'main' };
    assert.equal(checkSource(root, '', env).status, 0);
    assert.equal(checkSource(root, merged, env).status, 0);
});

test('a cluster installed from main refuses a branch that is not merged, uncommitted changes and images of another commit', () => {
    const env = { DEPLOY_SOURCE_STUB: 'main' };
    const branch = checkout({ onBranch: true });
    const cases = [
        [checkSource(branch.root, '', env), /installed from main only: .* is not on origin\/main\. Merge the pull request first/],
        [checkSource(checkout({ changed: true }).root, '', env), /installed from main only: .* has changes that are not committed/],
        [checkSource(checkout().root, branch.head, env), /installed from main only: the images' commit .* is not on origin\/main/],
        [checkSource(checkout().root, '', { DEPLOY_SOURCE_STUB: 'release' }), /origin\/release cannot be fetched/],
        [checkSource(checkout().root, '', { DEPLOY_SOURCE_FAIL: '1' }), /cannot read openupstream-system\/deploy-source/],
    ];
    for (const [{ status, stderr }, message] of cases) {
        assert.notEqual(status, 0);
        assert.match(stderr, message);
    }
});

test('every install step refuses a branch on a cluster installed from main, before it changes anything', () => {
    const { root } = checkout({ onBranch: true });
    for (const step of ['./operators.sh', './ingress.sh', './garage.sh', './monitoring.sh']) {
        const { status, stderr, log } = run(step, { LAYOUT_STUB: 'multi-node', CLUSTER_ID_STUB: '20261127-a1b2c3', DEPLOY_SOURCE_STUB: 'main', ROOT_STUB: root });
        assert.notEqual(status, 0, step);
        assert.match(stderr, /installed from main only/, step);
        assert.equal(log, '', step);
    }
});

test('monitoring.sh refuses settings it cannot run before it records or installs anything (decision 190)', () => {
    const cluster = { CLUSTER_ID_STUB: '20261127-a1b2c3' };
    const cases = [
        [{ LAYOUT_STUB: 'multi-node', PROMETHEUS_REPLICAS: '3' }, /PROMETHEUS_REPLICAS must be 1 to 2/],
        [{ LAYOUT_STUB: 'multi-node', PROMETHEUS_REPLICAS: 'one' }, /PROMETHEUS_REPLICAS must be 1 to 2/],
        [{ LAYOUT_STUB: 'single-node', PROMETHEUS_REPLICAS: '2' }, /PROMETHEUS_REPLICAS must be 1 to 1/],
        [{ LAYOUT_STUB: 'multi-node', PLATFORM_LOGS: 'no' }, /PLATFORM_LOGS must be on or off/],
        [{ LAYOUT_STUB: 'multi-node', GRAFANA: 'disabled' }, /GRAFANA must be on or off/],
    ];
    for (const [env, message] of cases) {
        const { status, stderr, log } = run('./monitoring.sh', { ...cluster, ...env });
        assert.notEqual(status, 0, JSON.stringify(env));
        assert.match(stderr, message);
        assert.equal(log, '', 'records no settings');
    }
});

test('the install scripts refuse a branch on a cluster installed from main before they record a layout', () => {
    const { root } = checkout({ onBranch: true });
    const env = { ROOT_STUB: repository({ root }), DEPLOY_SOURCE_STUB: 'main', PLATFORM_DOMAIN: 'a.example.com', CUSTOMER_DOMAIN: 'b.example.app' };
    const results = [
        run('./install-multi-node.sh', { NODES_JSON_STUB: valid, ...env }),
        run('./install-single-node.sh', { NODES_JSON_STUB: nodes(['a', 's', { compute: true, default: true }]), ...env }),
    ];
    for (const { status, stderr, log } of results) {
        assert.notEqual(status, 0);
        assert.match(stderr, /installed from main only/);
        assert.equal(log, '', 'records no layout');
    }
});

test("platform.sh refuses images of a commit that is not merged on a cluster installed from main, before it changes anything", () => {
    const branch = checkout({ onBranch: true });
    const { root } = checkout();
    // The other checkout's commit: one this checkout does not have, as a branch nobody fetched here.
    const { status, stderr, log } = run('./platform.sh', {
        LAYOUT_STUB: 'multi-node',
        CLUSTER_ID_STUB: '20261127-a1b2c3',
        DEPLOY_SOURCE_STUB: 'main',
        ROOT_STUB: repository({ root }),
        IMAGE_TAG: branch.head,
    });
    assert.notEqual(status, 0);
    assert.match(stderr, /the images' commit .* is not on origin\/main/);
    assert.equal(log, '');
});

test('platform.sh refuses a repository that is not installed before it records a cluster id', () => {
    const { status, stderr, log } = run('./platform.sh', { LAYOUT_STUB: 'multi-node', ROOT_STUB: repository({ installed: false }) });
    assert.notEqual(status, 0);
    assert.match(stderr, /is not installed: run npm ci && npm run build/);
    assert.equal(log, '');
});

test('the install scripts refuse a repository that is not installed before they record a layout', () => {
    const env = { ROOT_STUB: repository({ installed: false }), PLATFORM_DOMAIN: 'a.example.com', CUSTOMER_DOMAIN: 'b.example.app' };
    const results = [
        run('./install-multi-node.sh', { NODES_JSON_STUB: valid, ...env }),
        run('./install-single-node.sh', { NODES_JSON_STUB: nodes(['a', 's', { compute: true, default: true }]), ...env }),
    ];
    for (const { status, stderr, log } of results) {
        assert.notEqual(status, 0);
        assert.match(stderr, /is not installed: run npm ci && npm run build/);
        assert.equal(log, '', 'records no layout');
    }
});

const checkSites = (layout, env) => run(`set -euo pipefail; source ./lib.sh; check_sites ${layout}`, env);
// The production layout: two compute Sites, the first the default, and a
// tainted third Site.
const valid = nodes(
    ['a', 'site-a', { compute: true, default: true }],
    ['a2', 'site-a', { compute: true, default: true }],
    ['b', 'site-b', { compute: true }],
    ['c', 'site-c', { tainted: true }],
);

test('check_sites passes a labelled multi-node layout and changes nothing', () => {
    const { status, stdout, stderr, log } = checkSites('multi-node', { NODES_JSON_STUB: valid });
    assert.equal(status, 0, stderr);
    assert.equal(stdout.trim(), 'Sites: site-a site-b site-c; compute Sites: site-a site-b; default Site: site-a');
    assert.equal(log, '', 'no label or annotate call');
});

test('check_sites passes three compute Sites and no other', () => {
    const { status, stderr } = checkSites('multi-node', {
        NODES_JSON_STUB: nodes(['a', 'site-a', { compute: true }], ['b', 'site-b', { compute: true, default: true }], ['c', 'site-c', { compute: true }]),
    });
    assert.equal(status, 0, stderr);
});

test('check_sites refuses each broken multi-node layout with the command that fixes it', () => {
    const a = ['a', 'site-a', { compute: true, default: true }];
    const b = ['b', 'site-b', { compute: true }];
    const c = ['c', 'site-c', { tainted: true }];
    const cases = [
        [nodes(a, b, c, ['d', null, { tainted: true }]), /node d has no Site: kubectl label node d topology.kubernetes.io\/zone=<Site id>/],
        [nodes(a, ['a2', 'site-a', { default: true }], b, c), /only some nodes of site-a are labelled openupstream.io\/compute-site=true: kubectl label nodes -l topology.kubernetes.io\/zone=site-a openupstream.io\/compute-site=true/],
        [nodes(a, ['a2', 'site-a', { compute: true }], b, c), /only some nodes of site-a are labelled openupstream.io\/default-site=true: kubectl label nodes -l topology.kubernetes.io\/zone=site-a openupstream.io\/default-site=true/],
        [nodes(a, ['b', 'site-b', { tainted: true }], c), /at least two compute Sites.*kubectl label nodes -l topology.kubernetes.io\/zone=<Site> openupstream.io\/compute-site=true/],
        [nodes(a, b), /at least three Sites/],
        [nodes(a, b, ['c', 'site-c']), /node c is neither labelled compute nor tainted: kubectl label node c openupstream.io\/compute-site=true, or kubectl taint node c openupstream.io\/quorum-only=true:NoSchedule/],
        [nodes(a, ['b', 'site-b', { compute: true, tainted: true }], c), /node b is labelled compute but carries the taint openupstream.io\/quorum-only: kubectl taint node b openupstream.io\/quorum-only-, or kubectl label node b openupstream.io\/compute-site-/],
        [nodes(['a', 'site-a', { compute: true }], b, c), /no default Site: kubectl label nodes -l topology.kubernetes.io\/zone=site-a openupstream.io\/default-site=true/],
        [nodes(a, ['b', 'site-b', { compute: true, default: true }], c), /more than one default Site \(site-a site-b\): keep one, e.g. kubectl label nodes -l topology.kubernetes.io\/zone=site-b openupstream.io\/default-site-/],
        [nodes(['a', 'site-a', { compute: true }], b, ['c', 'site-c', { tainted: true, default: true }]), /the default Site site-c is no compute Site: kubectl label nodes -l topology.kubernetes.io\/zone=site-c openupstream.io\/default-site-/],
    ];
    for (const [json, message] of cases) {
        const { status, stderr, log } = checkSites('multi-node', { NODES_JSON_STUB: json });
        assert.notEqual(status, 0, json);
        assert.match(stderr, /Site labels need fixing/);
        assert.match(stderr, message);
        assert.equal(log, '', 'changes nothing');
    }
    const unreachable = checkSites('multi-node', { KUBECTL_FAIL: '1' });
    assert.notEqual(unreachable.status, 0);
    assert.match(unreachable.stderr, /cannot read the nodes/);
});

test('check_sites passes one node labelled compute and default, and refuses anything else', () => {
    const ok = checkSites('single-node', { NODES_JSON_STUB: nodes(['mini', 'home', { compute: true, default: true }]) });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), 'Sites: home; compute Sites: home; default Site: home');
    assert.equal(ok.log, '');
    const cases = [
        [nodes(['mini', 'home']), /node mini is not labelled as the compute and default Site: kubectl label node mini openupstream.io\/compute-site=true openupstream.io\/default-site=true/],
        [nodes(['mini', 'home', { compute: true }]), /kubectl label node mini openupstream.io\/compute-site=true openupstream.io\/default-site=true/],
        [nodes(['mini', null, { compute: true, default: true }]), /node mini has no Site: kubectl label node mini topology.kubernetes.io\/zone=<Site id>/],
        [nodes(['a', 's', { compute: true, default: true }], ['b', 's', { compute: true, default: true }]), /the cluster has 2 nodes; install-single-node.sh needs exactly one/],
    ];
    for (const [json, message] of cases) {
        const { status, stderr, log } = checkSites('single-node', { NODES_JSON_STUB: json });
        assert.notEqual(status, 0, json);
        assert.match(stderr, message);
        assert.equal(log, '');
    }
});

test('install-multi-node.sh refuses a cluster with too few Sites before it records a layout', () => {
    const { status, stderr, log } = run('./install-multi-node.sh', {
        NODES_JSON_STUB: nodes(['a', 'site-a', { compute: true }], ['b', 'site-b', { compute: true }]),
    });
    assert.notEqual(status, 0);
    assert.match(stderr, /at least three Sites/);
    assert.match(stderr, /no default Site: kubectl label nodes/);
    assert.equal(log, '', 'records no layout');
});

test('install-single-node.sh refuses anything but one node with gVisor, and missing domains', () => {
    const domains = { PLATFORM_DOMAIN: 'a.example.com', CUSTOMER_DOMAIN: 'b.example.app' };
    const three = run('./install-single-node.sh', { NODES_JSON_STUB: nodes(['a', 's'], ['b', 's'], ['c', 's']), ...domains });
    assert.match(three.stderr, /has 3 nodes/);
    const unlabelled = run('./install-single-node.sh', { NODES_JSON_STUB: nodes(['a', 's', { compute: true, default: true }]), LABELED_STUB: '0', ...domains });
    assert.match(unlabelled.stderr, /openupstream.io\/gvisor=true/);
    const noDomain = run('./install-single-node.sh', { NODES_JSON_STUB: nodes(['a', 's', { compute: true, default: true }]) });
    assert.match(noDomain.stderr, /set PLATFORM_DOMAIN/);
    for (const result of [three, unlabelled, noDomain]) {
        assert.notEqual(result.status, 0);
        assert.equal(result.log, '', 'records no layout');
    }
});

const puts = (log) =>
    log
        .split('\n')
        .filter((line) => line.startsWith('PUT '))
        .map((line) => JSON.parse(line.slice(4)));

test('dns.sh puts names inside a zone and points them at the single node\'s IPv4 address, unchecked', () => {
    const env = { LAYOUT_STUB: 'single-node', NODES_JSON_STUB: singleNodeJson, DNS_DOMAIN: 'home.dev.example.com' };
    const platform = run('./dns.sh', env);
    assert.equal(platform.status, 0, platform.stderr);
    assert.deepEqual(puts(platform.log), [
        { Type: 0, Name: 'home', Value: '192.168.1.50', Ttl: 60, MonitorType: 0 },
    ]);
    // The stale `home` record goes; someone else's `other` stays.
    assert.match(platform.log, /^DELETE 1$/m);
    assert.doesNotMatch(platform.log, /^DELETE [23]$/m);
    const customer = run('./dns.sh', { ...env, DNS_NAMES: '* *.s3' });
    assert.deepEqual(
        puts(customer.log).map((record) => record.Name),
        ['*.home', '*.s3.home'],
    );
});

test('dns.sh points a zone apex at every compute node\'s ExternalIP, health-checked', () => {
    const { status, stderr, log } = run('./dns.sh', {
        LAYOUT_STUB: 'multi-node',
        NODES_JSON_STUB: multiNodeJson,
        DNS_DOMAIN: 'dev.example.com',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
        puts(log).map(({ Name, Value, MonitorType }) => [Name, Value, MonitorType]),
        [
            ['', '203.0.113.0', 2],
            ['', '203.0.113.1', 2],
        ],
    );
});

// multiNodeJson with names (oup-0, oup-1, oup-2), the named ones cordoned.
const namedNodesJson = (cordoned = []) =>
    JSON.stringify({
        items: JSON.parse(multiNodeJson).items.map((node, i) => ({
            ...node,
            metadata: { ...node.metadata, name: `oup-${i}` },
            spec: cordoned.includes(`oup-${i}`) ? { unschedulable: true } : {},
        })),
    });

test('dns.sh takes a node named in DNS_WITHOUT out of DNS and leaves the other in (decision 231)', () => {
    const { status, stderr, stdout, log } = run('./dns.sh', {
        LAYOUT_STUB: 'multi-node',
        NODES_JSON_STUB: namedNodesJson(),
        DNS_DOMAIN: 'pub.dev.example.com',
        DNS_WITHOUT: 'oup-0',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
        puts(log).map(({ Value }) => Value),
        ['203.0.113.1'],
    );
    // The node's record, 4, goes, after the other node's was written.
    assert.match(log, /PUT [^\n]*\nDELETE 4\n$/);
    assert.match(stdout, /oup-0 \(hetzner-fsn1, 203\.0\.113\.0\) is in DNS_WITHOUT: left out of DNS/);
});

test('dns.sh leaves a cordoned node out of DNS, so a run during maintenance does not put it back', () => {
    const { status, stderr, stdout, log } = run('./dns.sh', {
        LAYOUT_STUB: 'multi-node',
        NODES_JSON_STUB: namedNodesJson(['oup-1']),
        DNS_DOMAIN: 'dev.example.com',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
        puts(log).map(({ Value }) => Value),
        ['203.0.113.0'],
    );
    assert.match(stdout, /oup-1 \(ovh-lim, 203\.0\.113\.1\) is cordoned: left out of DNS/);
});

test('dns.sh changes nothing when no compute node would be left, or DNS_WITHOUT names no compute node', () => {
    const env = { LAYOUT_STUB: 'multi-node', DNS_DOMAIN: 'pub.dev.example.com' };
    const none = run('./dns.sh', { ...env, NODES_JSON_STUB: namedNodesJson(['oup-1']), DNS_WITHOUT: 'oup-0' });
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /every compute node is cordoned or in DNS_WITHOUT/);
    assert.equal(none.log, '');
    // oup-2 is the quorum-only node, oup-9 a typo.
    for (const name of ['oup-2', 'oup-9']) {
        const typo = run('./dns.sh', { ...env, NODES_JSON_STUB: namedNodesJson(), DNS_WITHOUT: `oup-1 ${name}` });
        assert.notEqual(typo.status, 0);
        assert.match(typo.stderr, new RegExp(`DNS_WITHOUT names ${name}, which is no compute node`));
        assert.equal(typo.log, '');
    }
});

test('dns.sh leaves multi-node records at private addresses unchecked', () => {
    const homeJson = JSON.stringify({
        items: [
            ['home-a', '192.168.178.31'],
            ['home-b', '100.101.1.2'],
        ].map(([site, address]) => ({
            metadata: { labels: computeLabels(site) },
            status: { addresses: [{ type: 'InternalIP', address }] },
        })),
    });
    const { status, stderr, log } = run('./dns.sh', {
        LAYOUT_STUB: 'multi-node',
        NODES_JSON_STUB: homeJson,
        DNS_DOMAIN: 'dev.example.com',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
        puts(log).map(({ Value, MonitorType }) => [Value, MonitorType]),
        [
            ['192.168.178.31', 0],
            ['100.101.1.2', 0],
        ],
    );
});

test('dns.sh replaces a record whose address is right but whose health check is not', () => {
    const { status, stderr, log } = run('./dns.sh', {
        LAYOUT_STUB: 'multi-node',
        NODES_JSON_STUB: multiNodeJson,
        DNS_DOMAIN: 'pub.dev.example.com',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(
        puts(log).map(({ Value, MonitorType }) => [Value, MonitorType]),
        [
            ['203.0.113.0', 2],
            ['203.0.113.1', 2],
        ],
    );
    assert.match(log, /^DELETE 4$/m);
});

test('dns.sh keeps a record with the same address and health check', () => {
    const { status, stderr, log } = run('./dns.sh', {
        LAYOUT_STUB: 'single-node',
        NODES_JSON_STUB: singleNodeJson.replace('192.168.1.50', '10.0.0.9'),
        DNS_DOMAIN: 'home.dev.example.com',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(puts(log), []);
    assert.doesNotMatch(log, /DELETE/);
});

test('dns.sh --delete removes only its own names, the former api record included, and needs no cluster', () => {
    const { status, log } = run('./dns.sh --delete', { DNS_DOMAIN: 'home.dev.example.com', KUBECTL_FAIL: '1' });
    assert.equal(status, 0);
    assert.equal(log.trim(), 'DELETE 1\nDELETE 3');
});

test('dns.sh fails for a domain in no bunny.net zone', () => {
    const { status, stderr } = run('./dns.sh', { DNS_DOMAIN: 'a.b.example.org', LAYOUT_STUB: 'multi-node' });
    assert.notEqual(status, 0);
    assert.match(stderr, /no bunny.net zone for a.b.example.org/);
});

const k3s = (env) => {
    const state = mkdtempSync(join(tmpdir(), 'dev-cluster-state-'));
    const result = run('./k3s-single-node.sh root@mini', { STATE: state, ...env });
    return { ...result, kubeconfig: readFileSync(join(state, 'kubeconfig'), 'utf8') };
};

test('k3s-single-node.sh installs gVisor before k3s, labelled as the compute and default Site site-1, with the kubeconfig on the resolved host', () => {
    const { status, stderr, log, kubeconfig } = k3s({ SSH_HOSTNAME_STUB: 'mini.tailnet.ts.net' });
    assert.equal(status, 0, stderr);
    const lines = log.split('\n');
    const gvisor = lines.findIndex((line) => line === 'script: gvisor');
    const install = lines.findIndex((line) => line.includes('get.k3s.io'));
    assert.ok(gvisor >= 0 && install > gvisor, log);
    assert.match(lines[install], /--node-label topology.kubernetes.io\/zone=site-1/);
    assert.match(lines[install], /--node-label openupstream.io\/compute-site=true/);
    assert.match(lines[install], /--node-label openupstream.io\/default-site=true/);
    assert.match(lines[install], /--node-label openupstream.io\/gvisor=true/);
    assert.match(lines[install], /--tls-san mini.tailnet.ts.net/);
    assert.doesNotMatch(lines[install], /--node-external-ip/);
    // As root, nothing goes through sudo.
    assert.doesNotMatch(log, /sudo/);
    assert.match(kubeconfig, /server: https:\/\/mini.tailnet.ts.net:6443/);
    assert.match(kubeconfig, /name: oup-single-node/);
    assert.match(log, /applied apply -f ..\/gvisor\/runtimeclass.yaml/);
});

test('k3s-single-node.sh takes the Site id from SITE and refuses an id that is no label value', () => {
    const home = k3s({ SITE: 'home' });
    assert.equal(home.status, 0, home.stderr);
    assert.match(home.log, /get\.k3s\.io.*--node-label topology.kubernetes.io\/zone=home /s);
    assert.doesNotMatch(home.log, /annotate/);
    const state = mkdtempSync(join(tmpdir(), 'dev-cluster-state-'));
    const invalid = run('./k3s-single-node.sh root@mini', { STATE: state, SITE: 'my home' });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /SITE must be a label value/);
    assert.equal(invalid.log, '');
});

test('k3s-single-node.sh gives NODE_ADDRESS to k3s as the ExternalIP, the address DNS points at', () => {
    const { status, log } = k3s({ NODE_ADDRESS: '100.101.102.103' });
    assert.equal(status, 0);
    assert.match(log, /get\.k3s\.io.*--node-external-ip 100\.101\.102\.103/s);
});

test('k3s-single-node.sh installs nothing on a machine that has k3s, unless REINSTALL=1', () => {
    const again = k3s({ K3S_INSTALLED_STUB: '1' });
    assert.equal(again.status, 0);
    assert.doesNotMatch(again.log, /script: gvisor|get\.k3s\.io/);
    assert.match(again.kubeconfig, /server: https:\/\/mini:6443/);
    const reinstall = k3s({ K3S_INSTALLED_STUB: '1', REINSTALL: '1' });
    assert.match(reinstall.log, /script: gvisor/);
    assert.match(reinstall.log, /get\.k3s\.io/);
});

test('k3s-single-node.sh installs the AppArmor profile before k3s, on every run, and only where AppArmor is on', () => {
    const first = k3s({});
    const lines = first.log.split('\n');
    const profile = lines.findIndex((line) => line.includes('apparmor_parser -r /etc/apparmor.d/cri-containerd.apparmor.d'));
    const install = lines.findIndex((line) => line.includes('get.k3s.io'));
    assert.ok(profile >= 0 && profile < install, first.log);
    assert.match(first.log, /^profile: [1-9]/m, 'the profile file was piped in');
    const again = k3s({ K3S_INSTALLED_STUB: '1' });
    assert.match(again.log, /apparmor_parser -r/);
    const none = k3s({ APPARMOR_STUB: '0' });
    assert.equal(none.status, 0);
    assert.doesNotMatch(none.log, /apparmor_parser/);
});

test('the DatabaseConfig carries the layout, and a single node stores Databases on local-path', () => {
    const config = (layout) => {
        const { status, stdout, stderr } = run('set -euo pipefail; source ./lib.sh; load_layout; database_config', { LAYOUT_STUB: layout, CLUSTER_ID_STUB: 'c1' });
        assert.equal(status, 0, stderr);
        return JSON.parse(stdout);
    };
    const original = JSON.parse(readFileSync(join(here, 'database-config.json'), 'utf8'));
    const backup = { ...original.backup, prefix: 'c1' };
    assert.deepEqual(config('multi-node'), { ...original, backup, layout: 'multi-node' });
    assert.deepEqual(config('single-node'), { ...original, backup, layout: 'single-node', storageClass: 'local-path' });
});

test('k3s-single-node.sh sets the kernel settings before k3s, on every run', () => {
    const first = k3s({});
    const lines = first.log.split('\n');
    const sysctl = lines.indexOf('script: sysctl');
    const install = lines.findIndex((line) => line.includes('get.k3s.io'));
    assert.ok(sysctl >= 0 && sysctl < install, first.log);
    const again = k3s({ K3S_INSTALLED_STUB: '1' });
    assert.match(again.log, /^script: sysctl$/m);
});

test('k3s-single-node.sh refuses a NODE_ADDRESS that an installed k3s does not have, unless REINSTALL=1', () => {
    const state = mkdtempSync(join(tmpdir(), 'dev-cluster-state-'));
    const other = run('./k3s-single-node.sh root@mini', {
        STATE: state, K3S_INSTALLED_STUB: '1', EXTERNAL_IP_STUB: '192.168.1.50', NODE_ADDRESS: '100.101.102.103',
    });
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, /ExternalIP is '192\.168\.1\.50', not 100\.101\.102\.103/);
    assert.doesNotMatch(other.log, /get\.k3s\.io/);
    const same = k3s({ K3S_INSTALLED_STUB: '1', EXTERNAL_IP_STUB: '100.101.102.103', NODE_ADDRESS: '100.101.102.103' });
    assert.equal(same.status, 0);
    const reinstall = k3s({ K3S_INSTALLED_STUB: '1', EXTERNAL_IP_STUB: '192.168.1.50', NODE_ADDRESS: '100.101.102.103', REINSTALL: '1' });
    assert.match(reinstall.log, /get\.k3s\.io.*--node-external-ip 100\.101\.102\.103/s);
});

test('S3 requests from Traefik go to nginx in the Garage pods, which gives a request without a body its Content-Length', () => {
    const garage = readFileSync(join(here, '..', 'garage', 'garage.yaml'), 'utf8');
    const route = readFileSync(join(here, '..', 'garage', 's3-route.yaml'), 'utf8');
    // Every rule of the route, and no rule to Garage's own port.
    const targets = [...route.matchAll(/services: \[\{name: garage, port: (\d+)/g)].map((match) => match[1]);
    assert.deepEqual(targets, ['3905', '3905']);
    // That port is nginx: on the Service, on the container, and what nginx listens on.
    assert.match(garage, /\{name: s3-public, port: 3905, targetPort: s3-public\}/);
    assert.match(garage, /\{name: s3-public, containerPort: 3905\}/);
    assert.match(garage, /listen \[::\]:3905 /);
    assert.match(garage, /server 127\.0\.0\.1:3900;/);
    // Neither a length nor a transfer encoding: 0. Otherwise what came, which is nothing for a chunked body.
    assert.match(garage, /map "\$http_content_length\$http_transfer_encoding" \$garage_content_length \{\s+"" +0;\s+default \$http_content_length;\s+\}/);
    assert.match(garage, /proxy_set_header Content-Length \$garage_content_length;/);
    // A signature covers the Host and the URI as the client sent them, and a body is not held back.
    assert.match(garage, /proxy_set_header Host \$http_host;/);
    assert.match(garage, /proxy_pass http:\/\/garage;/);
    assert.match(garage, /proxy_request_buffering off;/);
});

test("nginx refuses what a Bucket's owner key may do besides CORS: deleting the bucket and its website settings", () => {
    const garage = readFileSync(join(here, '..', 'garage', 'garage.yaml'), 'utf8');
    const map = /map "\$request_method \$request_uri" \$s3_refused \{([\s\S]*?)\n {6}\}/.exec(garage)?.[1] ?? '';
    // As nginx evaluates a map: the regular expressions in the order written, the first that matches.
    const rules = [...map.matchAll(/^\s+"~(.+)" ([01]);$/gm)].map(([, pattern, value]) => [new RegExp(pattern), value]);
    assert.equal(rules.length, 4);
    const refused = (method, uri) => (rules.find(([pattern]) => pattern.test(`${method} ${uri}`))?.[1] ?? '0') === '1';
    for (const [method, uri] of [
        ['DELETE', '/'],
        ['DELETE', '/?x-id=DeleteBucket'],
        ['DELETE', '//'],
        ['DELETE', '/%2F'],
        ['DELETE', '/?'],
        ['DELETE', '/?corsx'],
        ['PUT', '/?website'],
        ['GET', '/?website='],
        ['DELETE', '/?cors&website'],
        ['DELETE', '/?x=1&website&y=2'],
        ['PUT', '/?%77ebsite'],
        ['DELETE', '/?cors&%77ebsite=1'],
    ]) {
        assert.ok(refused(method, uri), `${method} ${uri} is refused`);
    }
    for (const [method, uri] of [
        ['PUT', '/?cors'],
        ['GET', '/?cors='],
        ['DELETE', '/?cors'],
        ['DELETE', '/?lifecycle&x-id=DeleteBucketLifecycle'],
        ['OPTIONS', '/cv.pdf'],
        ['DELETE', '/cv.pdf'],
        ['DELETE', '/website'],
        ['DELETE', '/dir/?website'],
        ['PUT', '/a%20b.pdf?X-Amz-Signature=abc&X-Amz-Credential=GK1%2F20261128'],
        ['GET', '/?list-type=2&prefix=a%2Fb&delimiter=%2F'],
        ['POST', '/?delete'],
        ['PUT', '/?lifecycle'],
        ['HEAD', '/'],
    ]) {
        assert.ok(!refused(method, uri), `${method} ${uri} passes`);
    }
    assert.match(garage, /if \(\$s3_refused\) \{\s+return 403 /);
    // nginx reads the rules at start only: garage.sh rolls the pods when they change.
    assert.match(garage, /openupstream\.io\/s3-proxy-config-hash: "S3_PROXY_CONFIG_HASH"/);
    const script = readFileSync(join(here, 'garage.sh'), 'utf8');
    assert.match(script, /S3_PROXY_CONFIG_HASH=\$\(awk .*garage\.yaml" \| shasum/);
    assert.match(script, /-e "s#S3_PROXY_CONFIG_HASH#\$S3_PROXY_CONFIG_HASH#g"/);
});

/**
 * Runs a copy of dev-cluster-hetzner/down.sh beside a dns-delete-all.sh that
 * does nothing: a test never touches this checkout's .state or DNS. With
 * `state`, the copy has the .state of the cluster of that name; returns
 * whether it is still there.
 */
function hetznerDown(env, { state } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'dev-cluster-hetzner-'));
    mkdirSync(join(root, 'dev-cluster-hetzner'));
    mkdirSync(join(root, 'dev-cluster'));
    const stateDir = join(root, 'dev-cluster-hetzner', '.state');
    if (state) {
        mkdirSync(stateDir);
        writeFileSync(join(stateDir, 'prefix'), `oup-dev-${state}\n`);
        writeFileSync(join(stateDir, 'name'), `${state}\n`);
    }
    copyFileSync(join(here, '..', 'dev-cluster-hetzner', 'down.sh'), join(root, 'dev-cluster-hetzner', 'down.sh'));
    copyFileSync(join(here, '..', 'dev-cluster-hetzner', 'budget.sh'), join(root, 'dev-cluster-hetzner', 'budget.sh'));
    writeFileSync(join(root, 'dev-cluster', 'dns-delete-all.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    return { ...run(`bash '${join(root, 'dev-cluster-hetzner', 'down.sh')}'`, { COST_LEDGER: join(root, 'costs.csv'), ...env }), stateKept: existsSync(stateDir) };
}

test('down.sh removes every label selector from the firewall before deleting it, then the SSH key', () => {
    const selector = (value) => ({ type: 'label_selector', label_selector: { selector: value } });
    const { status, stderr, log } = hetznerDown({
        NAME: 'pr-1',
        FIREWALL_APPLIED_STUB: JSON.stringify([selector('openupstream=dev,cluster=oup-dev-pr-1'), selector('openupstream=dev'), { type: 'server', server: { id: 7 } }]),
    });
    assert.equal(status, 0, stderr);
    const calls = log.split('\n').filter((line) => /^hcloud (firewall (remove-from-resource|delete)|ssh-key delete)/.test(line));
    assert.deepEqual(calls, [
        'hcloud firewall remove-from-resource oup-dev-pr-1 --type label_selector --label-selector openupstream=dev,cluster=oup-dev-pr-1',
        'hcloud firewall remove-from-resource oup-dev-pr-1 --type label_selector --label-selector openupstream=dev',
        'hcloud firewall delete oup-dev-pr-1',
        'hcloud ssh-key delete oup-dev-pr-1',
    ]);
});

test('down.sh deletes the SSH key of a cluster whose firewall is gone', () => {
    const { status, stderr, log } = hetznerDown({ NAME: 'pr-1', FIREWALL_STUB: '0' });
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(log, /firewall (remove-from-resource|delete)/);
    assert.match(log, /^hcloud ssh-key delete oup-dev-pr-1$/m);
});

test('down.sh deletes nothing and keeps .state when hcloud cannot reach the project', () => {
    const { status, stderr, log, stateKept } = hetznerDown({ HCLOUD_FAIL: '1' }, { state: 'pr-1' });
    assert.notEqual(status, 0);
    assert.match(stderr, /nothing deleted/);
    assert.doesNotMatch(log, / (delete|remove-from-resource) /);
    assert.ok(stateKept);
});

test('down.sh stops and keeps .state when a listing fails midway', () => {
    const { status, log, stateKept } = hetznerDown({ VOLUME_LIST_FAIL: '1' }, { state: 'pr-1' });
    assert.notEqual(status, 0);
    assert.doesNotMatch(log, /firewall delete|ssh-key delete/);
    assert.ok(stateKept);
    const ok = hetznerDown({}, { state: 'pr-1' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(!ok.stateKept);
});
