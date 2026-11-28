//! A test Function for the runner's limits: each path does one thing the
//! runner has to stop, contain or allow (`tests/runner.rs`).

use wstd::http::body::Body;
use wstd::http::{Client, Error, Request, Response, StatusCode};
use wstd::time::Duration;

#[wstd::http_server]
async fn main(request: Request<Body>) -> Result<Response<Body>, Error> {
    let query = request.uri().query().unwrap_or("").to_string();
    match request.uri().path() {
        "/env" => Ok(Response::new(std::env::var("GREETING").unwrap_or_default().into())),
        "/headers" => {
            let seen = request.headers().contains_key("x-oup-function");
            Ok(Response::new(format!("function header seen: {seen}\n").into()))
        }
        "/log" => {
            println!("a line on stdout");
            eprintln!("a line on stderr");
            Ok(Response::new("logged\n".into()))
        }
        "/shout" => {
            for _ in 0..2_000 {
                println!("{}", "x".repeat(99));
            }
            Ok(Response::new("shouted\n".into()))
        }
        "/echo" => {
            let bytes = request.into_body().bytes_contents().await?;
            Ok(Response::new(bytes.into()))
        }
        "/spin" => {
            let mut counter: u64 = 0;
            loop {
                counter = std::hint::black_box(counter.wrapping_add(1));
            }
        }
        "/grow" => {
            let block = std::hint::black_box(vec![1u8; 256 << 20]);
            Ok(Response::new(format!("{}\n", block.len()).into()))
        }
        "/sleep" => {
            wstd::task::sleep(Duration::from_secs(10)).await;
            Ok(Response::new("woke up\n".into()))
        }
        "/fetch" => {
            let url = query.strip_prefix("url=").unwrap_or_default();
            let outgoing = Request::get(url).body(Body::empty())?;
            match Client::new().send(outgoing).await {
                Ok(response) => Ok(Response::new(format!("status {}\n", response.status()).into())),
                Err(e) => Ok(Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(format!("refused: {e:?}\n").into())?),
            }
        }
        _ => Ok(Response::builder().status(StatusCode::NOT_FOUND).body(Body::empty())?),
    }
}
