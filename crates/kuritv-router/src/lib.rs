mod cache;
use anyhow::Result;
use axum::{
    extract::{Path, Query as Params, Request, State},
    http::{
        header::{HeaderName, HeaderValue, CACHE_CONTROL},
        StatusCode,
    },
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use cache::ResponseCache;
use futures_util::stream::{self, Stream, StreamExt};
use kuritv_catalog::CatalogAggregator;
use kuritv_domain::{
    ChartKind, Film, NodeInfo, Query, SearchMode, Source, SourceCheckDone, SourceCheckResult,
    StreamGroupsEvent,
};
use kuritv_media::{MediaParams, MediaProxy};
pub use kuritv_media::{MediaToken, HLS_ROUTE};
use kuritv_net as net;
use kuritv_providers::{self as providers, StreamBatch, MAX_CHECK_CONCURRENCY};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::VecDeque, pin::Pin, sync::Arc, time::Duration};
use tokio::time::{sleep_until, Instant as TokioInstant};
use tracing::{debug, info, warn};

const MAX_STREAM_QUERIES: usize = 128;
const MAX_CHECK_SOURCES: usize = 128;
const FIRST_GROUPS_WINDOW: Duration = Duration::from_millis(350);
const FIRST_GROUPS_MIN_SOURCES: usize = 3;
const GROUPS_THROTTLE: Duration = Duration::from_millis(250);

#[derive(Clone)]
pub struct CoreRouterState {
    client: Client,
    proxy: MediaProxy,
    node_info: NodeInfo,
    cache: Option<Arc<ResponseCache>>,
}

impl CoreRouterState {
    pub fn new(
        client: Client,
        media_base: impl Into<String>,
        node_info: NodeInfo,
        enable_cache: bool,
    ) -> Self {
        Self {
            proxy: MediaProxy::new(client.clone(), media_base),
            client,
            node_info,
            cache: enable_cache.then(|| Arc::new(ResponseCache::default())),
        }
    }

    pub fn clear_cache(&self) {
        if let Some(cache) = &self.cache {
            cache.clear();
        }
    }

    async fn search(&self, query: Query) -> Result<Arc<Vec<Film>>> {
        if let Some(cache) = &self.cache {
            if let Some(rows) = cache.get_search(&query).await {
                debug!(
                    kind = %query.kind,
                    page = query.page,
                    count = rows.len(),
                    "search cache hit"
                );
                return Ok(rows);
            }
            debug!(kind = %query.kind, page = query.page, "search cache miss");
        }
        match providers::search(&self.client, query.clone()).await {
            Ok(rows) => {
                let rows = Arc::new(rows);
                if let Some(cache) = &self.cache {
                    debug!(
                        kind = %query.kind,
                        page = query.page,
                        count = rows.len(),
                        "search fetched from upstream"
                    );
                    cache.put_search(query, Arc::clone(&rows)).await;
                }
                Ok(rows)
            }
            Err(err) => {
                warn!(
                    kind = %query.kind,
                    page = query.page,
                    error = %net::message(&err),
                    "upstream search failed"
                );
                Err(err)
            }
        }
    }
}

pub fn build_public_router(state: CoreRouterState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/node", get(node_info))
        .route("/media", get(media))
        .route(HLS_ROUTE, get(media))
        .with_state(state)
}

pub fn build_api_router(state: CoreRouterState) -> Router {
    Router::new()
        .route("/charts/{kind}", get(charts))
        .route("/search", post(search))
        .route("/search/stream", post(search_stream))
        .route("/sources/probe", post(probe_source))
        .route("/sources/check/stream", post(check_sources_stream))
        .route("/resolve", post(resolve))
        .route("/import", post(import_sources))
        .with_state(state)
}

pub fn build_router(state: CoreRouterState) -> Router {
    build_public_router(state.clone()).merge(build_api_router(state))
}

pub fn reply<T: Serialize>(result: Result<T>) -> Response {
    match result {
        Ok(data) => Json(data).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, net::message(&e)).into_response(),
    }
}

