// Tests deploy.sh, the deploy action's own steps (ARCHITECTURE.md decision
// 229), with a fake `oup` on PATH that records how it was called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, 'deploy.sh');
const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE_REF = `ghcr.io/acme/shop:0123abc@${DIGEST}`;

/**
 * Runs deploy.sh with a fake oup that appends one line per call to a log:
 * its arguments, then `stdin=` and what it read. `show` of a name in
 * `missing` fails as oup does for a Service or Job that does not exist, and
 * `deploy` of `failing` exits 3, as when its rollout fails.
 */
const run = (mode, env, { missing = [], failing = '', exchangeAnswer = undefined } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-action-'));
    const log = join(dir, 'calls');
    const keys = join(dir, 'keys');
    const requests = join(dir, 'requests');
    writeFileSync(log, '');
    writeFileSync(keys, '');
    writeFileSync(requests, '');
    // A fake curl for the exchange (decision 234): GitHub's ID token endpoint
    // answers id.jwt; the API answers secret-1, secret-2, … or exchangeAnswer.
    writeFileSync(
        join(dir, 'curl'),
        [
            '#!/usr/bin/env bash',
            'url=${@: -1}',
            `if [[ $url == *idtoken* ]]; then printf '%s auth=%s\n' "$url" "$*" >>"${requests}"; echo '{"value":"id.jwt"}'; exit 0; fi`,
            `body=$(cat); printf '%s %s\n' "$url" "$body" >>"${requests}"`,
            exchangeAnswer === undefined
                ? `n=$(grep -c exchange "${requests}"); echo '{"secret":"oup_tok_'"$n"'"}'`
                : `echo '${JSON.stringify(exchangeAnswer)}'`,
        ].join('\n'),
    );
    chmodSync(join(dir, 'curl'), 0o755);
    writeFileSync(
        join(dir, 'oup'),
        [
            '#!/usr/bin/env bash',
            `missing=" ${missing.join(' ')} "`,
            'if [[ $2 == show && $missing == *" $3 "* ]]; then echo "no $1 $3 in shop" >&2; exit 1; fi',
            `if [[ $2 == deploy && $3 == '${failing}' ]]; then echo "rollout of $3 failed" >&2; exit 3; fi`,
            'input=$(cat)',
            `printf '%s stdin=%s\\n' "$*" "$input" >>"${log}"`,
            `printf '%s\\n' "$OUP_API_KEY" >>"${keys}"`,
        ].join('\n'),
    );
    chmodSync(join(dir, 'oup'), 0o755);
    const result = spawnSync('bash', [SCRIPT, mode], {
        encoding: 'utf8',
        input: '',
        env: { PATH: `${dir}:${process.env.PATH}`, OUP_API_KEY: 'oup_token', OUP_PROJECT: 'shop', ...env },
    });
    const lines = (path) => readFileSync(path, 'utf8').split('\n').filter((line) => line !== '');
    const calls = lines(log);
    const usedKeys = lines(keys);
    const sent = lines(requests);
    rmSync(dir, { recursive: true });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, keys: usedKeys, requests: sent };
};

test('the image is the repository on GHCR by default, lowercased', () => {
    const result = run('name', { GITHUB_REPOSITORY: 'Acme/Shop' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'repository=ghcr.io/acme/shop\nregistry=ghcr.io\n');
});

test('a named image keeps its registry, and Docker Hub is the default registry', () => {
    const cases = [
        ['registry.example.com:5000/Team/App', 'repository=registry.example.com:5000/team/app\nregistry=registry.example.com:5000\n'],
        ['localhost/app', 'repository=localhost/app\nregistry=localhost\n'],
        ['acme/shop', 'repository=acme/shop\nregistry=docker.io\n'],
    ];
    for (const [image, expected] of cases) {
        const result = run('name', { IMAGE: image });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, expected, image);
    }
});

test('an image with a tag or digest is refused, since the action tags it with the commit', () => {
    for (const image of ['ghcr.io/acme/shop:v1', `ghcr.io/acme/shop@${DIGEST}`]) {
        const result = run('name', { IMAGE: image });
        assert.equal(result.status, 1, image);
        assert.match(result.stderr, /without a tag or digest/);
    }
});

test('check asks for every Job and Service and passes when all exist', () => {
    const result = run('check', { SERVICES: 'web, api', JOBS: 'migrate' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, ['job show migrate stdin=', 'service show web stdin=', 'service show api stdin=']);
});

test('check names each one that is missing and fails', () => {
    const result = run('check', { SERVICES: 'web\napi', JOBS: 'migrate' }, { missing: ['api', 'migrate'] });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /oup job show migrate failed .*create it once with oup job deploy/);
    assert.match(result.stderr, /oup service show api failed .*create it once with oup service deploy/);
    assert.doesNotMatch(result.stderr, /show web failed/);
});

