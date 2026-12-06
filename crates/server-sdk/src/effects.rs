//! The SDK's effects, injectable so tests (and the conformance suite) can pin them: the clocks
//! and the source of nonces, trace ids and diagnostic ids. Production uses [`SystemClock`] and
//! [`RandomIds`].
//!
//! Two clocks, as in the TS SDK: wire time ([`Clock::unix_ms`], the signed timestamp) and the
//! deadline clock ([`Clock::deadline_ms`] and [`Clock::sleep_until`]), which measures every
//! runtime call, guard and health probe. A test advances the deadline clock instead of waiting
//! for a deadline to elapse.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::Poll;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// A boxed, sendable future: what host callbacks and injected effects return.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Wire time and the deadline clock.
pub trait Clock: Send + Sync + fmt::Debug {
    /// Unix time in milliseconds, for signed request timestamps.
    fn unix_ms(&self) -> u64;
    /// Milliseconds on the deadline clock (any origin; only differences matter).
    fn deadline_ms(&self) -> u64;
    /// Resolves once [`Clock::deadline_ms`] has reached `at`.
    fn sleep_until(&self, at: u64) -> BoxFuture<'static, ()>;
}

/// The system clock: `SystemTime` for wire time, a monotonic `Instant` and Tokio timers for
/// deadlines.
#[derive(Debug, Clone, Copy)]
pub struct SystemClock {
    origin: Instant,
}

impl SystemClock {
    /// A clock whose deadline time starts now.
    #[must_use]
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| {
                u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
            })
    }

    fn deadline_ms(&self) -> u64 {
        u64::try_from(self.origin.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn sleep_until(&self, at: u64) -> BoxFuture<'static, ()> {
        let wait = at.saturating_sub(self.deadline_ms());
        Box::pin(tokio::time::sleep(Duration::from_millis(wait)))
    }
}

/// Where fresh ids come from: 32 lower-case hex characters each.
pub trait Ids: Send + Sync + fmt::Debug {
    /// A request nonce (128 random bits).
    fn nonce(&self) -> String;
    /// A W3C trace id (never all zeros).
    fn trace_id(&self) -> String;
    /// An opaque diagnostic id that is safe to show to end users.
    fn diagnostic_id(&self) -> String;
}

/// Ids from the OS CSPRNG.
#[derive(Debug, Clone, Copy, Default)]
pub struct RandomIds;

impl Ids for RandomIds {
    fn nonce(&self) -> String {
        random_hex32()
    }

    fn trace_id(&self) -> String {
        loop {
            let id = random_hex32();
            if id.bytes().any(|byte| byte != b'0') {
                return id;
            }
        }
    }

    fn diagnostic_id(&self) -> String {
        random_hex32()
    }
}

/// 16 random bytes as hex. If the OS generator fails, a digest of the time, the process id and a
/// counter: still unique, which is all a nonce, trace id or diagnostic id needs.
fn random_hex32() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut buffer = [0_u8; 16];
    if getrandom::fill(&mut buffer).is_ok() {
        return hex(&buffer);
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos());
    let seed = format!(
        "{nanos}-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let digest = eachform_protocol::signing::body_sha256_hex(seed.as_bytes());
    digest.chars().take(32).collect()
}

/// Lower-case hex of `bytes`.
pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    out
}

/// Which of two futures finished first.
pub(crate) enum Either<A, B> {
    /// The first.
    Left(A),
    /// The second.
    Right(B),
}

/// Polls both futures and returns the first output; `first` wins a tie.
pub(crate) async fn race<A, B>(
    first: impl Future<Output = A>,
    second: impl Future<Output = B>,
) -> Either<A, B> {
    let mut first = std::pin::pin!(first);
    let mut second = std::pin::pin!(second);
    std::future::poll_fn(|context| {
        if let Poll::Ready(value) = first.as_mut().poll(context) {
            return Poll::Ready(Either::Left(value));
        }
        if let Poll::Ready(value) = second.as_mut().poll(context) {
            return Poll::Ready(Either::Right(value));
        }
        Poll::Pending
    })
    .await
}

/// Runs both futures concurrently and returns both outputs.
pub(crate) async fn join<A, B>(
    first: impl Future<Output = A>,
    second: impl Future<Output = B>,
) -> (A, B) {
    let mut first = std::pin::pin!(first);
    let mut second = std::pin::pin!(second);
    let (mut a, mut b) = (None, None);
    std::future::poll_fn(|context| {
        if a.is_none()
            && let Poll::Ready(value) = first.as_mut().poll(context)
        {
            a = Some(value);
        }
        if b.is_none()
            && let Poll::Ready(value) = second.as_mut().poll(context)
        {
            b = Some(value);
        }
        match (a.take(), b.take()) {
            (Some(x), Some(y)) => Poll::Ready((x, y)),
            (x, y) => {
                a = x;
                b = y;
                Poll::Pending
            }
        }
    })
    .await
}

/// Runs every future concurrently and returns their outputs in order.
pub(crate) async fn join_all<'a, T>(futures: Vec<BoxFuture<'a, T>>) -> Vec<T> {
    let mut pending: Vec<Option<BoxFuture<'a, T>>> = futures.into_iter().map(Some).collect();
    let mut outputs: Vec<Option<T>> = pending.iter().map(|_| None).collect();
    std::future::poll_fn(|context| {
        let mut done = true;
        for (slot, output) in pending.iter_mut().zip(outputs.iter_mut()) {
            if let Some(future) = slot {
                if let Poll::Ready(value) = future.as_mut().poll(context) {
                    *output = Some(value);
                    *slot = None;
                } else {
                    done = false;
                }
            }
        }
        if done { Poll::Ready(()) } else { Poll::Pending }
    })
    .await;
    outputs.into_iter().flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_32_lower_hex_and_fresh() {
        let ids = RandomIds;
        for id in [ids.nonce(), ids.trace_id(), ids.diagnostic_id()] {
            assert_eq!(id.len(), 32);
            assert!(id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        }
        assert_ne!(ids.nonce(), ids.nonce());
    }

    #[tokio::test]
    async fn race_and_join_all() {
        let pending = std::future::pending::<()>();
        assert!(matches!(race(async { 1 }, pending).await, Either::Left(1)));
        let futures: Vec<BoxFuture<'_, u8>> = vec![Box::pin(async { 1 }), Box::pin(async { 2 })];
        assert_eq!(join_all(futures).await, vec![1, 2]);
    }
}
