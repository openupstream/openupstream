/**
 * `oup domain` and `oup route`: which Route an address names, what a Route
 * goes to, and how Domains and Routes are printed. Pure, so it is tested
 * without an API.
 */
import { type Bucket, type Domain, type DomainDns, type FunctionResource, HOSTNAME, PATH_PREFIX, type Route, type RouteInput, type Service, hostedDomainState } from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

/** A hostname as typed, the way the API keeps it: lowercase, without a scheme, a path or a final dot. */
export const hostnameOf = (typed: string): string =>
    typed
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/\.$/, '');

/** What is wrong with a custom domain's hostname; undefined when nothing is. */
export const hostnameProblem = (hostname: string): string | undefined =>
    HOSTNAME.test(hostname) ? undefined : `${hostname === '' ? 'that' : hostname} is not a hostname; give one like www.example.com`;

/** The Domain `hostname` of the Project. */
export const domainNamed = (domains: readonly Domain[], hostname: string, project: string): Result<Domain, string> => {
    const found = domains.find((domain) => domain.hostname === hostname);
    return found === undefined ? err(`no Domain ${hostname} in ${project}; oup domain list shows them`) : ok(found);
};

/**
 * The Domain and the path prefix an address names: `www.example.com/docs`,
 * `www.example.com` (its `/`), or `/docs` alone for the Project's default
 * Domain. A scheme in front is ignored.
 */
export const parseAddress = (address: string, domains: readonly Domain[], project: string): Result<{ readonly domain: Domain; readonly pathPrefix: string }, string> => {
    const typed = address.trim().replace(/^https?:\/\//, '');
    const slash = typed.indexOf('/');
    const hostname = (slash === -1 ? typed : typed.slice(0, slash)).toLowerCase().replace(/\.$/, '');
    const pathPrefix = slash === -1 ? '/' : typed.slice(slash);
    if (!PATH_PREFIX.test(pathPrefix)) {
        return err(`${pathPrefix} is not a path of a Route: / or /segment[/segment…], without a slash at its end`);
    }
    // A word without a dot is no hostname: most likely a path that lacks its slash.
    if (hostname !== '' && !hostname.includes('.')) {
        return err(`${typed} is not an address: give <hostname>/<path>, or a path that starts with a slash, as in /${typed}`);
    }
    if (hostname !== '') {
        const domain = domainNamed(domains, hostname, project);
        return domain.ok ? ok({ domain: domain.value, pathPrefix }) : domain;
    }
    const byDefault = domains.find((domain) => domain.kind === 'default');
    return byDefault === undefined ? err(`${project} has no default Domain; name the hostname, as in www.example.com${pathPrefix}`) : ok({ domain: byDefault, pathPrefix });
};

/** What `oup route add` was told the Route goes to. */
export interface TargetFlags {
    readonly bucket?: string | undefined;
    readonly service?: string | undefined;
    readonly function?: string | undefined;
    readonly spa?: boolean | undefined;
}

/** The Route for the API: to the Bucket, the Service or the Function of that name, one of the three. */
export const routeInput = (
    pathPrefix: string,
    flags: TargetFlags,
    buckets: readonly Pick<Bucket, 'id' | 'name'>[],
    services: readonly Pick<Service, 'id' | 'name' | 'port'>[],
    project: string,
    functions: readonly Pick<FunctionResource, 'id' | 'name'>[] = [],
): Result<RouteInput, string> => {
    if ([flags.bucket, flags.service, flags.function].filter((name) => name !== undefined).length !== 1) {
        return err('a Route goes to one thing: give --bucket <name>, --service <name> or --function <name>');
    }
    if (flags.bucket !== undefined) {
        const bucket = buckets.find((candidate) => candidate.name === flags.bucket);
        return bucket === undefined ? err(`no Bucket ${flags.bucket} in ${project}`) : ok({ pathPrefix, bucketId: bucket.id, spaFallback: flags.spa ?? false });
    }
    if (flags.spa === true) {
        return err(`--spa is for a Bucket: a ${flags.function === undefined ? 'Service' : 'Function'} answers every path itself`);
    }
    if (flags.function !== undefined) {
        const fn = functions.find((candidate) => candidate.name === flags.function);
        return fn === undefined ? err(`no Function ${flags.function} in ${project}; oup function deploy creates one`) : ok({ pathPrefix, functionId: fn.id });
    }
    const service = services.find((candidate) => candidate.name === flags.service);
    return service === undefined
        ? err(`no Service ${flags.service} in ${project}`)
        : service.port === null
          ? err(`the Service ${service.name} has no port, so it serves no HTTP; give it one with oup service deploy ${service.name} --port <port>`)
          : ok({ pathPrefix, serviceId: service.id });
};

/** What the API refused, with the flag to change where the API names a field instead. */
export const routeRefusal = (message: string, flags: TargetFlags): string =>
    /spaFallback/.test(message) ? `${message}: ${flags.spa === true ? 'leave --spa out' : 'add --spa'}, as on its other Routes` : message;

/** Where a custom domain's CNAME points: `ingress.<customer domain>`, the customer domain being what follows the default Domain's first label. */
export const ingressOf = (domains: readonly Domain[]): string | undefined => {
    const hostname = domains.find((domain) => domain.kind === 'default')?.hostname;
    return hostname === undefined ? undefined : `ingress.${hostname.slice(hostname.indexOf('.') + 1)}`;
};

const recordLines = (records: DomainDns['replaced']) => records.map(({ name, type, value }) => `  ${type.padEnd(5)}  ${name}   ${value}`).join('\n');

/** The CAA records of the Project's own DNS zone that keep the platform from getting the Domain's certificate, and what to do; undefined without any. */
export const certificateAdvice = (domain: Domain): string | undefined => {
    const dns = domain.kind === 'custom' ? domain.dns : undefined;
    return dns === undefined || dns.certificateBlockedBy.length === 0
        ? undefined
        : `${dns.delegated ? 'The platform cannot' : `Once ${dns.zone} uses the platform's nameservers, the platform cannot`} get a certificate for ${domain.hostname}, which HTTPS needs: these CAA records of ${dns.zone} keep Let's Encrypt from issuing it. Delete them, or, where their tag is issue, add CAA 0 issue "letsencrypt.org" beside them.\n${recordLines(dns.certificateBlockedBy)}`;
};

/** Whether a Domain is served, the default one always, a custom one once verified; and whether its name leads here, where the Project's own DNS says so. */
const state = (domain: Domain): string => `${servedState(domain)}${certificateAdvice(domain) === undefined ? '' : ', CAA records block its certificate'}`;

const servedState = (domain: Domain): string => {
    const verified = domain.kind === 'default' ? 'default' : domain.verification.state === 'verified' ? 'verified' : 'not verified';
    switch (hostedDomainState(domain)) {
        case 'elsewhere':
            return `${verified}, does not point here`;
        case 'nameservers':
            return `${verified}, waiting for its nameservers`;
        case 'starting':
            return `${verified}, starting`;
        default:
            return verified;
    }
};

/** What a Domain in a DNS zone of the Project waits for, and what to do about it; undefined where nothing is left to do or there is no such zone. */
export const hostedAdvice = (domain: Domain): string | undefined => {
    const dns = domain.kind === 'custom' ? domain.dns : undefined;
    switch (dns === undefined ? undefined : hostedDomainState(domain)) {
        case 'elsewhere':
            return dns === undefined
                ? undefined
                : dns.blockedBy.length > 0
                  ? `${domain.hostname} does not point here: these records of ${dns.zone} stand in the way. Delete them, then run: oup domain point ${domain.hostname}\n${recordLines(dns.blockedBy)}`
                  : dns.replaced.length > 0
                    ? `${domain.hostname} does not point here yet: these records of ${dns.zone} answer for it. To replace them, run: oup domain point ${domain.hostname}\n${recordLines(dns.replaced)}`
                    : dns.wildcard.length > 0
                      ? `${domain.hostname} does not point here yet: these wildcard records of ${dns.zone} answer for it. To point it here and leave them for the other names, run: oup domain point ${domain.hostname}\n${recordLines(dns.wildcard)}`
                      : `${domain.hostname} has no record in ${dns.zone}. To point it here, run: oup domain point ${domain.hostname}`;
        case 'nameservers':
            return `${domain.hostname} is verified by itself once ${dns?.zone} is delegated to the platform's nameservers.`;
        case 'starting':
            return `${domain.hostname} points here; it is verified by itself within a minute or two.`;
        default:
            return undefined;
    }
};

