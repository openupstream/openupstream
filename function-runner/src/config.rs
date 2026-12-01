//! The runner's configuration: which Functions exist, the component each one
//! runs, its limits, its environment and the origins it may reach by name.
//! In a cluster the Functions operator writes it into a Secret (it carries
//! the Functions' Secrets); the runner reads it again whenever the file
//! changes.

use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

/// Highest memory one request's instance may grow to.
pub const MAX_MEMORY_MB: u64 = 512;
/// Highest CPU time one request may use.
pub const MAX_CPU_MS: u64 = 60_000;
/// Longest one request may take from start to the end of its response. It
/// bounds how long a request holds its memory, which is not billed
/// (decision 211).
pub const MAX_TIMEOUT_MS: u64 = 60_000;
/// Most requests of one Function that run at once in one runner replica
/// (decision 227); beyond its `concurrency` a request is answered 429.
pub const MAX_CONCURRENCY: u64 = 100;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub functions: BTreeMap<String, FunctionConfig>,
    /// The cluster nodes' addresses (InternalIP and ExternalIP), which a
    /// function reaches on ports 80 and 443 only, as a Service does
    /// (decision 105). The Functions operator keeps the list current.
    #[serde(default)]
    pub node_addresses: Vec<std::net::IpAddr>,
    /// Where the runner fetches a component it does not have yet:
    /// `{componentsUrl}/{projectId}/{digest}`, plain HTTP (the control
    /// plane's components port in a cluster).
    #[serde(default)]
    pub components_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FunctionConfig {
    /// The component (`wasi:http/proxy`), a path on the runner's disk.
    pub component: PathBuf,
    /// `sha256:<hex>` of the component's bytes. With `projectId` and the
    /// top level's `componentsUrl`, a missing `component` file is fetched
    /// from there and checked against it.
    #[serde(default)]
    pub digest: Option<String>,
    /// The Project the component belongs to, for the URL it is fetched from.
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default = "default_memory_mb")]
    pub memory_mb: u64,
    #[serde(default = "default_cpu_ms")]
    pub cpu_ms: u64,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    /// How many of the Function's requests run at once in this replica;
    /// one more is answered 429 Too Many Requests without running.
    #[serde(default = "default_concurrency")]
    pub concurrency: u64,
    /// Environment of every instance: the Project's Secrets.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// The Project's Buckets and Services the function reaches as
    /// `http://<name>/…`, by name; every other host is the internet.
    #[serde(default)]
    pub origins: BTreeMap<String, Origin>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Origin {
    /// Where the runner connects, `host:port`, plain HTTP inside the cluster.
    pub address: String,
    /// The `Host` header sent there; the origin's name when absent. A
    /// Bucket's website endpoint picks the Bucket by it.
    #[serde(default)]
    pub host: Option<String>,
}

const fn default_memory_mb() -> u64 {
    64
}
const fn default_cpu_ms() -> u64 {
    50
}
const fn default_timeout_ms() -> u64 {
    30_000
}
const fn default_concurrency() -> u64 {
    10
}

/// Parses and checks the configuration file's text.
pub fn parse(text: &str) -> Result<Config, String> {
    let config: Config = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let problems: Vec<String> = config
        .functions
        .iter()
        .flat_map(|(id, function)| problems_of(id, function))
        .collect();
    if problems.is_empty() {
        Ok(config)
    } else {
        Err(problems.join("; "))
    }
}

fn problems_of(id: &str, function: &FunctionConfig) -> Vec<String> {
    let limits = [
        ("memoryMb", function.memory_mb, MAX_MEMORY_MB),
        ("cpuMs", function.cpu_ms, MAX_CPU_MS),
        ("timeoutMs", function.timeout_ms, MAX_TIMEOUT_MS),
        ("concurrency", function.concurrency, MAX_CONCURRENCY),
    ];
    let limit_problems = limits
        .into_iter()
        .filter(|(_, value, max)| *value == 0 || value > max)
        .map(|(name, value, max)| format!("function {id}: {name} {value} is not between 1 and {max}"));
    let origin_problems = function
        .origins
        .keys()
        .filter(|name| !is_origin_name(name))
        .map(|name| format!("function {id}: origin name {name:?} is not lowercase letters, digits and dashes"));
    let id_problem = (id.is_empty() || id.len() > 64).then(|| format!("function id {id:?} is not 1 to 64 characters"));
    let digest_problem = function
        .digest
        .as_deref()
        .filter(|digest| digest_hex(digest).is_none())
        .map(|digest| format!("function {id}: digest {digest:?} is not sha256: and 64 lowercase hex digits"));
    // It goes into a URL path: one segment of plain characters, never `..`.
    let project_problem = function
        .project_id
        .as_deref()
        .filter(|project| !is_path_segment(project))
        .map(|project| format!("function {id}: projectId {project:?} is not letters, digits and dashes"));
    id_problem
        .into_iter()
        .chain(limit_problems)
        .chain(origin_problems)
        .chain(digest_problem)
        .chain(project_problem)
        .collect()
}

