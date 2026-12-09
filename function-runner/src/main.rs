//! The function runner (ADR-0010): serves the Functions of every Project.
//! Traefik sends each request of a Route that targets a Function here, with
//! the Function's id in `x-oup-function`. Every request gets a fresh instance
//! of the Function's `wasi:http/proxy` component, with a memory limit, a CPU
//! budget and a deadline of its own. Admission (decision 227) comes first:
//! at most a Function's `concurrency` requests run at once (429 beyond it),
//! and every running request holds its Function's memory limit from the
//! runner's pool, `MEMORY_POOL_MB` (503 when the pool has no room).

mod config;
mod egress;
mod fetch;
mod metrics;
mod output;
mod send;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::header::{HeaderValue, RETRY_AFTER};
use hyper::{Request, Response, StatusCode};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime};
use tokio::net::TcpListener;
use wasmtime::component::{Component, Linker, ResourceTable};
use wasmtime::{Engine, Store, StoreLimits, StoreLimitsBuilder, UpdateDeadline};
use wasmtime_wasi::{WasiCtx, WasiCtxView, WasiView};
use wasmtime_wasi_http::io::TokioIo;
use wasmtime_wasi_http::p2::bindings::ProxyPre;
use wasmtime_wasi_http::p2::bindings::http::types::Scheme;
use wasmtime_wasi_http::p2::body::HyperOutgoingBody;
use wasmtime_wasi_http::{WasiHttpCtx, WasiHttpCtxView, WasiHttpView};

/// Names the Function; set by Traefik, never passed to the function.
const FUNCTION_HEADER: &str = "x-oup-function";
/// One epoch tick. A function's CPU budget is counted in ticks it ran through.
const TICK: Duration = Duration::from_millis(1);
/// How much of a request's stdout and stderr is kept for the log.
const OUTPUT_CAPACITY: usize = 64 * 1024;
const RELOAD_INTERVAL: Duration = Duration::from_secs(2);
/// How long a SIGTERM waits for running requests before the runner exits;
/// below the pod's termination grace period.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(25);

struct Instance {
    wasi: WasiCtx,
    http: WasiHttpCtx,
    table: ResourceTable,
    hooks: send::Hooks,
    limits: StoreLimits,
}

impl WasiView for Instance {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView { ctx: &mut self.wasi, table: &mut self.table }
    }
}

impl WasiHttpView for Instance {
    fn http(&mut self) -> WasiHttpCtxView<'_> {
        WasiHttpCtxView { ctx: &mut self.http, table: &mut self.table, hooks: &mut self.hooks }
    }
}

/// A Function ready to serve: its settings and its compiled component.
struct Loaded {
    config: config::FunctionConfig,
    digest: [u8; 32],
    pre: ProxyPre<Instance>,
    origins: Arc<BTreeMap<String, config::Origin>>,
    /// The Function's requests running in this replica, against its
    /// `concurrency`; kept across reloads, so a changed configuration
    /// never forgets the requests that still run.
    running: Arc<AtomicU64>,
}

type Functions = BTreeMap<String, Arc<Loaded>>;

struct Runner {
    engine: Engine,
    linker: Linker<Instance>,
    functions: RwLock<Arc<Functions>>,
    node_addresses: RwLock<Arc<Vec<std::net::IpAddr>>>,
    /// Requests whose instance still runs.
    in_flight: Arc<AtomicUsize>,
    /// Open client connections, which a SIGTERM waits for: a request's
    /// response may still be on its way after its instance is done.
    connections: Arc<AtomicUsize>,
    /// Whether a configuration has loaded: the pod is ready only then, so a
    /// rollout never replaces a working pod with one that knows no Function.
    loaded: AtomicBool,
    /// Each Function's requests and CPU milliseconds, for metering.
    metrics: Arc<metrics::Metrics>,
    /// The memory pool every running request reserves its Function's
    /// `memoryMb` from (`MEMORY_POOL_MB`), the platform's own guard below
    /// the pod's limit; none when unset.
    memory_pool_mb: Option<u64>,
    /// The megabytes the running requests hold of the pool.
    memory_reserved: Arc<AtomicU64>,
}

/// Counts one of something (a request, a connection) until dropped.
struct Count(Arc<AtomicUsize>);

impl Count {
    fn new(counter: &Arc<AtomicUsize>) -> Count {
        counter.fetch_add(1, Ordering::SeqCst);
        Count(counter.clone())
    }
}