async fn health() -> impl IntoResponse {
    Json(json!({ "status": "ok" }))
}

async fn node_info(State(s): State<CoreRouterState>) -> impl IntoResponse {
    Json(s.node_info)
}

fn sse_response<S>(events: S) -> Response
where
    S: Stream<Item = Result<Event, axum::Error>> + Send + 'static,
{
    let mut response = Sse::new(events)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    response
}

async fn charts(
    State(s): State<CoreRouterState>,
    Path(kind): Path<ChartKind>,
    req: Request,
) -> Response {
    if req.uri().query().is_some() {
        return (StatusCode::BAD_REQUEST, "榜单不支持自定义参数").into_response();
    }
    if let Some(cache) = &s.cache {
        if let Some(cached) = cache.get_chart(kind).await {
            debug!(?kind, count = cached.len(), "chart cache hit");
            return Json(cached.as_ref()).into_response();
        }
        debug!(?kind, "chart cache miss");
    }
    match providers::charts(&s.client, kind).await {
        Ok(rows) => {
            info!(?kind, count = rows.len(), "chart fetched from upstream");
            let rows = Arc::new(rows);
            if let Some(cache) = &s.cache {
                cache.put_chart(kind, Arc::clone(&rows)).await;
            }
            Json(rows.as_ref()).into_response()
        }
        Err(e) => {
            warn!(?kind, error = %net::message(&e), "upstream chart fetch failed");
            (StatusCode::BAD_GATEWAY, net::message(&e)).into_response()
        }
    }
}

async fn search(State(s): State<CoreRouterState>, Json(q): Json<Query>) -> Response {
    match s.search(q).await {
        Ok(rows) => Json(rows.as_ref()).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, net::message(&e)).into_response(),
    }
}

#[derive(Deserialize)]
struct ProbeSourceRequest {
    kind: String,
    url: String,
}

async fn probe_source(
    State(s): State<CoreRouterState>,
    Json(req): Json<ProbeSourceRequest>,
) -> Response {
    let url = req.url.trim().to_owned();
    if req.kind != "cms" || url.is_empty() {
        return (StatusCode::BAD_REQUEST, "仅支持探测有效的 MacCMS 片源地址").into_response();
    }
    if let Some(cache) = &s.cache {
        if let Some(cached) = cache.get_taxonomy(&url).await {
            debug!(url = %url, "taxonomy cache hit");
            return Json(cached.as_ref()).into_response();
        }
        debug!(url = %url, "taxonomy cache miss");
    }
    match providers::probe(&s.client, &req.kind, &url).await {
        Ok(taxonomy) => {
            let taxonomy = Arc::new(taxonomy);
            if let Some(cache) = &s.cache {
                cache.put_taxonomy(url, Arc::clone(&taxonomy)).await;
            }
            Json(taxonomy.as_ref()).into_response()
        }
        Err(err) => {
            warn!(error = %net::message(&err), "upstream taxonomy probe failed");
            (StatusCode::BAD_GATEWAY, net::message(&err)).into_response()
        }
    }
}

#[derive(Deserialize)]
struct CheckSourceInput {
    #[serde(default)]
    name: String,
    kind: String,
    url: String,
}

#[derive(Deserialize)]
struct CheckSourcesRequest {
    sources: Vec<CheckSourceInput>,
}

struct CheckStreamState {
    results: Pin<Box<dyn Stream<Item = SourceCheckResult> + Send>>,
    total: usize,
    ok: usize,
    failed: usize,
    done: bool,
}

