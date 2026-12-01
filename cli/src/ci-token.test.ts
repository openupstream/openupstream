import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ciIdToken, exchangeCiToken } from './ci-token.js';

const GITHUB = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.test/idtoken?api-version=2.0', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'rt' };

test("the ID token is OUP_ID_TOKEN when set, else GitHub Actions' for the API's origin", async () => {
    assert.deepEqual(await ciIdToken({ OUP_ID_TOKEN: 'gitlab.jwt', ...GITHUB }, 'https://api.test'), { ok: true, value: 'gitlab.jwt' });
    const asked: { url: string; auth: string | null }[] = [];
    const fetcher: typeof fetch = async (url, init) => {
        asked.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
        return Response.json({ value: 'github.jwt' });
    };
    assert.deepEqual(await ciIdToken(GITHUB, 'https://api.test', { fetch: fetcher }), { ok: true, value: 'github.jwt' });
    assert.deepEqual(asked, [{ url: 'https://pipelines.test/idtoken?api-version=2.0&audience=https%3A%2F%2Fapi.test', auth: 'Bearer rt' }]);
});

test('without an ID token it says how to get one', async () => {
    const none = await ciIdToken({}, 'https://api.test');
    assert.equal(none.ok, false);
    assert.match(none.ok ? '' : none.error, /id-token: write.*https:\/\/api\.test.*OUP_ID_TOKEN/);
    const refused = await ciIdToken(GITHUB, 'https://api.test', { fetch: async () => Response.json({ message: 'no' }, { status: 403 }) });
    assert.match(refused.ok ? '' : refused.error, /answered 403/);
});

test("the exchange posts the token's id and the ID token, and returns the secret or the API's reason", async () => {
    const posted: unknown[] = [];
    const answer = (status: number, body: unknown): typeof fetch => async (url, init) => {
        assert.equal(String(url), 'https://console.test/api/v1/account-tokens/exchange');
        posted.push(JSON.parse(String(init?.body)));
        return Response.json(body, { status });
    };
    const env = { OUP_ACCOUNT_TOKEN_ID: 'tok-1', OUP_ID_TOKEN: 'id.jwt' };
    assert.deepEqual(await exchangeCiToken(env, 'https://console.test/api', { fetch: answer(200, { secret: 'oup_tok_x', expiresAt: '…' }) }), { ok: true, value: 'oup_tok_x' });
    assert.deepEqual(posted, [{ accountTokenId: 'tok-1', idToken: 'id.jwt' }]);
    const refused = await exchangeCiToken(env, 'https://console.test/api/', { fetch: answer(403, { error: 'no trust rule of this Account token names the run: github repository acme/x' }) });
    assert.match(refused.ok ? '' : refused.error, /no secret for OUP_ACCOUNT_TOKEN_ID: no trust rule .* acme\/x/);
});
