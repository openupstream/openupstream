//! End to end: the runner binary serving the example `site-router` and the
//! test guest `misbehave` (tests/guests), with a stand-in for a Bucket's
//! website endpoint. `./test.sh` builds both components and sets
//! `SITE_ROUTER_WASM` and `MISBEHAVE_WASM`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A running runner, killed when dropped.
struct Runner {
    child: Child,
    directory: PathBuf,
    address: SocketAddr,
    metrics: SocketAddr,
    config: PathBuf,
    log: Arc<Mutex<String>>,
}

impl Drop for Runner {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

impl Runner {
    fn start(config: &serde_json::Value) -> Runner {
        Runner::start_with_text(&config.to_string())
    }

    fn start_with_text(config: &str) -> Runner {
        Runner::start_with_env(config, &[])
    }

    fn start_with_env(config: &str, env: &[(&str, &str)]) -> Runner {
        let directory = std::env::temp_dir().join(format!("function-runner-test-{}", free_port()));
        std::fs::create_dir_all(&directory).unwrap();
        let config_path = directory.join("functions.json");
        std::fs::write(&config_path, config).unwrap();
        let address: SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
        let metrics: SocketAddr = format!("127.0.0.1:{}", free_port()).parse().unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_function-runner"))
            .env("FUNCTIONS_CONFIG", &config_path)
            .env("LISTEN", address.to_string())
            .env("METRICS_LISTEN", metrics.to_string())
            .envs(env.iter().copied())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let log = Arc::new(Mutex::new(String::new()));
        let stderr = child.stderr.take().unwrap();
        let sink = log.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                sink.lock().unwrap().push_str(&format!("{line}\n"));
            }
        });
        let runner = Runner { child, directory, address, metrics, config: config_path, log };
        runner.wait_for(|log| log.contains("\"listening\""), "the runner to listen");
        runner
    }

    fn wait_for(&self, condition: impl Fn(&str) -> bool, what: &str) {
        let start = Instant::now();
        while !condition(&self.log.lock().unwrap()) {
            assert!(start.elapsed() < Duration::from_secs(30), "waited too long for {what}; log:\n{}", self.log());
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The metrics port's answer to `GET path`.
    fn scrape(&self, path: &str) -> Answer {
        let mut stream = TcpStream::connect(self.metrics).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(stream, "GET {path} HTTP/1.1\r\nHost: runner\r\nConnection: close\r\n\r\n").unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        let status = raw.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        Answer { status, raw }
    }

    /// A series' value on the metrics port; 0 when it is not there.
    fn metric(&self, series: &str) -> u64 {
        let body = self.scrape("/metrics").body();
        body.lines()
            .find_map(|line| line.strip_prefix(series).and_then(|rest| rest.strip_prefix(' ')))
            .and_then(|value| value.parse().ok())
            .unwrap_or(0)
    }

    fn log(&self) -> String {
        self.log.lock().unwrap().clone()
    }

    fn get(&self, function: &str, path: &str) -> Answer {
        self.request(function, "GET", path, "")
    }

    fn request(&self, function: &str, method: &str, path: &str, body: &str) -> Answer {
        let mut stream = TcpStream::connect(self.address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: www.example.test\r\nx-oup-function: {function}\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        let status = raw.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        Answer { status, raw }
    }
}

#[derive(Debug)]
struct Answer {
    status: u16,
    raw: String,
}

impl Answer {
    /// The body, with a chunked transfer coding undone.
    fn body(&self) -> String {
        let body = self.raw.split_once("\r\n\r\n").map_or("", |(_, body)| body);
        if !self.header("transfer-encoding").is_some_and(|v| v.eq_ignore_ascii_case("chunked")) {
            return body.to_string();
        }
        let mut rest = body;
        let mut decoded = String::new();
        while let Some((size, after)) = rest.split_once("\r\n") {
            let size = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
            if size == 0 {
                break;
            }
            decoded.push_str(&after[..size]);
            rest = &after[size + 2..];
        }
        decoded
    }

    fn header(&self, name: &str) -> Option<String> {
        let head = self.raw.split("\r\n\r\n").next().unwrap_or_default();
        head.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim().to_string())
        })
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn component(variable: &str) -> String {
    std::env::var(variable).unwrap_or_else(|_| panic!("{variable} is not set; run ./test.sh"))
}

/// A stand-in for a Bucket's website endpoint: a few files, the `Host` it was
/// asked for echoed in `x-seen-host`, 404 for everything else.
fn origin() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming().map_while(Result::ok) {
            std::thread::spawn(move || serve_file(stream));
        }
    });
    address
}

