'use client';

import type { Instance, Measured, ResourceUsage } from '@openupstream/sdk';
import { instancesSummary } from '../lib/sections';
import { formatBytes, formatCpu, formatGuaranteed, formatMeasured, storageSplitOf, storageSplitParts, usedShare } from '../lib/usage';
import { SiteName } from './sites';

/**
 * A Resource's CPU, memory and storage against what it was given (a Postgres
 * server's storage split into its Databases, WAL and the rest), then its
 * instances, closed until asked for.
 */
export function Usage({ usage }: { readonly usage: ResourceUsage }) {
    const split = storageSplitOf(usage);
    return (
        <>
            <div className="meters">
                <Meter label="CPU" measured={usage.cpuMillicores} format={formatCpu} guaranteed />
                <Meter label="Memory" measured={usage.memoryBytes} format={formatBytes} />
                <Meter
                    label="Storage"
                    measured={usage.storageBytes}
                    format={formatBytes}
                    detail={split === undefined ? undefined : storageSplitParts(split)}
                    detailTitle="WAL: Postgres's write-ahead log, kept for the standby, backups and recovery. Other: Postgres's own databases, temporary files and the filesystem."
                />
            </div>
            {usage.instances.length > 0 && <Instances instances={usage.instances} />}
        </>
    );
}

/** The instances behind one line that counts them per state, marked when one needs a look. */
function Instances({ instances }: { readonly instances: readonly Instance[] }) {
    const summary = instancesSummary(instances);
    return (
        <details>
            <summary>
                Instances <span className={summary.attention ? 'instances attention' : 'instances'}>{summary.text}</span>
            </summary>
            <table>
                <thead>
                    <tr>
                        <th>Instance</th>
                        <th>Site</th>
                        <th>State</th>
                        <th>CPU</th>
                        <th>Memory</th>
                        <th>Disk</th>
                    </tr>
                </thead>
                <tbody>
                    {instances.map((instance) => (
                        <InstanceRow key={instance.name} instance={instance} />
                    ))}
                </tbody>
            </table>
        </details>
    );
}

const ROLE: Readonly<Record<Instance['role'], string>> = { database: 'Postgres', pooler: 'PgBouncer', replica: 'replica', run: 'run' };

function InstanceRow({ instance }: { readonly instance: Instance }) {
    const value = (measured: number | null, format: (value: number) => string) => (measured === null ? '–' : format(measured));
    return (
        <tr>
            <td>
                {ROLE[instance.role]} <code>{instance.name}</code>
            </td>
            <td>{instance.site === null ? '–' : <SiteName id={instance.site} />}</td>
            <td>
                <span className={`state ${instance.state}`}>{instance.state}</span>
                {instance.restarts > 0 && <small> {instance.restarts} restarts</small>}
            </td>
            <td>{value(instance.cpuMillicores, formatCpu)}</td>
            <td>{value(instance.memoryBytes, formatBytes)}</td>
            <td>{value(instance.storageBytes, formatBytes)}</td>
        </tr>
    );
}

/** One figure with a bar when both what is used and what was given are known; nothing when neither is. */
function Meter(props: {
    readonly label: string;
    readonly measured: Measured;
    readonly format: (value: number) => string;
    readonly guaranteed?: boolean;
    /** Below the bar, what the figure is made of: parts that wrap between, never inside. */
    readonly detail?: readonly string[] | undefined;
    readonly detailTitle?: string;
}) {
    const text = (props.guaranteed === true ? formatGuaranteed : formatMeasured)(props.measured, props.format);
    const share = usedShare(props.measured);
    return text === undefined ? null : (
        <div className="meter">
            <small>{props.label}</small>
            <span>{text}</span>
            {share !== undefined && (
                <div className="bar" role="meter" aria-label={props.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
                    <div className={share >= 0.9 && props.guaranteed !== true ? 'full' : undefined} style={{ width: `${Math.max(1, share * 100)}%` }} />
                </div>
            )}
            {props.detail !== undefined && (
                <small className="meter-detail" title={props.detailTitle}>
                    {props.detail.map((part, index) => (
                        <span key={part}>
                            {index > 0 && ' · '}
                            <span className="nowrap">{part}</span>
                        </span>
                    ))}
                </small>
            )}
        </div>
    );
}
