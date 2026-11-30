/**
 * What the control plane tells Prometheus, on METRICS_PORT and nothing
 * else: the Site checks (ADR-0008) and the Services' deploy times
 * (decision 177). A port of its own, so Prometheus reaches neither the
 * public nor the internal API. Also why a Postgres server's storage will
 * not grow, for the customer alerts (decision 199).
 */
import { Hono } from 'hono';
import { type ReadSites, siteMetrics } from './sites.js';

/** `more` renders further metrics in Prometheus' text format, each line ending in a newline. */
export function createMetricsApp(readSites: ReadSites, more: () => string | Promise<string> = () => ''): Hono {
    const app = new Hono();
    app.get('/metrics', async (c) => {
        const sites = await readSites();
        c.header('content-type', 'text/plain; version=0.0.4');
        return c.body(siteMetrics(sites.ok ? sites.value : undefined) + (await more()));
    });
    return app;
}
