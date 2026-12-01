/**
 * The Traefik objects for the routing table (ARCHITECTURE.md, "Routing and
 * domains"; decision 84), as a pure function of the control plane's rows.
 *
 * Per Project with Routes, in its namespace: the Namespace itself, an
 * ExternalName Service `garage-web` for Garage's website endpoint (Traefik
 * routes only to Services in the IngressRoute's own namespace), and the
 * Middlewares every Domain shares (compression, HSTS). Per Domain and
 * Resource it serves: one IngressRoute, `domain-<id>-bucket-<id>` or
 * `domain-<id>-svc-<id>`, so Traefik's per-rule metrics name the Resource
 * for metering (decision 114); rules of several IngressRoutes for one
 * hostname compete by priority alone, as within one. Per Route to a Bucket:
 * a Middleware that tells Garage which Bucket to serve (the Host header is
 * the Bucket's name), and one that strips the path prefix.
 *
 * A Route to a Function (decision 216) goes to the shared runner through an
 * ExternalName Service `function-runner` in the Project's namespace, which
 * a Project gets once it has such a Route, with a Middleware `fn-<id>` per
 * Function that sets `x-oup-function` to its id, overwriting whatever the
 * client sent: the runner trusts that header, and only Traefik reaches it.
 * One IngressRoute per Domain and Function, `domain-<id>-fn-<id>`; the
 * Function gets the path as it came, prefix included.
 *
 * A Route to a Service goes to its Kubernetes Service (decision 93), path
 * unchanged. Like the platform's own routes (infra/ingress), Traefik gives
 * up connecting to a pod after 1 s (the ServersTransport `fail-fast`), so a
 * dark Site's pods do not stall requests, and retries GET and HEAD on
 * another pod; other methods are never resent, since the pod may have acted
 * on them. A Project with a Route to a Service gets both objects.
 *
 * A default Domain uses the default TLS store's wildcard for the customer
 * domain (infra/ingress). A custom domain gets a Certificate of its own,
 * which cert-manager solves with HTTP-01: the ClusterIssuer picks that
 * solver for Certificates carrying COMPONENT_LABEL (decision 85).
 */
import { type DomainRouting, type FunctionRoutedPath, type RoutedPath, ingressRouteName, serviceObjectName } from '@openupstream/sdk';
import type { KubeObject } from '../kube.js';
import { COMPONENT_LABEL, LABELS, MANAGED_BY, projectNamespace, projectObjectsFor } from '../kubernetes.js';

/** Carried by every object this operator applies, so it can find and delete the ones no longer wanted. */
export { COMPONENT_LABEL } from '../kubernetes.js';
export const ROUTES_COMPONENT = 'routes';

/** Where Garage's website endpoint is (infra/garage). */
export const GARAGE_WEB = { host: 'garage.garage.svc.cluster.local', port: 3902 } as const;

/** The Functions runner's Service (infra/function-runner). */
export const FUNCTION_RUNNER = { host: 'function-runner.function-runner.svc.cluster.local', port: 8080 } as const;
/** The header that names the Function to the runner (function-runner/src/main.rs). */
export const FUNCTION_HEADER = 'x-oup-function';

export const TRAEFIK = 'traefik.io/v1alpha1';
export const CERT_MANAGER = 'cert-manager.io/v1';

/**
 * The kinds this operator prunes; Namespaces it never deletes. A pruned
 * Certificate's Secret goes with it (cert-manager sets the Certificate as
 * its owner, infra/dev-cluster/operators.sh).
 */
export const PRUNED_KINDS = [
    { apiVersion: TRAEFIK, kind: 'IngressRoute' },
    { apiVersion: TRAEFIK, kind: 'Middleware' },
    { apiVersion: TRAEFIK, kind: 'ServersTransport' },
    { apiVersion: 'v1', kind: 'Service' },
    { apiVersion: CERT_MANAGER, kind: 'Certificate' },
] as const;