fn serve_file(mut stream: TcpStream) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut request_line = String::new();
    reader.read_line(&mut request_line).unwrap();
    let headers: Vec<String> = reader
        .lines()
        .map_while(Result::ok)
        .take_while(|line| !line.is_empty())
        .collect();
    let host = headers
        .iter()
        .find_map(|h| h.strip_prefix("host: ").or_else(|| h.strip_prefix("Host: ")))
        .unwrap_or("")
        .to_string();
    let path = request_line.split(' ').nth(1).unwrap_or("/");
    let (status, body) = match path {
        "/de/index.html" => ("200 OK", "<h1>Startseite</h1>"),
        "/index.html" => ("200 OK", "<div id=app></div>"),
        "/posts/de/index.html" => ("200 OK", "<h1>Analysen</h1>"),
        "/assets/app.js" => ("200 OK", "console.log(1)"),
        _ => ("404 Not Found", "NoSuchKey"),
    };
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nx-seen-host: {host}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn site_rules() -> String {
    serde_json::json!({
        "routes": {"/": "/de/index.html", "/profile": "/index.html"},
        "redirects": {"/posts": "/posts/de"},
        "pages": {"/posts": ["de"]},
        "hubs": ["/projekte"],
        "notFound": [{"prefix": "/", "href": "/", "label": "Projectmatch"}]
    })
    .to_string()
}

fn config(origin: SocketAddr) -> serde_json::Value {
    serde_json::json!({
        "functions": {
            "site": {
                "component": component("SITE_ROUTER_WASM"),
                "env": {"SITE_RULES": site_rules()},
                "origins": {"site": {"address": origin.to_string(), "host": "bucket-1.web.garage"}}
            },
            "misbehave": {
                "component": component("MISBEHAVE_WASM"),
                "memoryMb": 32,
                "cpuMs": 100,
                "timeoutMs": 1000,
                "env": {"GREETING": "hi"},
                "origins": {"site": {"address": origin.to_string()}}
            }
        }
    })
}