impl Drop for Count {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A share of something limited (one of a Function's concurrent requests,
/// megabytes of the memory pool), held until dropped: on every outcome of
/// a request, a timeout or a panic included.
struct Reservation {
    held: Arc<AtomicU64>,
    amount: u64,
}

impl Reservation {
    /// Takes `amount` of `held` when that keeps it within `limit`; what is
    /// held already when it would not.
    fn take(held: &Arc<AtomicU64>, amount: u64, limit: u64) -> Result<Reservation, u64> {
        held.try_update(Ordering::SeqCst, Ordering::SeqCst, |now| {
            now.checked_add(amount).filter(|after| *after <= limit)
        })
        .map(|_| Reservation { held: held.clone(), amount })
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.held.fetch_sub(self.amount, Ordering::SeqCst);
    }
}

/// What the configuration was last loaded from: the file's text and the
/// modification times of the components it names, so a component replaced
/// at the same path is loaded again too.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Stamp {
    text: [u8; 32],
    components: Vec<Option<SystemTime>>,
}

fn main() -> Result<(), String> {
    let config_path = PathBuf::from(std::env::var("FUNCTIONS_CONFIG").map_err(|_| "FUNCTIONS_CONFIG is not set")?);
    let listen = std::env::var("LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".to_string());
    // Unset: no metrics are served.
    let metrics_listen = std::env::var("METRICS_LISTEN").ok();
    // Unset: no memory guard (the tests).
    let memory_pool_mb = std::env::var("MEMORY_POOL_MB")
        .ok()
        .map(|text| text.parse::<u64>().ok().filter(|mb| *mb > 0).ok_or_else(|| format!("MEMORY_POOL_MB {text:?} is not a positive number")))
        .transpose()?;
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| e.to_string())?;
    runtime.block_on(serve(config_path, listen, metrics_listen, memory_pool_mb))
}

async fn serve(
    config_path: PathBuf,
    listen: String,
    metrics_listen: Option<String>,
    memory_pool_mb: Option<u64>,
) -> Result<(), String> {
    let mut engine_config = wasmtime::Config::new();
    engine_config.epoch_interruption(true);
    let engine = Engine::new(&engine_config).map_err(|e| e.to_string())?;
    let mut linker = Linker::new(&engine);
    // All of WASI p2, since a language's standard library imports more than
    // the `wasi:http/proxy` world (Rust's reads `wasi:cli/environment`). Each
    // instance's WasiCtx takes the rest away: no preopened directories, so
    // no files, and no sockets.
    wasmtime_wasi::p2::add_to_linker_async(&mut linker).map_err(|e| e.to_string())?;
    wasmtime_wasi_http::p2::add_only_http_to_linker_async(&mut linker).map_err(|e| e.to_string())?;
    let runner = Arc::new(Runner {
        engine,
        linker,
        functions: RwLock::new(Arc::new(BTreeMap::new())),
        node_addresses: RwLock::new(Arc::new(Vec::new())),
        in_flight: Arc::new(AtomicUsize::new(0)),
        connections: Arc::new(AtomicUsize::new(0)),
        loaded: AtomicBool::new(false),
        metrics: Arc::new(metrics::Metrics::default()),
        memory_pool_mb,
        memory_reserved: Arc::new(AtomicU64::new(0)),
    });
    if let Some(address) = metrics_listen {
        let listener = TcpListener::bind(&address).await.map_err(|e| format!("cannot listen on {address}: {e}"))?;
        log(serde_json::json!({ "msg": "serving metrics", "address": address }));
        tokio::spawn(metrics::serve(listener, runner.metrics.clone()));
    }

    let ticker = runner.engine.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(TICK);
        ticker.increment_epoch();
    });

    // Loading never waits for a fetch: a component that arrives changes the
    // stamp, and the next look loads it.
    let mut stamp = refresh(&runner, &config_path, None);
    let watcher = runner.clone();
    let watched = config_path.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(RELOAD_INTERVAL).await;
            stamp = refresh(&watcher, &watched, stamp);
        }
    });
    let fetched = config_path.clone();
    tokio::spawn(async move {
        let mut fetcher = fetch::Fetcher::default();
        loop {
            if let Ok(config) = std::fs::read_to_string(&fetched).map_err(|e| e.to_string()).and_then(|text| config::parse(&text)) {
                fetcher.fetch_missing(&config).await;
                fetcher.remove_unnamed(&config);
            }
            tokio::time::sleep(RELOAD_INTERVAL).await;
        }
    });

    let listener = TcpListener::bind(&listen).await.map_err(|e| format!("cannot listen on {listen}: {e}"))?;
    log(serde_json::json!({ "msg": "listening", "address": listen }));
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| format!("cannot handle SIGTERM: {e}"))?;
    let (stopping, stop) = tokio::sync::watch::channel(false);
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            _ = terminate.recv() => break,
        };
        let (client, _) = match accepted {
            Ok(accepted) => accepted,
            Err(e) => {
                log(serde_json::json!({ "msg": "cannot accept a connection", "error": e.to_string() }));
                continue;
            }
        };
        let runner = runner.clone();
        let mut stop = stop.clone();
        tokio::spawn(async move {
            let _connection = Count::new(&runner.connections);
            let service = service_fn(move |req| {
                let runner = runner.clone();
                async move { Ok::<_, Infallible>(handle(&runner, req).await) }
            });
            let connection = http1::Builder::new().keep_alive(true).serve_connection(TokioIo::new(client), service);
            tokio::pin!(connection);
            // A client that goes away mid-response is no error of ours.
            tokio::select! {
                _ = connection.as_mut() => {}
                // Every receiver is cloned before the one send, so a
                // change is the SIGTERM.
                _ = stop.changed() => {
                    // Finishes the response in flight, then closes the
                    // connection instead of keeping it alive.
                    connection.as_mut().graceful_shutdown();
                    let _ = connection.as_mut().await;
                }
            }
        });
    }
    // SIGTERM: no new connections, and the open ones end after their
    // response in flight, within SHUTDOWN_GRACE.
    drop(listener);
    log(serde_json::json!({
        "msg": "stopping",
        "requests": runner.in_flight.load(Ordering::SeqCst),
        "connections": runner.connections.load(Ordering::SeqCst),
    }));
    let _ = stopping.send(true);
    let deadline = Instant::now() + SHUTDOWN_GRACE;
    while runner.connections.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    log(serde_json::json!({ "msg": "stopped", "connections": runner.connections.load(Ordering::SeqCst) }));
    Ok(())
}