async fn check_sources_stream(
    State(s): State<CoreRouterState>,
    Json(payload): Json<CheckSourcesRequest>,
) -> Response {
    let total = payload.sources.len();
    if total == 0 || total > MAX_CHECK_SOURCES {
        warn!(
            sources = total,
            "rejected source check stream with invalid source count"
        );
        return (
            StatusCode::BAD_REQUEST,
            format!("批量检测数量需在 1 到 {MAX_CHECK_SOURCES} 之间"),
        )
            .into_response();
    }

    let sources: Vec<Source> = payload
        .sources
        .into_iter()
        .map(|item| Source {
            name: item.name,
            kind: item.kind,
            url: item.url,
        })
        .collect();
    let concurrency = total.clamp(1, MAX_CHECK_CONCURRENCY);
    info!(sources = total, concurrency, "source check stream started");

    let client = s.client.clone();
    let results = providers::check_sources(sources, concurrency, move |source| {
        let client = client.clone();
        async move { providers::check(&client, &source.kind, &source.url).await }
    });

    let init = CheckStreamState {
        results: Box::pin(results),
        total,
        ok: 0,
        failed: 0,
        done: false,
    };

    let events = stream::unfold(init, |mut st| async move {
        if st.done {
            return None;
        }
        match st.results.next().await {
            Some(result) => {
                if result.ok {
                    st.ok += 1;
                } else {
                    st.failed += 1;
                }
                Some((Event::default().event("result").json_data(result), st))
            }
            None => {
                st.done = true;
                let summary = SourceCheckDone {
                    total: st.total,
                    ok: st.ok,
                    failed: st.failed,
                };
                info!(
                    total = st.total,
                    ok = st.ok,
                    failed = st.failed,
                    "source check stream completed"
                );
                Some((Event::default().event("done").json_data(summary), st))
            }
        }
    });

    sse_response(events)
}

#[derive(Deserialize)]
struct StreamQuery {
    #[serde(flatten)]
    query: Query,
    #[serde(rename = "sourceName", default)]
    source_name: Option<String>,
}

#[derive(Deserialize)]
struct StreamSearchRequest {
    queries: Vec<StreamQuery>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    mode: SearchMode,
    #[serde(default = "default_concurrency")]
    concurrency: usize,
}

fn default_concurrency() -> usize {
    6
}

fn fallback_source_name(q: &Query) -> String {
    if let Some(pos) = q.url.find("://") {
        let rest = &q.url[pos + 3..];
        let host = rest.split('/').next().unwrap_or("");
        if !host.is_empty() {
            return host.to_owned();
        }
    }
    q.kind.clone()
}

struct StreamState {
    batches: Pin<Box<dyn Stream<Item = StreamBatch> + Send>>,
    sources: Vec<Source>,
    aggregator: CatalogAggregator,
    pending: VecDeque<Result<Event, axum::Error>>,
    completed: usize,
    total: usize,
    first_groups_sent: bool,
    dirty: bool,
    started_at: TokioInstant,
    last_groups_at: Option<TokioInstant>,
    done: bool,
}

impl StreamState {
    fn push_groups_event(&mut self, is_final: bool) {
        let payload = StreamGroupsEvent {
            groups: self.aggregator.snapshot(),
            completed: self.completed,
            total: self.total,
            is_final,
        };
        self.pending
            .push_back(Event::default().event("groups").json_data(payload));
        self.first_groups_sent = true;
        self.dirty = false;
        self.last_groups_at = Some(TokioInstant::now());
    }
}

