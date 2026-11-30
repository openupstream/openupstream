/** A Project's events, newest first (decision 203). */
import type pg from 'pg';
import type { EventKind } from './record.js';

export interface StoredEvent {
    readonly id: string;
    readonly resourceKind: 'service' | 'job';
    readonly resourceId: string;
    readonly instance: string;
    readonly kind: EventKind;
    readonly exitCode: number | null;
    readonly reason: string | null;
    readonly message: string | null;
    readonly happenedAt: Date;
}

/** At most `limit` events, newest first, optionally of one Resource. */
export async function listEvents(pool: pg.Pool, projectId: string, limit: number, resourceId?: string): Promise<StoredEvent[]> {
    const { rows } = await pool.query<{
        id: string;
        resource_kind: 'service' | 'job';
        resource_id: string;
        instance: string;
        kind: EventKind;
        exit_code: number | null;
        reason: string | null;
        message: string | null;
        happened_at: Date;
    }>(
        `select id, resource_kind, resource_id, instance, kind, exit_code, reason, message, happened_at
         from resource_events
         where project_id = $1 and ($3::uuid is null or resource_id = $3)
         order by happened_at desc, id desc
         limit $2`,
        [projectId, limit, resourceId ?? null],
    );
    return rows.map((row) => ({
        id: String(row.id),
        resourceKind: row.resource_kind,
        resourceId: row.resource_id,
        instance: row.instance,
        kind: row.kind,
        exitCode: row.exit_code,
        reason: row.reason,
        message: row.message,
        happenedAt: row.happened_at,
    }));
}

/** What happened, in a sentence, for the API (the CLI and the dashboard show it as it is). */
export const eventSummary = (event: Pick<StoredEvent, 'kind' | 'resourceKind' | 'exitCode'>): string => {
    const subject = event.resourceKind === 'service' ? 'The replica' : 'The run';
    switch (event.kind) {
        case 'out_of_memory':
            return `${subject} ran out of memory and was stopped${event.resourceKind === 'service' ? ', then restarted' : ''}.`;
        case 'crashed':
            return event.resourceKind === 'service'
                ? `The replica's process exited with code ${event.exitCode ?? 'unknown'} and was restarted.`
                : `The run failed: its process exited with code ${event.exitCode ?? 'unknown'}.`;
        case 'exited':
            return "The replica's process exited with code 0 and was restarted: a Service is expected to keep running.";
        case 'evicted':
            return `${subject} was removed by its node${event.resourceKind === 'service' ? ' and replaced by a new one' : ''}.`;
    }
};