/// One look at the configuration: loads it again if its text or one of its
/// components changed since `last`. Fetching the missing components and
/// removing the ones no Function names is a task of its own (fetch.rs), so
/// a slow fetch never holds up a change to another Function.
fn refresh(runner: &Runner, path: &Path, last: Option<Stamp>) -> Option<Stamp> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) => {
            log(serde_json::json!({ "msg": "cannot read the configuration", "path": path, "error": e.to_string() }));
            return last;
        }
    };
    let parsed = config::parse(&text);
    reload(runner, &text, parsed, last)
}

/// Loads the configuration again when its text or one of its components
/// changed since `last`. A Function whose component cannot be loaded keeps
/// its last component, with its new settings.
fn reload(runner: &Runner, text: &str, parsed: Result<config::Config, String>, last: Option<Stamp>) -> Option<Stamp> {
    let components = parsed.as_ref().map_or_else(
        |_| Vec::new(),
        |config| {
            let modified = |path: &Path| std::fs::metadata(path).and_then(|m| m.modified()).ok();
            config.functions.values().map(|function| modified(&function.component)).collect()
        },
    );
    let stamp = Stamp { text: Sha256::digest(text.as_bytes()).into(), components };
    if last.as_ref() == Some(&stamp) {
        return last;
    }
    let config = match parsed {
        Ok(config) => config,
        Err(e) => {
            log(serde_json::json!({ "msg": "configuration refused", "error": e }));
            return Some(stamp);
        }
    };
    let previous = runner.functions.read().expect("lock").clone();
    // Compiled components by digest: one compilation for every Function
    // running the same component, and none for one that did not change.
    let mut compiled: HashMap<[u8; 32], ProxyPre<Instance>> =
        previous.values().map(|loaded| (loaded.digest, loaded.pre.clone())).collect();
    let functions: Functions = config
        .functions
        .into_iter()
        .filter_map(|(id, function)| {
            let running = previous.get(&id).map_or_else(|| Arc::new(AtomicU64::new(0)), |kept| kept.running.clone());
            match load(runner, &function, &mut compiled, running.clone()) {
                Ok(loaded) => Some((id, Arc::new(loaded))),
                Err(e) => {
                    log(serde_json::json!({ "msg": "cannot load the function", "function": id, "error": e }));
                    previous.get(&id).map(|kept| (id, Arc::new(loaded(&function, kept.pre.clone(), kept.digest, running))))
                }
            }
        })
        .collect();
    log(serde_json::json!({ "msg": "configuration loaded", "functions": functions.len() }));
    // A Function no longer configured drops its series.
    let named: Vec<(String, Option<String>)> =
        functions.iter().map(|(id, loaded)| (id.clone(), loaded.config.project_id.clone())).collect();
    runner.metrics.keep(&named);
    *runner.node_addresses.write().expect("lock") = Arc::new(config.node_addresses);
    *runner.functions.write().expect("lock") = Arc::new(functions);
    runner.loaded.store(true, Ordering::SeqCst);
    Some(stamp)
}

