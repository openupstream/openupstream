// The component itself, built only for wasm32 (see main.rs).

use site_router::{Decision, Rules, not_found_page, route};
use std::sync::OnceLock;
use wstd::http::body::Body;
use wstd::http::{Client, Error, Method, Request, Response, StatusCode};

/// Request headers worth passing to the Bucket: caching and ranges.
const FORWARDED: [&str; 5] = ["accept-encoding", "if-none-match", "if-modified-since", "range", "if-range"];

fn rules() -> Result<&'static Rules, &'static str> {
    static RULES: OnceLock<Result<Rules, String>> = OnceLock::new();
    RULES
        .get_or_init(|| {
            let text = std::env::var("SITE_RULES").map_err(|_| "SITE_RULES is not set".to_string())?;
            serde_json::from_str(&text).map_err(|e| format!("SITE_RULES: {e}"))
        })
        .as_ref()
        .map_err(|e| e.as_str())
}

#[wstd::http_server]
async fn main(request: Request<Body>) -> Result<Response<Body>, Error> {
    let rules = match rules() {
        Ok(rules) => rules,
        Err(problem) => {
            eprintln!("{problem}");
            return Ok(plain(StatusCode::INTERNAL_SERVER_ERROR, "The site is misconfigured.\n"));
        }
    };
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return Ok(plain(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed.\n"));
    }
    match route(request.uri().path(), rules) {
        Decision::Fetch(key) => fetch(&request, &key).await,
        Decision::Redirect(location) => Ok(Response::builder()
            .status(StatusCode::MOVED_PERMANENTLY)
            .header("location", location)
            .body(Body::empty())?),
        Decision::NotFound { href, label } => Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header("content-type", "text/html; charset=utf-8")
            .header("cache-control", "no-store")
            .body(not_found_page(&href, &label).into())?),
    }
}

/// Streams the object from the Bucket, with its status and headers.
async fn fetch(request: &Request<Body>, key: &str) -> Result<Response<Body>, Error> {
    let origin = std::env::var("ORIGIN").unwrap_or_else(|_| "site".to_string());
    let forwarded = FORWARDED
        .iter()
        .filter_map(|name| request.headers().get(*name).map(|value| (*name, value.clone())));
    let outgoing = forwarded
        .fold(Request::builder().method(request.method().clone()).uri(format!("http://{origin}{key}")), |builder, (name, value)| {
            builder.header(name, value)
        })
        .body(Body::empty())?;
    let incoming = Client::new().send(outgoing).await?;
    let mut response = Response::builder().status(incoming.status());
    for (name, value) in incoming.headers() {
        response = response.header(name, value.clone());
    }
    Ok(response.body(incoming.into_body())?)
}

fn plain(status: StatusCode, text: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .body(text.to_string().into())
        .expect("a valid response")
}
