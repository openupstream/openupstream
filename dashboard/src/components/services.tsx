'use client';

import { type NamedDatabase, type ResourceUsage, type ServiceDetails, type ServiceInput, type ServicePatch } from '@openupstream/sdk';
import { type FormEvent, type ReactNode, useState } from 'react';
import {
    CPU_BURST_CHOICES,
    ROLLOUT_CHOICES,
    NEW_SERVICE,
    type ServiceFields,
    type ServiceWanted,
    burstLabel,
    fieldsOf,
    serviceInput,
    serviceNameProblem,
    servicePatch,
    serviceWanted,
    shortDigest,
} from '../lib/services';
import { Logs } from './logs';
import { SiteName, SiteOptions } from './sites';
import { type Environment, type EnvironmentFields as EnvironmentState, NO_ENVIRONMENT, environmentFieldsOf, environmentInput, environmentPatch, environmentSummary, environmentWanted, withEnvironment } from '../lib/environment';
import { EnvironmentFields } from './environment';
import { namedInput, namedPatch, namedProblem, namedSummary, preDeployInput, preDeployPatch, preDeploySummary, withChanges } from '../lib/named-databases';
import { DatabasesFields } from './named-databases';
import { Usage } from './usage';

/** A Service: what runs, its state and usage, and the ways to change it. */
export function ServiceCard(props: {
    readonly service: ServiceDetails;
    readonly usage: ResourceUsage | undefined;
    /** The names of the Project's Secrets, for the Service to name. */
    readonly secrets: readonly string[];
    /** The names of the Project's Databases, for the Service to reach, and its Jobs, for one to run before each rollout. */
    readonly databases: readonly string[];
    readonly jobs: readonly JobChoice[];
    readonly onChange: (patch: ServicePatch) => Promise<string | undefined>;
    readonly onRedeploy: () => Promise<string | undefined>;
    readonly onDelete: () => Promise<string | undefined>;
}) {
    const { service, usage } = props;
    const [changing, setChanging] = useState(false);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const act = async (run: () => Promise<string | undefined>) => {
        setBusy(true);
        setProblem(await run());
        setBusy(false);
    };
    return (
        <li>
            <div className="resource-head">
                <span>
                    <strong>{service.name}</strong> <span className={`state ${service.state}`}>{service.state}</span>
                </span>
                <span className="actions">
                    <button type="button" className="link" onClick={() => setChanging(!changing)}>
                        {changing ? 'Cancel' : 'Change'}
                    </button>
                    <button type="button" className="link" disabled={busy} title="Runs what the image's tag points at now" onClick={() => void act(props.onRedeploy)}>
                        Redeploy
                    </button>
                    <button
                        type="button"
                        className="link danger"
                        disabled={busy}
                        onClick={() => {
                            if (window.confirm(`Delete the Service ${service.name}? Its replicas stop.`)) {
                                void act(props.onDelete);
                            }
                        }}
                    >
                        Delete
                    </button>
                </span>
            </div>
            <small>
                <code>{service.image}</code> at <code>{shortDigest(service.imageDigest)}</code>, deployed {new Date(service.deployedAt).toLocaleString()}
                <br />
                {service.replicas} {service.replicas === 1 ? 'replica' : 'replicas'}, {service.memoryMb} MB memory and {service.cpuMillicores} millicores each ({burstLabel(service.cpuBurst)}),{' '}
                {service.rollout === 'stopFirst' && 'old containers stopped first on a deploy, '}
                {service.port === null ? 'a worker without a port' : `port ${service.port}`}
                {service.homeSite !== null && (
                    <>
                        , in <SiteName id={service.homeSite} />
                    </>
                )}
                {service.registryAuth && ', pulled with registry credentials'}
                {(service.command !== null || service.args !== null) && (
                    <>
                        <br />
                        runs <code>{[...(service.command ?? ['(the image’s entrypoint)']), ...(service.args ?? [])].join(' ')}</code>
                    </>
                )}
                {service.publicHostname !== null && (
                    <>
                        <br />
                        Public at{' '}
                        <a href={`https://${service.publicHostname}`} target="_blank" rel="noreferrer">
                            {`https://${service.publicHostname}`}
                        </a>
                    </>
                )}
                {service.privateUrl !== null && (
                    <>
                        <br />
                        Inside the Project at <code>{service.privateUrl}</code>
                    </>
                )}
                {[namedSummary(service.databases), preDeploySummary(service, props.jobs), environmentSummary(service)].flatMap((line) =>
                    line === undefined
                        ? []
                        : [
                              <span key={line}>
                                  <br />
                                  {line}
                              </span>,
                          ],
                )}
            </small>
            {problem !== undefined && <p role="alert">{problem}</p>}
            {changing && (
                <FieldsForm
                    initial={fieldsOf(service)}
                    submit="Save"
                    note="A change starts new replicas and stops the old ones once the new are ready. A new image resolves its tag again. Its containers get the Secrets ticked here and no others, and reach the Databases chosen here and no others. Made private, its hostname goes; made public again, it gets a new one."
                    environment={environmentFieldsOf(service)}
                    secrets={props.secrets}
                    named={service.databases}
                    databases={props.databases}
                    preDeployJobId={service.preDeployJobId}
                    jobs={props.jobs}
                    onSubmit={async (wanted, environment, named, preDeployJobId) => {
                        const unfit = namedProblem(service.name, named);
                        if (unfit !== undefined) {
                            return unfit;
                        }
                        const patch = withChanges(withEnvironment(servicePatch(service, wanted), environmentPatch(service, environment)), {
                            ...namedPatch(service.databases, named),
                            ...preDeployPatch(service.preDeployJobId, preDeployJobId),
                        });
                        if (typeof patch === 'string') {
                            return patch;
                        }
                        const refusal = await props.onChange(patch);
                        if (refusal === undefined) {
                            setChanging(false);
                        }
                        return refusal;
                    }}
                />
            )}
            {usage !== undefined && <Usage usage={usage} />}
            <Logs waits source={(client, query, signal) => client.serviceLogs(service.projectId, service.id, query, signal)} />
        </li>
    );
}