#[test]
fn routes_a_site_through_its_bucket() {
    let runner = Runner::start(&config(origin()));

    let home = runner.get("site", "/");
    assert_eq!(home.status, 200, "{home:?}");
    assert!(home.raw.contains("<h1>Startseite</h1>"));
    assert_eq!(home.header("x-seen-host").as_deref(), Some("bucket-1.web.garage"), "the Bucket is picked by Host");

    assert!(runner.get("site", "/profile").raw.contains("<div id=app>"));
    assert!(runner.get("site", "/posts/de").raw.contains("<h1>Analysen</h1>"));
    assert!(runner.get("site", "/assets/app.js").raw.contains("console.log(1)"));

    let slash = runner.get("site", "/profile/");
    assert_eq!((slash.status, slash.header("location").as_deref()), (301, Some("/profile")));
    let posts = runner.get("site", "/posts");
    assert_eq!((posts.status, posts.header("location").as_deref()), (301, Some("/posts/de")));

    let missing = runner.get("site", "/nope");
    assert_eq!(missing.status, 404);
    assert!(missing.raw.contains("Projectmatch"), "{missing:?}");
    let ungenerated = runner.get("site", "/projekte/gone-1");
    assert_eq!(ungenerated.status, 404, "the Bucket's 404 for a page never generated");

    // The request's log line has the status the client got (decision 236).
    runner.wait_for(|log| log.contains(r#""msg":"request","outcome":"done","status":200"#), "an answer's status in the log");
    runner.wait_for(|log| log.contains(r#""msg":"request","outcome":"done","status":301"#), "a redirect's status in the log");
    runner.wait_for(|log| log.contains(r#""msg":"request","outcome":"done","status":404"#), "the Bucket's 404 in the log");
}

#[test]
fn passes_requests_and_environment_but_not_the_function_header() {
    let runner = Runner::start(&config(origin()));
    assert_eq!(runner.get("nobody", "/").status, 404);
    assert!(runner.get("misbehave", "/env").body() == "hi");
    assert!(runner.get("misbehave", "/headers").raw.contains("function header seen: false"));
    assert!(runner.request("misbehave", "POST", "/echo", "ping pong").body() == "ping pong");

    assert!(runner.get("misbehave", "/log").raw.contains("logged"));
    let shout = runner.get("misbehave", "/shout");
    assert_eq!((shout.status, shout.body().as_str()), (200, "shouted\n"), "200 KB of output past the 64 KiB kept");
    runner.wait_for(|log| log.contains(r#""droppedBytes":134464"#), "the dropped output counted");
    runner.wait_for(
        |log| log.contains(r#""function":"misbehave","line":"a line on stdout","stream":"stdout""#),
        "the function's output in the log",
    );
}

#[test]
fn stops_a_function_that_uses_up_its_cpu_memory_or_time() {
    let runner = Runner::start(&config(origin()));

    let started = Instant::now();
    assert_eq!(runner.get("misbehave", "/spin").status, 502);
    assert!(started.elapsed() < Duration::from_secs(1), "stopped by the CPU budget, before the deadline");
    runner.wait_for(|log| log.contains("used up its CPU budget of 100 ms"), "the CPU budget in the log");
    runner.wait_for(
        |log| log.lines().any(|line| line.contains("used up its CPU budget") && line.ends_with(r#""status":502}"#)),
        "the 502 of a used-up budget in the log",
    );

    assert_eq!(runner.get("misbehave", "/grow").status, 502, "256 MB is above its 32 MB");

    let started = Instant::now();
    assert_eq!(runner.get("misbehave", "/sleep").status, 504);
    let waited = started.elapsed();
    assert!(waited >= Duration::from_millis(900) && waited < Duration::from_secs(3), "{waited:?}");
    runner.wait_for(|log| log.contains(r#""outcome":"timed out","status":504"#), "the 504 of a timeout in the log");

    assert!(runner.get("misbehave", "/env").body() == "hi", "the runner keeps serving");
}

#[test]
fn keeps_functions_off_private_addresses_and_cluster_names() {
    let origin = origin();
    let runner = Runner::start(&config(origin));

    let by_name = runner.get("misbehave", "/fetch?url=http://site/index.html");
    assert!(by_name.raw.contains("status 200"), "its own origin, by name: {by_name:?}");

    for (url, error) in [
        (format!("http://{origin}/index.html"), "DestinationIpProhibited"),
        ("http://localhost/".to_string(), "DestinationNotFound"), // a single label, never looked up
        ("http://169.254.169.254/latest/meta-data".to_string(), "DestinationIpProhibited"),
        ("http://kubernetes/".to_string(), "DestinationNotFound"),
        ("http://site:8080/".to_string(), "DestinationNotFound"),
    ] {
        let answer = runner.get("misbehave", &format!("/fetch?url={url}"));
        assert!(answer.raw.contains(error), "{url}: {answer:?}");
    }
}

#[test]
fn picks_up_a_changed_configuration() {
    let origin = origin();
    let runner = Runner::start(&config(origin));
    assert_eq!(runner.get("again", "/env").status, 404);

    let mut changed = config(origin);
    changed["functions"]["again"] = changed["functions"]["misbehave"].clone();
    changed["functions"]["again"]["env"]["GREETING"] = "hello again".into();
    std::thread::sleep(Duration::from_millis(1100)); // a new modification time
    std::fs::write(&runner.config, changed.to_string()).unwrap();
    runner.wait_for(|log| log.matches("configuration loaded").count() >= 2, "the reload");

    assert!(runner.get("again", "/env").body() == "hello again");

    std::fs::write(&runner.config, "{not json").unwrap();
    runner.wait_for(|log| log.contains("configuration refused"), "the refusal");
    assert!(runner.get("again", "/env").body() == "hello again", "a broken file keeps the last good one");
}

#[test]
fn loads_a_component_replaced_at_the_same_path() {
    let origin = origin();
    let mut config = config(origin);
    let path = std::env::temp_dir().join(format!("function-runner-swap-{}.wasm", free_port()));
    std::fs::copy(component("MISBEHAVE_WASM"), &path).unwrap();
    config["functions"]["swap"] = serde_json::json!({ "component": path.to_str().unwrap() });
    let runner = Runner::start(&config);
    assert_eq!(runner.get("swap", "/env").status, 200, "misbehave answers /env");

    std::fs::copy(component("SITE_ROUTER_WASM"), &path).unwrap();
    runner.wait_for(|log| log.matches("configuration loaded").count() >= 2, "the reload");
    assert_eq!(runner.get("swap", "/env").status, 500, "site-router without SITE_RULES");
    let _ = std::fs::remove_file(&path);
}

fn probe(runner: &Runner, path: &str) -> String {
    let mut stream = TcpStream::connect(runner.address).unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").unwrap();
    let mut raw = String::new();
    stream.read_to_string(&mut raw).unwrap();
    raw
}

#[test]
fn answers_the_health_probes_without_a_function() {
    let runner = Runner::start(&config(origin()));
    for path in ["/healthz", "/livez"] {
        let raw = probe(&runner, path);
        assert!(raw.starts_with("HTTP/1.1 200") && raw.ends_with("ok\n"), "{path}: {raw}");
    }
}

#[test]
fn is_not_ready_until_a_configuration_loads() {
    let runner = Runner::start_with_text("{not json");
    assert!(probe(&runner, "/healthz").starts_with("HTTP/1.1 503"), "not ready");
    assert!(probe(&runner, "/livez").starts_with("HTTP/1.1 200"), "but alive");

    std::fs::write(&runner.config, config(origin()).to_string()).unwrap();
    runner.wait_for(|log| log.contains("configuration loaded"), "the fixed configuration");
    assert!(probe(&runner, "/healthz").starts_with("HTTP/1.1 200"), "ready now");
}

#[test]
fn lets_running_requests_finish_on_sigterm() {
    let mut runner = Runner::start(&config(origin()));
    let address = runner.address;
    // An idle keep-alive connection, as Traefik keeps them: it must not hold
    // the runner up until the grace period ends.
    let mut idle = TcpStream::connect(address).unwrap();
    write!(idle, "GET /env HTTP/1.1\r\nHost: x\r\nx-oup-function: misbehave\r\n\r\n").unwrap();
    let mut first = [0u8; 512];
    let _ = idle.read(&mut first).unwrap();
    let slow = std::thread::spawn(move || {
        let mut stream = TcpStream::connect(address).unwrap();
        write!(stream, "GET /sleep HTTP/1.1\r\nHost: x\r\nx-oup-function: misbehave\r\nConnection: close\r\n\r\n").unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        raw
    });
    std::thread::sleep(Duration::from_millis(300));
    let pid = runner.child.id().to_string();
    assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());

    let answer = slow.join().unwrap();
    assert!(answer.starts_with("HTTP/1.1 504"), "the running request ran to its deadline: {answer}");
    assert!(answer.ends_with("The function took too long.\n"), "its whole body: {answer}");
    assert!(answer.to_ascii_lowercase().contains("connection: close"), "and the connection closes: {answer}");
    let start = Instant::now();
    let status = loop {
        if let Some(status) = runner.child.try_wait().unwrap() {
            break status;
        }
        assert!(start.elapsed() < Duration::from_secs(5), "the runner did not exit");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success(), "{status:?}");
    assert!(runner.log().contains(r#""msg":"stopping","requests":1"#), "{}", runner.log());
}

/// A stand-in for the control plane's components port: serves `body` at
/// `/components/<project>/<digest>` while it is set, 503 before; counts the
/// requests.
struct Components {
    address: SocketAddr,
    body: Arc<Mutex<Option<Vec<u8>>>>,
    requests: Arc<Mutex<Vec<String>>>,
}

impl Components {
    fn start(body: Option<Vec<u8>>) -> Components {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = Arc::new(Mutex::new(body));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let (served, seen) = (body.clone(), requests.clone());
        std::thread::spawn(move || {
            for mut stream in listener.incoming().map_while(Result::ok) {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                let _: Vec<String> = (&mut reader).lines().map_while(Result::ok).take_while(|l| !l.is_empty()).collect();
                let path = request_line.split(' ').nth(1).unwrap_or("/").to_string();
                seen.lock().unwrap().push(path);
                let answer = served.lock().unwrap().clone();
                let _ = match answer {
                    Some(bytes) => {
                        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/wasm\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len())
                            .and_then(|_| stream.write_all(&bytes))
                    }
                    None => write!(stream, "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                };
            }
        });
        Components { address, body, requests }
    }

    fn url(&self) -> String {
        format!("http://{}/components", self.address)
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

const PROJECT: &str = "11111111-1111-4111-8111-111111111111";

/// A configuration with one Function, `fetched`, running the component of
/// `digest`, which the runner has to fetch into `directory`.
fn fetching_config(components: &Components, directory: &std::path::Path, hex: &str) -> serde_json::Value {
    serde_json::json!({
        "componentsUrl": components.url(),
        "functions": {
            "fetched": {
                "component": directory.join(PROJECT).join(format!("{hex}.wasm")),
                "digest": format!("sha256:{hex}"),
                "projectId": PROJECT,
                "env": {"GREETING": "fetched"}
            }
        }
    })
}

fn components_directory() -> PathBuf {
    std::env::temp_dir().join(format!("function-runner-components-{}", free_port()))
}

#[test]
fn fetches_a_missing_component_and_serves_it() {
    let bytes = std::fs::read(component("MISBEHAVE_WASM")).unwrap();
    let hex = sha256_hex(&bytes);
    let components = Components::start(Some(bytes.clone()));
    let directory = components_directory();
    // A component of a Function that is gone, left from before.
    std::fs::create_dir_all(directory.join(PROJECT)).unwrap();
    let stale = directory.join(PROJECT).join(format!("{}.wasm", "0".repeat(64)));
    std::fs::write(&stale, b"old").unwrap();

    let runner = Runner::start(&fetching_config(&components, &directory, &hex));
    runner.wait_for(|log| log.contains("\"component fetched\""), "the fetch");
    runner.wait_for(|log| log.contains(r#""functions":1,"msg":"configuration loaded""#), "the fetched component loaded");
    assert_eq!(runner.get("fetched", "/env").body(), "fetched");
    assert_eq!(components.requests.lock().unwrap().clone(), vec![format!("/components/{PROJECT}/sha256:{hex}")]);
    assert_eq!(std::fs::read(directory.join(PROJECT).join(format!("{hex}.wasm"))).unwrap(), bytes);
    assert!(!stale.exists(), "a component no Function names is removed");

    // The Function goes: its component goes too, and its directory with it.
    std::fs::write(&runner.config, r#"{"functions":{}}"#).unwrap();
    runner.wait_for(|log| log.matches("\"component removed\"").count() >= 2, "the removal");
    runner.wait_for(|_| !directory.join(PROJECT).exists(), "the empty directory removed");
    let _ = std::fs::remove_dir_all(directory);
}

#[test]
fn refuses_a_component_whose_bytes_do_not_match_its_digest() {
    let wanted = sha256_hex(&std::fs::read(component("MISBEHAVE_WASM")).unwrap());
    let components = Components::start(Some(std::fs::read(component("SITE_ROUTER_WASM")).unwrap()));
    let directory = components_directory();
    let runner = Runner::start(&fetching_config(&components, &directory, &wanted));
    runner.wait_for(|log| log.contains("cannot fetch the component") && log.contains("refused: its bytes are sha256:"), "the refusal");
    assert_eq!(runner.get("fetched", "/env").status, 404, "no Function without its component");
    assert!(!directory.join(PROJECT).join(format!("{wanted}.wasm")).exists(), "nothing written");
    let _ = std::fs::remove_dir_all(directory);
}

#[test]
fn tries_a_failed_fetch_again() {
    let bytes = std::fs::read(component("MISBEHAVE_WASM")).unwrap();
    let hex = sha256_hex(&bytes);
    let components = Components::start(None);
    let directory = components_directory();
    let runner = Runner::start(&fetching_config(&components, &directory, &hex));
    runner.wait_for(|log| log.contains("status 503"), "the failed fetch");
    assert_eq!(runner.get("fetched", "/env").status, 404);

    *components.body.lock().unwrap() = Some(bytes);
    runner.wait_for(|log| log.contains("\"component fetched\""), "the fetch tried again");
    runner.wait_for(|log| log.contains(r#""functions":1,"msg":"configuration loaded""#), "the component loaded");
    assert_eq!(runner.get("fetched", "/env").body(), "fetched");
    let attempts = components.requests.lock().unwrap().len();
    assert_eq!(attempts, 2, "once, then again after the retry interval, not on every reload");
    let _ = std::fs::remove_dir_all(directory);
}

#[test]
fn counts_each_functions_requests_and_cpu_on_the_metrics_port_only() {
    let mut config = config(origin());
    config["functions"]["misbehave"]["projectId"] = serde_json::json!("10000000-0000-4000-8000-000000000001");
    let runner = Runner::start(&config);
    let requests = r#"oup_function_requests_total{function="misbehave",project="10000000-0000-4000-8000-000000000001"}"#;
    let cpu = r#"oup_function_cpu_ms_total{function="misbehave",project="10000000-0000-4000-8000-000000000001"}"#;
    runner.wait_for(|log| log.contains("\"configuration loaded\""), "the configuration");
    assert_eq!(runner.metric(requests), 0);
    assert!(runner.scrape("/metrics").body().contains(&format!("{requests} 0\n")), "a configured Function's series starts at 0");

    assert_eq!(runner.get("misbehave", "/env").status, 200);
    assert_eq!(runner.get("misbehave", "/spin").status, 502);
    assert_eq!(runner.get("misbehave", "/sleep").status, 504);
    assert_eq!(runner.get("site", "/").status, 200);
    assert_eq!(runner.get("nobody", "/").status, 404);

    // A request is counted once its instance is done, which may be just after its response.
    let start = Instant::now();
    while runner.metric(requests) < 3 && start.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(runner.metric(requests), 3, "every outcome is a request");
    assert!(runner.metric(cpu) > 100, "the spin used up its 100 ms budget");
    assert_eq!(runner.metric(r#"oup_function_requests_total{function="site"}"#), 1);
    let text = runner.scrape("/metrics").body();
    assert!(!text.contains("nobody"), "no series for a Function that is not configured: {text}");
    assert!(text.contains("# TYPE oup_function_cpu_ms_total counter"));

    assert_eq!(runner.scrape("/other").status, 404);
    let on_request_port = runner.request("", "GET", "/metrics", "");
    assert_eq!(on_request_port.status, 404, "the request port serves no metrics");
    assert!(!on_request_port.raw.contains("oup_function"));

    // A Function removed from the configuration drops its series.
    let mut fewer = config.clone();
    fewer["functions"].as_object_mut().unwrap().remove("misbehave");
    std::fs::write(&runner.config, fewer.to_string()).unwrap();
    let start = Instant::now();
    while runner.scrape("/metrics").body().contains("misbehave") && start.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!runner.scrape("/metrics").body().contains("misbehave"));
    assert_eq!(runner.metric(r#"oup_function_requests_total{function="site"}"#), 1, "the others keep their counts");
}

/// Starts `count` requests of `path` to `function` on threads of their own.
fn in_background(runner: &Runner, function: &str, path: &str, count: usize) -> Vec<std::thread::JoinHandle<String>> {
    (0..count)
        .map(|_| {
            let (address, function, path) = (runner.address, function.to_string(), path.to_string());
            std::thread::spawn(move || {
                let mut stream = TcpStream::connect(address).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
                write!(stream, "GET {path} HTTP/1.1\r\nHost: x\r\nx-oup-function: {function}\r\nConnection: close\r\n\r\n").unwrap();
                let mut raw = String::new();
                stream.read_to_string(&mut raw).unwrap();
                raw
            })
        })
        .collect()
}

/// Waits until `series` reaches `value` (a request is counted once its
/// instance is done), then returns what it is.
fn metric_at_least(runner: &Runner, series: &str, value: u64) -> u64 {
    let start = Instant::now();
    while runner.metric(series) < value && start.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    runner.metric(series)
}

#[test]
fn refuses_requests_past_a_functions_concurrency_with_429() {
    let mut config = config(origin());
    config["functions"]["misbehave"]["concurrency"] = serde_json::json!(2);
    config["functions"]["misbehave"]["timeoutMs"] = serde_json::json!(2000);
    let runner = Runner::start(&config);
    let requests = r#"oup_function_requests_total{function="misbehave"}"#;
    let refused = r#"oup_function_refused_total{function="misbehave",reason="concurrency"}"#;
    runner.wait_for(|log| log.contains("\"configuration loaded\""), "the configuration");
    assert!(runner.scrape("/metrics").body().contains(&format!("{refused} 0\n")), "the refusals' series starts at 0");

    let sleeping = in_background(&runner, "misbehave", "/sleep", 2);
    std::thread::sleep(Duration::from_millis(500));
    let third = runner.get("misbehave", "/env");
    assert_eq!(third.status, 429, "{third:?}");
    assert_eq!(third.header("retry-after").as_deref(), Some("1"));
    assert!(third.body().contains("at most 2 at once"), "{third:?}");
    assert_eq!(runner.get("site", "/").status, 200, "another Function runs regardless");
    runner.wait_for(
        |log| log.contains(r#""concurrency":2,"function":"misbehave","msg":"refused","reason":"concurrency","running":2"#),
        "the refusal in the log",
    );

    for answer in sleeping.into_iter().map(|t| t.join().unwrap()) {
        assert!(answer.starts_with("HTTP/1.1 504"), "both ran to their deadline: {answer}");
    }
    assert_eq!(runner.get("misbehave", "/env").body(), "hi", "a new request runs once they are done");
    assert_eq!(metric_at_least(&runner, requests, 3), 3, "the refused request is not billed");
    assert_eq!(runner.metric(refused), 1);
    assert_eq!(runner.metric(r#"oup_function_refused_total{function="misbehave",reason="runner-full"}"#), 0);
}

#[test]
fn refuses_requests_past_the_memory_pool_with_503_and_releases_it() {
    let mut config = config(origin());
    // 32 MB each of a 48 MB pool: one at a time.
    config["functions"]["big"] = config["functions"]["misbehave"].clone();
    config["functions"]["big"]["memoryMb"] = serde_json::json!(64);
    let runner = Runner::start_with_env(&config.to_string(), &[("MEMORY_POOL_MB", "48")]);
    let requests = r#"oup_function_requests_total{function="misbehave"}"#;
    let full = r#"oup_function_refused_total{function="misbehave",reason="runner-full"}"#;
    runner.wait_for(|log| log.contains("\"configuration loaded\""), "the configuration");

    let big = runner.get("big", "/env");
    assert_eq!(big.status, 503, "64 MB never fits a 48 MB pool: {big:?}");
    assert_eq!(big.header("retry-after").as_deref(), Some("1"));
    assert_eq!(runner.metric(r#"oup_function_refused_total{function="big",reason="runner-full"}"#), 1);
    assert_eq!(runner.metric(r#"oup_function_requests_total{function="big"}"#), 0, "not billed");

    let sleeping = in_background(&runner, "misbehave", "/sleep", 1);
    std::thread::sleep(Duration::from_millis(300));
    let second = runner.get("misbehave", "/env");
    assert_eq!(second.status, 503, "32 + 32 MB is past the pool: {second:?}");
    assert_eq!(second.header("retry-after").as_deref(), Some("1"));
    runner.wait_for(
        |log| log.contains(r#""function":"misbehave","memoryMb":32,"msg":"refused","poolMb":48,"reason":"runner-full","reservedMb":32"#),
        "the refusal in the log",
    );
    assert!(sleeping.into_iter().next().unwrap().join().unwrap().starts_with("HTTP/1.1 504"));

    // Each of these needs the whole pool, so each finds what the one before
    // held released: after a timeout, a used-up CPU budget, memory and an answer.
    assert_eq!(runner.get("misbehave", "/spin").status, 502);
    assert_eq!(runner.get("misbehave", "/grow").status, 502);
    assert_eq!(runner.get("misbehave", "/env").body(), "hi");
    assert_eq!(metric_at_least(&runner, requests, 4), 4, "the refused request is not billed");
    assert_eq!(runner.metric(full), 1);
    assert_eq!(runner.metric(r#"oup_function_refused_total{function="misbehave",reason="concurrency"}"#), 0);
}
