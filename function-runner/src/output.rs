//! A request's stdout or stderr: the first bytes up to a cap are kept for the
//! log, the rest are dropped and counted. Writing never fails, since a
//! failing stdout makes most languages' print panic, and a Function that
//! logs a lot must not fail its requests for it.

use bytes::{Bytes, BytesMut};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tokio::io::AsyncWrite;
use wasmtime_wasi::cli::{IsTerminal, StdoutStream};

#[derive(Clone)]
pub struct CappedOutput {
    capacity: usize,
    kept: Arc<Mutex<BytesMut>>,
    dropped: Arc<AtomicU64>,
}

impl CappedOutput {
    pub fn new(capacity: usize) -> Self {
        CappedOutput { capacity, kept: Arc::new(Mutex::new(BytesMut::new())), dropped: Arc::new(AtomicU64::new(0)) }
    }

    /// The bytes kept, and how many were dropped after them.
    pub fn contents(&self) -> (Bytes, u64) {
        (self.kept.lock().expect("lock").clone().freeze(), self.dropped.load(Ordering::Relaxed))
    }

    fn take(&self, bytes: &[u8]) {
        let mut kept = self.kept.lock().expect("lock");
        let room = self.capacity.saturating_sub(kept.len()).min(bytes.len());
        kept.extend_from_slice(&bytes[..room]);
        self.dropped.fetch_add((bytes.len() - room) as u64, Ordering::Relaxed);
    }
}

impl AsyncWrite for CappedOutput {
    fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, bytes: &[u8]) -> Poll<std::io::Result<usize>> {
        self.take(bytes);
        Poll::Ready(Ok(bytes.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

impl IsTerminal for CappedOutput {
    fn is_terminal(&self) -> bool {
        false
    }
}

impl StdoutStream for CappedOutput {
    fn async_stream(&self) -> Box<dyn AsyncWrite + Send + Sync> {
        Box::new(self.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn keeps_up_to_the_cap_and_counts_the_rest() {
        let output = CappedOutput::new(5);
        let mut writer = output.clone();
        writer.write_all(b"abc").await.unwrap();
        writer.write_all(b"defgh").await.unwrap();
        writer.write_all(b"ij").await.unwrap();
        assert_eq!(output.contents(), (Bytes::from_static(b"abcde"), 5));
    }
}