/** A Job a Service may run before each rollout. */
export interface JobChoice {
    readonly id: string;
    readonly name: string;
}

export function ServiceForm(props: {
    readonly existing: readonly ServiceDetails[];
    readonly secrets: readonly string[];
    readonly databases: readonly string[];
    readonly jobs: readonly JobChoice[];
    readonly onCreate: (input: ServiceInput) => Promise<string | undefined>;
}) {
    const [name, setName] = useState('');
    // A new form after each Service, so its fields start over.
    const [created, setCreated] = useState(0);
    return (
        <>
            <h3>New Service</h3>
            <FieldsForm
                key={created}
                initial={NEW_SERVICE}
                submit="Deploy Service"
                resetOn={name}
                environment={NO_ENVIRONMENT}
                secrets={props.secrets}
                named={[]}
                databases={props.databases}
                preDeployJobId={null}
                jobs={props.jobs}
                note={
                    <>
                        The image must be public; one from a private registry is deployed with <a href="/cli">oup service deploy</a>, which takes the registry&apos;s password.
                    </>
                }
                onSubmit={async (wanted, environment, named, preDeployJobId) => {
                    const trimmed = name.trim();
                    const found = serviceNameProblem(trimmed, props.existing) ?? namedProblem(trimmed, named);
                    if (found !== undefined) {
                        return found;
                    }
                    const refusal = await props.onCreate({ ...serviceInput(trimmed, wanted), ...environmentInput(environment), ...namedInput(named), ...preDeployInput(preDeployJobId) });
                    if (refusal === undefined) {
                        setName('');
                        setCreated(created + 1);
                    }
                    return refusal;
                }}
            >
                <label>
                    Name
                    <input value={name} placeholder="api" maxLength={63} onChange={(event) => setName(event.target.value)} />
                </label>
            </FieldsForm>
        </>
    );
}

