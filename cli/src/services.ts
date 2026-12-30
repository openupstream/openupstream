/**
 * `oup service deploy`: one command that brings a Service to what its flags
 * say, whether or not it exists yet (ARCHITECTURE.md, decision 94).
 *
 * `planServiceDeploy` is pure: no Service of that name → create it; one
 * whose settings differ from the flags → change it, with the image always
 * in the change, so its tag is resolved again; the same settings → deploy
 * the tag again (POST …/deploy). Every deploy thus runs what the tag points
 * at now. Flags left out keep what the Service has; on creation they take
 * the defaults below, and it names no Secret and has no Variable.
 */
import type { CpuBurst, RegistryAuth, ServiceRollout, ServiceDetails, ServiceInput, ServicePatch, ServiceState, Site } from '@openupstream/sdk';
import { type DesiredEnvironment, environmentChange } from './environment.js';
import { waitUntil } from './wait.js';

/** What a new Service gets for the flags left out. */
export const DEFAULTS = { replicas: 1, memoryMb: 256, cpuMillicores: 250 } as const;

/** What the flags ask for; `undefined`: keep what the Service has (or the default); `port: null`: a worker. */
export interface DesiredService {
    readonly name: string;
    readonly image: string;
    readonly port?: number | null;
    readonly replicas?: number;
    readonly memoryMb?: number;
    readonly cpuMillicores?: number;
    /** How far it may use idle CPU beyond cpuMillicores (decision 198); left out: as it is, or the API's default on creation. */
    readonly cpuBurst?: CpuBurst;
    /** How its pods are replaced on a rollout (decision 161); left out: as it is, or the API's default on creation. */
    readonly rollout?: ServiceRollout;
    /** What it runs instead of the image's entrypoint (decision 239); null: the image's again; left out: as it is. */
    readonly command?: readonly string[] | null;
    readonly homeSite?: Site;
    readonly registryAuth?: RegistryAuth;
    /** The Secrets it names and its Variables (environment.ts); a list left out stays. */
    readonly environment?: DesiredEnvironment;
    /** Its pre-deploy Job's id (decision 173); null: none any more; left out: as it is. */
    readonly preDeployJobId?: string | null;
    /** Whether it has a hostname of its own (decision 182); left out: as it is, or not on creation. */
    readonly public?: boolean;
}

export type DeployPlan =
    | { readonly kind: 'create'; readonly input: ServiceInput }
    | { readonly kind: 'update'; readonly serviceId: string; readonly patch: ServicePatch }
    | { readonly kind: 'redeploy'; readonly serviceId: string }
    | { readonly kind: 'invalid'; readonly reason: string };

export function planServiceDeploy(existing: ServiceDetails | undefined, desired: DesiredService): DeployPlan {
    if (existing === undefined) {
        if (desired.port === undefined) {
            return { kind: 'invalid', reason: `a new Service needs --port, the port its container listens on, or --no-port for a worker` };
        }
        if (desired.port === null && desired.public === true) {
            return { kind: 'invalid', reason: 'a worker serves no HTTP, so it cannot be --public' };
        }
        return {
            kind: 'create',
            input: {
                name: desired.name,
                image: desired.image,
                ...(desired.port === null ? {} : { port: desired.port }),
                replicas: desired.replicas ?? DEFAULTS.replicas,
                memoryMb: desired.memoryMb ?? DEFAULTS.memoryMb,
                cpuMillicores: desired.cpuMillicores ?? DEFAULTS.cpuMillicores,
                ...(desired.cpuBurst === undefined ? {} : { cpuBurst: desired.cpuBurst }),
                ...(desired.rollout === undefined ? {} : { rollout: desired.rollout }),
                ...(desired.command === undefined || desired.command === null ? {} : { command: [...desired.command] }),
                ...(desired.homeSite === undefined ? {} : { homeSite: desired.homeSite }),
                ...(desired.registryAuth === undefined ? {} : { registryAuth: desired.registryAuth }),
                ...desired.environment,
                ...(typeof desired.preDeployJobId === 'string' ? { preDeployJobId: desired.preDeployJobId } : {}),
                ...(desired.public === true ? { public: true } : {}),
            },
        };
    }
    const changed = (Object.entries({
        port: desired.port,
        replicas: desired.replicas,
        memoryMb: desired.memoryMb,
        cpuMillicores: desired.cpuMillicores,
        cpuBurst: desired.cpuBurst,
        rollout: desired.rollout,
        command: desired.command,
        homeSite: desired.homeSite,
    }) as [keyof ServicePatch, number | string | readonly string[] | null | undefined][]).filter(
        ([key, value]) => value !== undefined && JSON.stringify(existing[key as keyof ServiceDetails]) !== JSON.stringify(value),
    );
    const environment = environmentChange(existing, desired.environment ?? {});
    const preDeploy = desired.preDeployJobId === undefined || desired.preDeployJobId === existing.preDeployJobId ? {} : { preDeployJobId: desired.preDeployJobId };
    const publicity = desired.public === undefined || desired.public === (existing.publicHostname !== null) ? {} : { public: desired.public };
    const unchanged = changed.length === 0 && Object.keys(environment).length === 0 && Object.keys(preDeploy).length === 0 && desired.image === existing.image && desired.registryAuth === undefined;
    if (unchanged && Object.keys(publicity).length === 0) {
        return { kind: 'redeploy', serviceId: existing.id };
    }
    if (unchanged) {
        // Only public changes: no deploy, so the image stays out (decision 182).
        return { kind: 'update', serviceId: existing.id, patch: publicity };
    }
    return {
        kind: 'update',
        serviceId: existing.id,
        patch: {
            ...Object.fromEntries(changed),
            image: desired.image,
            ...(desired.registryAuth === undefined ? {} : { registryAuth: desired.registryAuth }),
            ...environment,
            ...preDeploy,
            ...publicity,
        },
    };
}

/** One line per Service: name, state, replicas, image and the start of its digest, and its URL when it is public. */
export const formatServices = (services: readonly ServiceDetails[]): string[] =>
    services.map(
        (service) =>
            `${service.name.padEnd(24)} ${service.state.padEnd(10)} ${String(service.replicas).padStart(2)}×  ${service.image} (${service.imageDigest.slice(0, 19)})${
                service.publicHostname === null ? '' : `  https://${service.publicHostname}`
            }`,
    );

/**
 * Until the Service is `running`, or the time is up; every state it passes
 * through is reported once. A pre-deploy run that failed ends the wait at
 * once: nothing rolls out after it (decision 173).
 */
export async function waitUntilRunning(
    read: () => Promise<{ readonly ok: true; readonly value: ServiceDetails } | { readonly ok: false; readonly error: { readonly message: string } }>,
    options: { readonly timeoutMs: number; readonly intervalMs: number; readonly report: (state: ServiceState) => void },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string; readonly preDeployRun?: string | null }> {
    const ended = await waitUntil(read, (service) => service.state === 'running' || service.state === 'pre-deploy-failed', options);
    if (!ended.ok) {
        return ended;
    }
    return ended.value.state === 'running'
        ? { ok: true }
        : { ok: false, error: 'its pre-deploy Job failed, so nothing was rolled out and it runs what it ran before', preDeployRun: ended.value.preDeploy?.runId ?? null };
}
