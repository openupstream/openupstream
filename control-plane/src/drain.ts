/**
 * Ends an HTTP server without failing its callers (ARCHITECTURE.md,
 * "Operators"). `server.close()` alone closes only the connections that are
 * idle at that moment: one whose request is under way, as an operator's
 * long-poll always is, stays open and takes request after request for as
 * long as its caller uses it, which by then has no database behind it.
 */
import type { ServerResponse } from 'node:http';
import type { ServerType } from '@hono/node-server';

export interface Drain {
    /**
     * Takes no more connections and ends each open one with its next answer.
     * Resolves once all have ended, or after `limitMs`, which cuts off what
     * is left, e.g. a followed log: true if nothing was.
     */
    readonly end: (limitMs: number) => Promise<boolean>;
}

/** Called before the server takes its first request. */
export function drainable(server: ServerType): Drain {
    const open = new Set<ServerResponse>();
    let ending = false;
    const lastOnItsConnection = (res: ServerResponse): void => {
        if (!res.headersSent) {
            res.setHeader('connection', 'close');
        }
    };
    // Before the server's own listener, which may answer at once.
    server.prependListener('request', (_req: unknown, res: ServerResponse) => {
        open.add(res);
        if (ending) {
            lastOnItsConnection(res);
        }
        res.once('close', () => {
            open.delete(res);
            if (ending && 'closeIdleConnections' in server) {
                // An answer whose headers were out before the end began left its connection open.
                setImmediate(() => server.closeIdleConnections());
            }
        });
    });
    return {
        end: (limitMs) =>
            new Promise((resolve) => {
                ending = true;
                open.forEach(lastOnItsConnection);
                const limit = setTimeout(() => {
                    resolve(false);
                    if ('closeAllConnections' in server) {
                        server.closeAllConnections();
                    }
                }, limitMs);
                server.close(() => {
                    clearTimeout(limit);
                    resolve(true);
                });
            }),
    };
}