export interface RoutesSettings {
    /** The ClusterIssuer for custom domains' certificates: `letsencrypt`, or `letsencrypt-staging` on a dev cluster. */
    readonly clusterIssuer: string;
}

type Routed = RoutedPath;
type BucketRoute = Extract<RoutedPath, { kind: 'bucket' }>;

const labels = (projectId: string) => ({
    [LABELS.projectId]: projectId,
    [LABELS.managedBy]: MANAGED_BY,
    [COMPONENT_LABEL]: ROUTES_COMPONENT,
});

const middleware = (projectId: string, name: string, spec: Record<string, unknown>): KubeObject => ({
    apiVersion: TRAEFIK,
    kind: 'Middleware',
    metadata: { name, namespace: projectNamespace(projectId), labels: labels(projectId) },
    spec,
});

const hostMiddlewareName = (route: Routed) => `route-${route.id}-bucket`;
const stripMiddlewareName = (route: Routed) => `route-${route.id}-strip`;

/** Connecting to a pod gives up after 1 s, so a request finds a live one instead of waiting for a dark Site. */
const FAIL_FAST = 'fail-fast';
const RETRY = 'retry-other-pod';

const servesServices = (routings: readonly DomainRouting[], projectId: string) =>
    routings.some((routing) => routing.projectId === projectId && routing.routes.some((route) => route.kind === 'service'));

/** What a Project's Routes to Services need: the 1 s dial timeout and the retry of GET and HEAD. */
const serviceRoutingObjects = (projectId: string): KubeObject[] => [
    {
        apiVersion: TRAEFIK,
        kind: 'ServersTransport',
        metadata: { name: FAIL_FAST, namespace: projectNamespace(projectId), labels: labels(projectId) },
        spec: { forwardingTimeouts: { dialTimeout: '1s' } },
    },
    middleware(projectId, RETRY, { retry: { attempts: 3, initialInterval: '50ms' } }),
];

const functionRoutesOf = (routing: DomainRouting): readonly FunctionRoutedPath[] => routing.functionRoutes ?? [];

const servesFunctions = (routings: readonly DomainRouting[], projectId: string) =>
    routings.some((routing) => routing.projectId === projectId && functionRoutesOf(routing).length > 0);

const functionMiddlewareName = (functionId: string) => `fn-${functionId}`;

/** What a Project's Routes to Functions need: the runner's Service in its namespace and a Middleware per Function. */
const functionRoutingObjects = (routings: readonly DomainRouting[], projectId: string): KubeObject[] => {
    const functionIds = [
        ...new Set(routings.filter((routing) => routing.projectId === projectId).flatMap((routing) => functionRoutesOf(routing).map((route) => route.functionId))),
    ];
    return [
        {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'function-runner', namespace: projectNamespace(projectId), labels: labels(projectId) },
            spec: { type: 'ExternalName', externalName: FUNCTION_RUNNER.host, ports: [{ name: 'http', port: FUNCTION_RUNNER.port }] },
        },
        // customRequestHeaders sets the header, so a client cannot name another Function.
        ...functionIds.map((id) => middleware(projectId, functionMiddlewareName(id), { headers: { customRequestHeaders: { [FUNCTION_HEADER]: id } } })),
    ];
};

/** What a Project's namespace needs once it has a Route. */
const projectObjects = (routing: DomainRouting): KubeObject[] => [
    ...projectObjectsFor({ id: routing.projectId, name: routing.projectName }),
    {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name: 'garage-web', namespace: projectNamespace(routing.projectId), labels: labels(routing.projectId) },
        spec: { type: 'ExternalName', externalName: GARAGE_WEB.host, ports: [{ name: 'web', port: GARAGE_WEB.port }] },
    },
    middleware(routing.projectId, 'compress', { compress: {} }),
    // Every customer hostname is HTTPS only, like the platform's (decision 68).
    middleware(routing.projectId, 'hsts', { headers: { stsSeconds: 31536000 } }),
];

