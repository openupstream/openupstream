// Tests for sign-in-methods.sh (ARCHITECTURE.md, decision 222): the
// settings it sends madAuth for what the server is configured for, and
// where the token goes. curl is a stub on PATH; nothing reaches a madAuth.
// Run by `npm test` at the repository root; needs bash and jq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stubs = mkdtempSync(join(tmpdir(), 'madauth-stubs-'));

// curl: madAuth's admin API. Each POST goes to $STUB_LOG as
// "POST <path> <auth header> <body>"; settings/get answers SETTINGS_STUB
// (SETTINGS_FAIL=1 fails it, as curl -f does on a 401), /auth/config
// answers CONFIG_STUB.
writeFileSync(
    join(stubs, 'curl'),
    `#!/usr/bin/env bash
method=GET auth= body= url=
while [[ $# -gt 0 ]]; do
  case $1 in
    -X) method=$2; shift ;;
    -H) [[ $2 == @* ]] && auth=$(cat "\${2#@}"); shift ;;
    --data) [[ $2 == @- ]] && body=$(cat); shift ;;
    https://*) url=$1 ;;
  esac
  shift
done
path=/\${url#https://*/}
[[ $method == POST ]] && echo "POST $path $auth $body" >>"$STUB_LOG"
case "$method $path" in
  "POST /auth/admin/settings/get") [[ \${SETTINGS_FAIL:-} == 1 ]] && exit 22; printf '%s' "$SETTINGS_STUB" ;;
  "POST /auth/admin/settings/set") echo '{}' ;;
  "GET /auth/config") if [[ -n \${CONFIG_STUB:-} ]]; then printf '%s' "$CONFIG_STUB"; else echo '{"providers":[]}'; fi ;;
  *) echo "unexpected: curl $method $url" >&2; exit 9 ;;
esac
`,
);
chmodSync(join(stubs, 'curl'), 0o755);

const method = (configured, enabled = false) => ({ configured, enabled, allowAsSignInMethod: enabled, secondFactor: 'none' });
/** settings/get's answer: every method of madAuth, with `overrides` on top. */
const settings = (overrides = {}) =>
    JSON.stringify({
        methods: {
            google: method(false),
            github: method(false),
            password: method(true, true),
            'email-link': method(true),
            passkey: method(true),
            authenticator: method(true),
            sms: method(false),
            ...overrides,
        },
    });

const run = (env, input = 'madauth_key\n') => {
    const log = join(mkdtempSync(join(tmpdir(), 'madauth-log-')), 'log');
    writeFileSync(log, '');
    const result = spawnSync('./sign-in-methods.sh', ['https://console.example.com/'], {
        cwd: here,
        input,
        encoding: 'utf8',
        env: { PATH: `${stubs}:${process.env.PATH}`, STUB_LOG: log, ...env },
    });
    return { ...result, log: readFileSync(log, 'utf8') };
};
/** The `methods` the script set, from the stub's log. */
const sent = (log) => {
    const line = log.split('\n').find((l) => l.startsWith('POST /auth/admin/settings/set '));
    assert.ok(line, `no settings/set in:\n${log}`);
    return JSON.parse(line.slice(line.indexOf('{'))).methods;
};

const required = { allowAsSignInMethod: true, secondFactor: 'required' };
const passkey = { allowAsSignInMethod: true, secondFactor: 'none' };
const factorOnly = { allowAsSignInMethod: false, secondFactor: 'none' };

test('sign-in-methods.sh turns on passkeys, the app as a second factor, and a required second factor after a password or e-mail link', () => {
    const { status, stderr, stdout, log } = run({
        SETTINGS_STUB: settings(),
        CONFIG_STUB: JSON.stringify({ google: null, password: {}, emailLink: {}, passkey: {}, authenticator: {}, sms: false, email: {}, providers: [] }),
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(sent(log), { password: required, 'email-link': required, passkey, authenticator: factorOnly });
    assert.match(stdout, /^on: password, emailLink, passkey, authenticator$/m);
});

test('sign-in-methods.sh sends the token in a header, never on the command line, and to madAuth only', () => {
    const { status, stderr, log } = run({ SETTINGS_STUB: settings() }, 'madauth_secret\n');
    assert.equal(status, 0, stderr);
    for (const line of log.trim().split('\n')) {
        assert.match(line, /^POST \/auth\/admin\/settings\/(get|set) Authorization: Bearer madauth_secret /);
    }
});

test('sign-in-methods.sh switches on Google and GitHub once they are providers, and keeps another provider that is on, each with a required second factor', () => {
    const { status, stderr, log } = run({
        SETTINGS_STUB: settings({ google: method(true), github: method(true, true), gitlab: method(true, true), slack: method(true) }),
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(sent(log), { google: required, github: required, gitlab: required, password: required, 'email-link': required, passkey, authenticator: factorOnly });
});

test('sign-in-methods.sh refuses before changing anything while madAuth cannot send the e-mail link', () => {
    const { status, stderr, log } = run({ SETTINGS_STUB: settings({ 'email-link': method(false) }) });
    assert.equal(status, 1);
    assert.match(stderr, /run platform\.sh first/);
    assert.doesNotMatch(log, /settings\/set/);
});

test('sign-in-methods.sh says why when the key cannot read the settings', () => {
    const { status, stderr, log } = run({ SETTINGS_FAIL: '1' });
    assert.equal(status, 1);
    assert.match(stderr, /madauth:settings:read/);
    assert.doesNotMatch(log, /settings\/set/);
});

test('sign-in-methods.sh needs a token', () => {
    const { status, stderr, log } = run({}, '');
    assert.equal(status, 1);
    assert.match(stderr, /no API key/);
    assert.equal(log, '');
});

test("platform.sh subscribes the sidecar to every e-mail it writes, and gives madAuth the console's host as the passkeys' domain", () => {
    const platform = readFileSync(join(here, '../dev-cluster/platform.sh'), 'utf8');
    const events = platform.match(/WEBHOOK_EVENTS=(\S+)/)[1].split(',');
    const written = [...readFileSync(join(here, '../../control-plane/src/madauth/mail.ts'), 'utf8').matchAll(/case '(email\.send_\w+)'/g)].map((m) => m[1]);
    assert.ok(written.includes('email.send_signin_link'));
    for (const type of written) {
        assert.ok(events.includes(type), `${type} is not in WEBHOOK_EVENTS`);
    }
    assert.match(platform, /^PASSKEY_RP_ID=\$PLATFORM_DOMAIN$/m);
    assert.match(platform, /--from-literal=PASSKEY_RP_ID="\$PASSKEY_RP_ID"/);
});

test("platform.sh has madAuth take the browser's address from the last X-Forwarded-For entry, which Traefik appends", () => {
    const platform = readFileSync(join(here, '../dev-cluster/platform.sh'), 'utf8');
    const madauthConfig = platform.slice(platform.indexOf('create configmap madauth-config'), platform.indexOf('| kubectl apply', platform.indexOf('create configmap madauth-config')));
    assert.match(platform, /^MADAUTH_CLIENT_IP_HEADER=x-forwarded-for$/m);
    assert.match(madauthConfig, /--from-literal=CLIENT_IP_HEADER="\$MADAUTH_CLIENT_IP_HEADER" /);
});
