mod catalog;

pub use catalog::{charts, check, import, probe, resolve, search};

use futures_util::stream::{self, Stream, StreamExt};
use kuritv_domain::{Film, Query, Source, SourceCheckResult};
use kuritv_net as net;
use serde::Serialize;
use std::{future::Future, sync::Arc, time::Instant};

pub const MAX_CHECK_CONCURRENCY: usize = 64;

fn serialize_arc_vec<S: serde::Serializer, T: Serialize>(
    value: &Arc<Vec<T>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    value.as_slice().serialize(serializer)
}

#[derive(Serialize, Clone, Debug)]
pub struct StreamBatch {
    pub index: usize,
    pub kind: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<u32>,
    #[serde(serialize_with = "serialize_arc_vec")]
    pub films: Arc<Vec<Film>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn search_batches<Fut>(
    queries: Vec<Query>,
    concurrency: usize,
    fetch: impl Fn(Query) -> Fut,
) -> impl Stream<Item = StreamBatch>
where
    Fut: Future<Output = anyhow::Result<Arc<Vec<Film>>>>,
{
    stream::iter(queries.into_iter().enumerate())
        .map(move |(index, query)| {
            let kind = query.kind.clone();
            let url = query.url.clone();
            let category = query.category;
            let request = fetch(query);
            async move {
                let (films, error) = match request.await {
                    Ok(films) => (films, None),
                    Err(err) => (Arc::new(Vec::new()), Some(net::message(&err))),
                };
                StreamBatch {
                    index,
                    kind,
                    url,
                    category,
                    films,
                    error,
                }
            }
        })
        .buffer_unordered(concurrency.clamp(1, 8))
}

pub fn check_sources<Fut>(
    sources: Vec<Source>,
    concurrency: usize,
    probe_fn: impl Fn(Source) -> Fut,
) -> impl Stream<Item = SourceCheckResult>
where
    Fut: Future<Output = anyhow::Result<()>>,
{
    stream::iter(sources)
        .map(move |source| {
            let url = source.url.clone();
            let request = probe_fn(source);
            async move {
                let started = Instant::now();
                let outcome = request.await;
                let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                match outcome {
                    Ok(()) => SourceCheckResult {
                        url,
                        ok: true,
                        latency_ms,
                        error: None,
                    },
                    Err(err) => SourceCheckResult {
                        url,
                        ok: false,
                        latency_ms,
                        error: Some(net::message(&err)),
                    },
                }
            }
        })
        .buffer_unordered(concurrency.clamp(1, MAX_CHECK_CONCURRENCY))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, future::pending, rc::Rc};

    #[tokio::test]
    async fn dropping_batches_releases_inflight_and_skips_queued_queries() {
        let query: Query = serde_json::from_str(r#"{"kind":"cms"}"#).unwrap();
        let started = Cell::new(0);
        let active = Rc::new(());
        let mut batches = search_batches(vec![query; 32], 2, |_| {
            started.set(started.get() + 1);
            let guard = active.clone();
            async move {
                let _guard = guard;
                pending().await
            }
        });
        assert!(futures_util::poll!(batches.next()).is_pending());
        assert_eq!(Rc::strong_count(&active), 3);
        drop(batches);
        assert_eq!(Rc::strong_count(&active), 1);
        assert_eq!(started.get(), 2);
    }

    #[tokio::test]
    async fn dropping_check_sources_cancels_inflight_and_respects_high_concurrency() {
        let sources: Vec<Source> = (0..80)
            .map(|i| Source {
                name: format!("S{i}"),
                kind: "cms".into(),
                url: format!("https://s{i}.test/api"),
            })
            .collect();
        let started = Cell::new(0);
        let active = Rc::new(());
        let mut stream = check_sources(sources, 64, |_| {
            started.set(started.get() + 1);
            let guard = active.clone();
            async move {
                let _guard = guard;
                pending().await
            }
        });
        assert!(futures_util::poll!(stream.next()).is_pending());
        assert_eq!(started.get(), 64);
        assert_eq!(Rc::strong_count(&active), 65);
        drop(stream);
        assert_eq!(Rc::strong_count(&active), 1);
        assert_eq!(started.get(), 64);
    }
}