/// Loads the Function's component, compiling it unless `compiled` has it.
fn load(
    runner: &Runner,
    function: &config::FunctionConfig,
    compiled: &mut HashMap<[u8; 32], ProxyPre<Instance>>,
    running: Arc<AtomicU64>,
) -> Result<Loaded, String> {
    let bytes = std::fs::read(&function.component).map_err(|e| format!("{}: {e}", function.component.display()))?;
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    if let Some(named) = function.digest.as_deref().and_then(config::digest_hex) {
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        if hex != named {
            // Removed, so that it is fetched again.
            let _ = std::fs::remove_file(&function.component);
            return Err(format!("{} is sha256:{hex}, not the Function's sha256:{named}", function.component.display()));
        }
    }
    let pre = match compiled.get(&digest) {
        Some(pre) => pre.clone(),
        None => {
            let component = Component::new(&runner.engine, &bytes).map_err(|e| format!("{e:?}"))?;
            let instance_pre = runner.linker.instantiate_pre(&component).map_err(|e| format!("{e:?}"))?;
            let pre = ProxyPre::new(instance_pre).map_err(|e| format!("not a wasi:http/proxy component: {e:?}"))?;
            compiled.insert(digest, pre.clone());
            pre
        }
    };
    Ok(loaded(function, pre, digest, running))
}

/// A Function ready to serve with these settings and this component.
fn loaded(function: &config::FunctionConfig, pre: ProxyPre<Instance>, digest: [u8; 32], running: Arc<AtomicU64>) -> Loaded {
    Loaded { config: function.clone(), digest, pre, origins: Arc::new(function.origins.clone()), running }
}

/// Admits a request of the Function, or answers it at once without running
/// it (decision 227): 429 when the Function already runs its `concurrency`
/// requests here, the customer's own limit; 503 when the runner's memory
/// pool has no room for its `memoryMb`, the platform's capacity. A refused
/// request is counted and logged, not billed. The reservations are held
/// until the request's instance is done.
fn admit(runner: &Runner, id: &str, function: &Loaded) -> Result<(Reservation, Option<Reservation>), Response<HyperOutgoingBody>> {
    let concurrency = function.config.concurrency;
    let slot = Reservation::take(&function.running, 1, concurrency).map_err(|running| {
        runner.metrics.refused(id, metrics::Refusal::Concurrency);
        log(serde_json::json!({
            "msg": "refused",
            "function": id,
            "reason": metrics::Refusal::Concurrency.reason(),
            "running": running,
            "concurrency": concurrency,
        }));
        refusal(
            StatusCode::TOO_MANY_REQUESTS,
            &format!("Too many requests: this function runs at most {concurrency} at once (its concurrency).\n"),
        )
    })?;
    let memory_mb = function.config.memory_mb;
    let memory = runner
        .memory_pool_mb
        .map(|pool_mb| {
            Reservation::take(&runner.memory_reserved, memory_mb, pool_mb).map_err(|reserved_mb| {
                runner.metrics.refused(id, metrics::Refusal::RunnerFull);
                log(serde_json::json!({
                    "msg": "refused",
                    "function": id,
                    "reason": metrics::Refusal::RunnerFull.reason(),
                    "memoryMb": memory_mb,
                    "reservedMb": reserved_mb,
                    "poolMb": pool_mb,
                }));
                refusal(StatusCode::SERVICE_UNAVAILABLE, "The function runner is busy; try again in a second.\n")
            })
        })
        .transpose()?;
    Ok((slot, memory))
}