/** A Service's fields with a button; `children` are further fields in front. Shows what `onSubmit` returns. */
function FieldsForm(props: {
    readonly initial: ServiceFields;
    /** The Secrets it names and its Variables to start from, and the Project's Secrets to choose from. */
    readonly environment: EnvironmentState;
    readonly secrets: readonly string[];
    /** The Databases it names to start from, and the Project's to choose from. */
    readonly named: readonly NamedDatabase[];
    readonly databases: readonly string[];
    /** Its pre-deploy Job to start from, and the Project's Jobs to choose from. */
    readonly preDeployJobId: string | null;
    readonly jobs: readonly JobChoice[];
    readonly submit: string;
    readonly note: ReactNode;
    /** The further fields' values: a change of them takes the message away, as a change of these fields does. */
    readonly resetOn?: string;
    readonly children?: ReactNode;
    readonly onSubmit: (wanted: ServiceWanted, environment: Environment, named: readonly NamedDatabase[], preDeployJobId: string | null) => Promise<string | undefined>;
}) {
    const [fields, setFields] = useState(props.initial);
    const [environment, setEnvironment] = useState(props.environment);
    const [named, setNamed] = useState<readonly NamedDatabase[]>(props.named);
    const [preDeployJobId, setPreDeployJobId] = useState(props.preDeployJobId);
    const [busy, setBusy] = useState(false);
    // What was wrong is about what was typed then: kept with it, and gone once anything differs.
    const [problem, setProblem] = useState<{ readonly text: string; readonly about: string } | undefined>(undefined);
    const typed = JSON.stringify([fields, environment, named, preDeployJobId, props.resetOn]);
    const set = (field: keyof ServiceFields) => (event: { readonly target: { readonly value: string } }) => setFields({ ...fields, [field]: event.target.value });
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const wanted = serviceWanted(fields);
        if (typeof wanted === 'string') {
            setProblem({ text: wanted, about: typed });
            return;
        }
        const meant = environmentWanted(environment);
        if (typeof meant === 'string') {
            setProblem({ text: meant, about: typed });
            return;
        }
        setBusy(true);
        const refusal = await props.onSubmit(wanted, meant, named, preDeployJobId);
        setProblem(refusal === undefined ? undefined : { text: refusal, about: typed });
        setBusy(false);
    };
    return (
        <form onSubmit={(event) => void submit(event)}>
            {props.children}
            <label>
                Image
                <input value={fields.image} placeholder="ghcr.io/acme/api:v3" onChange={set('image')} />
            </label>
            <label>
                Port (empty: a worker)
                <input value={fields.port} inputMode="numeric" onChange={set('port')} />
            </label>
            <label>
                <span>
                    <input type="checkbox" checked={fields.public} onChange={(event) => setFields({ ...fields, public: event.target.checked })} /> Public: a
                    hostname of its own, every path to this Service
                </span>
            </label>
            <label>
                Replicas
                <input value={fields.replicas} inputMode="numeric" onChange={set('replicas')} />
            </label>
            <label>
                Memory (MB)
                <input value={fields.memoryMb} inputMode="numeric" onChange={set('memoryMb')} />
            </label>
            <label>
                CPU (millicores)
                <input value={fields.cpuMillicores} inputMode="numeric" onChange={set('cpuMillicores')} />
            </label>
            <label>
                CPU burst (into idle cores)
                <select value={fields.cpuBurst} onChange={set('cpuBurst')}>
                    {CPU_BURST_CHOICES.map((choice) => (
                        <option key={choice.value} value={String(choice.value)}>
                            {choice.label}
                        </option>
                    ))}
                </select>
            </label>
            <label>
                Rollout
                <select value={fields.rollout} onChange={set('rollout')}>
                    {ROLLOUT_CHOICES.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                            {choice.label}
                        </option>
                    ))}
                </select>
            </label>
            <label>
                Site of a single replica
                <select value={fields.homeSite} onChange={set('homeSite')}>
                    <option value="">Where the Project&apos;s data is</option>
                    <SiteOptions current={fields.homeSite} />
                </select>
            </label>
            <label>
                Pre-deploy Job (run before each rollout)
                <select value={preDeployJobId ?? ''} onChange={(event) => setPreDeployJobId(event.target.value === '' ? null : event.target.value)}>
                    <option value="">None</option>
                    {props.jobs.map((job) => (
                        <option key={job.id} value={job.id}>
                            {job.name}
                        </option>
                    ))}
                </select>
            </label>
            <DatabasesFields value={named} available={props.databases} onChange={setNamed} />
            <EnvironmentFields value={environment} available={props.secrets} onChange={setEnvironment} />
            <button type="submit" disabled={busy}>
                {busy ? 'Working…' : props.submit}
            </button>
            <small>{props.note}</small>
            {problem !== undefined && problem.about === typed && <small role="alert">{problem.text}</small>}
        </form>
    );
}
