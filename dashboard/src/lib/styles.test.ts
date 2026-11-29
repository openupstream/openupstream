import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * A rule left open, as a merge can leave one, nests every rule after it: the
 * build accepts that as CSS nesting, and those rules then match nothing.
 */
test('the stylesheet closes every rule, and only @media holds other rules', () => {
    const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const nested = css.split('{').reduce<{ readonly open: readonly string[]; readonly found: readonly string[] }>(
        ({ open, found }, part, index, parts) => {
            // The closing braces in this part end the innermost open rules first.
            const closed = part.split('}').length - 1;
            const left = open.slice(0, Math.max(0, open.length - closed));
            const selector = (part.split('}').at(-1) ?? '').trim();
            return index === parts.length - 1
                ? { open: left, found }
                : { open: [...left, selector], found: left.some((outer) => !outer.startsWith('@media')) ? [...found, selector] : found };
        },
        { open: [], found: [] },
    );
    assert.deepEqual(nested.found, [], 'rules inside another rule');
    assert.deepEqual(nested.open, [], 'rules never closed');
});
