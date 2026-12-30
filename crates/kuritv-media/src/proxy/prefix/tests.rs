use super::*;
use crate::proxy::tests::spawn_proxy;
use axum::{routing::get, Router};
use kuritv_net::remote;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::net::TcpListener;

#[test]
fn prefix_keeps_only_contiguous_bytes_and_shares_complete_blocks() {
    let bytes: Vec<u8> = (0..(PREFIX_BLOCK * 2 + 19))
        .map(|i| (i % 251) as u8)
        .collect();
    let mut data = PrefixData::new(Bytes::copy_from_slice(&bytes[..7]));
    data.append(8, &bytes[8..]);
    assert_eq!(data.len, 7);
    for first in (0..bytes.len()).step_by(103) {
        let end = (first + 217).min(bytes.len());
        data.append(first, &bytes[first..end]);
        data.append(first, &bytes[first..end]);
    }
    assert_eq!(data.len, bytes.len());
    assert_eq!(data.blocks.len(), 3);
    assert_eq!(data.pending.len(), 12);
    let snapshot = data.slices(7, data.len);
    assert_eq!(snapshot[0].as_ptr(), data.blocks[1].as_ptr());
    assert_eq!(snapshot.concat(), bytes[7..]);
    for (first, end) in [
        (4, 9),
        (7, PREFIX_BLOCK + 7),
        (PREFIX_BLOCK + 5, bytes.len() - 2),
        (bytes.len() - 5, bytes.len()),
    ] {
        assert_eq!(data.slices(first, end).concat(), bytes[first..end]);
    }
    data.append(data.len, b"more");
    assert_eq!(snapshot.concat(), bytes[7..]);
}

#[test]
fn prefix_respects_cache_policy_and_range_bounds() {
    let url = remote("https://media.test/clip.mp4").unwrap();
    let mut h = HeaderMap::new();
    for tag in ["W/\"1\"", "missing-quotes", "\"two words\""] {
        h.insert(ETAG, HeaderValue::from_static(tag));
        assert!(cacheable_tag(&h).is_none());
    }
    h.insert(ETAG, HeaderValue::from_static("\"1\""));
    for rule in ["no-store", "private, no-cache", "max-age=1", "max-age = 0"] {
        h.insert(CACHE_CONTROL, HeaderValue::from_static(rule));
        assert!(cacheable_tag(&h).is_none());
    }
    h.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=30"),
    );
    h.insert(AGE, HeaderValue::from_static("10"));
    assert_eq!(cacheable_tag(&h).unwrap().1, Duration::from_secs(20));
    h.insert(AGE, HeaderValue::from_static("31"));
    assert!(cacheable_tag(&h).is_none());
    h.remove(AGE);
    h.insert(CACHE_CONTROL, HeaderValue::from_static("max-age=3600"));
    assert_eq!(cacheable_tag(&h).unwrap().1, Duration::from_secs(60));
    h.remove(CACHE_CONTROL);
    let mut p = Prefix {
        url: url.clone(),
        total: 16,
        data: PrefixData::new(Bytes::from_static(b"01234567")),
        tag: cacheable_tag(&h).unwrap().0,
        created: Instant::now(),
        expires: Instant::now() + PREFIX_TTL,
    };
    let original_expiry = p.expires;
    assert!(p.refresh_policy(&h));
    assert_eq!(p.expires, original_expiry);
    h.insert(CACHE_CONTROL, HeaderValue::from_static("max-age=12"));
    assert!(p.refresh_policy(&h));
    let shorter = p.expires;
    assert!(shorter <= Instant::now() + Duration::from_secs(12));
    h.remove(CACHE_CONTROL);
    assert!(p.refresh_policy(&h));
    assert_eq!(p.expires, shorter);
    h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    assert!(!p.refresh_policy(&h));
    h.remove(CACHE_CONTROL);
    for span in [
        "bytes=5-2",
        "bytes=0-1,4-5",
        "bytes=8-9",
        "bytes=+0-3",
        "bytes=-4",
    ] {
        h.insert(RANGE, HeaderValue::from_static(span));
        assert!(p.range(&url, &h).is_none());
    }
    h.insert(RANGE, HeaderValue::from_static("bytes=6-"));
    assert_eq!(p.range(&url, &h), Some((6, 15)));
    h.insert(IF_RANGE, HeaderValue::from_static("\"2\""));
    assert!(p.range(&url, &h).is_none());
    h.insert(IF_RANGE, p.tag.clone());
    assert_eq!(p.range(&url, &h), Some((6, 15)));
    p.expires = Instant::now();
    assert!(p.range(&url, &h).is_none());
}

