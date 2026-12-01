# ADR-0010: Functions as WebAssembly components in one shared runner

Date: 2026-11-28
Status: accepted

Amended by decision 211 (billing; the deadline at most 60 s), decision
212 (Front Functions as the name for customers) and decision 216 (the
API: components kept per Project by digest in the control plane's
Database instead of a platform Bucket; a Function's environment is the
Secrets and Variables it names, as for a Service under decision 170, not
all of the Project's Secrets) and decision 217 (the runner's configuration
is a Secret written by the Functions operator; the runner fetches each
component by digest from the control plane and checks it, instead of the
operator placing it) in ARCHITECTURE.md.

## Context

A static site on openupstream is a Bucket behind a Route, optionally with
SPA fallback: Garage serves `index.html` for a missing key. Sites that move
here from a CDN often carry code that runs in front of their files. The
first one, ProjectMatch, routes every request with a CloudFront Function
(trendmonitor3, `infra/lib/spaFallback.js`):

- `/` is served from `/de/index.html`, the app's pages from the app
  shell, and a page with a head of its own from `<path>/index.html`;
- `/posts/de` from `posts/de/index.html` without a redirect, and
  `/posts/de/` redirects to `/posts/de`;
- every one-segment path below a hub of generated pages from its folder;
- every other path is a real 404 page, never the app shell.

Garage's website routing rules can't do this. A condition matches a key
prefix only, so there is no exact path or pattern; a rewrite only swaps
the prefix, so it can't append `/index.html`; and `/x` always gets a 302 to
`/x/` when `x/index.html` exists (Garage 2.4.1, `src/web/web_server.rs`).

The goal is wider than ProjectMatch: any CloudFront Function, and the
Lambda@Edge cases that call out to the network or read bodies, should have
a home here. The code may be ported to another language. It should cost as
little memory as possible, since most Projects would run one small
function.

## Decision

A **Function** is a Resource of a Project: a WebAssembly component of the
`wasi:http/proxy` world (WASI 0.2). A Route may target it like a Bucket or a
Service. It gets every request below the Route's prefix, path unstripped as
for a Service, and answers it itself. It may call the Project's Buckets and
Services it names as **origins**, at `http://<origin name>/…`, and the
internet.

**One shared runner serves every Project's Functions**
(`function-runner/`, Rust, on wasmtime): a Deployment in the platform's
namespace with a replica in each compute Site. Traefik sends a Function's
Route there with a Middleware that sets `x-oup-function: <id>`; the runner
removes the header before the function sees it.

- **A fresh instance per request**, with a memory limit (default 64 MB, at
  most 512 MB), a CPU budget (default 50 ms, at most 60 s) and a deadline
  for the whole response (default 30 s, at most 15 minutes). The CPU budget
  is counted in 1 ms epoch ticks the guest runs through; waiting on the
  network does not run the guest and costs at most one tick per wait.
  Every tick the guest yields, so a busy function never holds a thread.
- **Isolation.** WebAssembly's sandbox, built to run code of many tenants in
  one process. WASI is linked whole, since a language's standard library
  imports more than the proxy world, but each instance gets no preopened
  directory and no sockets. Its only way out is `wasi:http`'s outgoing
  handler, which the runner implements: an origin's name goes to that
  origin, every other host only to a public unicast address. The check
  runs after the DNS lookup and the connection goes to that address, so a
  name resolving to a private address is refused too; a single label that
  is no origin is never looked up (`kubernetes`, `garage`). The cluster
  nodes' own addresses, public where a provider gives nodes a public IP,
  are reachable on 80 and 443 only, as for a Service (decision 105). The
  runner's
  NetworkPolicy has to let it reach Garage and every Project's Services,
  so this check, not the policy, keeps one Project's function from
  another Project's Service. The runner's pods run under gVisor as a
  second wall, and accept connections only from Traefik.