/** `/` matches everything; `/docs` matches `/docs` and what is below it, not `/docsx`. */
export const matchOf = (hostname: string, pathPrefix: string): string =>
    pathPrefix === '/'
        ? `Host(\`${hostname}\`)`
        : `Host(\`${hostname}\`) && (Path(\`${pathPrefix}\`) || PathPrefix(\`${pathPrefix}/\`))`;

const routeObjects = (routing: DomainRouting, route: Routed): KubeObject[] => (route.kind === 'bucket' ? bucketRouteObjects(routing, route) : []);

const bucketRouteObjects = (routing: DomainRouting, route: BucketRoute): KubeObject[] => [
    // Garage's website endpoint finds the Bucket by the Host header, its global alias.
    middleware(routing.projectId, hostMiddlewareName(route), { headers: { customRequestHeaders: { Host: route.bucketName } } }),
    ...(route.pathPrefix === '/'
        ? []
        : [middleware(routing.projectId, stripMiddlewareName(route), { stripPrefix: { prefixes: [route.pathPrefix] } })]),
];

const certificateName = (routing: DomainRouting) => `domain-${routing.domainId}`;
const tlsSecretName = (routing: DomainRouting) => `${certificateName(routing)}-tls`;

const certificate = (routing: DomainRouting, settings: RoutesSettings): KubeObject => ({
    apiVersion: CERT_MANAGER,
    kind: 'Certificate',
    metadata: { name: certificateName(routing), namespace: projectNamespace(routing.projectId), labels: labels(routing.projectId) },
    spec: {
        secretName: tlsSecretName(routing),
        issuerRef: { kind: 'ClusterIssuer', name: settings.clusterIssuer },
        dnsNames: [routing.hostname],
        privateKey: { algorithm: 'ECDSA', size: 256, rotationPolicy: 'Always' },
    },
});

/**
 * Traefik orders rules by length unless told otherwise, which would let a
 * long rule at `/` win over a short one at `/api`; the longer prefix always
 * wins here, and of one prefix's two Service rules, the one for GET and HEAD.
 */
export const priorityOf = (pathPrefix: string, safeMethodsOnly: boolean): number =>
    1000 + 2 * (pathPrefix === '/' ? 0 : pathPrefix.length) + (safeMethodsOnly ? 1 : 0);

/** One rule of an IngressRoute. */
interface Rule {
    readonly match: string;
    readonly kind: 'Rule';
    readonly priority: number;
    readonly middlewares: readonly { readonly name: string }[];
    readonly services: readonly { readonly name: string; readonly port: number; readonly serversTransport?: string }[];
}

const bucketRule = (routing: DomainRouting, route: BucketRoute): Rule => ({
    match: matchOf(routing.hostname, route.pathPrefix),
    kind: 'Rule',
    priority: priorityOf(route.pathPrefix, false),
    middlewares: [
        { name: 'hsts' },
        { name: 'compress' },
        ...(route.pathPrefix === '/' ? [] : [{ name: stripMiddlewareName(route) }]),
        { name: hostMiddlewareName(route) },
    ],
    services: [{ name: 'garage-web', port: GARAGE_WEB.port }],
});

const serviceRules = (routing: DomainRouting, route: Extract<RoutedPath, { kind: 'service' }>): Rule[] => {
    const services = [{ name: serviceObjectName({ id: route.serviceId }), port: route.port, serversTransport: FAIL_FAST }];
    const match = matchOf(routing.hostname, route.pathPrefix);
    return [
        {
            match: `${match} && (Method(\`GET\`) || Method(\`HEAD\`))`,
            kind: 'Rule',
            priority: priorityOf(route.pathPrefix, true),
            middlewares: [{ name: 'hsts' }, { name: 'compress' }, { name: RETRY }],
            services,
        },
        { match, kind: 'Rule', priority: priorityOf(route.pathPrefix, false), middlewares: [{ name: 'hsts' }, { name: 'compress' }], services },
    ];
};

