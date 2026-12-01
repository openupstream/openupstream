/**
 * Serves Functions' components to the runner (decision 215) on its own
 * port, COMPONENTS_PORT: `GET /components/<project id>/<digest>` answers
 * the bytes as `application/wasm`, anything else 404. No authentication:
 * a component is the customer's code, not a secret of theirs, and a
 * NetworkPolicy admits only the runner's namespace to this port
 * (control-plane/deploy). Nothing here writes.
 */
import { FUNCTION_COMPONENT_DIGEST, UUID } from '@openupstream/sdk';
import { Hono } from 'hono';

export interface ComponentsDeps {
    /** The component's bytes; undefined when the Project has none of that digest. */
    readonly readComponent: (projectId: string, digest: string) => Promise<Buffer | undefined>;
}

export function createComponentsApp(deps: ComponentsDeps): Hono {
    const app = new Hono();
    app.get('/components/:projectId/:digest', async (c) => {
        const { projectId, digest } = c.req.param();
        const bytes = UUID.test(projectId) && FUNCTION_COMPONENT_DIGEST.test(digest) ? await deps.readComponent(projectId, digest) : undefined;
        if (bytes === undefined) {
            return c.json({ error: 'not found' }, 404);
        }
        // Content-addressed: the bytes under a digest never change.
        return c.body(new Uint8Array(bytes), 200, { 'content-type': 'application/wasm', 'cache-control': 'public, max-age=31536000, immutable' });
    });
    app.notFound((c) => c.json({ error: 'not found' }, 404));
    return app;
}
