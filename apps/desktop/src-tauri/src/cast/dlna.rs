use super::{Device, Renderer};
use anyhow::{bail, ensure, Context, Result};
use futures_util::{stream, StreamExt};
use kuritv_net as net;
use reqwest::{redirect::Policy, Client, StatusCode};
use roxmltree::{Document, Node, ParsingOptions};
use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr},
    time::Duration,
};
use tokio::{
    net::UdpSocket,
    time::{timeout_at, Instant},
};
use url::{Host, Url};
use uuid::Uuid;

pub(super) const TARGET: &str = "urn:schemas-upnp-org:device:MediaRenderer:1";
pub(super) const TRANSPORT: &str = "urn:schemas-upnp-org:service:AVTransport:";

pub(super) fn client() -> Result<Client> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .referer(false)
        .http1_only()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(5))
        .build()
        .context("无法初始化投屏连接")
}

fn check_host(url: Url, ip: Ipv4Addr) -> Result<Url> {
    ensure!(
        ip.is_private()
            && url.scheme() == "http"
            && url.host() == Some(Host::Ipv4(ip))
            && url.username().is_empty()
            && url.password().is_none()
            && url.port() != Some(0)
            && url.fragment().is_none()
            && url.as_str().len() <= 2048,
        "设备地址与局域网响应不匹配"
    );
    Ok(url)
}

pub(super) fn location(packet: &[u8], ip: Ipv4Addr) -> Option<Url> {
    if !ip.is_private() || packet.len() > 8192 {
        return None;
    }
    let mut lines = std::str::from_utf8(packet).ok()?.lines();
    let mut status = lines.next()?.split_ascii_whitespace();
    if status.next()? != "HTTP/1.1" || status.next()? != "200" {
        return None;
    }
    let mut target = None;
    let mut address = None;
    for line in lines.take_while(|l| !l.is_empty()) {
        let (key, value) = line.split_once(':')?;
        if key.eq_ignore_ascii_case("st") && target.replace(value.trim()).is_some() {
            return None;
        }
        if key.eq_ignore_ascii_case("location") && address.replace(value.trim()).is_some() {
            return None;
        }
    }
    if !target?.eq_ignore_ascii_case(TARGET) {
        return None;
    }
    check_host(Url::parse(address?).ok()?, ip).ok()
}

pub(super) fn parse_xml(raw: &[u8]) -> Result<Document<'_>> {
    let text = std::str::from_utf8(raw).context("设备返回的 XML 编码无效")?;
    Document::parse_with_options(
        text.trim_start_matches('\u{feff}').trim(),
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: 4096,
            ..Default::default()
        },
    )
    .context("设备返回的 XML 格式无效")
}

pub(super) fn field<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    node.children()
        .find(|n| n.has_tag_name(name))?
        .text()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) fn description(raw: &[u8], base: &Url, ip: Ipv4Addr) -> Result<Renderer> {
    let doc = parse_xml(raw)?;
    let root = doc.root_element();
    ensure!(root.has_tag_name("root"), "缺少设备描述");
    let base = match field(root, "URLBase") {
        Some(value) => check_host(Url::parse(value).context("设备地址无效")?, ip)?,
        None => check_host(base.clone(), ip)?,
    };
    let device = root
        .descendants()
        .find(|n| {
            n.has_tag_name("device")
                && matches!(
                    field(*n, "deviceType")
                        .and_then(|s| s.strip_prefix("urn:schemas-upnp-org:device:MediaRenderer:")),
                    Some("1" | "2" | "3")
                )
        })
        .context("该设备不是媒体播放器")?;
    let name: String = field(device, "friendlyName")
        .context("设备未提供名称")?
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    ensure!(!name.trim().is_empty(), "设备名称无效");
    let services = device
        .children()
        .find(|n| n.has_tag_name("serviceList"))
        .context("设备缺少服务列表")?;
    for service in services.children().filter(|n| n.has_tag_name("service")) {
        let Some(kind) = field(service, "serviceType") else {
            continue;
        };
        if !matches!(kind.strip_prefix(TRANSPORT), Some("1" | "2" | "3")) {
            continue;
        }
        let path = field(service, "controlURL").context("设备缺少控制地址")?;
        let control = check_host(base.join(path).context("设备控制地址无效")?, ip)?;
        return Ok(Renderer {
            device: Device {
                id: Uuid::new_v4().simple().to_string(),
                name,
            },
            control,
            service: kind.to_owned(),
            ip,
        });
    }
    bail!("设备不支持 AVTransport 播放控制")
}

async fn describe(client: &Client, url: Url, ip: Ipv4Addr) -> Result<Renderer> {
    let response = client
        .get(url.clone())
        .timeout(Duration::from_millis(1800))
        .send()
        .await
        .context("设备描述请求失败")?;
    ensure!(response.status() == StatusCode::OK, "无法读取设备描述");
    let raw = net::read_limited(response, 128 * 1024)
        .await
        .context("设备描述过大或读取失败")?;
    description(&raw, &url, ip)
}

