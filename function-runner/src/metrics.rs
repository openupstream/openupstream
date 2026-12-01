//! What metering bills a Function by (decision 211): its requests and the
//! CPU milliseconds they ran through, as Prometheus counters with one series
//! per Function, served on a listener of their own (`METRICS_LISTEN`) that
//! only Prometheus reaches, never on the request port. Beside them, the
//! requests refused before they ran (decision 227), which are not billed.

use bytes::Bytes;
use http_body_util::Full;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use wasmtime_wasi_http::io::TokioIo;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Counts {
    project: Option<String>,
    requests: u64,
    cpu_ms: u64,
    refused_concurrency: u64,
    refused_runner_full: u64,
}

/// Why a request was refused before it ran (decision 227).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The Function already runs its `concurrency` requests here: 429.
    Concurrency,
    /// The runner's memory pool has no room for the request: 503.
    RunnerFull,
}

impl Refusal {
    /// The `reason` label and the log line's `reason`.
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::Concurrency => "concurrency",
            Refusal::RunnerFull => "runner-full",
        }
    }
}

/// The counters of every Function the configuration names, by id.
#[derive(Debug, Default)]
pub struct Metrics {
    functions: Mutex<BTreeMap<String, Counts>>,
}

impl Metrics {
    /// Keeps the series of the Functions in `functions` (id and Project) and
    /// drops the others. A new Function's series starts at 0, so that its
    /// first requests are an increase Prometheus sees.
    pub fn keep(&self, functions: &[(String, Option<String>)]) {
        let mut counts = self.functions.lock().expect("lock");
        let kept: BTreeMap<String, Counts> = functions
            .iter()
            .map(|(id, project)| {
                let seen = counts.get(id).cloned().unwrap_or_default();
                (id.clone(), Counts { project: project.clone(), ..seen })
            })
            .collect();
        *counts = kept;
    }

    /// One finished request of the Function, whatever its outcome. A
    /// Function `keep` dropped meanwhile (deleted while the request ran) is
    /// not counted, so its series does not come back.
    pub fn request(&self, id: &str, project: Option<&str>, cpu_ms: u64) {
        let mut counts = self.functions.lock().expect("lock");
        let Some(entry) = counts.get_mut(id) else {
            return;
        };
        if let Some(project) = project {
            entry.project = Some(project.to_string());
        }
        entry.requests += 1;
        entry.cpu_ms += cpu_ms;
    }

    /// One request of the Function refused before it ran; not a request
    /// `request` counts, so not billed.
    pub fn refused(&self, id: &str, refusal: Refusal) {
        let mut counts = self.functions.lock().expect("lock");
        let Some(entry) = counts.get_mut(id) else {
            return;
        };
        match refusal {
            Refusal::Concurrency => entry.refused_concurrency += 1,
            Refusal::RunnerFull => entry.refused_runner_full += 1,
        }
    }

    /// The counters in Prometheus's text format.
    pub fn render(&self) -> String {
        let counts = self.functions.lock().expect("lock").clone();
        let series = |name: &str, help: &str, value: fn(&Counts) -> u64| {
            let lines: String = counts
                .iter()
                .map(|(id, c)| format!("{name}{{{}}} {}\n", labels(id, c.project.as_deref()), value(c)))
                .collect();
            format!("# HELP {name} {help}\n# TYPE {name} counter\n{lines}")
        };
        let refused_name = "oup_function_refused_total";
        let refused: String = counts
            .iter()
            .flat_map(|(id, c)| {
                [(Refusal::Concurrency, c.refused_concurrency), (Refusal::RunnerFull, c.refused_runner_full)].map(
                    |(refusal, value)| {
                        let function = labels(id, c.project.as_deref());
                        format!("{refused_name}{{{function},reason=\"{}\"}} {value}\n", refusal.reason())
                    },
                )
            })
            .collect();
        [
            series("oup_function_requests_total", "Requests a Function finished, whatever their outcome.", |c| c.requests),
            series("oup_function_cpu_ms_total", "The 1 ms ticks the requests' instances ran through.", |c| c.cpu_ms),
            format!(
                "# HELP {refused_name} Requests refused before they ran: the Function's concurrency, or the runner's memory pool full.\n# TYPE {refused_name} counter\n{refused}"
            ),
        ]
        .concat()
    }
}

fn labels(id: &str, project: Option<&str>) -> String {
    let function = format!("function=\"{}\"", escape(id));
    match project {
        Some(project) => format!("{function},project=\"{}\"", escape(project)),
        None => function,
    }
}

/// A label value as the text format writes it.
fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n")
}

/// Serves `GET /metrics` on `listener` until the runner exits.
pub async fn serve(listener: TcpListener, metrics: Arc<Metrics>) {
    loop {
        let Ok((client, _)) = listener.accept().await else {
            continue;
        };
        let metrics = metrics.clone();
        tokio::spawn(async move {
            let service = service_fn(move |req: Request<hyper::body::Incoming>| {
                let metrics = metrics.clone();
                async move { Ok::<_, Infallible>(answer(&metrics, req.uri().path())) }
            });
            let _ = http1::Builder::new().serve_connection(TokioIo::new(client), service).await;
        });
    }
}

fn answer(metrics: &Metrics, path: &str) -> Response<Full<Bytes>> {
    let (status, body) = match path {
        "/metrics" => (StatusCode::OK, metrics.render()),
        _ => (StatusCode::NOT_FOUND, "Not found.\n".to_string()),
    };
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; version=0.0.4; charset=utf-8")
        .body(Full::new(Bytes::from(body)))
        .expect("a valid response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_per_function_and_drops_removed_ones() {
        let metrics = Metrics::default();
        metrics.keep(&[("a".into(), Some("p1".into())), ("b".into(), None)]);
        metrics.request("a", Some("p1"), 3);
        metrics.request("a", Some("p1"), 4);
        let text = metrics.render();
        assert!(text.contains("oup_function_requests_total{function=\"a\",project=\"p1\"} 2\n"), "{text}");
        assert!(text.contains("oup_function_cpu_ms_total{function=\"a\",project=\"p1\"} 7\n"), "{text}");
        assert!(text.contains("oup_function_requests_total{function=\"b\"} 0\n"), "{text}");
        assert!(text.contains("oup_function_refused_total{function=\"a\",project=\"p1\",reason=\"concurrency\"} 0\n"), "{text}");
        metrics.refused("a", Refusal::Concurrency);
        metrics.refused("a", Refusal::RunnerFull);
        metrics.refused("a", Refusal::RunnerFull);
        let text = metrics.render();
        assert!(text.contains("oup_function_refused_total{function=\"a\",project=\"p1\",reason=\"concurrency\"} 1\n"), "{text}");
        assert!(text.contains("oup_function_refused_total{function=\"a\",project=\"p1\",reason=\"runner-full\"} 2\n"), "{text}");
        assert!(text.contains("oup_function_refused_total{function=\"b\",reason=\"runner-full\"} 0\n"), "{text}");
        assert!(text.contains("oup_function_requests_total{function=\"a\",project=\"p1\"} 2\n"), "refusals are not requests: {text}");
        metrics.keep(&[("b".into(), None)]);
        assert!(!metrics.render().contains("function=\"a\""));
        // A request of a dropped Function finishing afterwards brings nothing back.
        metrics.request("a", Some("p1"), 5);
        assert!(!metrics.render().contains("function=\"a\""));
    }

    #[test]
    fn escapes_label_values() {
        assert_eq!(labels("a\"b\\c\nd", None), "function=\"a\\\"b\\\\c\\nd\"");
    }
}