async fn handle(runner: &Arc<Runner>, mut req: Request<Incoming>) -> Response<HyperOutgoingBody> {
    let id = req.headers().get(FUNCTION_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned);
    // The kubelet's probes; Traefik always names a Function. Ready once a
    // configuration has loaded, alive as long as it answers.
    match (id.is_none(), req.uri().path()) {
        (true, "/healthz") if runner.loaded.load(Ordering::SeqCst) => return plain(StatusCode::OK, "ok\n"),
        (true, "/healthz") => return plain(StatusCode::SERVICE_UNAVAILABLE, "No configuration has loaded.\n"),
        (true, "/livez") => return plain(StatusCode::OK, "ok\n"),
        _ => {}
    }
    let function = id.as_ref().and_then(|id| runner.functions.read().expect("lock").get(id).cloned());
    let (Some(id), Some(function)) = (id, function) else {
        return plain(StatusCode::NOT_FOUND, "No such function.\n");
    };
    req.headers_mut().remove(FUNCTION_HEADER);
    let admitted = match admit(runner, &id, &function) {
        Ok(admitted) => admitted,
        Err(refused) => return refused,
    };
    let in_flight = Count::new(&runner.in_flight);
    let scheme = match req.headers().get("x-forwarded-proto").map(|v| v.as_bytes()) {
        Some(b"https") => Scheme::Https,
        _ => Scheme::Http,
    };

    let started = Instant::now();
    let cpu_ticks = Arc::new(AtomicU64::new(0));
    let stdout = output::CappedOutput::new(OUTPUT_CAPACITY);
    let stderr = output::CappedOutput::new(OUTPUT_CAPACITY);
    let env: Vec<(&String, &String)> = function.config.env.iter().collect();
    let wasi = WasiCtx::builder()
        .envs(&env)
        .stdout(stdout.clone())
        .stderr(stderr.clone())
        .allow_tcp(false)
        .allow_udp(false)
        .allow_ip_name_lookup(false)
        .socket_addr_check(|_, _| Box::pin(async { false }))
        .build();
    let limits = StoreLimitsBuilder::new().memory_size((function.config.memory_mb as usize) << 20).build();
    let node_addresses = runner.node_addresses.read().expect("lock").clone();
    let hooks = send::Hooks { origins: function.origins.clone(), node_addresses };
    let mut store = Store::new(
        &runner.engine,
        Instance { wasi, http: WasiHttpCtx::new(), table: ResourceTable::new(), hooks, limits },
    );
    store.limiter(|instance| &mut instance.limits);
    // Every tick the guest runs through counts towards its CPU budget; time
    // spent waiting on the network does not run the guest and costs at most
    // one tick per wait. Yielding each tick keeps one busy function from
    // holding a thread.
    store.set_epoch_deadline(1);
    let counted = cpu_ticks.clone();
    let budget = function.config.cpu_ms;
    store.epoch_deadline_callback(move |_| {
        let used = counted.fetch_add(1, Ordering::Relaxed) + 1;
        Ok(if used > budget { UpdateDeadline::Interrupt } else { UpdateDeadline::Yield(1) })
    });

    let (sender, receiver) = tokio::sync::oneshot::channel();
    // The guest's answer passes through a task of its own on its way to the
    // client, which tells the request's log line its status: that line is
    // written when the instance is done, also when the client has gone away
    // and this future with it.
    let (status_known, status) = tokio::sync::oneshot::channel();
    let (answered, answer) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let received = receiver.await;
        let _ = status_known.send(answered_status(&received));
        let _ = answered.send(received);
    });
    let incoming = store.data_mut().http().new_incoming_request(scheme, req);
    let outparam = store.data_mut().http().new_response_outparam(sender);
    let (incoming, outparam) = match (incoming, outparam) {
        (Ok(incoming), Ok(outparam)) => (incoming, outparam),
        _ => {
            runner.metrics.request(&id, function.config.project_id.as_deref(), 0);
            return plain(StatusCode::BAD_REQUEST, "Bad request.\n");
        }
    };
    let pre = function.pre.clone();
    let deadline = Duration::from_millis(function.config.timeout_ms);
    let metrics = runner.metrics.clone();
    let project = function.config.project_id.clone();
    let task = tokio::spawn(async move {
        let run = async {
            let proxy = pre.instantiate_async(&mut store).await?;
            proxy.wasi_http_incoming_handler().call_handle(&mut store, incoming, outparam).await
        };
        let outcome = match tokio::time::timeout(deadline, run).await {
            Ok(Ok(())) => Outcome::Done,
            Ok(Err(e)) if cpu_ticks.load(Ordering::Relaxed) > budget => Outcome::Failed(format!("used up its CPU budget of {budget} ms: {e}")),
            Ok(Err(e)) => Outcome::Failed(format!("{e:?}")),
            Err(_) => Outcome::TimedOut,
        };
        drop(store);
        drop(admitted);
        // Every outcome is a request, billed with the ticks it ran through.
        metrics.request(&id, project.as_deref(), cpu_ticks.load(Ordering::Relaxed));
        // The store is gone, so the guest's sender was used or dropped and
        // this does not wait. No answer of the guest's: the status the
        // client gets for this outcome.
        let status = status.await.ok().flatten().unwrap_or_else(|| outcome.status_unanswered());
        log(serde_json::json!({
            "msg": "request",
            "function": id,
            "status": status.as_u16(),
            "ms": started.elapsed().as_millis() as u64,
            "cpuMs": cpu_ticks.load(Ordering::Relaxed),
            "outcome": outcome.describe(),
        }));
        log_output(&id, "stdout", stdout.contents());
        log_output(&id, "stderr", stderr.contents());
        drop(in_flight);
        outcome
    });

    match answer.await {
        Ok(Ok(Ok(response))) => response,
        Ok(Ok(Err(code))) => plain(FAILED_STATUS, &format!("The function failed: {code:?}\n")),
        // The guest never answered: its store, and the sender with it, is gone.
        _ => match task.await {
            Ok(outcome @ Outcome::TimedOut) => plain(outcome.status_unanswered(), "The function took too long.\n"),
            _ => plain(FAILED_STATUS, "The function sent no response.\n"),
        },
    }
}

