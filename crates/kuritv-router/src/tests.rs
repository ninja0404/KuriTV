use super::*;
use kuritv_domain::{ContentClass, NodeCapabilities, PrimaryKind, SourceTaxonomy};
use tokio::net::TcpListener;

async fn spawn(enable_proxy: bool) -> (String, tokio::task::JoinHandle<()>) {
    spawn_with_client(net::client().unwrap(), enable_proxy, true).await
}

async fn spawn_with_client(
    client: Client,
    enable_proxy: bool,
    enable_cache: bool,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let endpoint = format!("http://{addr}");
    let state = CoreRouterState::new(
        client,
        format!("{endpoint}/media"),
        NodeInfo {
            name: "Test Node".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            mode: "node".into(),
            auth_required: false,
            capabilities: NodeCapabilities {
                proxy: enable_proxy,
                stream_search: true,
                downloads: false,
                sync: false,
            },
        },
        enable_cache,
    );
    let task = tokio::spawn(async move {
        axum::serve(listener, build_router(state)).await.unwrap();
    });
    (endpoint, task)
}

fn parse_sse_events(body: &str) -> Vec<(String, serde_json::Value)> {
    let mut events = Vec::new();
    for block in body.split("\n\n") {
        let mut name = String::new();
        let mut data_lines = Vec::new();
        for line in block.lines() {
            if let Some(ev) = line.strip_prefix("event:") {
                name = ev.trim().to_owned();
            } else if let Some(d) = line.strip_prefix("data:") {
                data_lines.push(d.trim());
            }
        }
        if !name.is_empty() && !data_lines.is_empty() {
            let payload: serde_json::Value =
                serde_json::from_str(&data_lines.join("\n")).expect("valid SSE JSON payload");
            events.push((name, payload));
        }
    }
    events
}