#[tokio::test]
async fn wk_probes_reuse_only_same_valid_prefix() {
    let addr = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = addr.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let version = Arc::new(AtomicUsize::new(1));
    let data: Bytes = (0..(8 * 1024 * 1024 + 500))
        .map(|i| (i % 251) as u8)
        .collect::<Vec<_>>()
        .into();
    let source = {
        let data = data.clone();
        let calls = calls.clone();
        let version = version.clone();
        move |headers: HeaderMap| {
            let tag = format!("\"v{}\"", version.load(Ordering::Relaxed));
            let data = data.clone();
            calls.fetch_add(1, Ordering::Relaxed);
            async move {
                let mut res = Response::builder()
                    .header(CONTENT_TYPE, "video/mp4")
                    .header(ETAG, &tag);
                if headers.get(IF_RANGE).is_some_and(|v| v != tag.as_str()) {
                    return res.body(Body::from(data)).unwrap();
                }
                let span = headers[RANGE]
                    .to_str()
                    .unwrap()
                    .strip_prefix("bytes=")
                    .unwrap();
                let (first, last) = span.split_once('-').unwrap();
                let (first, last) = (
                    first.parse::<usize>().unwrap(),
                    last.parse::<usize>().unwrap().min(data.len() - 1),
                );
                if first == 0 && last != 1 && last != 1445 {
                    assert_eq!(last, 1024 * 1024 - 1);
                }
                if first > 0 {
                    assert_eq!(headers[IF_RANGE], tag);
                }
                res = res.status(206).header(
                    CONTENT_RANGE,
                    format!("bytes {first}-{last}/{}", data.len()),
                );
                res.body(Body::from(data.slice(first..=last))).unwrap()
            }
        }
    };
    let upstream = Router::new().route("/clip.mp4", get(source));
    let up_task = tokio::spawn(async move { axum::serve(addr, upstream).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("media.test", port)
        .build()
        .unwrap();
    let (endpoint, proxy_task) = spawn_proxy(client, false).await;
    let caller = Client::builder().no_proxy().build().unwrap();
    let fetch = |query: &str, end: usize| {
        caller
            .get(format!("{endpoint}/media"))
            .query(&[(
                "url",
                format!("http://media.test:{}/clip.mp4?k={query}", port.port()),
            )])
            .header(RANGE, format!("bytes=0-{end}"))
    };
    for end in [1, 1445, 1] {
        let r = fetch("a", end).send().await.unwrap();
        assert_eq!(r.status(), 206);
        assert_eq!(
            r.headers()[CONTENT_RANGE],
            format!("bytes 0-{end}/{}", data.len())
        );
        assert_eq!(r.bytes().await.unwrap(), data.slice(..=end));
    }
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let full = fetch("a", data.len() - 1).send().await.unwrap();
    assert_eq!(full.bytes().await.unwrap(), data);
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    let limit = 8 * 1024 * 1024;
    let replay = fetch("a", limit - 1).send().await.unwrap();
    assert_eq!(replay.bytes().await.unwrap(), data.slice(..limit));
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    let full = fetch("a", data.len() - 1).send().await.unwrap();
    assert_eq!(full.bytes().await.unwrap(), data);
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    let other = fetch("b", 1).send().await.unwrap();
    assert_eq!(other.bytes().await.unwrap().len(), 2);
    assert_eq!(calls.load(Ordering::Relaxed), 4);
    version.store(2, Ordering::Relaxed);
    let stale = fetch("b", data.len() - 1).send().await.unwrap();
    assert!(stale.bytes().await.is_err());
    let changed = fetch("b", 1)
        .header(IF_RANGE, "\"v1\"")
        .send()
        .await
        .unwrap();
    assert_eq!(changed.status(), 200);
    assert_eq!(changed.headers()[ETAG], "\"v2\"");
    up_task.abort();
    proxy_task.abort();
}

#[tokio::test]
async fn slow_prefetch_does_not_delay_initial_probe() {
    let addr = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = addr.local_addr().unwrap();
    let source = Router::new().route(
        "/clip.mp4",
        get(|| async {
            let chunks =
                stream::once(async { Ok::<_, std::io::Error>(Bytes::from_static(b"0123")) })
                    .chain(stream::pending());
            partial(0, PREFIX_SIZE as u64 - 1, 4_000_000)
                .header(ETAG, "\"one\"")
                .body(Body::from_stream(chunks))
                .unwrap()
        }),
    );
    let up_task = tokio::spawn(async move { axum::serve(addr, source).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .resolve("media.test", port)
        .build()
        .unwrap();
    let (endpoint, proxy_task) = spawn_proxy(client, false).await;
    for (end, expected) in [(1, "01"), (3, "0123")] {
        let answer = Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!(
                "{endpoint}/media?url=http://media.test:{}/clip.mp4",
                port.port()
            ))
            .header(RANGE, format!("bytes=0-{end}"))
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.text().await.unwrap(), expected);
    }
    up_task.abort();
    proxy_task.abort();
}
