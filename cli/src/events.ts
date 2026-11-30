/**
 * `oup events`: what happened to the Project's Services and Jobs in the
 * last 30 days (decision 203), newest first. Pure, so it is tested without
 * an API.
 */
import type { ResourceEvent } from '@openupstream/sdk';

const KIND = { service: 'Service', job: 'Job' } as const;

/** To the second, in UTC: `2026-11-30 14:05:31 UTC`. */
const timeOf = (at: string): string => `${at.slice(0, 10)} ${at.slice(11, 19)} UTC`;

/** One line per event, then its summary and Kubernetes' message if any. */
export const formatEvents = (events: readonly ResourceEvent[], project: string): string[] =>
    events.length === 0
        ? [`Nothing happened to the Services and Jobs of ${project} in the last 30 days.`]
        : events.flatMap((event, index) => [
              ...(index === 0 ? [] : ['']),
              `${timeOf(event.happenedAt)}  ${(KIND as Readonly<Record<string, string>>)[event.resource.kind] ?? event.resource.kind} ${event.resource.name ?? `${event.resource.id} (deleted)`}, instance ${event.instance}  ${event.kind}`,
              `    ${event.summary}`,
              ...(event.message === null ? [] : [`    ${event.message}`]),
          ]);
