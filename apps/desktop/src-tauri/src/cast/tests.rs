use super::{
    control,
    dlna::{client, description, field, location, parse_xml, soap, TARGET, TRANSPORT},
    share::share_file,
    start, Casting, Device, Renderer, Session, SESSION_LIMIT,
};
use crate::server::Server;
use axum::{
    http::{HeaderMap, StatusCode},
    routing::post,
    Router,
};
use std::{
    future::IntoFuture,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::{net::TcpListener, sync::Mutex, time::Instant};
use url::Url;
use uuid::Uuid;

const TV: Ipv4Addr = Ipv4Addr::new(192, 168, 5, 7);
const LOOPBACK: Ipv4Addr = Ipv4Addr::LOCALHOST;

#[test]
fn ssdp_accepts_only_same_private_ipv4_renderer() {
    let packet = |url: &str| format!("HTTP/1.1 200 OK\r\nSt: {TARGET}\r\nLocation: {url}\r\n\r\n");
    let url = "http://192.168.5.7:1810/device.xml";
    let ok = packet(url);
    assert_eq!(location(ok.as_bytes(), TV).unwrap().as_str(), url);
    for ip in [
        LOOPBACK,
        Ipv4Addr::new(169, 254, 5, 1),
        Ipv4Addr::new(203, 0, 113, 1),
    ] {
        assert!(location(packet(&format!("http://{ip}/")).as_bytes(), ip).is_none());
    }
    for invalid in [
        "http://192.168.5.8/test",
        "https://192.168.5.7/a",
        "http://name.local/test",
        "http://user@192.168.5.7/a",
        "file:///tmp/file",
        "http://127.0.0.1/a",
        "http://192.168.5.7:0/a",
    ] {
        assert!(location(packet(invalid).as_bytes(), TV).is_none());
    }
    assert!(location(ok.replace("MediaRenderer", "MediaServer").as_bytes(), TV).is_none());
    assert!(location(ok.replace("200", "302").as_bytes(), TV).is_none());
    assert!(location(packet(&format!("{url}\r\nLOCATION: {url}")).as_bytes(), TV).is_none());
    assert!(location(&[b' '; 8193], TV).is_none());
}

#[test]
fn description_checks_url_base_and_transport_service() {
    let base = Url::parse("http://192.168.5.7:1810/a/info.xml").unwrap();
    let xml = format!(
        r#"<root xmlns="urn:schemas-upnp-org:device-1-0">
        <URLBase>http://192.168.5.7:8000/upnp/</URLBase>
        <device><deviceType>{TARGET}</deviceType><friendlyName>客厅 &amp; TV</friendlyName>
        <serviceList><service><serviceType>{TRANSPORT}2</serviceType>
        <controlURL>av/control</controlURL></service></serviceList></device></root>"#
    );
    let result = description(xml.as_bytes(), &base, TV).unwrap();
    assert_eq!(
        result.control.as_str(),
        "http://192.168.5.7:8000/upnp/av/control"
    );
    assert_eq!(result.device.name, "客厅 & TV");
    assert_eq!(result.service, format!("{TRANSPORT}2"));
    assert!(!result.device.id.contains("192."));
    assert!(Uuid::parse_str(&result.device.id).is_ok());
    for invalid in [
        xml.replace("192.168.5.7:8000", "192.168.5.9:8000"),
        xml.replace("av/control", "//127.0.0.1/control"),
        xml.replace("av/control", "https://other.invalid/control"),
        xml.replace("AVTransport:2", "AVTransport:2x"),
        xml.replace("MediaRenderer:1", "MediaServer:1"),
    ] {
        assert!(description(invalid.as_bytes(), &base, TV).is_err());
    }
    assert!(parse_xml(br#"<!DOCTYPE root [<!ENTITY test "x">]><root>&test;</root>"#).is_err());
}

fn renderer(addr: SocketAddr, path: &str) -> Renderer {
    Renderer {
        device: Device {
            id: "mock".into(),
            name: "Mock TV".into(),
        },
        control: Url::parse(&format!("http://{addr}/{path}")).unwrap(),
        service: format!("{TRANSPORT}1"),
        ip: LOOPBACK,
    }
}

#[tokio::test]
async fn controls_escape_metadata_and_survive_search_refresh() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = calls.clone();
    let app = Router::new().route(
        "/control",
        post(move |headers: HeaderMap, text: String| {
            let log = log.clone();
            async move {
                let op = headers["soapaction"]
                    .to_str()
                    .unwrap()
                    .split_once('#')
                    .unwrap()
                    .1
                    .trim_end_matches('"')
                    .to_owned();
                log.lock().await.push((op.clone(), text));
                format!(
                    r#"<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:{op}Response xmlns:u="{TRANSPORT}1"/></s:Body></s:Envelope>"#
                )
            }
        }),
    );
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let state = Casting::default();
    state
        .devices
        .lock()
        .await
        .push(renderer(listener.local_addr().unwrap(), "control"));
    let task = tokio::spawn(axum::serve(listener, app).into_future());
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path().into(), dir.path().join("downloads"))
        .await
        .unwrap();
    let video = "https://1.1.1.1/test.mp4?x=1&y=2";
    let title = "电视 & <高清> \"电影\"";
    for invalid in [
        server.endpoint.as_str(),
        "local:abc/index.m3u8",
        "local:aaa/../media",
        "http://10.0.1.2/x",
        "local:12345678901234567890123456789012/media",
    ] {
        assert!(start(&state, &server, "mock", invalid, title)
            .await
            .is_err());
    }
    assert!(start(&state, &server, "missing", video, title)
        .await
        .is_err());
    assert!(start(&state, &server, "mock", video, &server.endpoint)
        .await
        .is_err());
    start(&state, &server, "mock", video, title).await.unwrap();
    assert!(start(&state, &server, "mock", video, title).await.is_err());
    state.devices.lock().await.clear();
    assert!(control(&state, "delete").await.is_err());
    for action in ["pause", "play", "stop"] {
        control(&state, action).await.unwrap();
    }
    assert!(control(&state, "play").await.is_err());
    let calls = calls.lock().await;
    assert_eq!(
        calls.iter().map(|(op, _)| op.as_str()).collect::<Vec<_>>(),
        ["SetAVTransportURI", "Play", "Pause", "Play", "Stop"]
    );
    for (op, body) in calls.iter() {
        assert!(!body.contains(&server.endpoint));
        let xml = parse_xml(body.as_bytes()).unwrap();
        let method = xml
            .descendants()
            .find(|n| n.has_tag_name(op.as_str()))
            .unwrap();
        assert_eq!(field(method, "InstanceID"), Some("0"));
        if op == "SetAVTransportURI" {
            assert_eq!(field(method, "CurrentURI"), Some(video));
            let metadata =
                parse_xml(field(method, "CurrentURIMetaData").unwrap().as_bytes()).unwrap();
            let item = metadata
                .descendants()
                .find(|n| n.has_tag_name("item"))
                .unwrap();
            assert_eq!(field(item, "res"), Some(video));
            assert_eq!(field(item, "title"), Some(title));
        } else if op == "Play" {
            assert_eq!(field(method, "Speed"), Some("1"));
        }
    }
    task.abort();
}

#[tokio::test]
async fn rejects_redirects_faults_and_oversized_replies() {
    const FAULT: &str = "<Envelope><Body><Fault><detail><UPnPError><errorCode>714</errorCode></UPnPError></detail></Fault></Body></Envelope>";
    let app = Router::new()
        .route(
            "/redirect",
            post(|| async { axum::response::Redirect::temporary("/ok") }),
        )
        .route(
            "/ok",
            post(|| async { "<Envelope><Body><PlayResponse/></Body></Envelope>" }),
        )
        .route(
            "/error",
            post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, FAULT) }),
        )
        .route("/huge", post(|| async { "x".repeat(32769) }));
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(axum::serve(listener, app).into_future());
    let client = client().unwrap();
    for (path, expected) in [
        ("redirect", "重定向"),
        ("error", "无法读取"),
        ("huge", "过大"),
    ] {
        let err = soap(&client, &renderer(addr, path), "Play", "")
            .await
            .unwrap_err();
        assert!(err.to_string().contains(expected));
    }
    task.abort();
}

