/** Remembers a lookup's answer, and shares one that is under way. Errors that another try can change are not kept. */
import type { Result } from '../result.js';

export function cached<T, E extends { readonly permanent: boolean }>(
    look: (key: string) => Promise<Result<T, E>>,
    forMs: number,
    maxEntries: number,
): (key: string) => Promise<Result<T, E>> {
    const entries = new Map<string, { readonly answer: Promise<Result<T, E>>; readonly until: number }>();
    return (key) => {
        const known = entries.get(key);
        if (known !== undefined && known.until > Date.now()) {
            return known.answer;
        }
        const answer = look(key);
        entries.delete(key);
        entries.set(key, { answer, until: Date.now() + forMs });
        const [oldest] = entries.keys();
        if (entries.size > maxEntries && oldest !== undefined) {
            entries.delete(oldest);
        }
        void answer.then((result) => {
            if (!result.ok && !result.error.permanent && entries.get(key)?.answer === answer) {
                entries.delete(key);
            }
        });
        return answer;
    };
}