export const formatDomains = (domains: readonly Domain[]): string[] => domains.map((domain) => `${domain.hostname.padEnd(48)} ${state(domain)}`);

/** The DNS records a custom domain needs at its DNS provider, for one that is not verified yet; nothing for the others, nor where the Project's own DNS zone answers for it. */
export const dnsRecords = (domain: Domain, ingress: string | undefined): string[] =>
    domain.kind === 'custom' && domain.verification.state === 'pending' && domain.dns?.delegated !== true
        ? [
              `TXT    ${domain.verification.txtRecord.name}   ${domain.verification.txtRecord.value}`,
              ...(ingress === undefined ? [] : [`CNAME  ${domain.hostname}   ${ingress}`]),
          ]
        : [];

/** What a Route goes to, in words; a Resource that is gone by its kind alone. */
const target = (
    route: Route,
    buckets: readonly Pick<Bucket, 'id' | 'name'>[],
    services: readonly Pick<Service, 'id' | 'name'>[],
    functions: readonly Pick<FunctionResource, 'id' | 'name'>[],
): string => {
    const to = route.target;
    return to.kind === 'bucket'
        ? `Bucket ${buckets.find((bucket) => bucket.id === to.bucketId)?.name ?? '(gone)'}${to.spaFallback ? ' (single-page app)' : ''}`
        : to.kind === 'service'
          ? `Service ${services.find((service) => service.id === to.serviceId)?.name ?? '(gone)'}`
          : `Function ${functions.find((fn) => fn.id === to.functionId)?.name ?? '(gone)'}`;
};

/** Every Route as `hostname/path  ->  target`, Domain after Domain; a Domain that is not verified says so, since nothing is served at it. */
export const formatRoutes = (
    domains: readonly Domain[],
    routes: Readonly<Record<string, readonly Route[]>>,
    buckets: readonly Pick<Bucket, 'id' | 'name'>[],
    services: readonly Pick<Service, 'id' | 'name'>[],
    functions: readonly Pick<FunctionResource, 'id' | 'name'>[] = [],
): string[] =>
    domains.flatMap((domain) =>
        (routes[domain.id] ?? []).map(
            (route) => `${`${domain.hostname}${route.pathPrefix}`.padEnd(56)} ${target(route, buckets, services, functions)}${state(domain) === 'not verified' ? '   (Domain not verified)' : ''}`,
        ),
    );
