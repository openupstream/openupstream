'use client';

import type { ProjectAlerts, ResourceEvent } from '@openupstream/sdk';
import { alertTitle, resourceLabel, resourceSection } from '../lib/alerts';

/**
 * The Project's customer alerts (decision 199): what only its Members can fix
 * on its Resources, firing now, each with its Resource, since when, what
 * happened and what to change; below them what happened to its Services and
 * Jobs in the last 30 days (decision 203), which stays after an alert clears.
 */
export function AlertsSection({
    hidden,
    alerts,
    events,
}: {
    readonly hidden: boolean;
    readonly alerts: ProjectAlerts | undefined;
    readonly events: readonly ResourceEvent[] | undefined;
}) {
    return (
        <section hidden={hidden}>
            <div className="section-head">
                <h2>Alerts</h2>
            </div>
            <p>
                <small>
                    What only you can fix on this Project&apos;s Resources, shown while it lasts. Problems on the platform&apos;s side are ours: we are alerted and fix them.
                    Nothing is sent by mail.
                </small>
            </p>
            {alerts === undefined || !alerts.available ? (
                <p className="notice">Alerts cannot be read right now: this installation&apos;s monitoring did not answer, or it has none. That does not mean there are none.</p>
            ) : alerts.alerts.length === 0 ? (
                <p className="notice success">No alerts. Every Resource is within what it was given.</p>
            ) : (
                <ul className="alerts">
                    {alerts.alerts.map((alert) => {
                        const section = resourceSection(alert);
                        const resource = resourceLabel(alert);
                        return (
                            <li key={`${alert.name}/${alert.resource.kind}/${alert.resource.id}/${alert.instance ?? ''}`} className={`alert ${alert.severity}`}>
                                <div className="alert-head">
                                    <strong>{alertTitle(alert.name)}</strong>
                                    <span>
                                        {section === undefined || alert.resource.name === null ? resource : <a href={`#${section}`}>{resource}</a>}
                                        {alert.instance !== null && <small> instance {alert.instance}</small>}
                                    </span>
                                    <small>since {new Date(alert.since).toLocaleString()}</small>
                                </div>
                                <p>{alert.summary}</p>
                                <p>
                                    <small>What to do:</small> {alert.fix}
                                </p>
                            </li>
                        );
                    })}
                </ul>
            )}
            <h3>What happened in the last 30 days</h3>
            {events === undefined ? (
                <p className="notice">What happened cannot be read right now.</p>
            ) : events.length === 0 ? (
                <p>
                    <small>Nothing: no replica or run of this Project stopped unexpectedly.</small>
                </p>
            ) : (
                <table className="events">
                    <tbody>
                        {events.map((event) => (
                            <tr key={event.id}>
                                <td>
                                    <small>{new Date(event.happenedAt).toLocaleString()}</small>
                                </td>
                                <td>
                                    {event.resource.name === null ? (
                                        resourceLabel(event)
                                    ) : (
                                        <a href={`#${event.resource.kind === 'service' ? 'services' : 'jobs'}`}>{resourceLabel(event)}</a>
                                    )}
                                    <small> {event.instance}</small>
                                </td>
                                <td>
                                    {event.summary}
                                    {event.message !== null && (
                                        <>
                                            <br />
                                            <small>{event.message}</small>
                                        </>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </section>
    );
}
