// Tests for budget.sh, the daily budget of the Hetzner dev clusters
// (ARCHITECTURE.md, decision 261), and for its place in up.sh and down.sh.
// hcloud is a stub on PATH; the ledger is a temporary file. Run by
// `npm test` at the repository root; needs bash and jq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const HEADER = 'day,created_epoch,cluster,eur_per_hour,reserved_hours,state,eur';
const now = () => Math.floor(Date.now() / 1000);
// The local day, as the script's `date +%F` prints it.
const day = (epoch = now()) => {
    const date = new Date(epoch * 1000);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};

/** A copy of the scripts with a ledger of the given rows and an hcloud that logs its calls. */
const setup = (...rows) => {
    const root = mkdtempSync(join(tmpdir(), 'hetzner-budget-'));
    const scripts = join(root, 'dev-cluster-hetzner');
    mkdirSync(scripts);
    mkdirSync(join(root, 'dev-cluster'));
    mkdirSync(join(root, 'bin'));
    for (const file of ['budget.sh', 'up.sh', 'down.sh']) copyFileSync(join(here, file), join(scripts, file));
    writeFileSync(join(root, 'dev-cluster', 'dns-delete-all.sh'), '#!/usr/bin/env bash\n', { mode: 0o755 });
    // cpx32 costs 0.1 an hour in fsn1 and nbg1, and has no price elsewhere.
    writeFileSync(
        join(root, 'bin', 'hcloud'),
        `#!/usr/bin/env bash
echo "$*" >>"${root}/log"
case "$*" in
  "server-type describe"*) [[ \${PRICE_FAIL:-} != 1 ]] || exit 1
    echo '{"prices":[{"location":"fsn1","price_hourly":{"gross":"0.1000"}},{"location":"nbg1","price_hourly":{"gross":"0.1000"}}]}' ;;
  "firewall describe"*|"ssh-key describe"*) exit 1 ;;
esac
`,
        { mode: 0o755 },
    );
    writeFileSync(join(root, 'log'), '');
    const ledger = join(root, 'state', 'costs.csv');
    if (rows.length > 0) {
        mkdirSync(dirname(ledger));
        writeFileSync(ledger, `${[HEADER, ...rows].join('\n')}\n`);
    }
    const env = { PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: root, COST_LEDGER: ledger };
    return {
        scripts,
        env,
        run: (command, extra = {}) => spawnSync('bash', ['-c', command], { cwd: scripts, encoding: 'utf8', env: { ...env, ...extra } }),
        rows: () => (existsSync(ledger) ? readFileSync(ledger, 'utf8').trim().split('\n').slice(1) : []),
        calls: () => readFileSync(join(root, 'log'), 'utf8'),
    };
};
// Without volumes: (0.1 + 0.001) per server and hour.
const reserve = (cluster, hours) => `./budget.sh reserve ${cluster} ${hours} cpx32 0 fsn1 nbg1`;

test('a reservation counts servers, addresses and volumes for the planned hours', () => {
    const { run, rows } = setup();
    const { status, stdout, stderr } = run('./budget.sh reserve oup-dev-pr-1 2 cpx32 80 fsn1 nbg1');
    assert.equal(status, 0, stderr);
    assert.match(rows()[0], /^\d{4}-\d\d-\d\d,\d+,oup-dev-pr-1,0\.2070,2,open,0\.4140$/);
    assert.match(stdout, /today: €0\.41 of €1/);
});

test('hours that do not fit into the day are refused, and BUDGET_EUR raises the limit', () => {
    const { run, rows } = setup(`${day()},${now()},oup-dev-pr-1,0.2000,4,deleted,0.8000`);
    const refused = run(reserve('oup-dev-pr-2', 1));
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /€0\.80 of today's €1 is used/);
    assert.equal(rows().length, 1);
    assert.equal(run(reserve('oup-dev-pr-2', 1), { BUDGET_EUR: '1.5' }).status, 0);
});

test('an earlier day does not count today', () => {
    const { run } = setup(`2026-01-01,1767222000,oup-dev-pr-1,0.2000,5,deleted,1.0000`);
    assert.equal(run(reserve('oup-dev-pr-2', 4)).status, 0);
});

test('sessions that reserve at the same time do not exceed the budget together', async () => {
    const { scripts, env, rows } = setup();
    const statuses = await Promise.all(
        [1, 2, 3, 4].map(
            (n) => new Promise((done) => spawn('bash', ['-c', reserve(`oup-dev-pr-${n}`, 2)], { cwd: scripts, env }).on('close', done)),
        ),
    );
    assert.equal(statuses.filter((status) => status === 0).length, 2);
    assert.equal(rows().length, 2);
});

test('a cluster past its hours blocks new ones, and its own re-run until it is extended', () => {
    const created = now() - 2 * 3600 - 60;
    const { run, rows } = setup(`${day(created)},${created},oup-dev-pr-1,0.2000,2,open,0.4000`);
    const other = run(reserve('oup-dev-pr-2', 1));
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, /oup-dev-pr-1 is past its reserved hours/);
    assert.notEqual(run(reserve('oup-dev-pr-1', 1)).status, 0);
    assert.equal(run('./budget.sh extend 1', { NAME: 'pr-1' }).status, 0);
    assert.match(rows()[0], /,3,open,0\.6000$/);
    assert.equal(run(reserve('oup-dev-pr-1', 1)).status, 0);
    assert.equal(rows().length, 1);
    assert.notEqual(run('./budget.sh extend 3', { NAME: 'pr-1' }).status, 0);
});

test('a price that cannot be read reserves nothing', () => {
    const { run, rows } = setup();
    assert.notEqual(run(reserve('oup-dev-pr-1', 1), { PRICE_FAIL: '1' }).status, 0);
    assert.notEqual(run('./budget.sh reserve oup-dev-pr-1 1 cpx32 0 fsn1 hel1').status, 0);
    assert.notEqual(run(reserve('oup-dev-pr-1', '1.5')).status, 0);
    assert.deepEqual(rows(), []);
});

test('up.sh creates nothing when the budget refuses, and a down.sh after it leaves the default cluster alone', () => {
    const { run, calls } = setup(`${day()},${now()},oup-dev-pr-1,0.2000,5,deleted,1.0000`);
    const { status, stderr } = run('./up.sh', { NAME: 'pr-2', LOCATIONS: 'fsn1 nbg1 fsn1' });
    assert.notEqual(status, 0);
    assert.match(stderr, /ask the maintainer for a higher BUDGET_EUR/);
    assert.doesNotMatch(calls(), /create/);
    assert.equal(run('./down.sh').status, 0);
    assert.match(calls(), /server list --selector openupstream=dev,cluster=oup-dev-pr-2 /);
    assert.doesNotMatch(calls(), /cluster=oup-dev /);
});

test('down.sh replaces the reservation with the started hours', () => {
    const created = now() - 3600 - 60;
    const { run, rows } = setup(`${day(created)},${created},oup-dev-pr-1,0.2000,4,open,0.8000`);
    const { status, stdout, stderr } = run('./down.sh', { NAME: 'pr-1' });
    assert.equal(status, 0, stderr);
    assert.match(rows()[0], /,4,deleted,0\.4000$/);
    assert.match(stdout, /oup-dev-pr-1 cost about €0\.4000/);
});
