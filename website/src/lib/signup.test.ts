import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOSTED_CONSOLE, consoleUrl, signupScript } from './signup.ts';

test("the console is the hosted service's unless CONSOLE_URL names another, without a trailing slash", () => {
    assert.equal(consoleUrl(undefined), HOSTED_CONSOLE);
    assert.equal(consoleUrl(' '), HOSTED_CONSOLE);
    assert.equal(consoleUrl('https://incus.dev.openupstream.com/'), 'https://incus.dev.openupstream.com');
});

/** Runs the script against a page with one `data-console` link, with what the API answers. */
const run = async (answer: () => Promise<{ ok: boolean; json: () => Promise<unknown> }>) => {
    const link: { href: string; dataset: Record<string, string> } = { href: 'https://console.openupstream.com/', dataset: { console: '/' } };
    const html: { dataset: Record<string, string> } = { dataset: {} };
    const asked: string[] = [];
    const document = { readyState: 'complete', documentElement: html, querySelectorAll: () => [link], addEventListener: () => undefined };
    const fetch = (url: string) => {
        asked.push(url);
        return answer();
    };
    new Function('document', 'fetch', signupScript('https://incus.dev.openupstream.com'))(document, fetch);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { link, html, asked };
};

test('the page is marked open only when the API says so; links go to this console', async () => {
    const open = await run(async () => ({ ok: true, json: async () => ({ signup: 'open' }) }));
    assert.deepEqual(open.asked, ['https://incus.dev.openupstream.com/api/v1/signup']);
    assert.equal(open.html.dataset['signup'], 'open');
    assert.equal(open.link.href, 'https://incus.dev.openupstream.com/');

    const closed = await run(async () => ({ ok: true, json: async () => ({ signup: 'closed' }) }));
    assert.equal(closed.html.dataset['signup'], undefined);
    const failed = await run(async () => ({ ok: false, json: async () => ({ signup: 'open' }) }));
    assert.equal(failed.html.dataset['signup'], undefined, 'an error answer keeps the waitlist');
    const down = await run(() => Promise.reject(new Error('offline')));
    assert.equal(down.html.dataset['signup'], undefined, 'no answer keeps the waitlist');
});
