//! Components the runner does not have yet. A Function names its component
//! by digest (`sha256:<hex>`) and Project; when its `component` file is
//! missing and the configuration has a `componentsUrl`, the runner fetches
//! `{componentsUrl}/{projectId}/{digest}`, checks the body's SHA-256
//! against the digest and writes it to that path (a temporary file, then a
//! rename, so a half-written component is never loaded). A failed fetch is
//! tried again after RETRY_INTERVAL; the Function stays on the component it
//! had, or absent. Files of the directories it fetches into that no Function
//! names any more are removed.
//!
//! This is the runner's own request, not a guest's: the egress check of
//! `send.rs` does not apply, and the cluster's NetworkPolicy is what lets it
//! reach the control plane.

use crate::config::{Config, digest_hex};
use crate::log;
use bytes::Bytes;
use http::Uri;
use http_body_util::{BodyExt, Empty, Limited};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use wasmtime_wasi_http::io::TokioIo;

/// How long a failed fetch waits before it is tried again.
pub const RETRY_INTERVAL: Duration = Duration::from_secs(10);
/// How long one fetch may take, from connecting to the last byte.
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
/// Above the control plane's 32 MiB upload limit (decision 216).
const MAX_COMPONENT_BYTES: usize = 64 << 20;

/// One component file to fetch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wanted {
    pub path: PathBuf,
    pub url: String,
    pub hex: String,
}

/// The component files the configuration names that are missing and can be
/// fetched, one per path.
pub fn missing(config: &Config) -> Vec<Wanted> {
    let Some(base) = config.components_url.as_deref() else {
        return Vec::new();
    };
    let wanted: BTreeSet<(PathBuf, String, String)> = config
        .functions
        .values()
        .filter_map(|function| {
            let digest = function.digest.as_deref()?;
            let hex = digest_hex(digest)?;
            let project = function.project_id.as_deref()?;
            let url = format!("{}/{project}/{digest}", base.trim_end_matches('/'));
            Some((function.component.clone(), url, hex.to_string()))
        })
        .filter(|(path, _, _)| !path.exists())
        .collect();
    wanted.into_iter().map(|(path, url, hex)| Wanted { path, url, hex }).collect()
}

/// What the fetching remembers between passes: when a failed fetch is due
/// again, and the directories it wrote into.
#[derive(Default)]
pub struct Fetcher {
    retry_at: HashMap<PathBuf, Instant>,
    directories: BTreeSet<PathBuf>,
}

impl Fetcher {
    /// Fetches the missing components whose retry is due, side by side.
    pub async fn fetch_missing(&mut self, config: &Config) {
        let now = Instant::now();
        let due: Vec<Wanted> = missing(config)
            .into_iter()
            .filter(|wanted| self.retry_at.get(&wanted.path).is_none_or(|at| *at <= now))
            .collect();
        let mut fetches = tokio::task::JoinSet::new();
        for wanted in due {
            fetches.spawn(async move {
                let outcome = tokio::time::timeout(FETCH_TIMEOUT, fetch(&wanted))
                    .await
                    .unwrap_or_else(|_| Err(format!("no answer within {} s", FETCH_TIMEOUT.as_secs())));
                (wanted, outcome)
            });
        }
        while let Some(joined) = fetches.join_next().await {
            let Ok((wanted, outcome)) = joined else { continue };
            match outcome {
                Ok(bytes) => {
                    log(serde_json::json!({ "msg": "component fetched", "path": wanted.path, "bytes": bytes }));
                    self.retry_at.remove(&wanted.path);
                }
                Err(e) => {
                    log(serde_json::json!({
                        "msg": "cannot fetch the component, trying again later",
                        "url": wanted.url,
                        "error": e,
                        "retryInSeconds": RETRY_INTERVAL.as_secs(),
                    }));
                    self.retry_at.insert(wanted.path.clone(), Instant::now() + RETRY_INTERVAL);
                }
            }
            if let Some(parent) = wanted.path.parent() {
                self.directories.insert(parent.to_path_buf());
            }
        }
        // A component no Function names any more is not tried again.
        let named: BTreeSet<&Path> = config.functions.values().map(|f| f.component.as_path()).collect();
        self.retry_at.retain(|path, _| named.contains(path.as_path()));
    }

