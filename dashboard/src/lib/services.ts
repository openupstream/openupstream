import {
    CPU_BURSTS,
    DEFAULT_CPU_BURST,
    DEFAULT_SERVICE_ROLLOUT,
    DNS_LABEL,
    SERVICE_ROLLOUTS,
    SITE_ID,
    SERVICE_LIMITS,
    type CpuBurst,
    type Service,
    type ServiceInput,
    type ServicePatch,
    type ServiceRollout,
    type Site,
} from '@openupstream/sdk';
import { whole, within } from './usage';

/** How far a Service or Job may use idle CPU beyond its own (decision 198), as the forms offer it. */
export const CPU_BURST_CHOICES: readonly { readonly value: CpuBurst; readonly label: string }[] = [
    { value: 1, label: 'None: its CPU, never more' },
    { value: 2, label: 'Up to 2× its CPU while cores are idle' },
    { value: 4, label: 'Up to 4× its CPU while cores are idle' },
];

/** A form's CPU burst as a value; undefined when it is none of the choices. */
export const cpuBurstOf = (text: string): CpuBurst | undefined => CPU_BURSTS.find((burst) => `${burst}` === text);

/** How a deploy replaces a Service's containers (decision 161), as the form offers it. */
export const ROLLOUT_CHOICES: readonly { readonly value: ServiceRollout; readonly label: string }[] = [
    { value: 'overlap', label: 'Start the new one first: no downtime' },
    { value: 'stopFirst', label: 'Stop the old one first: never two at once' },
];

/** A form's rollout as a value; undefined when it is none of the choices. */
export const rolloutOf = (text: string): ServiceRollout | undefined => SERVICE_ROLLOUTS.find((rollout) => rollout === text);

/** A CPU burst in words, after the CPU. */
export const burstLabel = (burst: CpuBurst): string => (burst === 1 ? 'no burst' : `bursts to ${burst}×`);

/**
 * What a Service form holds, as typed. `port` empty: a worker; `homeSite`
 * empty: wherever the Project's data is; `public`: a hostname of its own
 * (decision 182).
 */
export interface ServiceFields {
    readonly image: string;
    readonly port: string;
    readonly replicas: string;
    readonly memoryMb: string;
    readonly cpuMillicores: string;
    readonly cpuBurst: string;
    readonly rollout: string;
    readonly homeSite: string;
    readonly public: boolean;
}

/** What the form means, with every field said: null where the Service has none. */
export interface ServiceWanted {
    readonly image: string;
    readonly port: number | null;
    readonly replicas: number;
    readonly memoryMb: number;
    readonly cpuMillicores: number;
    readonly cpuBurst: CpuBurst;
    readonly rollout: ServiceRollout;
    readonly homeSite: Site | null;
    readonly public: boolean;
}

export const NEW_SERVICE: ServiceFields = { image: '', port: '8080', replicas: '1', memoryMb: '256', cpuMillicores: '250', cpuBurst: String(DEFAULT_CPU_BURST), rollout: DEFAULT_SERVICE_ROLLOUT, homeSite: '', public: false };

/** What a form compares with: the Service as it is. */
export type ServiceAsIs = Pick<Service, 'image' | 'port' | 'replicas' | 'memoryMb' | 'cpuMillicores' | 'cpuBurst' | 'rollout' | 'homeSite' | 'publicHostname'>;

export const fieldsOf = (service: ServiceAsIs): ServiceFields => ({
    image: service.image,
    port: service.port === null ? '' : String(service.port),
    replicas: String(service.replicas),
    memoryMb: String(service.memoryMb),
    cpuMillicores: String(service.cpuMillicores),
    cpuBurst: String(service.cpuBurst),
    rollout: service.rollout,
    homeSite: service.homeSite ?? '',
    public: service.publicHostname !== null,
});

