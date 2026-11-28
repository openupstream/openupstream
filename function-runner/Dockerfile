# The Functions runner's image (ADR-0010). Build from the repository root,
# whose rust-toolchain.toml pins the Rust it is built with:
#
#   docker build -f function-runner/Dockerfile .
FROM rust:1.100-bookworm AS build
WORKDIR /repo
COPY rust-toolchain.toml ./
COPY function-runner/Cargo.toml function-runner/Cargo.lock function-runner/
# The dependencies first, in a layer of their own: wasmtime takes minutes.
RUN mkdir function-runner/src && echo 'fn main() {}' >function-runner/src/main.rs \
    && cd function-runner && cargo build --release --locked \
    && rm -rf src target/release/function-runner target/release/deps/function_runner-* \
       target/release/.fingerprint/function-runner-*
COPY function-runner/src function-runner/src
# COPY keeps the files' old times, older than the placeholder's build: touch
# them, or cargo takes the placeholder for up to date.
RUN cd function-runner && touch src/*.rs && cargo build --release --locked

# glibc and libgcc, nothing else; runs as uid 65532.
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /repo/function-runner/target/release/function-runner /usr/local/bin/function-runner
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/function-runner"]
