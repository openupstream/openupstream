/**
 * The key API's rate limits (ARCHITECTURE.md, decision 169): token buckets
 * in this replica's memory. Each replica counts for itself, so with two a
 * caller reaches at most twice the rate, which is what the docs promise as
 * the upper bound.
 *
 * No I/O; the clock is given.
 */

export interface RateLimit {
    /** Tokens added per second. */
    readonly perSecond: number;
    /** What a bucket holds at most, and starts with. */
    readonly burst: number;
}

export interface RateLimiter {
    /** Takes one token from the bucket of `key`; false when it is empty. */
    readonly take: (key: string) => boolean;
    /** Whether the bucket of `key` has a token, without taking it. */
    readonly has: (key: string) => boolean;
    /** How many buckets are remembered. */
    readonly size: () => number;
}

/** Buckets not touched for this long are full again and are forgotten. */
const idleMs = (limit: RateLimit): number => Math.ceil((limit.burst / limit.perSecond) * 1000);
/** Forgetting is looked at once every so many calls. */
const SWEEP_EVERY = 1000;

export function rateLimiter(limit: RateLimit, now: () => number = Date.now): RateLimiter {
    const buckets = new Map<string, { tokens: number; at: number }>();
    let calls = 0;
    const current = (key: string): { tokens: number; at: number } => {
        const bucket = buckets.get(key);
        const at = now();
        return bucket === undefined ? { tokens: limit.burst, at } : { tokens: Math.min(limit.burst, bucket.tokens + ((at - bucket.at) / 1000) * limit.perSecond), at };
    };
    const sweep = (): void => {
        calls += 1;
        if (calls % SWEEP_EVERY !== 0) {
            return;
        }
        const at = now();
        for (const [key, bucket] of buckets) {
            if (at - bucket.at >= idleMs(limit)) {
                buckets.delete(key);
            }
        }
    };
    return {
        take: (key) => {
            sweep();
            const bucket = current(key);
            const allowed = bucket.tokens >= 1;
            buckets.set(key, { tokens: allowed ? bucket.tokens - 1 : bucket.tokens, at: bucket.at });
            return allowed;
        },
        has: (key) => current(key).tokens >= 1,
        size: () => buckets.size,
    };
}
