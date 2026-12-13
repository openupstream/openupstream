# function-runner

Runs the Functions of every Project ([ADR-0010](../docs/adr/0010-functions.md)):
WebAssembly components of the `wasi:http/proxy` world (WASI 0.2), each
request in a fresh instance with a memory limit, a CPU budget and a deadline
of its own. Traefik sends a Function's Route here with the Function's id in
`x-oup-function`. Rust on [wasmtime](https://wasmtime.dev/) 51.

## Configuration

`FUNCTIONS_CONFIG` names a JSON file (in the cluster the Secret
`function-runner-config`, which the Functions operator writes: it carries
the Functions' Secrets), read again within 2 s whenever its text or one of
the components it names changes; `LISTEN` the address, default
`0.0.0.0:8080`; `METRICS_LISTEN` the address of the metrics listener
(below), none when unset; `MEMORY_POOL_MB` the memory pool of the
admission below (1536 in the manifest), no memory guard when unset (the
tests); anything but a positive whole number stops the runner at start.

```json
{
  "componentsUrl": "http://control-plane.<platform namespace>.svc.cluster.local:8085/components",
  "functions": {
    "<function id>": {
      "component": "/components/<project id>/<hex>.wasm",
      "digest": "sha256:<hex>",
      "projectId": "<project id>",
      "memoryMb": 64,
      "cpuMs": 50,
      "timeoutMs": 30000,
      "concurrency": 10,
      "env": { "SITE_RULES": "{…}" },
      "origins": {
        "site": { "address": "garage.garage.svc.cluster.local:3902", "host": "<bucket>" },
        "api": { "address": "svc-<id>.project-<id>.svc.cluster.local:8080" }
      }
    }
  },
  "nodeAddresses": ["195.201.10.1", "2a01:4f8::1"]
}
```

- `component` is a path on the runner's disk. When the file is missing and
  the Function has a `digest` and a `projectId` and the configuration a
  `componentsUrl`, the runner fetches
  `{componentsUrl}/{projectId}/{digest}` (plain HTTP, the control plane's
  components port in the cluster), refuses a body whose SHA-256 is not the
  digest, and writes it to the path through a temporary file and a rename,
  creating the directory, in a task of its own, so a slow fetch never
  holds up loading the configuration. A failed fetch is logged and tried again every
  10 s; meanwhile the Function stays on the component it had, or is
  absent (404), and the other Functions load regardless. A loaded file
  whose bytes do not match the digest is removed, so it is fetched again.
  Files of the directories it fetches into that no Function names any more
  are removed. The fetch is the runner's own request, not subject to the
  egress check below.
- `memoryMb` (1–512, default 64), `cpuMs` (1–60000, default 50) and
  `timeoutMs` (1–60000, default 30000) apply to each request. The CPU
  budget counts the 1 ms ticks the guest runs through; waiting on the
  network costs at most one tick per wait.
- `concurrency` (1–100, default 10) is how many of the Function's requests
  run at once in this runner (decision 227). Admission comes before an
  instance is made: one more request is answered at once `429 Too Many
  Requests` with `Retry-After: 1` and a plain-text body naming the limit.
  Then each request reserves its Function's `memoryMb` from
  `MEMORY_POOL_MB`, and one that does not fit is answered `503 Service
  Unavailable` with `Retry-After: 1`, the runner's own capacity, not the
  customer's limit. Neither runs, neither is a request in the counters
  below; each is counted as a refusal and logged
  (`{"msg":"refused","function":…,"reason":"concurrency","running":…,"concurrency":…}`,
  or `"reason":"runner-full"` with `memoryMb`, `reservedMb` and `poolMb`).
  Both reservations are held until the request's instance is done, and
  released whatever its outcome (an answer, a failure, a timeout, a
  panic). A Function's count of running requests survives a reload, so a
  changed configuration applies its new `concurrency` to the requests
  that come next.
- `origins` are the Project's Buckets and Services. The function reaches
  one at `http://<name>/…`; the runner connects to `address` over plain HTTP
  and sends `host` (the name when absent) as the `Host` header, which is
  how a Bucket's website endpoint picks the Bucket.
- Every other host is the internet: public unicast addresses only, checked
  after the DNS lookup. A single label that is no origin is never looked
  up. `nodeAddresses`, the cluster nodes' InternalIPs and ExternalIPs, are
  reachable on 80 and 443 only, as for a Service (decision 105), so a
  node's public address does not open its API server, kubelet or etcd.
- The body of an outgoing request is read to its end whatever becomes of
  the request: refused, failed, or answered before the body was sent. A
  function sends the body while it waits for the response, and would
  otherwise fail with "connection reset" in place of the answer or the
  refusal.
- A component that fails to load keeps its last version, with the
  Function's new settings; a file that does not parse keeps the last good
  configuration. Functions running the same
  component share one compilation.

Answers of its own, without `x-oup-function`: `GET /healthz` is 200 once a
configuration has loaded and 503 before (readiness), `GET /livez` always
200 (liveness). With it: 404 for an unknown Function, 429 past its
`concurrency` and 503 when the memory pool is full (both with
`Retry-After: 1`), 502 when the function
fails (a trap, its CPU budget or memory used up) before answering, 504 when
it passes its deadline before answering. Each request that ran is a log
line once its instance is done
(`{"msg":"request","function":…,"ms":…,"cpuMs":…,"outcome":…,"status":…}`),
with the status the client got: the function's own, or the 502 or 504
above (decision 236). A request's stdout and stderr go
to the log after it, one JSON line each with the Function's id; past 64 KiB
each the rest is dropped and counted (`droppedBytes`), never an error for
the function.

## Metrics

On `METRICS_LISTEN`, never on the request port, `GET /metrics` serves two
counters per Function in Prometheus's text format, which metering bills by
(decisions 211 and 218), and its refusals (decision 227):

```
oup_function_requests_total{function="<id>",project="<projectId>"} 1204
oup_function_cpu_ms_total{function="<id>",project="<projectId>"} 18311
oup_function_refused_total{function="<id>",project="<projectId>",reason="concurrency"} 3
oup_function_refused_total{function="<id>",project="<projectId>",reason="runner-full"} 0
```

A request is counted when its instance is done, whatever its outcome (an
answer, a failure, a used-up budget, a timeout), with the 1 ms ticks it
ran through (the `cpuMs` of its `request` log line). A request for an
unknown Function is not counted, nor one refused by admission, which
counts in `oup_function_refused_total` instead (the platform alert
`FunctionRunnerFull` in `infra/monitoring/rules.yaml` fires on any
`runner-full`). `project` is the Function's `projectId`,
left out when it has none. Every configured Function has its series from
0, and one removed from the configuration drops them.

On SIGTERM it stops accepting connections, and each open one closes after
the response in flight (keep-alive ends); it exits once they are all gone,
after 25 s at most.

## Image and deployment

`Dockerfile` (build from the repository root: `docker build -f
function-runner/Dockerfile .`) builds a distroless image that runs as uid
65532; the Images workflow publishes it as `ghcr.io/openupstream/function-runner`.
[`infra/function-runner/function-runner.yaml`](../infra/function-runner/function-runner.yaml)
runs it in the namespace `function-runner`, two replicas in two compute
Sites under gVisor, each with a 2 GiB memory limit and `MEMORY_POOL_MB`
1536 (decision 227), with NetworkPolicies that admit only Traefik to the
request port and only Prometheus to the metrics port (9090, scraped by the
PodMonitor `function-runner` in `infra/monitoring/scrape.yaml`) and let
it reach DNS, Garage's website endpoint, the control plane's components
port, customer Projects' pods, Traefik's pods and the internet without the
private ranges; the Functions operator adds the nodes' addresses on 80 and
443 (`function-runner-nodes`) and, in each Project whose Functions name a
Service, a policy admitting the runner to those Services' pods.
`infra/dev-cluster/platform.sh` applies it, creates its Secret
`function-runner-config` empty, once, and installs the Functions operator
(`operators/src/functions`), which owns that Secret from then on. A
replica fetches its components into its `emptyDir` again after a
restart.

## Building and testing

Needs Rust with the `wasm32-wasip2` target (`rustup target add
wasm32-wasip2`), or Docker:

```bash
./test.sh
```

```bash
docker run --rm -v "$PWD/..":/repo -w /repo rust:1-bookworm bash -c 'rustup target add wasm32-wasip2 && function-runner/test.sh'
```

`test.sh` builds the example [`site-router`](../examples/functions/site-router)
(ProjectMatch's CloudFront Function, ported) and the test function
[`misbehave`](tests/guests/misbehave), which loops, allocates 256 MB,
sleeps past its deadline (which the admission tests use to hold
requests) and calls private addresses, then runs the unit
tests and `tests/runner.rs` against the built binary, with stand-ins for a
Bucket's website endpoint and the control plane's components port.

## Measured

On one 2-CPU container (2026-11-28, release build, the `site-router`
fetching a file from a local origin):

| Functions loaded | Memory (RSS) | Sequential request |
| --- | --- | --- |
| 1 | 39 MiB idle, 44 MiB peak under 20 clients | 0.4 ms |
| 50, one component | 40 MiB idle, 45 MiB peak | 0.4 ms |
| 50, each compiled apart | 115 MiB idle, 120 MiB peak | 0.4 ms |

So a distinct component costs about 1.5 MiB once loaded (this one is
333 KB of WebAssembly), a request a few MB while it runs. 20 clients got
about 470 requests a second, limited by the test's Python origin.
