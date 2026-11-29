'use client';

import type { CapacityReport, NamespaceCapacity, NodeAmount, PodsAmount } from '@openupstream/sdk';
import { byOwner, freeOf, nodesTotal, overRequest, podsTotal, requestedShare, rowName } from '../lib/capacity';
import { siteName } from '../lib/sites';
import { formatBytes, formatCpu } from '../lib/usage';

const used = (value: number | null, format: (value: number) => string): string => (value === null ? '–' : format(value));

/** What is requested of what the node has, with a bar. */
function Requested({ amount, format, label }: { readonly amount: NodeAmount; readonly format: (value: number) => string; readonly label: string }) {
    const share = requestedShare(amount);
    return (
        <div className="meter">
            <span>
                {format(amount.requested)} of {format(amount.allocatable)}
            </span>
            <div className="bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
                <div className={share >= 0.9 ? 'full' : undefined} style={{ width: `${Math.max(1, share * 100)}%` }} />
            </div>
        </div>
    );
}

function NodeCells({ cpu, memory, label }: { readonly cpu: NodeAmount; readonly memory: NodeAmount; readonly label: string }) {
    return (
        <>
            <td>
                <Requested amount={cpu} format={formatCpu} label={`CPU requested on ${label}`} />
            </td>
            <td>{used(cpu.used, formatCpu)}</td>
            <td>
                <Requested amount={memory} format={formatBytes} label={`Memory requested on ${label}`} />
            </td>
            <td>{used(memory.used, formatBytes)}</td>
            <td>
                {formatCpu(freeOf(cpu))} · {formatBytes(freeOf(memory))}
            </td>
        </>
    );
}

/** Memory used beyond the request is marked: the scheduler does not count it. */
function PodsCells({ cpu, memory }: { readonly cpu: PodsAmount; readonly memory: PodsAmount }) {
    return (
        <>
            <td>{formatCpu(cpu.requested)}</td>
            <td>{used(cpu.used, formatCpu)}</td>
            <td>{formatBytes(memory.requested)}</td>
            <td>
                {overRequest(memory) ? (
                    <span className="state failed" title="Uses more memory than its pods request; the scheduler does not count the difference.">
                        {used(memory.used, formatBytes)}
                    </span>
                ) : (
                    used(memory.used, formatBytes)
                )}
            </td>
        </>
    );
}

function NamespaceRow({ row }: { readonly row: NamespaceCapacity }) {
    const deletedAt = row.project?.deletedAt ?? null;
    return (
        <tr>
            <td>
                {row.project === null ? <code>{row.namespace}</code> : row.project.name}
                {deletedAt !== null && (
                    <>
                        <br />
                        <small className="state failed">deleted {new Date(deletedAt).toLocaleString()}</small>
                    </>
                )}
            </td>
            <td>{row.project?.accountName ?? (row.platform ? '' : 'no Project')}</td>
            <td>{row.pods}</td>
            <PodsCells cpu={row.cpuMillicores} memory={row.memoryBytes} />
        </tr>
    );
}

function NamespaceGroup({ title, rows }: { readonly title: string; readonly rows: readonly NamespaceCapacity[] }) {
    return (
        <tbody>
            <tr>
                <th colSpan={7}>{title}</th>
            </tr>
            {rows.map((row) => (
                <NamespaceRow key={row.namespace} row={row} />
            ))}
            <tr>
                <td>
                    <strong>Total</strong>
                </td>
                <td />
                <td>{rows.reduce((total, row) => total + row.pods, 0)}</td>
                <PodsCells cpu={podsTotal(rows, 'cpuMillicores')} memory={podsTotal(rows, 'memoryBytes')} />
            </tr>
        </tbody>
    );
}

/**
 * How full the nodes are and which Project fills them how much, for
 * madAuth's admins (decision 183): what the pods request, which the
 * scheduler counts, and what the machines and pods use.
 */
export function Capacity({ report }: { readonly report: CapacityReport }) {
    const { customers, platform } = byOwner(report.namespaces);
    const compute = report.nodes.filter((node) => node.compute);
    return (
        <>
            <h2>Capacity</h2>
            <p>
                <small>
                    <em>Requested</em> is what the pods ask for and what the scheduler counts as taken; <em>free</em> is what new pods can still request.{' '}
                    <em>Used</em> on a node is the whole machine&apos;s, its system and k3s included; on a Project, its pods&apos;.{' '}
                    {report.measured
                        ? `Measured ${new Date(report.measuredAt).toLocaleTimeString()}; not what is billed.`
                        : 'Prometheus did not answer: nothing is measured, the requests are current.'}
                </small>
            </p>
            <table>
                <thead>
                    <tr>
                        <th>Node</th>
                        <th>CPU requested</th>
                        <th>CPU used</th>
                        <th>Memory requested</th>
                        <th>Memory used</th>
                        <th>Free</th>
                    </tr>
                </thead>
                <tbody>
                    {report.nodes.map((node) => (
                        <tr key={node.name}>
                            <td>
                                <code>{node.name}</code>
                                <br />
                                <small>
                                    {node.site === null ? 'no Site' : siteName(node.site, report.sites)} · {node.compute ? 'compute' : 'not compute'}
                                    {node.ready ? '' : ' · NotReady'}
                                </small>
                            </td>
                            <NodeCells cpu={node.cpuMillicores} memory={node.memoryBytes} label={node.name} />
                        </tr>
                    ))}
                    {compute.length > 0 && compute.length < report.nodes.length && (
                        <tr>
                            <td>
                                <strong>Compute nodes</strong>
                            </td>
                            <NodeCells cpu={nodesTotal(compute, 'cpuMillicores')} memory={nodesTotal(compute, 'memoryBytes')} label="the compute nodes" />
                        </tr>
                    )}
                    <tr>
                        <td>
                            <strong>All nodes</strong>
                        </td>
                        <NodeCells cpu={nodesTotal(report.nodes, 'cpuMillicores')} memory={nodesTotal(report.nodes, 'memoryBytes')} label="all nodes" />
                    </tr>
                </tbody>
            </table>
            {report.largestDatabase.length > 0 && (
                <>
                    <h3>Largest new Database now</h3>
                    <ul>
                        {report.largestDatabase.map((largest) => (
                            <li key={largest.site}>
                                Home site {siteName(largest.site, report.sites)}: {formatBytes(largest.memoryBytes)} of memory
                            </li>
                        ))}
                    </ul>
                    <p>
                        <small>
                            Its primary needs the memory on a node of its Home site and its standby on a node of another compute Site, each with the CPU share
                            that comes with it (250m per GB). Disk is not counted here.
                        </small>
                    </p>
                </>
            )}
            <h2>Projects</h2>
            <table>
                <thead>
                    <tr>
                        <th>Project</th>
                        <th>Account</th>
                        <th>Pods</th>
                        <th>CPU requested</th>
                        <th>CPU used</th>
                        <th>Memory requested</th>
                        <th>Memory used</th>
                    </tr>
                </thead>
                <NamespaceGroup title="Customers" rows={customers} />
                <NamespaceGroup title="Platform" rows={platform} />
            </table>
            <p>
                <small>
                    A deleted Project shows here while something of it still runs: the cleanup removes its namespace, with its Services, Jobs and
                    database tunnel, a few minutes after the delete. Its Databases&apos; backups stay until their retention is over.
                </small>
            </p>
        </>
    );
}
