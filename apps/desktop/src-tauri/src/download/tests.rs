use super::{hls::valid_segment, http::check_range, Action, Downloads, Job, JobSpec};
use axum::{http::HeaderMap, response::IntoResponse, routing::get, Router};
use futures_util::{stream, StreamExt};
use kuritv_net::remote;
use reqwest::{header::*, Client, StatusCode};
use rusqlite::Connection;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
use tokio::{
    fs,
    sync::{mpsc, oneshot, Notify},
    time::{timeout, Duration},
};

const FAST_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(5),
    Duration::from_millis(10),
    Duration::from_millis(15),
];

fn spec<'a>(title: &'a str) -> JobSpec<'a> {
    JobSpec {
        group_key: title,
        group_title: title,
        episode_name: "",
        quality: "",
        poster: "",
    }
}

fn new_job(title: &str, url: &str) -> anyhow::Result<Job> {
    Job::new(spec(title), remote(url)?)
}

fn action(id: &str, action: &str) -> Action {
    Action {
        id: Some(id.into()),
        action: action.into(),
        url: None,
        group_key: None,
        group_title: None,
        episode_name: None,
        quality: None,
        poster: None,
        limit: None,
    }
}

fn add_action(
    group_key: &str,
    group_title: &str,
    episode_name: &str,
    quality: &str,
    poster: &str,
    url: String,
) -> Action {
    Action {
        action: "add".into(),
        id: None,
        url: Some(url),
        group_key: Some(group_key.into()),
        group_title: Some(group_title.into()),
        episode_name: Some(episode_name.into()),
        quality: Some(quality.into()),
        poster: Some(poster.into()),
        limit: None,
    }
}

fn group_action(group_key: &str, kind: &str) -> Action {
    Action {
        action: kind.into(),
        id: None,
        url: None,
        group_key: Some(group_key.into()),
        group_title: None,
        episode_name: None,
        quality: None,
        poster: None,
        limit: None,
    }
}

fn concurrency(limit: usize) -> Action {
    Action {
        id: None,
        limit: Some(Some(limit)),
        ..action("", "concurrency")
    }
}

fn concurrency_unlimited() -> Action {
    Action {
        id: None,
        limit: Some(None),
        ..action("", "concurrency")
    }
}

#[tokio::test]
async fn concurrency_api_accepts_only_integer_limits_and_returns_jobs() {
    let tmp = tempfile::tempdir().unwrap();
    let server = crate::server::Server::start(tmp.path().into(), tmp.path().join("out"))
        .await
        .unwrap();
    let client = Client::builder().no_proxy().build().unwrap();
    for value in ["1", "8", "null", "0", "9", "-1", "1.5", "\"3\""] {
        let response = client
            .post(format!("{}/downloads", server.endpoint))
            .header(CONTENT_TYPE, "application/json")
            .body(format!(r#"{{"action":"concurrency","limit":{value}}}"#))
            .send()
            .await
            .unwrap();
        if matches!(value, "1" | "8" | "null") {
            assert!(response.status().is_success(), "{value}");
            assert_eq!(response.text().await.unwrap(), "[]");
        } else {
            assert!(!response.status().is_success(), "{value}");
        }
    }
    let missing_limit = client
        .post(format!("{}/downloads", server.endpoint))
        .header(CONTENT_TYPE, "application/json")
        .body(r#"{"action":"concurrency"}"#)
        .send()
        .await
        .unwrap();
    assert!(!missing_limit.status().is_success());
}

async fn fixture(path: &Path, route: Router) -> (Arc<Downloads>, String) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let client = Client::builder()
        .resolve("media.test", addr)
        .no_proxy()
        .build()
        .unwrap();
    tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });
    let manager =
        Downloads::with_retry_delays(path, path.join("out"), client, FAST_RETRY_DELAYS).unwrap();
    (manager, format!("http://media.test:{}", addr.port()))
}

async fn wait_for(manager: &Downloads, status: &str) -> Job {
    wait_for_count(manager, status, 1).await
}