#[tokio::test]
async fn stop_revokes_active_transfer_even_when_tv_returns_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("movie.mp4");
    std::fs::File::create(&path)
        .unwrap()
        .set_len(32 * 1024 * 1024)
        .unwrap();
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let tv = renderer(listener.local_addr().unwrap(), "control");
    let app = Router::new().route(
        "/control",
        post(|| async { StatusCode::SERVICE_UNAVAILABLE }),
    );
    let mock = tokio::spawn(axum::serve(listener, app).into_future());
    let client = client().unwrap();
    let expires = Instant::now() + SESSION_LIMIT;
    let share = share_file(path, LOOPBACK, LOOPBACK, expires).await.unwrap();
    let uri = share.url.clone();
    let state = Casting::default();
    *state.session.lock().await = Some(Session {
        renderer: tv,
        client: client.clone(),
        share: Some(share),
        expires,
    });
    let mut reader = client.get(uri.clone()).send().await.unwrap();
    assert!(reader.chunk().await.unwrap().is_some());
    assert!(control(&state, "stop").await.is_err());
    assert!(state.session.lock().await.is_none());
    assert!(client.get(uri).send().await.is_err());
    while let Ok(chunk) = reader.chunk().await {
        assert!(chunk.is_some(), "已停止投屏仍可读取完整文件");
    }
    mock.abort();
}

#[tokio::test]
async fn local_file_is_private_seekable_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("private-name.mp4");
    std::fs::write(&path, b"0123456789").unwrap();
    let client = client().unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    let share = share_file(path.clone(), LOOPBACK, LOOPBACK, until)
        .await
        .unwrap();
    let url = share.url.clone();
    assert!(!url.as_str().contains("private-name"));
    let head = client.head(url.clone()).send().await.unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["content-length"], "10");
    let partial = client
        .get(url.clone())
        .header("Range", "bytes=2-5")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), 206);
    assert_eq!(partial.headers()["content-range"], "bytes 2-5/10");
    assert_eq!(partial.text().await.unwrap(), "2345");
    let other = client
        .get(url.join("other.mp4").unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(other.status(), 404);
    assert_eq!(client.post(url.clone()).send().await.unwrap().status(), 405);
    std::fs::write(&path, b"changed").unwrap();
    assert_eq!(client.get(url.clone()).send().await.unwrap().status(), 404);
    drop(share);
    tokio::task::yield_now().await;
    assert!(!client
        .get(url)
        .send()
        .await
        .is_ok_and(|r| r.status().is_success()));
    let denied = share_file(path.clone(), LOOPBACK, Ipv4Addr::new(127, 0, 0, 2), until)
        .await
        .unwrap();
    assert!(client.get(denied.url.clone()).send().await.is_err());
    let expiring = share_file(
        path,
        LOOPBACK,
        LOOPBACK,
        Instant::now() + Duration::from_millis(30),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(75)).await;
    assert!(expiring.is_finished());
    assert!(client.get(expiring.url.clone()).send().await.is_err());
}