- **Environment** is the Project's Secrets, as for a Service.
- **Logs.** A request's stdout and stderr are written to the runner's log
  after it, a line each, marked with the Function's id, for the Project's
  log stream. Past 64 KiB each the rest is dropped and counted: a failing
  stdout would make most languages' print panic.
- **Configuration.** The runner reads one JSON file, a ConfigMap written by
  a Functions operator with the Functions and the nodes' addresses, and
  reads it again when its text or a component it names changes. A
  component that fails to load keeps its last version, with the
  Function's new settings; a file that does not parse keeps the last good
  one.
- **Languages.** Whatever compiles to a `wasi:http/proxy` component: Rust
  ([wstd](https://github.com/bytecodealliance/wstd)), Go
  (TinyGo, target `wasip2`), JavaScript
  ([ComponentizeJS](https://github.com/bytecodealliance/ComponentizeJS)),
  Python (componentize-py), C#. A CloudFront Function is ported, not run as
  it is. ProjectMatch's is `examples/functions/site-router`: the rules
  stay data (its app routes, published pages and hubs as JSON in the
  environment, written at deploy as today), the logic is Rust.

## Alternatives considered

- **Declarative settings per Route** (clean URLs, a 404 page, redirect and
  rewrite rules, as Cloudflare, Netlify and Vercel offer), or passing
  Garage's own website rules through. Covers ProjectMatch but not logic
  that no rule language foresaw; the goal was any CloudFront Function.
- **A runner pod per Project** with the function in Node.js, Go or Rust.
  Each pod under gVisor reserves 64 MiB for gVisor itself (50-60 MB
  measured), so two replicas cost about 230 MB of node memory with Node.js
  and 135-150 MB natively, per Project, against a few MB per Project in a
  shared runner.
- **Inside Traefik**, as an http-wasm middleware. Traefik loads plugins
  only from its static configuration at startup, so every new function
  would restart the ingress, and customer code would share the process
  that routes every Project's traffic. http-wasm also has no outgoing
  requests.
- **V8 isolates** (Cloudflare's workerd, as Cloudflare Workers and Vercel's
  Edge Middleware). Its own README says it is not a secure sandbox on its
  own; it needs another layer around it, and JavaScript only.
- **Envoy with proxy-wasm**, loaded through ECDS. A mature proxy and no
  Rust of ours, but proxy-wasm has no per-request CPU budget: a function
  that loops blocks an Envoy worker thread for every tenant on it.
- **wasmCloud.** Runs many components dynamically, but brings NATS, wadm
  and an operating model of its own, too much for a one-person platform.

## Consequences

- Rust becomes the repository's second language, for the runner only.
  `function-runner/test.sh` builds the example and a test function that
  loops, allocates, sleeps and tries private addresses, and runs it all in
  CI. wasmtime gets updated as soon as it releases a security fix.
- One process holds every running Function's Secrets. Reading another
  Project's would take an escape from wasmtime's sandbox; the runner's
  gVisor sandbox then still stands between it and the node. That is the
  price of a few MB per Project instead of 135 MB or more.
- One Project can still crowd the runner with requests; the limits are per
  request. Admission per Function (a concurrency cap) was left open here;
  decision 227 settles it.
- Measured on a 2-CPU container (2026-11-28, prototype): the runner takes
  39 MiB with one Function and 40 MiB with 50 that run the same component
  (they share its compilation); each distinct component adds about
  1.5 MiB. A request through `site-router` to its Bucket took 0.4 ms
  (`function-runner/README.md`). Two replicas under gVisor add 2 × 64 MiB
  once for all Projects.
- Built so far: the runner with its limits, egress check, reload, log
  capture, health probe and graceful stop, its image and manifests
  (`infra/function-runner`), the example and the tests. Not built: the
  Function in the control plane (API, component upload and storage), the
  Functions operator (ConfigMap, components, IngressRoute and Middleware
  per Route, website access for origin Buckets, the NetworkPolicy's node
  addresses and Service origins), metering, the log stream,
  `oup function`, the SDK and the dashboard (Build order 8).