/// What a client gets when the guest fails instead of answering.
const FAILED_STATUS: StatusCode = StatusCode::BAD_GATEWAY;

/// The status of what the guest handed over: its response's, the failure's
/// when it handed over an error, none when it never answered.
fn answered_status<E, R>(received: &Result<Result<Response<HyperOutgoingBody>, E>, R>) -> Option<StatusCode> {
    match received {
        Ok(Ok(response)) => Some(response.status()),
        Ok(Err(_)) => Some(FAILED_STATUS),
        Err(_) => None,
    }
}

enum Outcome {
    Done,
    Failed(String),
    TimedOut,
}

impl Outcome {
    fn describe(&self) -> String {
        match self {
            Outcome::Done => "done".to_string(),
            Outcome::Failed(error) => format!("failed: {error}"),
            Outcome::TimedOut => "timed out".to_string(),
        }
    }

    /// The status a client gets when the guest never answered.
    fn status_unanswered(&self) -> StatusCode {
        match self {
            Outcome::TimedOut => StatusCode::GATEWAY_TIMEOUT,
            Outcome::Done | Outcome::Failed(_) => FAILED_STATUS,
        }
    }
}

fn plain(status: StatusCode, text: &str) -> Response<HyperOutgoingBody> {
    let body = Full::new(Bytes::from(text.to_string())).map_err(|never: Infallible| match never {}).boxed_unsync();
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .header("cache-control", "no-store")
        .body(body)
        .expect("a valid response")
}

/// A refusal before the request ran: the client may try again in a second.
fn refusal(status: StatusCode, text: &str) -> Response<HyperOutgoingBody> {
    let mut response = plain(status, text);
    response.headers_mut().insert(RETRY_AFTER, HeaderValue::from_static("1"));
    response
}

pub(crate) fn log(entry: serde_json::Value) {
    eprintln!("{entry}");
}

/// The function's own output, a log line per line, marked with its id so the
/// Project's log stream can pick it out, and how much was dropped past the cap.
fn log_output(id: &str, stream: &str, (kept, dropped): (Bytes, u64)) {
    String::from_utf8_lossy(&kept)
        .lines()
        .for_each(|line| log(serde_json::json!({ "function": id, "stream": stream, "line": line })));
    if dropped > 0 {
        log(serde_json::json!({ "function": id, "stream": stream, "droppedBytes": dropped }));
    }
}