pub(super) async fn discover() -> Result<Vec<Renderer>> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .context("无法打开局域网发现端口")?;
    socket
        .set_multicast_ttl_v4(1)
        .context("无法限制设备搜索范围")?;
    let request = format!("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: {TARGET}\r\n\r\n");
    socket
        .send_to(
            request.as_bytes(),
            (Ipv4Addr::new(239, 255, 255, 250), 1900),
        )
        .await
        .context("搜索投屏设备失败，请检查局域网权限")?;
    let until = Instant::now() + Duration::from_millis(2250);
    let mut packet = [0; 8193];
    let mut found = HashSet::new();
    for _ in 0..128 {
        let Ok(result) = timeout_at(until, socket.recv_from(&mut packet)).await else {
            break;
        };
        let (n, sender) = result.context("读取设备发现响应失败")?;
        let IpAddr::V4(ip) = sender.ip() else {
            continue;
        };
        if let Some(url) = location(&packet[..n], ip) {
            found.insert((url, ip));
            if found.len() == 12 {
                break;
            }
        }
    }
    if found.is_empty() {
        return Ok(vec![]);
    }
    let client = client()?;
    let mut pending = stream::iter(
        found
            .into_iter()
            .map(|(url, ip)| describe(&client, url, ip)),
    )
    .buffer_unordered(6);
    let mut devices: Vec<Renderer> = Vec::new();
    while let Some(result) = pending.next().await {
        if let Ok(renderer) = result {
            if !devices.iter().any(|d| d.control == renderer.control) {
                devices.push(renderer);
            }
        }
    }
    ensure!(
        !devices.is_empty(),
        "设备未响应或不支持 DLNA 播放控制，请重新搜索"
    );
    devices.sort_by(|a, b| a.device.name.cmp(&b.device.name).then(a.ip.cmp(&b.ip)));
    for group in devices.chunk_by_mut(|a, b| a.device.name == b.device.name) {
        if group.len() > 1 {
            for renderer in group {
                renderer.device.name = format!("{}（{}）", renderer.device.name, renderer.ip);
            }
        }
    }
    Ok(devices)
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub(super) fn media_fields(uri: &Url, title: &str) -> String {
    let title: String = title
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{fffe}' | '\u{ffff}'))
        .take(180)
        .collect();
    let mime = match uri
        .path()
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "m3u8" => "application/vnd.apple.mpegurl",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "ts" => "video/mp2t",
        _ => "video/mp4",
    };
    let uri = escape(uri.as_str());
    let title = escape(&title);
    let didl = format!(
        r#"<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1"><dc:title>{title}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:{mime}:*">{uri}</res></item></DIDL-Lite>"#
    );
    format!(
        "<CurrentURI>{uri}</CurrentURI><CurrentURIMetaData>{}</CurrentURIMetaData>",
        escape(&didl)
    )
}

pub(super) async fn soap(
    client: &Client,
    renderer: &Renderer,
    action: &str,
    fields: &str,
) -> Result<()> {
    let service = &renderer.service;
    let envelope = format!(
        r#"<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:{action} xmlns:u="{service}"><InstanceID>0</InstanceID>{fields}</u:{action}></s:Body></s:Envelope>"#
    );
    let res = client
        .post(renderer.control.clone())
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header("SOAPACTION", format!("\"{service}#{action}\""))
        .body(envelope)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                anyhow::anyhow!("电视响应超时，请检查设备连接")
            } else {
                anyhow::anyhow!("无法连接电视，请检查网络并重新搜索")
            }
        })?;
    let status = res.status();
    ensure!(!status.is_redirection(), "已拒绝设备控制重定向");
    let raw = net::read_limited(res, 32 * 1024)
        .await
        .context("电视控制响应过大或读取失败")?;
    let doc =
        parse_xml(&raw).with_context(|| format!("电视响应无效（HTTP {}）", status.as_u16()))?;
    let body = doc
        .root_element()
        .children()
        .find(|n| n.has_tag_name("Body"))
        .context("电视返回了无效的控制响应")?;
    if let Some(fault) = body.children().find(|n| n.has_tag_name("Fault")) {
        let code = fault
            .descendants()
            .find(|n| n.has_tag_name("errorCode"))
            .and_then(|n| n.text()?.trim().parse::<u16>().ok());
        match code {
            Some(701) => bail!("电视当前状态不允许这项操作"),
            Some(714 | 716) => bail!("电视无法读取该视频，请检查格式或网络"),
            Some(code) => bail!("电视拒绝了播放控制（DLNA {code}）"),
            None => bail!("电视拒绝了播放控制"),
        }
    }
    let expected = format!("{action}Response");
    ensure!(
        status.is_success() && body.children().any(|n| n.has_tag_name(expected.as_str())),
        "电视未确认操作（HTTP {}）",
        status.as_u16()
    );
    Ok(())
}