/// The hex part of a `sha256:<hex>` digest, when it is one.
pub fn digest_hex(digest: &str) -> Option<&str> {
    digest
        .strip_prefix("sha256:")
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

fn is_path_segment(text: &str) -> bool {
    !text.is_empty() && text.len() <= 64 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// An origin's name is a single DNS label, so it can never be mistaken for a
/// host on the internet, which always has a dot.
pub fn is_origin_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_in_the_defaults() {
        let config = parse(r#"{"functions":{"f1":{"component":"/c/f1.wasm"}}}"#).unwrap();
        let function = &config.functions["f1"];
        assert_eq!((function.memory_mb, function.cpu_ms, function.timeout_ms), (64, 50, 30_000));
        assert_eq!(function.concurrency, 10);
        assert!(function.origins.is_empty() && function.env.is_empty());
    }

    #[test]
    fn reads_origins_and_env() {
        let config = parse(
            r#"{"functions":{"f1":{"component":"/c.wasm","env":{"A":"1"},
                "origins":{"site":{"address":"garage-web:3902","host":"b1.web"}}}}}"#,
        )
        .unwrap();
        let function = &config.functions["f1"];
        assert_eq!(function.env["A"], "1");
        assert_eq!(
            function.origins["site"],
            Origin { address: "garage-web:3902".into(), host: Some("b1.web".into()) }
        );
    }

    #[test]
    fn refuses_limits_out_of_range_and_bad_origin_names() {
        let problems = parse(
            r#"{"functions":{"f1":{"component":"/c.wasm","memoryMb":0,"cpuMs":60001,
                "timeoutMs":60001,"origins":{"my.site":{"address":"x:1"}}}}}"#,
        )
        .unwrap_err();
        assert!(problems.contains("memoryMb 0"), "{problems}");
        assert!(problems.contains("cpuMs 60001"), "{problems}");
        assert!(problems.contains("timeoutMs 60001"), "{problems}");
        assert!(problems.contains("\"my.site\""), "{problems}");
    }

    #[test]
    fn reads_the_concurrency_and_refuses_it_out_of_range() {
        let config = parse(r#"{"functions":{"f1":{"component":"/c.wasm","concurrency":100}}}"#).unwrap();
        assert_eq!(config.functions["f1"].concurrency, 100);
        for value in [0, 101] {
            let problems = parse(&format!(r#"{{"functions":{{"f1":{{"component":"/c.wasm","concurrency":{value}}}}}}}"#)).unwrap_err();
            assert!(problems.contains(&format!("concurrency {value} is not between 1 and 100")), "{problems}");
        }
    }

    #[test]
    fn reads_the_node_addresses() {
        let config = parse(r#"{"functions":{},"nodeAddresses":["195.201.10.1","2a01:4f8::1"]}"#).unwrap();
        assert_eq!(config.node_addresses, vec!["195.201.10.1".parse::<std::net::IpAddr>().unwrap(), "2a01:4f8::1".parse().unwrap()]);
        assert!(parse(r#"{"functions":{},"nodeAddresses":["not an address"]}"#).is_err());
    }

    #[test]
    fn reads_where_a_component_is_fetched_from() {
        let hex = "ab".repeat(32);
        let config = parse(&format!(
            r#"{{"componentsUrl":"http://cp:8085/components","functions":{{"f1":{{"component":"/c/p1/{hex}.wasm",
                "digest":"sha256:{hex}","projectId":"p1"}}}}}}"#
        ))
        .unwrap();
        assert_eq!(config.components_url.as_deref(), Some("http://cp:8085/components"));
        assert_eq!(config.functions["f1"].digest.as_deref(), Some(format!("sha256:{hex}").as_str()));
        assert_eq!(config.functions["f1"].project_id.as_deref(), Some("p1"));
        let problems = parse(r#"{"functions":{"f1":{"component":"/c.wasm","digest":"sha256:AB","projectId":"../x"}}}"#).unwrap_err();
        assert!(problems.contains("digest"), "{problems}");
        assert!(problems.contains("projectId"), "{problems}");
    }

    #[test]
    fn refuses_unknown_fields() {
        assert!(parse(r#"{"functions":{"f1":{"component":"/c.wasm","memory":1}}}"#).is_err());
    }

    #[test]
    fn origin_names_are_single_labels() {
        assert!(is_origin_name("site"));
        assert!(is_origin_name("api-2"));
        for name in ["", "Site", "a.b", "-a", "a-", "a_b"] {
            assert!(!is_origin_name(name), "{name}");
        }
    }
}