/** The fields as values; what is wrong with them otherwise. The API checks the same and more (that the image exists). */
export const serviceWanted = (fields: ServiceFields): ServiceWanted | string => {
    const image = fields.image.trim();
    const port = fields.port.trim() === '' ? null : whole(fields.port);
    const replicas = whole(fields.replicas);
    const memoryMb = whole(fields.memoryMb);
    const cpuMillicores = whole(fields.cpuMillicores);
    const cpuBurst = cpuBurstOf(fields.cpuBurst);
    const rollout = rolloutOf(fields.rollout);
    const homeSite = fields.homeSite === '' ? null : SITE_ID.test(fields.homeSite) ? fields.homeSite : undefined;
    return image === '' || /\s/.test(image)
        ? 'Enter the image, e.g. ghcr.io/acme/api:v3.'
        : port !== null && !within(port, 1, 65535)
          ? 'The port is a number from 1 to 65535, or empty for a worker that serves no HTTP.'
          : !within(replicas, 1, SERVICE_LIMITS.maxReplicas)
            ? `Replicas are a whole number from 1 to ${SERVICE_LIMITS.maxReplicas}.`
            : !within(memoryMb, SERVICE_LIMITS.minMemoryMb, SERVICE_LIMITS.maxMemoryMb)
              ? `Memory is a whole number of MB from ${SERVICE_LIMITS.minMemoryMb} to ${SERVICE_LIMITS.maxMemoryMb}.`
              : !within(cpuMillicores, SERVICE_LIMITS.minCpuMillicores, SERVICE_LIMITS.maxCpuMillicores)
                ? `CPU is a whole number of millicores from ${SERVICE_LIMITS.minCpuMillicores} to ${SERVICE_LIMITS.maxCpuMillicores} (1000 is one CPU).`
                : cpuBurst === undefined
                  ? 'Choose a CPU burst from the list.'
                  : rollout === undefined
                    ? 'Choose a rollout from the list.'
                    : homeSite === undefined
                      ? 'Choose a Site from the list.'
                      : fields.public && port === null
                        ? 'A worker serves no HTTP, so it cannot be public: give it a port, or untick Public.'
                        : { image, port, replicas, memoryMb, cpuMillicores, cpuBurst, rollout, homeSite, public: fields.public };
};

/** What is wrong with a new Service's name; undefined when nothing is. */
export const serviceNameProblem = (name: string, existing: readonly Pick<Service, 'name'>[]): string | undefined =>
    name === ''
        ? 'Enter a name.'
        : !DNS_LABEL.test(name)
          ? 'Lowercase letters, digits and hyphens, starting with a letter, at most 63 characters, e.g. api.'
          : existing.some((service) => service.name === name)
            ? `A Service named ${name} exists.`
            : undefined;

/** A new Service for the API: a worker has no port, no Site means no choice, and it is private unless ticked. */
export const serviceInput = (name: string, wanted: ServiceWanted): ServiceInput => ({
    name,
    image: wanted.image,
    replicas: wanted.replicas,
    memoryMb: wanted.memoryMb,
    cpuMillicores: wanted.cpuMillicores,
    cpuBurst: wanted.cpuBurst,
    ...(wanted.rollout === DEFAULT_SERVICE_ROLLOUT ? {} : { rollout: wanted.rollout }),
    ...(wanted.port === null ? {} : { port: wanted.port }),
    ...(wanted.homeSite === null ? {} : { homeSite: wanted.homeSite }),
    ...(wanted.public ? { public: true } : {}),
});

/** Only what differs from the Service, for the API; a problem when nothing does. */
export const servicePatch = (service: ServiceAsIs, wanted: ServiceWanted): ServicePatch | string => {
    const patch: ServicePatch = {
        ...(wanted.image === service.image ? {} : { image: wanted.image }),
        ...(wanted.port === service.port ? {} : { port: wanted.port }),
        ...(wanted.replicas === service.replicas ? {} : { replicas: wanted.replicas }),
        ...(wanted.memoryMb === service.memoryMb ? {} : { memoryMb: wanted.memoryMb }),
        ...(wanted.cpuMillicores === service.cpuMillicores ? {} : { cpuMillicores: wanted.cpuMillicores }),
        ...(wanted.cpuBurst === service.cpuBurst ? {} : { cpuBurst: wanted.cpuBurst }),
        ...(wanted.rollout === service.rollout ? {} : { rollout: wanted.rollout }),
        ...(wanted.homeSite === service.homeSite ? {} : { homeSite: wanted.homeSite }),
        ...(wanted.public === (service.publicHostname !== null) ? {} : { public: wanted.public }),
    };
    return Object.keys(patch).length === 0 ? 'Nothing is changed. To run what the tag points at now, use Redeploy.' : patch;
};

/** `sha256:3fb9aafb2dd9…` as `3fb9aafb2dd9`: enough to tell two deploys apart. */
export const shortDigest = (digest: string): string => digest.replace(/^sha256:/, '').slice(0, 12);
