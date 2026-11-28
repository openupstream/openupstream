//! The component: answers each request as `site_router::route` decides,
//! fetching files from the origin named by `ORIGIN` (default `site`, the
//! Function's Bucket). The rules come from the environment variable
//! `SITE_RULES` (JSON, see `Rules`).

#[cfg(target_arch = "wasm32")]
include!("component.rs");

#[cfg(not(target_arch = "wasm32"))]
fn main() {
    eprintln!("Build this for wasm32-wasip2; it runs as a Function.");
}