#[tokio::test]
async fn node_health_and_chart_validation_work() {
    let (endpoint, task) = spawn(false).await;
    let client = Client::builder().no_proxy().build().unwrap();
    let health_text = client
        .get(format!("{endpoint}/health"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let health: serde_json::Value = serde_json::from_str(&health_text).unwrap();
    assert_eq!(health["status"], "ok");

    let info_text = client
        .get(format!("{endpoint}/node"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let info: NodeInfo = serde_json::from_str(&info_text).unwrap();
    assert_eq!(info.name, "Test Node");
    assert!(!info.capabilities.proxy);

    for path in ["other", "tv?url=http://localhost", "movie?tag=other"] {
        let res = client
            .get(format!("{endpoint}/charts/{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }

    for path in ["media", "media/index.m3u8"] {
        let denied = client
            .get(format!("{endpoint}/{path}?url=https://example.org/a.m3u8"))
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    }
    task.abort();
}

#[tokio::test]
async fn stream_search_emits_batches_groups_and_done_event() {
    let (endpoint, task) = spawn(true).await;
    let client = Client::builder().no_proxy().build().unwrap();
    let payload = serde_json::to_string(&json!({
        "queries": [
            { "kind": "unsupported", "url": "", "query": "test", "page": 1 }
        ]
    }))
    .unwrap();
    let res = client
        .post(format!("{endpoint}/search/stream"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(payload)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = res.text().await.unwrap();
    let events = parse_sse_events(&body);
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].0, "batch");
    assert_eq!(events[0].1["error"], "暂不支持该片源类型");
    assert_eq!(events[0].1["films"], json!([]));
    assert_eq!(events[1].0, "groups");
    assert_eq!(events[1].1["final"], true);
    assert_eq!(events[1].1["completed"], 1);
    assert_eq!(events[1].1["total"], 1);
    assert_eq!(events[2].0, "done");
    task.abort();
}

#[tokio::test]
async fn stream_search_accepts_a_full_subscription_and_rejects_oversized_requests() {
    let (endpoint, task) = spawn(false).await;
    let client = Client::builder().no_proxy().build().unwrap();
    for count in [0, 128, 129] {
        let queries = vec![json!({"kind":"unsupported"}); count];
        let response = client
            .post(format!("{endpoint}/search/stream"))
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(json!({ "queries": queries }).to_string())
            .send()
            .await
            .unwrap();
        if count != 128 {
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            continue;
        }
        assert_eq!(response.status(), StatusCode::OK);
        let events = parse_sse_events(&response.text().await.unwrap());
        assert_eq!(events.len(), count + 2);
        assert_eq!(events[count].0, "groups");
        assert_eq!(events[count].1["completed"], count);
        assert_eq!(events[count].1["total"], count);
        assert_eq!(events[count].1["final"], true);
        assert_eq!(events[count + 1].0, "done");
    }
    task.abort();
}

#[tokio::test]
async fn search_and_stream_share_cache_in_both_directions() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let upstream = Router::new().route(
        "/",
        get(move || async move {
            counter.fetch_add(1, Ordering::SeqCst);
            Json(json!({"list":[{"vod_id":"7","vod_name":"测试影片"}]}))
        }),
    );
    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("catalog.test", addr)
        .build()
        .unwrap();

    for enabled in [true, false] {
        let (endpoint, server) = spawn_with_client(client.clone(), false, enabled).await;
        calls.store(0, Ordering::SeqCst);
        for (page, streaming) in [(1, false), (1, true), (2, true), (2, false)] {
            let q = json!({"kind":"cms", "url":format!("http://catalog.test:{}",addr.port()), "page":page});
            let (path, payload) = if streaming {
                ("search/stream", json!({"queries":[q]}))
            } else {
                ("search", q)
            };
            let body = client
                .post(format!("{endpoint}/{path}"))
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .body(payload.to_string())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .text()
                .await
                .unwrap();
            assert!(body.contains("测试影片"), "{body}");
            if streaming {
                assert!(body.contains("event: done"));
            }
        }
        assert_eq!(calls.load(Ordering::SeqCst), if enabled { 2 } else { 4 });
        server.abort();
    }
    origin.abort();
}

#[tokio::test]
async fn sources_probe_caches_taxonomy_and_blocks_unsafe_parent_trees() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let upstream = Router::new().route(
        "/api.php/provide/vod/",
        get(move || async move {
            counter.fetch_add(1, Ordering::SeqCst);
            Json(json!({
                "code": 1,
                "class": [
                    {"type_id": 1, "type_pid": 0, "type_name": "电影片"},
                    {"type_id": 6, "type_pid": 1, "type_name": "动作片"},
                    {"type_id": 7, "type_pid": 1, "type_name": "喜剧片"},
                    {"type_id": 40, "type_pid": 0, "type_name": "伦理片"},
                    {"type_id": 41, "type_pid": 40, "type_name": "日韩喜剧片"},
                    {"type_id": 99, "type_pid": 999, "type_name": "纪录片"}
                ]
            }))
        }),
    );
    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("probe.test", addr)
        .build()
        .unwrap();
    let (endpoint, server) = spawn_with_client(client.clone(), false, true).await;

    let bad = client
        .post(format!("{endpoint}/sources/probe"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(json!({"kind":"m3u","url":"https://probe.test/live.m3u"}).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    let probe_url = format!("http://probe.test:{}/api.php/provide/vod/", addr.port());
    for _ in 0..2 {
        let res = client
            .post(format!("{endpoint}/sources/probe"))
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(json!({"kind":"cms","url":probe_url}).to_string())
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let tax: SourceTaxonomy = serde_json::from_str(&res.text().await.unwrap()).unwrap();
        assert_eq!(tax.parents.get("电影"), Some(&1));
        assert_eq!(tax.categories.get("动作"), Some(&vec![6]));
        assert_eq!(tax.categories.get("喜剧"), Some(&vec![7]));
        assert_eq!(tax.categories.get("纪录片"), Some(&vec![99]));
        assert_eq!(tax.children_by_parent.get("1"), Some(&vec![6, 7]));
        assert!(!tax
            .categories
            .values()
            .flatten()
            .any(|&id| id == 40 || id == 41));
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "second probe should hit 12h cache"
    );

    server.abort();
    origin.abort();
}

#[tokio::test]
async fn upgraded_search_and_stream_emit_ranked_groups_with_source_metadata() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let upstream = Router::new()
        .route(
            "/s1",
            get(|req: Request| async move {
                let q = req.uri().query().unwrap_or("");
                assert!(
                    q.contains("wd=%E5%8A%9F%E5%A4%AB"),
                    "expected wd=功夫, got {q}"
                );
                Json(json!({
                    "code": 1,
                    "list": [
                        {
                            "vod_id": "1",
                            "vod_name": "功夫",
                            "vod_sub": "Kung Fu Hustle",
                            "vod_director": "周星驰",
                            "vod_en": "gongfu",
                            "vod_duration": "99",
                            "type_id": 7,
                            "type_id_1": 1,
                            "type_name": "喜剧片",
                            "vod_year": "2004",
                            "vod_area": "中国香港",
                            "vod_actor": "周星驰,元秋",
                            "vod_class": "喜剧,动作",
                            "vod_pic": "https://img1.test/upload/s1_poster_a.jpg",
                            "vod_douban_id": 1291543,
                            "vod_douban_score": "8.8",
                            "vod_play_from": "hls",
                            "vod_play_url": "正片$https://cdn1.test/kf.m3u8"
                        },
                        {
                            "vod_id": "2",
                            "vod_name": "11月7日25-26赛季中甲石家庄功夫",
                            "type_id": 50,
                            "type_name": "体育赛事",
                            "vod_year": "2025",
                            "vod_play_from": "hls",
                            "vod_play_url": "全场$https://cdn1.test/match.m3u8"
                        }
                    ]
                }))
            }),
        )
        .route(
            "/s2",
            get(|| async {
                Json(json!({
                    "code": 1,
                    "list": [
                        {
                            "vod_id": "20",
                            "vod_name": "功夫",
                            "vod_director": "周星驰",
                            "type_id": 7,
                            "type_id_1": 1,
                            "type_name": "喜剧片",
                            "vod_year": "2004",
                            "vod_area": "中国香港",
                            "vod_actor": "周星驰,元华",
                            "vod_class": "喜剧,动作",
                            "vod_pic": "https://img2.test/upload/s2_poster_b.jpg",
                            "vod_douban_id": 1291543,
                            "vod_douban_score": "8.9",
                            "vod_play_from": "hls",
                            "vod_play_url": "正片$https://cdn2.test/kf.m3u8"
                        }
                    ]
                }))
            }),
        )
        .route(
            "/s3",
            get(|| async {
                Json(json!({
                    "code": 1,
                    "list": [
                        {
                            "vod_id": "30",
                            "vod_name": "三分钟看完功夫",
                            "type_id": 60,
                            "type_name": "电影解说",
                            "vod_year": "2024",
                            "vod_play_from": "hls",
                            "vod_play_url": "解说$https://cdn3.test/recap.m3u8"
                        }
                    ]
                }))
            }),
        )
        .route(
            "/s4",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(60)).await;
                Json(json!({
                    "code": 1,
                    "list": [
                        {
                            "vod_id": "40",
                            "vod_name": "功夫",
                            "vod_director": "周星驰",
                            "type_id": 7,
                            "type_id_1": 1,
                            "type_name": "喜剧片",
                            "vod_year": "2004",
                            "vod_area": "中国香港",
                            "vod_actor": "周星驰",
                            "vod_class": "喜剧,动作",
                            "vod_pic": "https://img4.test/upload/s4_poster_c.jpg",
                            "vod_douban_id": 1291543,
                            "vod_douban_score": "9.9",
                            "vod_play_from": "hls",
                            "vod_play_url": "正片$https://cdn4.test/kf.m3u8"
                        }
                    ]
                }))
            }),
        );

    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("search.test", addr)
        .build()
        .unwrap();
    let (endpoint, server) = spawn_with_client(client.clone(), false, true).await;

    let s1_url = format!("http://search.test:{}/s1", addr.port());
    let s2_url = format!("http://search.test:{}/s2", addr.port());
    let s3_url = format!("http://search.test:{}/s3", addr.port());
    let s4_url = format!("http://search.test:{}/s4", addr.port());

    let search_res = client
        .post(format!("{endpoint}/search"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(
            json!({
                "kind": "cms",
                "url": s1_url,
                "query": "功夫 周星驰",
                "page": 1
            })
            .to_string(),
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let films: Vec<Film> = serde_json::from_str(&search_res.text().await.unwrap()).unwrap();
    assert_eq!(films.len(), 1);
    assert_eq!(films[0].sub_title.as_deref(), Some("Kung Fu Hustle"));
    assert_eq!(films[0].director.as_deref(), Some("周星驰"));
    assert_eq!(films[0].duration, Some(5940));
    assert_eq!(
        films[0].canonical.as_ref().unwrap().primary_kind,
        PrimaryKind::Movie
    );

    let stream_payload = json!({
        "queries": [
            { "kind": "cms", "url": s1_url, "sourceName": "源一", "query": "功夫", "page": 1 },
            { "kind": "cms", "url": s2_url, "sourceName": "源二", "query": "功夫", "page": 1 },
            { "kind": "cms", "url": s3_url, "sourceName": "源三", "query": "功夫", "page": 1 },
            { "kind": "cms", "url": s4_url, "sourceName": "源四", "query": "功夫", "page": 1 }
        ],
        "query": "功夫",
        "mode": "search",
        "concurrency": 4
    });
    let stream_res = client
        .post(format!("{endpoint}/search/stream"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(stream_payload.to_string())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let events = parse_sse_events(&stream_res.text().await.unwrap());

    let batch_count = events.iter().filter(|(n, _)| n == "batch").count();
    let group_events: Vec<&serde_json::Value> = events
        .iter()
        .filter(|(n, _)| n == "groups")
        .map(|(_, v)| v)
        .collect();
    assert_eq!(batch_count, 4);
    assert!(
        group_events.len() >= 2,
        "expected early first-screen groups event (after 3 sources) + final groups event, got {}",
        group_events.len()
    );
    assert_eq!(group_events[0]["final"], false);
    assert_eq!(group_events[0]["completed"], 3);
    let final_ev = *group_events.last().unwrap();
    assert_eq!(final_ev["final"], true);
    assert_eq!(final_ev["completed"], 4);
    assert_eq!(final_ev["total"], 4);
    assert_eq!(events.last().unwrap().0, "done");

    let final_groups: Vec<kuritv_domain::CatalogGroup> =
        serde_json::from_value(final_ev["groups"].clone()).unwrap();
    assert_eq!(final_groups.len(), 3);
    assert_eq!(final_groups[0].id, "douban:movie:1291543");
    assert_eq!(final_groups[0].independent_sources, 3);
    assert_eq!(final_groups[0].rating, Some(8.9));
    assert_eq!(final_groups[0].members.len(), 3);
    for member in &final_groups[0].members {
        let src = member.source.as_ref().expect("source filled on member");
        assert!(!src.name.is_empty());
        assert_eq!(src.kind, "cms");
    }
    assert_eq!(
        final_groups[1].canonical.content_class,
        ContentClass::Sports
    );
    assert_eq!(final_groups[2].canonical.content_class, ContentClass::Recap);

    server.abort();
    origin.abort();
}

#[tokio::test]
async fn stream_search_flushes_first_screen_groups_at_350ms_window_when_other_sources_lag() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let upstream = Router::new()
        .route(
            "/fast",
            get(|| async {
                Json(json!({
                    "code": 1,
                    "list": [{
                        "vod_id": "1",
                        "vod_name": "功夫",
                        "type_name": "喜剧片",
                        "vod_year": "2004",
                        "vod_douban_id": 1291543,
                        "vod_play_from": "hls",
                        "vod_play_url": "正片$https://cdn1.test/kf.m3u8"
                    }]
                }))
            }),
        )
        .route(
            "/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                Json(json!({
                    "code": 1,
                    "list": [{
                        "vod_id": "2",
                        "vod_name": "功夫",
                        "type_name": "喜剧片",
                        "vod_year": "2004",
                        "vod_douban_id": 1291543,
                        "vod_play_from": "hls",
                        "vod_play_url": "正片$https://cdn2.test/kf.m3u8"
                    }]
                }))
            }),
        );

    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("window.test", addr)
        .build()
        .unwrap();
    let (endpoint, server) = spawn_with_client(client.clone(), false, false).await;

    let fast_url = format!("http://window.test:{}/fast", addr.port());
    let slow_url = format!("http://window.test:{}/slow", addr.port());
    let payload = json!({
        "queries": [
            { "kind": "cms", "url": fast_url, "sourceName": "快源", "query": "功夫", "page": 1 },
            { "kind": "cms", "url": slow_url, "sourceName": "慢源", "query": "功夫", "page": 1 }
        ],
        "query": "功夫",
        "mode": "search",
        "concurrency": 2
    });
    let res = client
        .post(format!("{endpoint}/search/stream"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(payload.to_string())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let events = parse_sse_events(&res.text().await.unwrap());
    let group_events: Vec<&serde_json::Value> = events
        .iter()
        .filter(|(n, _)| n == "groups")
        .map(|(_, v)| v)
        .collect();
    assert_eq!(group_events.len(), 2);
    assert_eq!(group_events[0]["final"], false);
    assert_eq!(group_events[0]["completed"], 1);
    assert_eq!(group_events[1]["final"], true);
    assert_eq!(group_events[1]["completed"], 2);

    server.abort();
    origin.abort();
}

#[tokio::test]
async fn sources_check_stream_validates_bounds_and_streams_mixed_results() {
    use std::collections::HashMap;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let upstream = Router::new()
        .route(
            "/cms-list",
            get(|req: Request| async move {
                assert!(req.uri().query().unwrap_or("").contains("ac=list"));
                Json(json!({"code": 1, "list": [{"vod_id": "1", "vod_name": "测试"}]}))
            }),
        )
        .route(
            "/cms-class",
            get(|| async {
                Json(json!({"code": "200", "class": [{"type_id": 1, "type_name": "电影"}]}))
            }),
        )
        .route(
            "/cms-empty",
            get(|| async { Json(json!({"code": 1, "list": [], "class": []})) }),
        )
        .route(
            "/cms-fail-code",
            get(|| async { Json(json!({"code": 0, "list": [{"vod_id": "1"}]})) }),
        )
        .route(
            "/cms-html",
            get(|| async { "<html><body>blocked</body></html>" }),
        )
        .route(
            "/cms-500",
            get(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "boom") }),
        )
        .route(
            "/live-ok.m3u",
            get(|| async { "#EXTM3U\n#EXTINF:-1,CCTV-1\nhttps://live.test/cctv1.m3u8\n" }),
        )
        .route(
            "/live-hls.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n" }),
        )
        .route(
            "/live-404.m3u",
            get(|| async { (StatusCode::NOT_FOUND, "missing") }),
        );

    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("check.test", addr)
        .build()
        .unwrap();
    let (endpoint, server) = spawn_with_client(client.clone(), false, true).await;

    for count in [0usize, 129usize] {
        let sources =
            vec![json!({"name": "S", "kind": "cms", "url": "https://example.test/api"}); count];
        let bad = client
            .post(format!("{endpoint}/sources/check/stream"))
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(json!({ "sources": sources }).to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    }

    let base = format!("http://check.test:{}", addr.port());
    let cases = vec![
        ("CMS列表", "cms", format!("{base}/cms-list")),
        ("CMS分类", "cms", format!("{base}/cms-class")),
        ("CMS空", "cms", format!("{base}/cms-empty")),
        ("CMS失败码", "cms", format!("{base}/cms-fail-code")),
        ("CMS网页", "cms", format!("{base}/cms-html")),
        ("CMS500", "cms", format!("{base}/cms-500")),
        ("直播有效", "m3u", format!("{base}/live-ok.m3u")),
        ("单流HLS", "m3u", format!("{base}/live-hls.m3u8")),
        ("直播404", "m3u", format!("{base}/live-404.m3u")),
        ("不支持", "unsupported", format!("{base}/other")),
    ];
    let payload = json!({
        "sources": cases.iter().map(|(name, kind, url)| {
            json!({ "name": name, "kind": kind, "url": url })
        }).collect::<Vec<_>>()
    });

    let res = client
        .post(format!("{endpoint}/sources/check/stream"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(payload.to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert!(res
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream")));
    assert_eq!(
        res.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    let events = parse_sse_events(&res.text().await.unwrap());
    assert_eq!(events.len(), cases.len() + 1);
    assert_eq!(events.last().unwrap().0, "done");
    assert_eq!(
        events.last().unwrap().1,
        json!({ "total": 10, "ok": 3, "failed": 7 })
    );

    let mut by_url: HashMap<String, SourceCheckResult> = HashMap::new();
    for (name, value) in &events[..cases.len()] {
        assert_eq!(name, "result");
        let item: SourceCheckResult = serde_json::from_value(value.clone()).unwrap();
        by_url.insert(item.url.clone(), item);
    }
    assert_eq!(by_url.len(), cases.len());

    for ok_path in ["/cms-list", "/cms-class", "/live-ok.m3u"] {
        let item = &by_url[&format!("{base}{ok_path}")];
        assert!(item.ok, "{ok_path}: {item:?}");
        assert!(item.error.is_none());
    }
    assert!(by_url[&format!("{base}/cms-empty")]
        .error
        .as_deref()
        .unwrap()
        .contains("空片单"));
    assert!(by_url[&format!("{base}/cms-fail-code")]
        .error
        .as_deref()
        .unwrap()
        .contains("失败状态"));
    assert!(by_url[&format!("{base}/cms-html")]
        .error
        .as_deref()
        .unwrap()
        .contains("网页"));
    assert_eq!(
        by_url[&format!("{base}/cms-500")].error.as_deref(),
        Some("片源返回 HTTP 500")
    );
    assert!(by_url[&format!("{base}/live-hls.m3u8")]
        .error
        .as_deref()
        .unwrap()
        .contains("M3U"));
    assert_eq!(
        by_url[&format!("{base}/live-404.m3u")].error.as_deref(),
        Some("片源返回 HTTP 404")
    );
    assert_eq!(
        by_url[&format!("{base}/other")].error.as_deref(),
        Some("暂不支持该片源类型")
    );

    server.abort();
    origin.abort();
}

#[tokio::test]
async fn sources_check_stream_bypasses_cache_and_runs_concurrently() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));

    let calls_ref = calls.clone();
    let active_ref = active.clone();
    let peak_ref = peak.clone();
    let upstream = Router::new().route(
        "/s/{id}",
        get(move || {
            let calls = calls_ref.clone();
            let active = active_ref.clone();
            let peak = peak_ref.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(120)).await;
                active.fetch_sub(1, Ordering::SeqCst);
                Json(json!({"code": 1, "list": [{"vod_id": "1", "vod_name": "ok"}]}))
            }
        }),
    );
    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("concurrent.test", addr)
        .build()
        .unwrap();
    let (endpoint, server) = spawn_with_client(client.clone(), false, true).await;

    let sources: Vec<_> = (0..20)
        .map(|i| {
            json!({
                "name": format!("源{i}"),
                "kind": "cms",
                "url": format!("http://concurrent.test:{}/s/{i}", addr.port())
            })
        })
        .collect();
    let body = json!({ "sources": sources }).to_string();

    for round in 1..=2 {
        let res = client
            .post(format!("{endpoint}/sources/check/stream"))
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let events = parse_sse_events(&res.text().await.unwrap());
        assert_eq!(events.len(), 21);
        assert_eq!(
            events.last().unwrap().1,
            json!({ "total": 20, "ok": 20, "failed": 0 })
        );
        assert_eq!(calls.load(Ordering::SeqCst), round * 20);
    }
    assert!(
        peak.load(Ordering::SeqCst) >= 12,
        "expected high concurrency, peak was {}",
        peak.load(Ordering::SeqCst)
    );

    server.abort();
    origin.abort();
}

#[tokio::test]
async fn sources_check_stream_cancels_inflight_upstream_when_client_disconnects() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::Notify;

    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let entered = Arc::new(Notify::new());
    let dropped = Arc::new(AtomicBool::new(false));

    let entered_ref = entered.clone();
    let dropped_ref = dropped.clone();
    let upstream = Router::new()
        .route(
            "/fast",
            get(|| async { Json(json!({"code": 1, "list": [{"vod_id": "1", "vod_name": "ok"}]})) }),
        )
        .route(
            "/hang",
            get(move || {
                let entered = entered_ref.clone();
                let dropped = dropped_ref.clone();
                async move {
                    let _guard = DropFlag(dropped);
                    entered.notify_one();
                    std::future::pending::<StatusCode>().await
                }
            }),
        );
    let origin = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let upstream_client = Client::builder()
        .no_proxy()
        .resolve("cancel.test", addr)
        .build()
        .unwrap();
    let (endpoint, server) = spawn_with_client(upstream_client, false, false).await;

    let caller = Client::builder().no_proxy().build().unwrap();
    let base = format!("http://cancel.test:{}", addr.port());
    let mut res = caller
        .post(format!("{endpoint}/sources/check/stream"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(
            json!({
                "sources": [
                    { "name": "快源", "kind": "cms", "url": format!("{base}/fast") },
                    { "name": "挂起源", "kind": "cms", "url": format!("{base}/hang") }
                ]
            })
            .to_string(),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    tokio::time::timeout(Duration::from_secs(2), entered.notified())
        .await
        .expect("hang upstream entered");
    let first_chunk = tokio::time::timeout(Duration::from_secs(2), res.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first_chunk).contains("/fast"));

    drop(res);
    drop(caller);

    let cancelled = tokio::time::timeout(Duration::from_secs(2), async {
        while !dropped.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await;
    assert!(
        cancelled.is_ok(),
        "expected upstream /hang to be cancelled when SSE client disconnects"
    );

    server.abort();
    origin.abort();
}