async fn search_stream(
    State(s): State<CoreRouterState>,
    Json(payload): Json<StreamSearchRequest>,
) -> Response {
    let total = payload.queries.len();
    if total == 0 || total > MAX_STREAM_QUERIES {
        warn!(
            queries = total,
            "rejected stream search with invalid query count"
        );
        return (
            StatusCode::BAD_REQUEST,
            format!("批量检索数量需在 1 到 {MAX_STREAM_QUERIES} 之间"),
        )
            .into_response();
    }
    let agg_query = payload
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            payload
                .queries
                .iter()
                .find_map(|sq| {
                    let t = sq.query.query.trim();
                    (!t.is_empty()).then(|| t.to_owned())
                })
                .unwrap_or_default()
        });
    let mode = payload.mode;
    let sources: Vec<Source> = payload
        .queries
        .iter()
        .map(|sq| Source {
            name: sq
                .source_name
                .as_deref()
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| fallback_source_name(&sq.query)),
            kind: sq.query.kind.clone(),
            url: sq.query.url.clone(),
        })
        .collect();
    let queries: Vec<Query> = payload.queries.into_iter().map(|sq| sq.query).collect();

    info!(
        queries = total,
        concurrency = payload.concurrency,
        ?mode,
        "stream search started"
    );

    let batches = providers::search_batches(queries, payload.concurrency, move |query| {
        let state = s.clone();
        async move { state.search(query).await }
    });

    let init = StreamState {
        batches: Box::pin(batches),
        sources,
        aggregator: CatalogAggregator::new(agg_query, mode),
        pending: VecDeque::new(),
        completed: 0,
        total,
        first_groups_sent: false,
        dirty: false,
        started_at: TokioInstant::now(),
        last_groups_at: None,
        done: false,
    };

    let events = stream::unfold(init, |mut st| async move {
        loop {
            if let Some(evt) = st.pending.pop_front() {
                return Some((evt, st));
            }
            if st.done {
                return None;
            }

            let deadline = if st.dirty && st.completed < st.total {
                if !st.first_groups_sent && st.aggregator.has_items() {
                    Some(st.started_at + FIRST_GROUPS_WINDOW)
                } else if st.first_groups_sent {
                    Some(st.last_groups_at.unwrap_or(st.started_at) + GROUPS_THROTTLE)
                } else {
                    None
                }
            } else {
                None
            };

            let next_batch = match deadline {
                Some(dl) => {
                    tokio::select! {
                        batch = st.batches.next() => Some(batch),
                        _ = sleep_until(dl) => None,
                    }
                }
                None => Some(st.batches.next().await),
            };

            match next_batch {
                Some(Some(batch)) => {
                    st.completed += 1;
                    if !batch.films.is_empty() {
                        if let Some(src) = st.sources.get(batch.index) {
                            if st.aggregator.ingest(src, &batch.films) > 0 {
                                st.dirty = true;
                            }
                        }
                    }
                    st.pending
                        .push_back(Event::default().event("batch").json_data(batch));
                    if st.completed < st.total && st.dirty && st.aggregator.has_items() {
                        let trigger_first = !st.first_groups_sent
                            && (st.completed >= FIRST_GROUPS_MIN_SOURCES
                                || st.started_at.elapsed() >= FIRST_GROUPS_WINDOW);
                        let trigger_next = st.first_groups_sent
                            && st
                                .last_groups_at
                                .is_none_or(|t| t.elapsed() >= GROUPS_THROTTLE);
                        if trigger_first || trigger_next {
                            st.push_groups_event(false);
                        }
                    }
                }
                Some(None) => {
                    st.push_groups_event(true);
                    st.pending
                        .push_back(Ok(Event::default().event("done").data("{}")));
                    st.done = true;
                    info!(queries = st.total, "stream search completed");
                }
                None => {
                    if st.dirty && st.completed < st.total && st.aggregator.has_items() {
                        st.push_groups_event(false);
                    }
                }
            }
        }
    });

    sse_response(events)
}

async fn resolve(State(s): State<CoreRouterState>, Json(q): Json<Query>) -> Response {
    let kind = q.kind.clone();
    let result = providers::resolve(&s.client, q).await;
    if let Err(err) = &result {
        warn!(kind = %kind, error = %net::message(err), "upstream resolve failed");
    }
    reply(result)
}

async fn import_sources(State(s): State<CoreRouterState>, Json(q): Json<Query>) -> Response {
    let kind = q.kind.clone();
    let result = providers::import(&s.client, q).await;
    if let Err(err) = &result {
        warn!(kind = %kind, error = %net::message(err), "upstream import failed");
    }
    reply(result)
}

async fn media(
    State(s): State<CoreRouterState>,
    Params(p): Params<MediaParams>,
    req: Request,
) -> Response {
    if !s.node_info.capabilities.proxy {
        return (StatusCode::FORBIDDEN, "当前节点未开启媒体代理").into_response();
    }
    s.proxy.handle(p, req).await
}

#[cfg(test)]
mod tests;