    /// Removes the files of the directories it fetches into that no
    /// Function names any more, and a directory left empty.
    pub fn remove_unnamed(&mut self, config: &Config) {
        let named: BTreeSet<&Path> = config.functions.values().map(|f| f.component.as_path()).collect();
        let fetched_into = config
            .functions
            .values()
            .filter(|function| function.digest.is_some())
            .filter_map(|function| function.component.parent().map(Path::to_path_buf));
        self.directories.extend(fetched_into);
        let directories: Vec<PathBuf> = self.directories.iter().cloned().collect();
        for directory in directories {
            let Ok(entries) = std::fs::read_dir(&directory) else {
                self.directories.remove(&directory);
                continue;
            };
            let unnamed: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.is_file() && is_ours(path) && !named.contains(path.as_path()))
                .collect();
            for path in unnamed {
                match std::fs::remove_file(&path) {
                    Ok(()) => log(serde_json::json!({ "msg": "component removed", "path": path })),
                    Err(e) => log(serde_json::json!({ "msg": "cannot remove the component", "path": path, "error": e.to_string() })),
                }
            }
            // Fails unless it is empty, which is what is wanted.
            if std::fs::remove_dir(&directory).is_ok() {
                self.directories.remove(&directory);
            }
        }
    }
}

/// A component, or a temporary file a fetch left behind.
fn is_ours(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    name.ends_with(".wasm") || (name.starts_with('.') && name.ends_with(".tmp"))
}

pub fn hex_of(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Fetches one component, checks it and writes it; the number of bytes.
async fn fetch(wanted: &Wanted) -> Result<usize, String> {
    let uri: Uri = wanted.url.parse().map_err(|e| format!("{}: {e}", wanted.url))?;
    if uri.scheme_str() != Some("http") {
        return Err(format!("{}: only http:// is supported", wanted.url));
    }
    let host = uri.host().ok_or_else(|| format!("{}: no host", wanted.url))?.to_string();
    let port = uri.port_u16().unwrap_or(80);
    let stream = TcpStream::connect((host.trim_start_matches('[').trim_end_matches(']'), port))
        .await
        .map_err(|e| format!("cannot connect to {host}:{port}: {e}"))?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.map_err(|e| e.to_string())?;
    let driver = tokio::spawn(connection);
    let authority = uri.authority().map_or(host.clone(), |a| a.to_string());
    let request = http::Request::get(uri.path_and_query().map_or("/", |p| p.as_str()))
        .header(http::header::HOST, authority)
        .body(Empty::<Bytes>::new())
        .map_err(|e| e.to_string())?;
    let response = sender.send_request(request).await.map_err(|e| e.to_string())?;
    if response.status() != http::StatusCode::OK {
        driver.abort();
        return Err(format!("status {}", response.status()));
    }
    let body = Limited::new(response.into_body(), MAX_COMPONENT_BYTES)
        .collect()
        .await
        .map_err(|e| format!("cannot read the body: {e}"))?
        .to_bytes();
    driver.abort();
    let hex = hex_of(&body);
    if hex != wanted.hex {
        return Err(format!("refused: its bytes are sha256:{hex}, not sha256:{}", wanted.hex));
    }
    write_atomically(&wanted.path, &body).map_err(|e| format!("cannot write {}: {e}", wanted.path.display()))?;
    Ok(body.len())
}

/// Writes next to the path and renames, so the path holds either nothing or
/// the whole component.
fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let directory = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(directory)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("component");
    let temporary = directory.join(format!(".{name}.{}.tmp", std::process::id()));
    std::fs::write(&temporary, bytes)?;
    std::fs::rename(&temporary, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::parse;

    #[test]
    fn wants_only_missing_components_it_can_fetch() {
        let hex = "ab".repeat(32);
        let present = std::env::temp_dir().join(format!("function-runner-present-{}.wasm", std::process::id()));
        std::fs::write(&present, b"x").unwrap();
        let config = parse(&format!(
            r#"{{"componentsUrl":"http://cp:8085/components/","functions":{{
                "a":{{"component":"/nowhere/p1/{hex}.wasm","digest":"sha256:{hex}","projectId":"p1"}},
                "b":{{"component":"/nowhere/p1/{hex}.wasm","digest":"sha256:{hex}","projectId":"p1"}},
                "c":{{"component":"/nowhere/other.wasm"}},
                "d":{{"component":{present:?},"digest":"sha256:{hex}","projectId":"p1"}}}}}}"#
        ))
        .unwrap();
        assert_eq!(
            missing(&config),
            vec![Wanted {
                path: PathBuf::from(format!("/nowhere/p1/{hex}.wasm")),
                url: format!("http://cp:8085/components/p1/sha256:{hex}"),
                hex: hex.clone(),
            }]
        );
        let without_url = Config { components_url: None, ..config };
        assert!(missing(&without_url).is_empty());
        let _ = std::fs::remove_file(present);
    }

    #[test]
    fn writes_the_whole_file_or_nothing() {
        let directory = std::env::temp_dir().join(format!("function-runner-write-{}", std::process::id()));
        let path = directory.join("p1").join("c.wasm");
        write_atomically(&path, b"component").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"component");
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1, "no temporary file left");
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn hashes_as_the_control_plane_does() {
        assert_eq!(hex_of(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }
}