async fn wait_for_count(manager: &Downloads, status: &str, count: usize) -> Job {
    timeout(Duration::from_secs(4), async {
        loop {
            if let Some(job) = manager
                .list()
                .into_iter()
                .filter(|job| job.status == status)
                .nth(count - 1)
            {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn recover_interrupted_progress_and_finished_partial() {
    let tmp = tempfile::tempdir().unwrap();
    let manager = || Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    let db = manager();
    let mut job = new_job("movie", "https://media.test/movie.mp4").unwrap();
    job.total = Some(24);
    job.status = "running".into();
    db.save(&job, true).unwrap();
    fs::create_dir_all(&db.dir).await.unwrap();
    let path = db.dir.join(format!("{}.part", job.name));
    fs::write(&path, [1u8; 12]).await.unwrap();
    drop(db);
    let db = manager();
    assert_eq!(db.list()[0].done, 12);
    assert_eq!(db.list()[0].bytes_done, 12);
    assert_eq!(db.list()[0].bytes_total, Some(24));
    assert_eq!(db.list()[0].status, "paused");
    fs::write(&path, [1u8; 24]).await.unwrap();
    db.action(action(&job.id, "resume")).unwrap();
    let done = wait_for(&db, "done").await;
    assert_eq!(done.done, 24);
    assert_eq!(done.bytes_done, 24);
    assert_eq!(done.bytes_total, Some(24));
    assert!(db.action(action(&job.id, "restart")).is_err());
    db.action(action(&job.id, "remove")).unwrap();
    assert_eq!(fs::read(db.dir.join(job.name)).await.unwrap(), vec![1; 24]);
}

#[tokio::test]
async fn applying_startup_limit_keeps_interrupted_tasks_paused_until_resume() {
    let tmp = tempfile::tempdir().unwrap();
    let manager = || Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    let db = manager();
    fs::create_dir_all(&db.dir).await.unwrap();
    for status in ["running", "queued"] {
        let mut job = new_job(status, &format!("https://media.test/{status}.mp4")).unwrap();
        job.total = Some(16);
        job.status = status.into();
        db.save(&job, true).unwrap();
        fs::write(job.partial(&db.dir), [1; 16]).await.unwrap();
    }
    drop(db);
    let db = manager();
    db.action(concurrency(1)).unwrap();
    let jobs = db.list();
    assert_eq!(jobs.len(), 2);
    for job in &jobs {
        assert_eq!(job.status, "paused");
        db.action(action(&job.id, "resume")).unwrap();
    }
    assert_eq!(db.list()[0].status, "running");
    assert_eq!(db.list()[1].status, "queued");
    wait_for_count(&db, "done", 2).await;
}

#[tokio::test]
async fn changed_resource_requires_explicit_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new().route(
        "/movie.mp4",
        get(|| async {
            (
                [(CONTENT_TYPE, "video/mp4"), (ETAG, "\"new\"")],
                vec![1u8; 64],
            )
        }),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("movie", &format!("{base}/movie.mp4")).unwrap();
    job.total = Some(64);
    job.status = "paused".into();
    job.validator = Some("\"old\"".into());
    fs::create_dir_all(&db.dir).await.unwrap();
    let path = db.dir.join(format!("{}.part", job.name));
    fs::write(&path, [2u8; 32]).await.unwrap();
    db.save(&job, true).unwrap();
    db.action(action(&job.id, "resume")).unwrap();
    let error = wait_for(&db, "failed").await;
    assert!(error.error.contains("改变"));
    assert_eq!(fs::read(&path).await.unwrap(), vec![2u8; 32]);
    db.action(action(&job.id, "restart")).unwrap();
    assert_eq!(wait_for(&db, "done").await.done, 64);
    assert_eq!(
        fs::read(db.dir.join(job.name)).await.unwrap(),
        vec![1u8; 64]
    );
}

#[tokio::test]
async fn server_error_body_is_not_saved_as_a_video() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new().route(
        "/error.mp4",
        get(|| async {
            (
                [(CONTENT_TYPE, "application/octet-stream")],
                "<!DOCTYPE html><title>Access denied</title>",
            )
        }),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("error", &format!("{base}/error.mp4")).unwrap();
    assert!(db.transfer(&mut job, &Notify::new()).await.is_err());
    assert!(!db.dir.join(job.name).exists());
}

#[tokio::test]
async fn modest_file_keeps_one_connection() {
    let tmp = tempfile::tempdir().unwrap();
    let n = 12 * 1024 * 1024 + 32;
    let route = Router::new().route(
        "/movie.mp4",
        get(move |headers: HeaderMap| async move {
            if headers.contains_key(RANGE) {
                return Err(StatusCode::RANGE_NOT_SATISFIABLE);
            }
            Ok((
                [
                    (CONTENT_TYPE, "video/mp4"),
                    (ETAG, "\"movie\""),
                    (ACCEPT_RANGES, "bytes"),
                ],
                vec![1u8; n],
            ))
        }),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("movie", &format!("{base}/movie.mp4")).unwrap();
    db.transfer(&mut job, &Notify::new()).await.unwrap();
    assert_eq!(job.done, n as u64);
}

#[tokio::test]
async fn stalled_transfer_can_pause_then_resume_at_flushed_length() {
    use axum::body::{Body, Bytes};
    use std::io::Error;
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new().route(
        "/movie.mp4",
        get(|headers: HeaderMap| async move {
            let mut h = HeaderMap::new();
            h.insert(CONTENT_TYPE, "video/mp4".parse().unwrap());
            h.insert(ETAG, "\"movie\"".parse().unwrap());
            if let Some(range) = headers.get(RANGE) {
                assert_eq!(range, "bytes=512-");
                h.insert(CONTENT_RANGE, "bytes 512-1023/1024".parse().unwrap());
                (StatusCode::PARTIAL_CONTENT, h, Body::from(vec![2u8; 512]))
            } else {
                h.insert(CONTENT_LENGTH, "1024".parse().unwrap());
                let stream =
                    stream::once(async { Ok::<Bytes, Error>(Bytes::from(vec![1u8; 512])) })
                        .chain(stream::pending());
                (StatusCode::OK, h, Body::from_stream(stream))
            }
        }),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    let add = || {
        add_action(
            "movie|2025",
            "movie",
            "",
            "1080P",
            "",
            format!("{base}/movie.mp4"),
        )
    };
    db.action(add()).unwrap();
    assert!(db.action(add()).is_err());
    let job = wait_for(&db, "running").await;
    let part = job.partial(&db.dir);
    tokio::time::timeout(std::time::Duration::from_secs(4), async {
        while !part.metadata().is_ok_and(|m| m.len() == 512) {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(db.action(action(&job.id, "restart")).is_err());
    assert!(db.action(action(&job.id, "remove")).is_err());
    db.action(action(&job.id, "pause")).unwrap();
    let paused = wait_for(&db, "paused").await;
    assert_eq!(paused.done, 512);
    assert_eq!(paused.bytes_done, 512);
    assert_eq!(paused.bytes_total, Some(1024));
    db.action(action(&job.id, "resume")).unwrap();
    let finished = wait_for(&db, "done").await;
    assert_eq!(finished.done, 1024);
    assert_eq!(finished.bytes_done, 1024);
    assert_eq!(finished.bytes_total, Some(1024));
    let data = fs::read(db.dir.join(job.name)).await.unwrap();
    assert_eq!(data, [[1u8; 512], [2u8; 512]].concat());
}

#[tokio::test]
async fn damaged_hls_segment_cannot_complete() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new()
        .route(
            "/clip.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST" }),
        )
        .route("/a.ts", get(|| async { vec![0x47u8; 189] }));
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("clip", &format!("{base}/clip.m3u8")).unwrap();
    let pause = Notify::new();
    assert!(db.transfer(&mut job, &pause).await.is_err());
    let part = job.partial(&db.dir);
    assert!(!part.join("00000.tmp").exists());
    fs::write(part.join("00000.ts"), b"bad").await.unwrap();
    assert!(db.transfer(&mut job, &pause).await.is_err());
    assert!(!db.dir.join(&job.name).exists());
    fs::write(part.join("00000.ts"), [0x47u8; 188])
        .await
        .unwrap();
    db.transfer(&mut job, &pause).await.unwrap();
    assert!(db.dir.join(&job.name).join("index.m3u8").is_file());
    assert!(!db.dir.join(&job.name).join(".sources").exists());
}

async fn held_downloads(
    path: &Path,
    count: usize,
) -> (Arc<Downloads>, mpsc::UnboundedReceiver<oneshot::Sender<()>>) {
    let (tx, requests) = mpsc::unbounded_channel();
    let route = Router::new().route(
        "/{filename}",
        get(move || {
            let (finish, gate) = oneshot::channel();
            tx.send(finish).unwrap();
            async move {
                gate.await.unwrap();
                ([(CONTENT_TYPE, "video/mp4")], vec![1u8; 16])
            }
        }),
    );
    let (db, base) = fixture(path, route).await;
    for index in 0..count {
        let name = index.to_string();
        db.action(add_action(
            &name,
            &name,
            "",
            "",
            "",
            format!("{base}/{index}.mp4"),
        ))
        .unwrap();
    }
    (db, requests)
}

#[tokio::test]
async fn concurrency_changes_drain_active_jobs_and_wake_waiters() {
    let tmp = tempfile::tempdir().unwrap();
    let (db, mut requests) = held_downloads(tmp.path(), 12).await;
    let set = |limit| db.action(concurrency(limit));
    let running = || {
        db.list()
            .iter()
            .filter(|job| job.status == "running")
            .count()
    };
    assert_eq!(running(), 3);
    timeout(Duration::from_secs(5), async {
        let mut active = Vec::new();
        for _ in 0..3 {
            active.push(requests.recv().await.unwrap());
        }
        set(1).unwrap();
        assert_eq!(running(), 3);
        for (i, finish) in active.into_iter().enumerate() {
            finish.send(()).unwrap();
            wait_for_count(&db, "done", i + 1).await;
            assert_eq!(running(), (2 - i).max(1));
        }
        assert_eq!(wait_for(&db, "running").await.title, "3");
        assert!(set(9).is_err());
        assert_eq!(running(), 1);
        set(8).unwrap();
        set(8).unwrap();
        assert_eq!(running(), 8);
        assert_eq!(wait_for(&db, "queued").await.title, "11");
        let mut active = Vec::new();
        for _ in 0..super::HOST_SEGMENT_CONCURRENCY {
            active.push(requests.recv().await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            requests.try_recv().is_err(),
            "single host should stay capped at HOST_SEGMENT_CONCURRENCY"
        );
        for finish in active {
            finish.send(()).unwrap();
        }
        for _ in 0..(9 - super::HOST_SEGMENT_CONCURRENCY) {
            requests.recv().await.unwrap().send(()).unwrap();
        }
        wait_for_count(&db, "done", 12).await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn queued_pause_does_not_start_a_request() {
    let tmp = tempfile::tempdir().unwrap();
    let (db, mut requests) = held_downloads(tmp.path(), 4).await;
    let job = wait_for(&db, "queued").await;
    db.action(action(&job.id, "pause")).unwrap();
    assert_eq!(wait_for(&db, "paused").await.done, 0);
    for _ in 0..3 {
        timeout(Duration::from_secs(3), requests.recv())
            .await
            .unwrap()
            .unwrap()
            .send(())
            .unwrap();
    }
    wait_for_count(&db, "done", 3).await;
    assert!(requests.try_recv().is_err());
    assert!(!job.partial(&db.dir).exists());
    db.action(action(&job.id, "remove")).unwrap();
    assert_eq!(db.list().len(), 3);
}

#[tokio::test]
async fn mismatched_ranges_never_append() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new().route(
        "/movie.mp4",
        get(|| async {
            (
                StatusCode::PARTIAL_CONTENT,
                [
                    (CONTENT_TYPE, "video/mp4"),
                    (CONTENT_RANGE, "bytes 0-15/32"),
                    (ETAG, "\"original\""),
                ],
                vec![0u8; 16],
            )
        }),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("clip", &format!("{base}/movie.mp4")).unwrap();
    job.validator = Some("\"original\"".into());
    job.total = Some(32);
    fs::create_dir_all(&db.dir).await.unwrap();
    let part = job.partial(&db.dir);
    fs::write(&part, [3u8; 16]).await.unwrap();
    let failure = db.transfer(&mut job, &Notify::new()).await.unwrap_err();
    assert!(failure.to_string().contains("范围"));
    assert_eq!(fs::read(part).await.unwrap(), vec![3u8; 16]);
    assert!(!db.dir.join(job.name).exists());
}

#[tokio::test]
async fn parallel_transfer_resume_and_hls_package() {
    let tmp = tempfile::tempdir().unwrap();
    let bytes: Arc<Vec<u8>> = Arc::new(
        (0..20 * 1024 * 1024 + 1289)
            .map(|i| (i % 251) as u8)
            .collect(),
    );
    let serve = bytes.clone();
    let requests = Arc::new(AtomicUsize::new(0));
    let seen = requests.clone();
    let serve_file = get(move |headers: HeaderMap| {
        seen.fetch_add(1, Ordering::Relaxed);
        let data = serve.clone();
        async move {
            let total = data.len();
            let mut headers_out = HeaderMap::new();
            headers_out.insert(CONTENT_TYPE, "video/mp4".parse().unwrap());
            headers_out.insert(ETAG, "\"test\"".parse().unwrap());
            headers_out.insert(ACCEPT_RANGES, "bytes".parse().unwrap());
            let range = headers
                .get(RANGE)
                .unwrap()
                .to_str()
                .unwrap()
                .strip_prefix("bytes=")
                .unwrap();
            assert_eq!(headers.get(IF_RANGE).unwrap(), "\"test\"");
            let (first, last) = range.split_once('-').unwrap();
            let first: usize = first.parse().unwrap();
            let last: usize = if last.is_empty() {
                total - 1
            } else {
                last.parse().unwrap()
            };
            headers_out.insert(
                CONTENT_RANGE,
                format!("bytes {first}-{last}/{total}").parse().unwrap(),
            );
            tokio::time::sleep(Duration::from_millis(if first < 4_000_000 {
                55
            } else {
                12
            }))
            .await;
            (
                StatusCode::PARTIAL_CONTENT,
                headers_out,
                data[first..=last].to_vec(),
            )
        }
    });
    let playlist =
        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST";
    let route = Router::new()
        .route("/file.mp4", serve_file)
        .route("/movie.m3u8", get(move || async move { playlist }))
        .route("/a.ts", get(|| async { vec![0x47u8; 188] }))
        .route("/b.ts", get(|| async { vec![0x47u8; 376] }));
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("demo", &format!("{base}/file.mp4")).unwrap();
    fs::create_dir_all(&db.dir).await.unwrap();
    fs::write(job.partial(&db.dir), &bytes[..12455])
        .await
        .unwrap();
    job.validator = Some("\"test\"".into());
    job.total = Some(bytes.len() as u64);
    db.transfer(&mut job, &Notify::new()).await.unwrap();
    assert!(requests.load(Ordering::Relaxed) > 1);
    assert_eq!(job.done, bytes.len() as u64);
    assert!(fs::read(db.dir.join(job.name)).await.unwrap() == *bytes);
    let mut hls = new_job("demo", &format!("{base}/movie.m3u8")).unwrap();
    db.transfer(&mut hls, &Notify::new()).await.unwrap();
    assert_eq!(hls.done, 2);
    assert_eq!(hls.bytes_done, 188 + 376);
    assert_eq!(hls.bytes_total, Some(188 + 376));
    assert_eq!(
        fs::metadata(db.dir.join(hls.name).join("00001.ts"))
            .await
            .unwrap()
            .len(),
        376
    );
}

#[tokio::test]
async fn hls_accepts_full_range_206_segment() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new()
        .route(
            "/show.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST" }),
        )
        .route(
            "/a.ts",
            get(|headers: HeaderMap| async move {
                assert!(!headers.contains_key(RANGE));
                (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        (CONTENT_TYPE, "video/mp2t"),
                        (CONTENT_RANGE, "bytes 0-187/188"),
                    ],
                    vec![0x47u8; 188],
                )
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("show", &format!("{base}/show.m3u8")).unwrap();
    db.transfer(&mut job, &Notify::new()).await.unwrap();
    assert_eq!(job.done, 1);
    assert_eq!(
        fs::read(db.dir.join(&job.name).join("00000.ts"))
            .await
            .unwrap(),
        vec![0x47u8; 188]
    );
}

#[tokio::test]
async fn hls_rejects_truncated_or_invalid_206_segment() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new()
        .route(
            "/offset.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\noffset.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route(
            "/offset.ts",
            get(|| async {
                (
                    StatusCode::PARTIAL_CONTENT,
                    [(CONTENT_RANGE, "bytes 10-187/188")],
                    vec![0x47u8; 178],
                )
            }),
        )
        .route(
            "/norange.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nnorange.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route(
            "/norange.ts",
            get(|| async { (StatusCode::PARTIAL_CONTENT, vec![0x47u8; 188]) }),
        )
        .route(
            "/mismatch.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmismatch.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route(
            "/mismatch.ts",
            get(|| async {
                (
                    StatusCode::PARTIAL_CONTENT,
                    [(CONTENT_RANGE, "bytes 0-375/376")],
                    vec![0x47u8; 188],
                )
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    for path in ["/offset.m3u8", "/norange.m3u8", "/mismatch.m3u8"] {
        let mut job = new_job("bad", &format!("{base}{path}")).unwrap();
        let err = db.transfer(&mut job, &Notify::new()).await.unwrap_err();
        assert!(err.to_string().contains("不完整"), "{path}: {err}");
        let part = job.partial(&db.dir);
        assert!(!part.join("00000.tmp").exists(), "{path} left .tmp");
        assert!(!db.dir.join(&job.name).exists(), "{path} finalized");
    }
}

#[tokio::test]
async fn hls_continues_sliced_206_segment() {
    let tmp = tempfile::tempdir().unwrap();
    let payload: Arc<Vec<u8>> = Arc::new(
        (0..376)
            .map(|i| if i % 188 == 0 { 0x47 } else { (i % 251) as u8 })
            .collect(),
    );
    let data = payload.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let seen = hits.clone();
    let route = Router::new()
        .route(
            "/sliced.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST" }),
        )
        .route(
            "/a.ts",
            get(move |headers: HeaderMap| {
                let data = data.clone();
                let seen = seen.clone();
                async move {
                    seen.fetch_add(1, Ordering::Relaxed);
                    match headers.get(RANGE).and_then(|v| v.to_str().ok()) {
                        None => (
                            StatusCode::PARTIAL_CONTENT,
                            [(CONTENT_RANGE, "bytes 0-187/376"), (ETAG, "\"seg-etag\"")],
                            data[..188].to_vec(),
                        ),
                        Some("bytes=188-") => {
                            assert_eq!(headers.get(IF_RANGE).unwrap(), "\"seg-etag\"");
                            (
                                StatusCode::PARTIAL_CONTENT,
                                [(CONTENT_RANGE, "bytes 188-375/376"), (ETAG, "\"seg-etag\"")],
                                data[188..].to_vec(),
                            )
                        }
                        other => panic!("unexpected range header: {other:?}"),
                    }
                }
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("sliced", &format!("{base}/sliced.m3u8")).unwrap();
    db.transfer(&mut job, &Notify::new()).await.unwrap();
    assert_eq!(hits.load(Ordering::Relaxed), 2);
    assert_eq!(
        fs::read(db.dir.join(&job.name).join("00000.ts"))
            .await
            .unwrap(),
        *payload
    );
}

#[tokio::test]
async fn hls_retries_transient_503_and_fails_fast_on_404() {
    let tmp = tempfile::tempdir().unwrap();
    let flaky_hits = Arc::new(AtomicUsize::new(0));
    let missing_hits = Arc::new(AtomicUsize::new(0));
    let flaky_counter = flaky_hits.clone();
    let missing_counter = missing_hits.clone();
    let route = Router::new()
        .route(
            "/flaky.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST" }),
        )
        .route(
            "/a.ts",
            get(move || {
                let n = flaky_counter.fetch_add(1, Ordering::Relaxed);
                async move {
                    if n < 2 {
                        (
                            StatusCode::SERVICE_UNAVAILABLE,
                            [(RETRY_AFTER, "0")],
                            Vec::new(),
                        )
                    } else {
                        (StatusCode::OK, [(RETRY_AFTER, "0")], vec![0x47u8; 188])
                    }
                }
            }),
        )
        .route(
            "/missing.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n404.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route(
            "/404.ts",
            get(move || {
                missing_counter.fetch_add(1, Ordering::Relaxed);
                async { StatusCode::NOT_FOUND }
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut flaky = new_job("flaky", &format!("{base}/flaky.m3u8")).unwrap();
    db.transfer(&mut flaky, &Notify::new()).await.unwrap();
    assert_eq!(flaky_hits.load(Ordering::Relaxed), 3);

    let mut missing = new_job("missing", &format!("{base}/missing.m3u8")).unwrap();
    let err = db.transfer(&mut missing, &Notify::new()).await.unwrap_err();
    assert!(err.to_string().contains("404"));
    assert_eq!(missing_hits.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn hls_resume_keeps_completed_count_without_flashing_zero() {
    let tmp = tempfile::tempdir().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let route = Router::new()
        .route(
            "/series.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXTINF:4,\nc.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route("/a.ts", get(|| async { vec![0x47u8; 188] }))
        .route("/b.ts", get(|| async { vec![0x47u8; 188] }))
        .route(
            "/c.ts",
            get(move || {
                let (finish, gate) = oneshot::channel();
                tx.send(finish).unwrap();
                async move {
                    gate.await.unwrap();
                    vec![0x47u8; 188]
                }
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("series", &format!("{base}/series.m3u8")).unwrap();
    let part = job.partial(&db.dir);
    fs::create_dir_all(&part).await.unwrap();
    let sources = format!("{base}/a.ts\n{base}/b.ts\n{base}/c.ts");
    let manifest = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n00000.ts\n#EXTINF:4,\n00001.ts\n#EXTINF:4,\n00002.ts\n#EXT-X-ENDLIST\n";
    fs::write(part.join(".sources"), format!("{sources}\n\n{manifest}"))
        .await
        .unwrap();
    fs::write(part.join("00000.ts"), [0x47u8; 188])
        .await
        .unwrap();
    fs::write(part.join("00001.ts"), [0x47u8; 188])
        .await
        .unwrap();
    job.done = 2;
    job.total = Some(3);
    job.status = "paused".into();
    db.save(&job, true).unwrap();

    db.action(action(&job.id, "resume")).unwrap();
    let release = timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let snapshot = db
        .list()
        .into_iter()
        .find(|item| item.id == job.id)
        .unwrap();
    assert_eq!(snapshot.done, 2);
    assert_eq!(snapshot.total, Some(3));
    assert_eq!(snapshot.bytes_done, 376);
    assert_eq!(snapshot.bytes_total, None);
    release.send(()).unwrap();
    let done = wait_for(&db, "done").await;
    assert_eq!(done.done, 3);
    assert_eq!(done.bytes_done, 564);
    assert_eq!(done.bytes_total, Some(564));
}

#[tokio::test]
async fn http_accepts_full_range_206_on_fresh_download() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new()
        .route(
            "/full.mp4",
            get(|| async {
                (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        (CONTENT_TYPE, "video/mp4"),
                        (CONTENT_RANGE, "bytes 0-63/64"),
                    ],
                    vec![7u8; 64],
                )
            }),
        )
        .route(
            "/partial.mp4",
            get(|| async {
                (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        (CONTENT_TYPE, "video/mp4"),
                        (CONTENT_RANGE, "bytes 0-31/64"),
                    ],
                    vec![7u8; 32],
                )
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    let mut ok = new_job("full", &format!("{base}/full.mp4")).unwrap();
    db.transfer(&mut ok, &Notify::new()).await.unwrap();
    assert_eq!(ok.done, 64);
    assert_eq!(fs::read(db.dir.join(ok.name)).await.unwrap(), vec![7u8; 64]);

    let mut bad = new_job("partial", &format!("{base}/partial.mp4")).unwrap();
    assert!(db.transfer(&mut bad, &Notify::new()).await.is_err());
    assert!(!db.dir.join(bad.name).exists());
}

#[test]
fn download_database_initializes_once_and_never_replaces_existing_data() {
    let tmp = tempfile::tempdir().unwrap();
    let existing = tmp.path().join("library.sqlite");
    std::fs::write(&existing, b"untouched").unwrap();
    let open = || Downloads::new(tmp.path(), tmp.path().join("out"), Client::new());
    let path = tmp.path().join("demo.mp4");
    let manager = open().unwrap();
    let id = manager.register(&path).unwrap();
    let job = new_job("movie", "https://media.test/movie.mp4").unwrap();
    manager.save(&job, true).unwrap();
    drop(manager);
    let reopened = open().unwrap();
    assert_eq!(reopened.path(&id, "media").unwrap(), path);
    assert_eq!(reopened.list()[0].id, job.id);
    assert_eq!(std::fs::read(existing).unwrap(), b"untouched");
    let database = reopened.db.lock().unwrap().path().unwrap().to_owned();
    drop(reopened);
    let db = Connection::open(database).unwrap();
    for version in [0, 999] {
        db.pragma_update(None, "user_version", version).unwrap();
        assert!(open().is_err());
        let saved: String = db
            .query_row("SELECT id FROM downloads", [], |r| r.get(0))
            .unwrap();
        assert_eq!(saved, job.id);
        let current: i64 = db
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(current, version);
    }
}

#[test]
fn offline_hls_requires_every_listed_segment_and_unchanged_byte_count() {
    let tmp = tempfile::tempdir().unwrap();
    let open = || Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    let manager = open();
    let mut job = new_job("movie", "https://media.test/movie.m3u8").unwrap();
    let package = manager.dir.join(&job.name);
    std::fs::create_dir_all(&package).unwrap();
    let manifest = "#EXTM3U\n#EXTINF:4,\n00000.ts\n#EXTINF:4,\n00001.ts\n#EXT-X-ENDLIST\n";
    let index = package.join("index.m3u8");
    std::fs::write(&index, manifest).unwrap();
    std::fs::write(package.join("00000.ts"), [0x47; 188]).unwrap();
    std::fs::write(package.join("unrelated.ts"), [0x47; 188]).unwrap();
    job.status = "done".into();
    job.total = Some(2);
    job.done = 2;
    job.bytes_total = Some(376);
    job.bytes_done = 376;
    manager.save(&job, true).unwrap();
    drop(manager);
    let recovered = || open().list().remove(0);
    let missing = recovered();
    assert_eq!(missing.status, "failed");
    assert_eq!((missing.done, missing.bytes_done), (1, 188));
    assert_eq!(missing.bytes_total, Some(376));
    assert!(open().path(&job.id, "index.m3u8").is_err());
    let second = package.join("00001.ts");
    std::fs::write(&second, [0; 188]).unwrap();
    assert_eq!(recovered().status, "failed");
    std::fs::write(&second, [0x47; 376]).unwrap();
    assert_eq!(recovered().status, "failed");
    std::fs::write(&second, [0x47; 188]).unwrap();
    let complete = recovered();
    assert_eq!(complete.status, "done");
    assert_eq!((complete.done, complete.bytes_done), (2, 376));
    for invalid in [
        manifest.replace("#EXT-X-ENDLIST", ""),
        manifest.replace("00001.ts", "00000.ts"),
        manifest.replace("00001.ts", "../00001.ts"),
        manifest.replace("#EXTINF:4,\n00001.ts\n", ""),
        manifest.replace("#EXTM3U", "not a playlist"),
    ] {
        std::fs::write(&index, invalid).unwrap();
        assert_eq!(recovered().status, "failed");
    }
}

#[test]
fn interrupted_hls_with_a_final_directory_needs_a_valid_init_segment() {
    let tmp = tempfile::tempdir().unwrap();
    let open = || Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    let manager = open();
    let mut job = new_job("movie", "https://media.test/movie.m3u8").unwrap();
    let package = manager.dir.join(&job.name);
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(
        package.join("index.m3u8"),
        "#EXTM3U\n#EXT-X-MAP:URI=\"00000.mp4\"\n#EXTINF:4,\n00001.mp4\n#EXT-X-ENDLIST\n",
    )
    .unwrap();
    std::fs::write(package.join("00001.mp4"), b"\0\0\0\x08moof").unwrap();
    job.status = "running".into();
    job.total = Some(2);
    manager.save(&job, true).unwrap();
    drop(manager);
    assert_eq!(open().list()[0].status, "failed");
    let init = package.join("00000.mp4");
    std::fs::write(&init, b"\0\0\0\x20ftyp").unwrap();
    assert_eq!(open().list()[0].status, "failed");
    std::fs::write(&init, b"\0\0\0\x08ftyp").unwrap();
    let recovered = open().list().remove(0);
    assert_eq!(recovered.status, "done");
    assert_eq!((recovered.done, recovered.bytes_total), (2, Some(16)));
    #[cfg(unix)]
    {
        std::fs::remove_file(&init).unwrap();
        std::os::unix::fs::symlink("00001.mp4", &init).unwrap();
        assert_eq!(open().list()[0].status, "failed");
    }
}

#[test]
fn validates_download_poster_and_title() {
    let url = || remote("https://media.test/ep1.mp4").unwrap();
    for valid in ["", "https://cdn.example.org/poster.jpg"] {
        let job = Job::new(
            JobSpec {
                group_key: "show|2025",
                group_title: "测试剧",
                episode_name: "第01集",
                quality: "1080P",
                poster: valid,
            },
            url(),
        )
        .unwrap();
        assert_eq!(job.poster, valid);
        assert_eq!(job.title, "测试剧 · 第01集 · 1080P");
    }
    for invalid in [
        "javascript:alert(1)",
        "/art/poster.webp",
        "/art/../secret.webp",
        "/art/bad.png",
        "http://127.0.0.1/poster.jpg",
        "file:///etc/passwd",
    ] {
        assert!(
            Job::new(
                JobSpec {
                    group_key: "show|2025",
                    group_title: "测试剧",
                    episode_name: "第01集",
                    quality: "1080P",
                    poster: invalid,
                },
                url(),
            )
            .is_err(),
            "{invalid}"
        );
    }
}

#[tokio::test]
async fn restart_damaged_hls_keeps_original_files_and_persists_new_location() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new()
        .route(
            "/movie.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST" }),
        )
        .route("/a.ts", get(|| async { vec![0x47; 188] }));
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("movie", &format!("{base}/movie.m3u8")).unwrap();
    let original = db.dir.join(&job.name);
    fs::create_dir_all(&original).await.unwrap();
    fs::write(original.join("index.m3u8"), "damaged")
        .await
        .unwrap();
    job.status = "done".into();
    job.total = Some(1);
    db.save(&job, true).unwrap();
    let client = db.client.clone();
    drop(db);
    let db = Downloads::new(tmp.path(), tmp.path().join("out"), client).unwrap();
    assert_eq!(db.list()[0].status, "failed");
    db.action(action(&job.id, "restart")).unwrap();
    let done = wait_for(&db, "done").await;
    assert_eq!(done.id, job.id);
    assert_ne!(done.name, job.name);
    assert_eq!(
        fs::read(original.join("index.m3u8")).await.unwrap(),
        b"damaged"
    );
    drop(db);
    let reopened = Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    assert_eq!(
        reopened.path(&job.id, "00000.ts").unwrap(),
        reopened.dir.join(done.name).join("00000.ts")
    );
}

#[tokio::test]
async fn group_actions_pause_resume_and_remove_atomically() {
    let tmp = tempfile::tempdir().unwrap();
    let (tx, mut requests) = mpsc::unbounded_channel();
    let route = Router::new().route(
        "/{name}",
        get(
            move |axum::extract::Path(name): axum::extract::Path<String>| {
                let (finish, gate) = oneshot::channel();
                tx.send((name, finish)).unwrap();
                async move {
                    gate.await.unwrap();
                    ([(CONTENT_TYPE, "video/mp4")], vec![5u8; 32])
                }
            },
        ),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    db.action(concurrency(2)).unwrap();
    for (idx, ep) in ["第01集", "第02集", "第03集"].iter().enumerate() {
        db.action(add_action(
            "show-a|2025",
            "甲剧",
            ep,
            "1080P",
            "https://cdn.example.org/poster.jpg",
            format!("{base}/a{idx}.mp4"),
        ))
        .unwrap();
    }
    db.action(add_action(
        "show-b|2025",
        "乙剧",
        "第01集",
        "720P",
        "",
        format!("{base}/b0.mp4"),
    ))
    .unwrap();

    let (_n1, _g1) = timeout(Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    let (_n2, _g2) = timeout(Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();

    assert!(db
        .action(group_action("show-a|2025", "remove_group"))
        .is_err());

    db.action(group_action("show-a|2025", "pause_group"))
        .unwrap();
    timeout(Duration::from_secs(3), async {
        loop {
            let list = db.list();
            let a_paused = list
                .iter()
                .filter(|j| j.group_key == "show-a|2025" && j.status == "paused")
                .count();
            if a_paused == 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    let (b_name, b_gate) = timeout(Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(b_name, "b0.mp4");
    b_gate.send(()).unwrap();
    wait_for(&db, "done").await;

    db.action(group_action("show-a|2025", "resume_group"))
        .unwrap();
    let mut gates = Vec::new();
    for _ in 0..2 {
        gates.push(
            timeout(Duration::from_secs(3), requests.recv())
                .await
                .unwrap()
                .unwrap(),
        );
    }
    gates.remove(0).1.send(()).unwrap();
    let third = timeout(Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    gates.push(third);
    for (_, gate) in gates {
        gate.send(()).unwrap();
    }
    wait_for_count(&db, "done", 4).await;

    let done_names: Vec<String> = db
        .list()
        .into_iter()
        .filter(|j| j.group_key == "show-a|2025")
        .map(|j| j.name)
        .collect();
    db.action(group_action("show-a|2025", "remove_group"))
        .unwrap();
    let remaining = db.list();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].group_key, "show-b|2025");
    for name in done_names {
        assert!(db.dir.join(name).is_file());
    }
    assert!(db.action(group_action("missing", "pause_group")).is_err());
    assert!(db.action(group_action("missing", "resume_group")).is_err());
    assert!(db.action(group_action("missing", "remove_group")).is_err());
}

#[tokio::test]
async fn remove_group_deletes_unfinished_partials_and_keeps_finished_files() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    fs::create_dir_all(&db.dir).await.unwrap();

    let mut done = Job::new(
        JobSpec {
            group_key: "mix|2025",
            group_title: "混合剧",
            episode_name: "第01集",
            quality: "1080P",
            poster: "",
        },
        remote("https://media.test/mix-1.mp4").unwrap(),
    )
    .unwrap();
    done.status = "done".into();
    done.done = 16;
    done.total = Some(16);
    fs::write(db.dir.join(&done.name), [1u8; 16]).await.unwrap();
    db.save(&done, true).unwrap();

    let mut paused = Job::new(
        JobSpec {
            group_key: "mix|2025",
            group_title: "混合剧",
            episode_name: "第02集",
            quality: "1080P",
            poster: "",
        },
        remote("https://media.test/mix-2.m3u8").unwrap(),
    )
    .unwrap();
    paused.status = "paused".into();
    let part = paused.partial(&db.dir);
    fs::create_dir_all(&part).await.unwrap();
    fs::write(part.join("00000.ts"), [0x47u8; 188])
        .await
        .unwrap();
    db.save(&paused, true).unwrap();

    db.action(group_action("mix|2025", "remove_group")).unwrap();
    assert!(db.list().is_empty());
    assert!(db.dir.join(&done.name).is_file());
    assert!(!part.exists());
}

#[tokio::test]
async fn hls_limits_per_host_segment_concurrency() {
    let tmp = tempfile::tempdir().unwrap();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let cur = in_flight.clone();
    let max_seen = peak.clone();
    let manifest = {
        let mut lines = vec!["#EXTM3U".to_string(), "#EXT-X-TARGETDURATION:4".to_string()];
        for i in 0..8 {
            lines.push("#EXTINF:4,".to_string());
            lines.push(format!("s{i}.ts"));
        }
        lines.push("#EXT-X-ENDLIST".to_string());
        lines.join("\n")
    };
    let route = Router::new()
        .route(
            "/{ep}/index.m3u8",
            get(move || {
                let body = manifest.clone();
                async move { body }
            }),
        )
        .route(
            "/{ep}/{seg}",
            get(move || {
                let cur = cur.clone();
                let max_seen = max_seen.clone();
                async move {
                    let now = cur.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    cur.fetch_sub(1, Ordering::SeqCst);
                    vec![0x47u8; 188]
                }
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    db.action(concurrency(4)).unwrap();
    for ep in 1..=4 {
        db.action(add_action(
            "limit|2025",
            "限流剧",
            &format!("第0{ep}集"),
            "1080P",
            "",
            format!("{base}/ep{ep}/index.m3u8"),
        ))
        .unwrap();
    }
    wait_for_count(&db, "done", 4).await;
    let observed = peak.load(Ordering::SeqCst);
    assert!(
        observed > 0 && observed <= super::HOST_SEGMENT_CONCURRENCY,
        "peak={observed}"
    );
}

#[test]
fn resume_requires_exact_range() {
    assert_eq!(check_range("bytes 40-99/100", 40, Some(60)).unwrap(), 100);
    for header in [
        "bytes 0-99/100",
        "bytes 40-98/100",
        "bytes 40-99/*",
        "bytes 40-0/0",
    ] {
        assert!(check_range(header, 40, Some(60)).is_err());
    }
    assert!(!valid_segment(b"<html>error", false, 11));
}

#[test]
fn filename_cannot_escape_and_jobs_survive_restart() {
    let temp = tempfile::tempdir().unwrap();
    let db = || Downloads::new(temp.path(), temp.path().join("media"), Client::new()).unwrap();
    let mut job = new_job("../x\\a:b", "https://example.org/a.mp4?s=1").unwrap();
    assert!(job.name.starts_with("xab-"));
    job.status = "running".into();
    db().save(&job, true).unwrap();
    let restored = db().list();
    assert_eq!(restored[0].status, "paused");
    assert_eq!(restored[0].group_key, "../x\\a:b");
    assert!(db().path(&job.id, "../test").is_err());
    assert!(new_job("..", "https://example.org/a.mp4").is_err());
}

#[tokio::test]
async fn hls_streams_live_bytes_done_and_persists_v3_final_bytes_total() {
    use axum::body::{Body, Bytes};
    use std::io::Error;

    let tmp = tempfile::tempdir().unwrap();
    let (gate_tx, gate_rx) = oneshot::channel::<()>();
    let gate_rx = Arc::new(tokio::sync::Mutex::new(Some(gate_rx)));
    let route = Router::new()
        .route(
            "/live.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route(
            "/a.ts",
            get(move || {
                let gate_rx = gate_rx.clone();
                async move {
                    let rx = gate_rx.lock().await.take().unwrap();
                    let first = vec![0x47u8; 1880];
                    let second = vec![0x47u8; 1880];
                    let body = stream::once(async move { Ok::<Bytes, Error>(Bytes::from(first)) })
                        .chain(stream::once(async move {
                            let _ = rx.await;
                            Ok::<Bytes, Error>(Bytes::from(second))
                        }));
                    (
                        StatusCode::OK,
                        [(CONTENT_LENGTH, "3760")],
                        Body::from_stream(body),
                    )
                }
            }),
        )
        .route("/b.ts", get(|| async { vec![0x47u8; 1880] }));
    let (db, base) = fixture(tmp.path(), route).await;
    db.action(add_action(
        "live|2025",
        "实时剧",
        "第01集",
        "1080P",
        "",
        format!("{base}/live.m3u8"),
    ))
    .unwrap();

    timeout(Duration::from_secs(4), async {
        loop {
            if let Some(job) = db.list().into_iter().next() {
                if job.bytes_done >= 1880 && job.done < 2 {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    let mid = db.list().into_iter().next().unwrap();
    assert!(mid.bytes_done >= 1880 && mid.bytes_done < 5640);
    assert_eq!(mid.bytes_total, None);

    gate_tx.send(()).unwrap();
    let done = wait_for(&db, "done").await;
    assert_eq!(done.done, 2);
    assert_eq!(done.total, Some(2));
    assert_eq!(done.bytes_done, 5640);
    assert_eq!(done.bytes_total, Some(5640));

    drop(db);
    let reopened = Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    let persisted = reopened.list().into_iter().next().unwrap();
    assert_eq!(persisted.status, "done");
    assert_eq!(persisted.done, 2);
    assert_eq!(persisted.bytes_done, 5640);
    assert_eq!(persisted.bytes_total, Some(5640));
}

#[tokio::test]
async fn hls_retry_rolls_back_failed_attempt_bytes_without_inflation() {
    use axum::body::{Body, Bytes};
    use std::io::Error;

    let tmp = tempfile::tempdir().unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen = attempts.clone();
    let (retry_tx, mut retry_rx) = mpsc::unbounded_channel::<oneshot::Sender<()>>();
    let route = Router::new()
        .route(
            "/retry.m3u8",
            get(|| async { "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST" }),
        )
        .route(
            "/a.ts",
            get(move || {
                let n = seen.fetch_add(1, Ordering::SeqCst);
                let retry_tx = retry_tx.clone();
                async move {
                    if n == 0 {
                        let body = stream::once(async {
                            Ok::<Bytes, Error>(Bytes::from(vec![0x47u8; 1880]))
                        });
                        (
                            StatusCode::OK,
                            [(CONTENT_LENGTH, "3760")],
                            Body::from_stream(body),
                        )
                    } else if n == 1 {
                        let (release, gate) = oneshot::channel();
                        retry_tx.send(release).unwrap();
                        let _ = gate.await;
                        let body = stream::once(async {
                            Ok::<Bytes, Error>(Bytes::from(vec![0x47u8; 940]))
                        });
                        (
                            StatusCode::OK,
                            [(CONTENT_LENGTH, "3760")],
                            Body::from_stream(body),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            [(CONTENT_LENGTH, "3760")],
                            Body::from(vec![0x47u8; 3760]),
                        )
                    }
                }
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    db.action(add_action(
        "retry|2025",
        "重试剧",
        "第01集",
        "1080P",
        "",
        format!("{base}/retry.m3u8"),
    ))
    .unwrap();

    let release_second = timeout(Duration::from_secs(4), retry_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let after_rollback = db.list().into_iter().next().unwrap();
    assert_eq!(after_rollback.bytes_done, 0);
    release_second.send(()).unwrap();

    let done = wait_for(&db, "done").await;
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert_eq!(done.done, 1);
    assert_eq!(done.bytes_done, 3760);
    assert_eq!(done.bytes_total, Some(3760));
}

#[tokio::test]
async fn hls_recover_counts_existing_segment_bytes_and_restart_resets_metrics() {
    let tmp = tempfile::tempdir().unwrap();
    let route = Router::new()
        .route(
            "/recover.m3u8",
            get(|| async {
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXTINF:4,\nc.ts\n#EXT-X-ENDLIST"
            }),
        )
        .route("/a.ts", get(|| async { vec![0x47u8; 188] }))
        .route("/b.ts", get(|| async { vec![0x47u8; 376] }))
        .route("/c.ts", get(|| async { vec![0x47u8; 564] }));
    let (db, base) = fixture(tmp.path(), route).await;
    let mut job = new_job("recover", &format!("{base}/recover.m3u8")).unwrap();
    let part = job.partial(&db.dir);
    fs::create_dir_all(&part).await.unwrap();
    let sources = format!("{base}/a.ts\n{base}/b.ts\n{base}/c.ts");
    let manifest = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n00000.ts\n#EXTINF:4,\n00001.ts\n#EXTINF:4,\n00002.ts\n#EXT-X-ENDLIST\n";
    fs::write(part.join(".sources"), format!("{sources}\n\n{manifest}"))
        .await
        .unwrap();
    fs::write(part.join("00002.ts"), [0u8; 188]).await.unwrap();
    fs::write(part.join("00003.ts"), [0x47u8; 188])
        .await
        .unwrap();
    fs::write(part.join("00000.ts"), [0x47u8; 188])
        .await
        .unwrap();
    fs::write(part.join("00001.ts"), [0x47u8; 376])
        .await
        .unwrap();
    job.status = "running".into();
    job.done = 0;
    job.total = Some(3);
    job.bytes_done = 0;
    job.bytes_total = Some(9999);
    db.save(&job, true).unwrap();
    drop(db);

    let reopened = Downloads::new(tmp.path(), tmp.path().join("out"), Client::new()).unwrap();
    let recovered = reopened.list().into_iter().next().unwrap();
    assert_eq!(recovered.status, "paused");
    assert_eq!(recovered.done, 2);
    assert_eq!(recovered.bytes_done, 564);
    assert_eq!(recovered.bytes_total, None);

    reopened.action(action(&job.id, "restart")).unwrap();
    assert!(!part.exists());
    let restarted = reopened.list().into_iter().next().unwrap();
    assert_eq!(restarted.done, 0);
    assert_eq!(restarted.total, None);
    assert_eq!(restarted.bytes_done, 0);
    assert_eq!(restarted.bytes_total, None);
}

#[tokio::test]
async fn unlimited_concurrency_runs_all_jobs_while_capping_per_host_requests() {
    let tmp = tempfile::tempdir().unwrap();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let cur_m = in_flight.clone();
    let max_m = peak.clone();
    let cur_s = in_flight.clone();
    let max_s = peak.clone();
    let manifest =
        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\ns1.ts\n#EXT-X-ENDLIST\n";
    let route = Router::new()
        .route(
            "/{ep}/index.m3u8",
            get(move || {
                let cur = cur_m.clone();
                let max_seen = max_m.clone();
                async move {
                    let now = cur.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    cur.fetch_sub(1, Ordering::SeqCst);
                    manifest
                }
            }),
        )
        .route(
            "/{ep}/{seg}",
            get(move || {
                let cur = cur_s.clone();
                let max_seen = max_s.clone();
                async move {
                    let now = cur.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    cur.fetch_sub(1, Ordering::SeqCst);
                    vec![0x47u8; 188]
                }
            }),
        );
    let (db, base) = fixture(tmp.path(), route).await;
    db.action(concurrency_unlimited()).unwrap();
    for ep in 1..=10 {
        db.action(add_action(
            "unlimited|2026",
            "无限制测试剧",
            &format!("第{ep:02}集"),
            "1080P",
            "",
            format!("{base}/ep{ep}/index.m3u8"),
        ))
        .unwrap();
    }
    let running_count = db
        .list()
        .into_iter()
        .filter(|j| j.status == "running" || j.status == "done")
        .count();
    assert_eq!(running_count, 10);
    wait_for_count(&db, "done", 10).await;
    let observed = peak.load(Ordering::SeqCst);
    assert!(
        observed > 0 && observed <= super::HOST_SEGMENT_CONCURRENCY,
        "peak={observed}"
    );
}

#[tokio::test]
async fn host_aware_dispatch_balances_multiple_sources_before_stacking_same_host() {
    let tmp = tempfile::tempdir().unwrap();
    let gate = Arc::new(tokio::sync::Notify::new());
    let started = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let gate_ref = gate.clone();
    let started_ref = started.clone();
    let route = Router::new().route(
        "/{tag}/video.mp4",
        get(
            move |axum::extract::Path(tag): axum::extract::Path<String>| {
                let gate = gate_ref.clone();
                let started = started_ref.clone();
                async move {
                    started.lock().unwrap().push(tag.clone());
                    if tag == "seed" {
                        gate.notified().await;
                    } else {
                        tokio::time::sleep(Duration::from_millis(35)).await;
                    }
                    (
                        [(CONTENT_TYPE, "video/mp4"), (ETAG, "\"v1\"")],
                        vec![0u8; 2048],
                    )
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let client = Client::builder()
        .resolve("alpha.test", addr)
        .resolve("beta.test", addr)
        .no_proxy()
        .build()
        .unwrap();
    tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });
    let db = Downloads::with_retry_delays(
        tmp.path(),
        tmp.path().join("out"),
        client,
        FAST_RETRY_DELAYS,
    )
    .unwrap();
    let alpha = format!("http://alpha.test:{}", addr.port());
    let beta = format!("http://beta.test:{}", addr.port());

    db.action(concurrency(1)).unwrap();
    db.action(add_action(
        "seed|2026",
        "占位",
        "01",
        "1080P",
        "",
        format!("{alpha}/seed/video.mp4"),
    ))
    .unwrap();
    timeout(Duration::from_secs(2), async {
        while started.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    for ep in 1..=3 {
        db.action(add_action(
            "a|2026",
            "剧A",
            &format!("第0{ep}集"),
            "1080P",
            "",
            format!("{alpha}/a{ep}/video.mp4"),
        ))
        .unwrap();
    }
    for ep in 1..=2 {
        db.action(add_action(
            "b|2026",
            "剧B",
            &format!("第0{ep}集"),
            "1080P",
            "",
            format!("{beta}/b{ep}/video.mp4"),
        ))
        .unwrap();
    }

    db.action(concurrency(2)).unwrap();
    timeout(Duration::from_secs(2), async {
        while started.lock().unwrap().len() < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    let first_dispatched = started.lock().unwrap()[1].clone();
    assert_eq!(
        first_dispatched, "b1",
        "alpha already has active job, so second slot must prioritize idle beta host first"
    );

    gate.notify_waiters();
    wait_for_count(&db, "done", 6).await;

    let order = started.lock().unwrap().clone();
    let a1_pos = order.iter().position(|t| t == "a1").unwrap();
    let a2_pos = order.iter().position(|t| t == "a2").unwrap();
    let a3_pos = order.iter().position(|t| t == "a3").unwrap();
    assert!(
        a1_pos < a2_pos && a2_pos < a3_pos,
        "same host should keep episode FIFO order: {order:?}"
    );
}

#[tokio::test]
async fn shared_host_backoff_coordinates_retries_on_429_without_failing() {
    let tmp = tempfile::tempdir().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hit_times = Arc::new(std::sync::Mutex::new(Vec::<std::time::Instant>::new()));
    let hits_ref = hits.clone();
    let times_ref = hit_times.clone();
    let manifest = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns0.ts\n#EXT-X-ENDLIST\n";
    let route = Router::new()
        .route("/{ep}/index.m3u8", get(move || async move { manifest }))
        .route(
            "/{ep}/s0.ts",
            get(move || {
                let hits = hits_ref.clone();
                let times = times_ref.clone();
                async move {
                    let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
                    times.lock().unwrap().push(std::time::Instant::now());
                    if n == 1 {
                        return (
                            StatusCode::TOO_MANY_REQUESTS,
                            [(RETRY_AFTER, "0")],
                            Vec::new(),
                        )
                            .into_response();
                    }
                    (StatusCode::OK, vec![0x47u8; 188]).into_response()
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let client = Client::builder()
        .resolve("media.test", addr)
        .no_proxy()
        .build()
        .unwrap();
    tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });
    let retry_delays = [
        Duration::from_millis(80),
        Duration::from_millis(120),
        Duration::from_millis(160),
    ];
    let db = Downloads::with_retry_delays(tmp.path(), tmp.path().join("out"), client, retry_delays)
        .unwrap();
    let base = format!("http://media.test:{}", addr.port());

    db.action(concurrency(2)).unwrap();
    db.action(add_action(
        "rl|2026",
        "限流协同",
        "01",
        "1080P",
        "",
        format!("{base}/ep1/index.m3u8"),
    ))
    .unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;
    db.action(add_action(
        "rl|2026",
        "限流协同",
        "02",
        "1080P",
        "",
        format!("{base}/ep2/index.m3u8"),
    ))
    .unwrap();
    wait_for_count(&db, "done", 2).await;
    assert!(hits.load(Ordering::SeqCst) >= 3);
    assert!(db.list().into_iter().all(|j| j.status == "done"));
}

#[tokio::test]
async fn http_direct_downloads_respect_per_host_limit_and_retry_429() {
    let tmp = tempfile::tempdir().unwrap();
    let payload = Arc::new(
        (0..(17 * 1024 * 1024))
            .map(|i| (i % 251) as u8)
            .collect::<Vec<u8>>(),
    );
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let range_hits = Arc::new(AtomicUsize::new(0));
    let data = payload.clone();
    let cur = in_flight.clone();
    let max_seen = peak.clone();
    let rh = range_hits.clone();
    let route = Router::new().route(
        "/{ep}/video.mp4",
        get(move |headers: axum::http::HeaderMap| {
            let data = data.clone();
            let cur = cur.clone();
            let max_seen = max_seen.clone();
            let rh = rh.clone();
            async move {
                let now = cur.fetch_add(1, Ordering::SeqCst) + 1;
                max_seen.fetch_max(now, Ordering::SeqCst);
                let total = data.len();
                let resp = if let Some(range) = headers.get(RANGE).and_then(|v| v.to_str().ok()) {
                    let hit = rh.fetch_add(1, Ordering::SeqCst) + 1;
                    if hit == 2 {
                        cur.fetch_sub(1, Ordering::SeqCst);
                        return (StatusCode::TOO_MANY_REQUESTS, Vec::new()).into_response();
                    }
                    let span = range.strip_prefix("bytes=").unwrap();
                    let (a, b) = span.split_once('-').unwrap();
                    let start: usize = a.parse().unwrap();
                    let end = b.parse::<usize>().unwrap().min(total - 1);
                    tokio::time::sleep(Duration::from_millis(12)).await;
                    (
                        StatusCode::PARTIAL_CONTENT,
                        [
                            (CONTENT_TYPE, "video/mp4".to_string()),
                            (ACCEPT_RANGES, "bytes".to_string()),
                            (ETAG, "\"big\"".to_string()),
                            (CONTENT_RANGE, format!("bytes {start}-{end}/{total}")),
                        ],
                        data[start..=end].to_vec(),
                    )
                        .into_response()
                } else {
                    (
                        StatusCode::OK,
                        [
                            (CONTENT_TYPE, "video/mp4".to_string()),
                            (ACCEPT_RANGES, "bytes".to_string()),
                            (ETAG, "\"big\"".to_string()),
                            (CONTENT_LENGTH, total.to_string()),
                        ],
                        data.as_ref().clone(),
                    )
                        .into_response()
                };
                cur.fetch_sub(1, Ordering::SeqCst);
                resp
            }
        }),
    );
    let (db, base) = fixture(tmp.path(), route).await;
    db.action(concurrency_unlimited()).unwrap();
    for ep in 1..=3 {
        db.action(add_action(
            "http|2026",
            "直链大文件",
            &format!("0{ep}"),
            "1080P",
            "",
            format!("{base}/ep{ep}/video.mp4"),
        ))
        .unwrap();
    }
    wait_for_count(&db, "done", 3).await;
    let observed = peak.load(Ordering::SeqCst);
    assert!(
        observed > 0 && observed <= super::HOST_SEGMENT_CONCURRENCY,
        "peak={observed}"
    );
    for job in db.list() {
        assert_eq!(job.status, "done");
        assert_eq!(job.bytes_done as usize, payload.len());
        let saved = std::fs::read(db.dir.join(&job.name)).unwrap();
        assert_eq!(saved.len(), payload.len());
        assert_eq!(saved[0], payload[0]);
        assert_eq!(saved[payload.len() - 1], payload[payload.len() - 1]);
    }
}
