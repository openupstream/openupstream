#!/usr/bin/env bash
# Builds the components the runner's tests serve (the example site-router and
# the test guest misbehave) and runs all tests, the unit tests of the example
# included. Needs Rust with the wasm32-wasip2 target:
#   rustup target add wasm32-wasip2
set -euo pipefail
cd "$(dirname "$0")"

build_component() {
  (cd "$1" && cargo build --release --target wasm32-wasip2 --quiet)
  echo "$1/target/wasm32-wasip2/release/$2.wasm"
}

SITE_ROUTER_WASM="$(pwd)/$(build_component ../examples/functions/site-router site-router)"
MISBEHAVE_WASM="$(pwd)/$(build_component tests/guests/misbehave misbehave)"
export SITE_ROUTER_WASM MISBEHAVE_WASM

(cd ../examples/functions/site-router && cargo test --lib --quiet)
cargo test --release
