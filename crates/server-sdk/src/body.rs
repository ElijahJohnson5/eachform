//! The body of [`crate::EachformServer::handle_streaming`]: whole bytes for every route, or a
//! stream of Server-Sent Events for a Studio turn (E3), so a host whose framework can stream
//! forwards each event as it happens. It implements `hyper::body::Body` (`http_body::Body`).

use std::convert::Infallible;
use std::pin::Pin;
use std::task::{Context, Poll};

use bytes::{Bytes, BytesMut};
use hyper::body::{Body, Frame, SizeHint};
use tokio::sync::mpsc::UnboundedReceiver;

/// A response body: complete, or streamed (Server-Sent Events).
#[derive(Debug)]
pub struct EachformBody {
    inner: Inner,
}

#[derive(Debug)]
enum Inner {
    Full(Option<Bytes>),
    Stream(UnboundedReceiver<Bytes>),
}

impl EachformBody {
    pub(crate) fn full(bytes: Bytes) -> Self {
        Self {
            inner: Inner::Full(Some(bytes)),
        }
    }

    pub(crate) fn stream(receiver: UnboundedReceiver<Bytes>) -> Self {
        Self {
            inner: Inner::Stream(receiver),
        }
    }

    /// Whether the body is streamed (an event stream that ends when its turn does).
    #[must_use]
    pub fn is_stream(&self) -> bool {
        matches!(self.inner, Inner::Stream(_))
    }

    /// The next chunk, `None` at the end.
    pub async fn next_chunk(&mut self) -> Option<Bytes> {
        match &mut self.inner {
            Inner::Full(bytes) => bytes.take(),
            Inner::Stream(receiver) => receiver.recv().await,
        }
    }

    /// The whole body (for a stream: once its turn has ended).
    pub async fn collect(mut self) -> Bytes {
        let mut all = BytesMut::new();
        while let Some(chunk) = self.next_chunk().await {
            all.extend_from_slice(&chunk);
        }
        all.freeze()
    }
}

impl Body for EachformBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        match &mut self.inner {
            Inner::Full(bytes) => Poll::Ready(bytes.take().map(|data| Ok(Frame::data(data)))),
            Inner::Stream(receiver) => receiver
                .poll_recv(cx)
                .map(|chunk| chunk.map(|data| Ok(Frame::data(data)))),
        }
    }

    fn is_end_stream(&self) -> bool {
        matches!(self.inner, Inner::Full(None))
    }

    fn size_hint(&self) -> SizeHint {
        match &self.inner {
            Inner::Full(Some(bytes)) => SizeHint::with_exact(bytes.len() as u64),
            Inner::Full(None) => SizeHint::with_exact(0),
            Inner::Stream(_) => SizeHint::default(),
        }
    }
}