/** A Route's Resource: what names its IngressRoute. */
const resourceOf = (route: Routed): { readonly kind: 'bucket' | 'service'; readonly id: string } =>
    route.kind === 'bucket' ? { kind: 'bucket', id: route.bucketId } : { kind: 'service', id: route.serviceId };

const functionRule = (routing: DomainRouting, route: FunctionRoutedPath): Rule => ({
    match: matchOf(routing.hostname, route.pathPrefix),
    kind: 'Rule',
    priority: priorityOf(route.pathPrefix, false),
    middlewares: [{ name: 'hsts' }, { name: 'compress' }, { name: functionMiddlewareName(route.functionId) }],
    services: [{ name: 'function-runner', port: FUNCTION_RUNNER.port }],
});

/** One IngressRoute per Function the Domain serves, its Routes' rules in it, in the order of the Routes. */
const functionIngressRoutes = (routing: DomainRouting): KubeObject[] => {
    const byFunction = new Map<string, FunctionRoutedPath[]>();
    for (const route of functionRoutesOf(routing)) {
        byFunction.set(route.functionId, [...(byFunction.get(route.functionId) ?? []), route]);
    }
    return [...byFunction].map(([functionId, routes]) => ({
        apiVersion: TRAEFIK,
        kind: 'IngressRoute',
        metadata: {
            name: ingressRouteName(routing.domainId, { kind: 'function', id: functionId }),
            namespace: projectNamespace(routing.projectId),
            labels: labels(routing.projectId),
        },
        spec: {
            entryPoints: ['websecure'],
            routes: routes.map((route) => functionRule(routing, route)),
            tls: routing.kind === 'custom' ? { secretName: tlsSecretName(routing) } : {},
        },
    }));
};

/** One IngressRoute per Resource the Domain serves, its Routes' rules in it, in the order of the Routes. */
const ingressRoutes = (routing: DomainRouting): KubeObject[] => {
    const byResource = new Map<string, { resource: ReturnType<typeof resourceOf>; routes: Routed[] }>();
    for (const route of routing.routes) {
        const resource = resourceOf(route);
        const key = `${resource.kind} ${resource.id}`;
        byResource.set(key, { resource, routes: [...(byResource.get(key)?.routes ?? []), route] });
    }
    return [...byResource.values()].map(({ resource, routes }) => ({
        apiVersion: TRAEFIK,
        kind: 'IngressRoute',
        metadata: {
            name: ingressRouteName(routing.domainId, resource),
            namespace: projectNamespace(routing.projectId),
            labels: labels(routing.projectId),
        },
        spec: {
            entryPoints: ['websecure'],
            routes: routes.flatMap((route): Rule[] => (route.kind === 'bucket' ? [bucketRule(routing, route)] : serviceRules(routing, route))),
            // A default Domain: the default TLS store's certificate, the customer domain's wildcard.
            tls: routing.kind === 'custom' ? { secretName: tlsSecretName(routing) } : {},
        },
    }));
};

/**
 * Applied in this order: a Project's objects first, then each Domain's
 * Middlewares and Certificate, then its IngressRoute.
 */
export function planRoutes(routings: readonly DomainRouting[], settings: RoutesSettings): KubeObject[] {
    const projects = [...new Map(routings.map((routing) => [routing.projectId, routing])).values()];
    return [
        ...projects.flatMap((routing) => [
            ...projectObjects(routing),
            ...(servesServices(routings, routing.projectId) ? serviceRoutingObjects(routing.projectId) : []),
            ...(servesFunctions(routings, routing.projectId) ? functionRoutingObjects(routings, routing.projectId) : []),
        ]),
        ...routings.flatMap((routing) => [
            ...routing.routes.flatMap((route) => routeObjects(routing, route)),
            ...(routing.kind === 'custom' ? [certificate(routing, settings)] : []),
            ...ingressRoutes(routing),
            ...functionIngressRoutes(routing),
        ]),
    ];
}
