//! Outgoing requests of a function. A host that is one of the function's
//! origins (a single label, `http://site/…`) goes to that Bucket or Service
//! inside the cluster; every other host goes to the internet, only to public
//! addresses (`egress.rs`). The HTTP exchange follows wasmtime-wasi-http's
//! `default_send_request` (Apache-2.0 WITH LLVM-exception); only the
//! connection is opened differently, to the one address that was checked.

use crate::config::Origin;
use crate::egress::may_connect;
use http::header::HOST;
use http::uri::Scheme;
use http::{HeaderValue, Uri};
use http_body_util::BodyExt;
use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use wasmtime_wasi_http::io::TokioIo;
use wasmtime_wasi_http::{Error, RequestOptions, WasiBody, WasiHttpHooks};

type IoFuture = Box<dyn Future<Output = Result<(), Error>> + Send>;
type SendFuture = Box<dyn Future<Output = Result<(http::Response<WasiBody>, IoFuture), Error>> + Send>;

const DNS_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(600);

/// The hooks of one request's instance: its function's origins and the
/// nodes' addresses it may reach only on the ingress's ports.
pub struct Hooks {
    pub origins: Arc<BTreeMap<String, Origin>>,
    pub node_addresses: Arc<Vec<IpAddr>>,
}

/// Where an outgoing request goes.
#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    Origin { address: String, host: String },
    Internet { host: String, port: u16, tls: bool },
}

/// Decides where a request to `uri` goes, before any connection is made.
pub fn target_of(uri: &Uri, origins: &BTreeMap<String, Origin>) -> Result<Target, Error> {
    let authority = uri.authority().ok_or(Error::HttpRequestUriInvalid)?;
    let host = authority.host().to_ascii_lowercase();
    if let (Some(origin), None) = (origins.get(&host), authority.port()) {
        return Ok(Target::Origin {
            address: origin.address.clone(),
            host: origin.host.clone().unwrap_or(host),
        });
    }
    let is_ip_literal = host.starts_with('[') || host.parse::<std::net::Ipv4Addr>().is_ok();
    if !host.contains('.') && !is_ip_literal {
        // A single label that is no origin: never looked up, so it cannot
        // reach a name of the cluster's DNS (`garage`, `kubernetes`).
        return Err(Error::DestinationNotFound);
    }
    let tls = uri.scheme() == Some(&Scheme::HTTPS);
    Ok(Target::Internet {
        host: host.trim_start_matches('[').trim_end_matches(']').to_string(),
        port: authority.port_u16().unwrap_or(if tls { 443 } else { 80 }),
        tls,
    })
}

impl WasiHttpHooks for Hooks {
    fn send_request(
        &mut self,
        mut request: http::Request<WasiBody>,
        options: Option<RequestOptions>,
        fut: IoFuture,
    ) -> SendFuture {
        drop(fut);
        let target = target_of(request.uri(), &self.origins);
        let node_addresses = self.node_addresses.clone();
        Box::new(async move {
            let connect_timeout = options.and_then(|o| o.connect_timeout).unwrap_or(DEFAULT_TIMEOUT);
            match target? {
                Target::Origin { address, host } => {
                    let value = HeaderValue::from_str(&host).map_err(|_| Error::HttpRequestUriInvalid)?;
                    request.headers_mut().insert(HOST, value);
                    let stream = tokio::time::timeout(connect_timeout, TcpStream::connect(&address))
                        .await
                        .map_err(|_| Error::ConnectionTimeout)?
                        .map_err(Error::Connect)?;
                    exchange(stream, request, options).await
                }
                Target::Internet { host, port, tls } => {
                    let stream = connect_public(&host, port, connect_timeout, &node_addresses).await?;
                    if tls {
                        let name = rustls::pki_types::ServerName::try_from(host).map_err(Error::InvalidDnsNameError)?;
                        let connector = tokio_rustls::TlsConnector::from(TLS_CONFIG.clone());
                        let stream = tokio::time::timeout(connect_timeout, connector.connect(name, stream))
                            .await
                            .map_err(|_| Error::ConnectionTimeout)?
                            .map_err(Error::Tls)?;
                        exchange(stream, request, options).await
                    } else {
                        exchange(stream, request, options).await
                    }
                }
            }
        })
    }
}

static TLS_CONFIG: LazyLock<Arc<rustls::ClientConfig>> = LazyLock::new(|| {
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.into() };
    Arc::new(rustls::ClientConfig::builder().with_root_certificates(roots).with_no_client_auth())
});