test('deploy gives Jobs the pinned image before Services, and waits by default', () => {
    const result = run('deploy', { SERVICES: 'web api', JOBS: 'migrate', IMAGE_REF });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [
        `job deploy migrate --image ${IMAGE_REF} stdin=`,
        `service deploy web --image ${IMAGE_REF} stdin=`,
        `service deploy api --image ${IMAGE_REF} stdin=`,
    ]);
});

test('deploy passes the pull credentials, the password on stdin only', () => {
    const result = run('deploy', { SERVICES: 'web', IMAGE_REF, PULL_USERNAME: 'acme-bot', PULL_PASSWORD: 'ghp_secret', WAIT: 'false' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [
        `service deploy web --image ${IMAGE_REF} --no-wait --registry-user acme-bot --registry-password-stdin stdin=ghp_secret`,
    ]);
});

test('deploy stops at the first that fails, with its exit status', () => {
    const result = run('deploy', { SERVICES: 'web api', JOBS: 'migrate', IMAGE_REF }, { failing: 'web' });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /rollout of web failed/);
    assert.deepEqual(result.calls, [`job deploy migrate --image ${IMAGE_REF} stdin=`]);
});

test('deploy refuses what it cannot do', () => {
    const cases = [
        [{ IMAGE_REF }, /name a Service or a Job/],
        [{ SERVICES: 'web', IMAGE_REF, OUP_API_KEY: '' }, /api-key and token-id are empty/],
        [{ SERVICES: 'web', IMAGE_REF, OUP_API_KEY: '', OUP_ACCOUNT_TOKEN_ID: 'tok-1' }, /id-token: write/],
        [{ SERVICES: 'web', IMAGE_REF, OUP_PROJECT: '' }, /project is empty/],
        [{ SERVICES: 'web', IMAGE_REF, PULL_PASSWORD: 'x' }, /pull-username and pull-password go together/],
        [{ SERVICES: 'web', IMAGE_REF: 'ghcr.io/acme/shop:v1' }, /no image pinned by digest/],
    ];
    for (const [env, message] of cases) {
        const result = run('deploy', env);
        assert.equal(result.status, 1, String(message));
        assert.match(result.stderr, message);
        assert.deepEqual(result.calls, []);
    }
});

const GITHUB_OIDC = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.test/idtoken?api-version=2.0', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'rt' };

test('with token-id, every oup call gets a fresh secret for the run\'s ID token, masked, for the API\'s origin (decision 234)', () => {
    const result = run('deploy', { SERVICES: 'web api', JOBS: 'migrate', IMAGE_REF, OUP_API_KEY: '', OUP_ACCOUNT_TOKEN_ID: 'tok-1', OUP_API_URL: 'https://ci.test/api', ...GITHUB_OIDC });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.keys, ['oup_tok_1', 'oup_tok_2', 'oup_tok_3']);
    assert.match(result.stdout, /::add-mask::oup_tok_1\n::add-mask::oup_tok_2\n::add-mask::oup_tok_3/);
    const idTokenRequests = result.requests.filter((line) => line.includes('idtoken'));
    assert.equal(idTokenRequests.length, 3);
    assert.match(idTokenRequests[0] ?? '', /^https:\/\/pipelines\.test\/idtoken\?api-version=2\.0&audience=https%3A%2F%2Fci\.test auth=.*Authorization: Bearer rt/);
    const exchanges = result.requests.filter((line) => line.includes('exchange'));
    assert.equal(exchanges.length, 3);
    assert.deepEqual(JSON.parse((exchanges[0] ?? '').slice((exchanges[0] ?? '').indexOf(' ') + 1)), { accountTokenId: 'tok-1', idToken: 'id.jwt' });
    assert.ok((exchanges[0] ?? '').startsWith('https://ci.test/api/v1/account-tokens/exchange '));
});

test('with token-id, a refused exchange stops with the API\'s reason before oup runs', () => {
    const result = run(
        'check',
        { SERVICES: 'web', OUP_API_KEY: '', OUP_ACCOUNT_TOKEN_ID: 'tok-1', ...GITHUB_OIDC },
        { exchangeAnswer: { error: 'no trust rule of this Account token names the run: github repository acme/x' } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no secret for token-id tok-1: no trust rule .* acme\/x/);
    assert.deepEqual(result.calls, []);
});

test('api-key wins over token-id: nothing is exchanged', () => {
    const result = run('check', { SERVICES: 'web', OUP_ACCOUNT_TOKEN_ID: 'tok-1', ...GITHUB_OIDC });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.keys, ['oup_token']);
});