/// Looks the host up and connects to the first address it has that a
/// function may reach.
async fn connect_public(
    host: &str,
    port: u16,
    connect_timeout: Duration,
    node_addresses: &[IpAddr],
) -> Result<TcpStream, Error> {
    let addresses: Vec<SocketAddr> = tokio::time::timeout(DNS_TIMEOUT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| Error::DnsTimeout)?
        .map_err(|_| Error::DnsError { rcode: None, info_code: None })?
        .collect();
    let allowed: Vec<SocketAddr> = addresses.iter().copied().filter(|a| may_connect(*a, node_addresses)).collect();
    if addresses.is_empty() {
        return Err(Error::DestinationNotFound);
    }
    if allowed.is_empty() {
        return Err(Error::DestinationIpProhibited);
    }
    let mut last = Error::ConnectionRefused;
    for address in allowed {
        match tokio::time::timeout(connect_timeout, TcpStream::connect(address)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(e)) => last = Error::Connect(e),
            Err(_) => last = Error::ConnectionTimeout,
        }
    }
    Err(last)
}

/// Sends the request over an open connection and hands back the response,
/// with a future that ends when the connection does.
async fn exchange<S>(
    stream: S,
    mut request: http::Request<WasiBody>,
    options: Option<RequestOptions>,
) -> Result<(http::Response<WasiBody>, IoFuture), Error>
where
    S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
{
    let first_byte_timeout = options.and_then(|o| o.first_byte_timeout).unwrap_or(DEFAULT_TIMEOUT);
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    // The request line carries only the path; scheme and host are for proxies.
    let path = request.uri().path_and_query().map_or("/", |p| p.as_str()).to_string();
    *request.uri_mut() = Uri::builder().path_and_query(path).build().map_err(|_| Error::HttpRequestUriInvalid)?;
    let driver = tokio::spawn(connection);
    let response = tokio::time::timeout(first_byte_timeout, sender.send_request(request))
        .await
        .map_err(|_| Error::ConnectionReadTimeout)??;
    let io: IoFuture = Box::new(async move {
        match driver.await {
            Ok(result) => result.map_err(Error::from),
            Err(_) => Err(Error::ConnectionTerminated),
        }
    });
    Ok((response.map(|body| body.map_err(Error::from).boxed_unsync()), io))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origins() -> BTreeMap<String, Origin> {
        BTreeMap::from([
            ("site".to_string(), Origin { address: "garage-web:3902".into(), host: Some("b1.web".into()) }),
            ("api".to_string(), Origin { address: "svc-1.project-1:8080".into(), host: None }),
        ])
    }

    fn target(uri: &str) -> Result<Target, Error> {
        target_of(&uri.parse().unwrap(), &origins())
    }

    #[test]
    fn sends_origin_names_to_their_address_with_their_host() {
        assert_eq!(
            target("http://site/de/index.html").unwrap(),
            Target::Origin { address: "garage-web:3902".into(), host: "b1.web".into() }
        );
        assert_eq!(
            target("https://API/x").unwrap(),
            Target::Origin { address: "svc-1.project-1:8080".into(), host: "api".into() }
        );
    }

    #[test]
    fn sends_hosts_with_a_dot_to_the_internet() {
        assert_eq!(
            target("https://api.mollie.com/v2/payments").unwrap(),
            Target::Internet { host: "api.mollie.com".into(), port: 443, tls: true }
        );
        assert_eq!(
            target("http://example.com:8080/").unwrap(),
            Target::Internet { host: "example.com".into(), port: 8080, tls: false }
        );
        assert_eq!(
            target("http://[2a01:4f8::1]/").unwrap(),
            Target::Internet { host: "2a01:4f8::1".into(), port: 80, tls: false }
        );
    }

    #[test]
    fn refuses_single_labels_that_are_no_origin() {
        for uri in ["http://kubernetes/", "http://garage:3902/", "http://site:8080/"] {
            assert!(matches!(target(uri), Err(Error::DestinationNotFound)), "{uri}");
        }
    }

    #[tokio::test]
    async fn refuses_hosts_that_resolve_to_private_addresses() {
        for host in ["127.0.0.1", "localhost", "10.0.0.1", "169.254.169.254"] {
            let result = connect_public(host, 80, Duration::from_secs(1), &[]).await;
            assert!(matches!(result, Err(Error::DestinationIpProhibited)), "{host}");
        }
    }
}
