mod dlna;
mod share;
#[cfg(test)]
mod tests;

use crate::server::Server;
use anyhow::{ensure, Context, Result};
use dlna::{client, discover, media_fields, soap};
use kuritv_net as net;
use reqwest::Client;
use serde::Serialize;
use share::{local_ip, share_file, Share};
use std::{net::Ipv4Addr, time::Duration};
use tauri::State;
use tokio::{sync::Mutex, time::Instant};
use url::Url;

const SESSION_LIMIT: Duration = Duration::from_secs(3 * 3600);

#[derive(Default)]
pub struct Casting {
    devices: Mutex<Vec<Renderer>>,
    session: Mutex<Option<Session>>,
}

#[derive(Serialize, Clone)]
pub struct Device {
    id: String,
    name: String,
}

#[derive(Clone)]
struct Renderer {
    device: Device,
    control: Url,
    service: String,
    ip: Ipv4Addr,
}

struct Session {
    renderer: Renderer,
    client: Client,
    share: Option<Share>,
    expires: Instant,
}

impl Session {
    fn expired(&self) -> bool {
        Instant::now() >= self.expires || self.share.as_ref().is_some_and(Share::is_finished)
    }
}

#[tauri::command]
pub async fn airplay_address(url: String) -> Result<String, String> {
    let url = net::remote(&url).map_err(|e| e.to_string())?;
    if url.scheme() != "https" {
        return Err("隔空播放需要 HTTPS 地址".into());
    }
    net::check_public_host(&url).await?;
    Ok(url.into())
}

#[tauri::command]
pub async fn cast_devices(state: State<'_, Casting>) -> Result<Vec<Device>, String> {
    let mut devices = state.devices.try_lock().map_err(|_| "正在搜索投屏设备")?;
    let mut found = discover().await.map_err(|e| e.to_string())?;
    for item in &mut found {
        if let Some(old) = devices
            .iter()
            .find(|d| d.control == item.control && d.device.name == item.device.name)
        {
            item.device.id.clone_from(&old.device.id);
        }
    }
    *devices = found;
    Ok(devices.iter().map(|r| r.device.clone()).collect())
}

async fn source(
    server: &Server,
    url: &str,
    tv: Ipv4Addr,
    expires: Instant,
) -> Result<(Url, Option<Share>)> {
    let Some(local) = url.strip_prefix("local:") else {
        return Ok((net::remote(url)?, None));
    };
    let (id, part) = local.split_once('/').context("本地视频地址无效")?;
    ensure!(part != "index.m3u8", "离线 HLS 含多个分片，暂不支持投屏");
    ensure!(
        part == "media" && id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "本地视频地址无效"
    );
    let path = server
        .downloads()
        .await?
        .path(id, "media")
        .context("找不到已授权的本地视频")?;
    let ip = local_ip(tv).await.context("无法确定连接电视的局域网网卡")?;
    let share = share_file(path, ip, tv, expires).await?;
    Ok((share.url.clone(), Some(share)))
}

#[tauri::command]
pub async fn cast_start(
    state: State<'_, Casting>,
    server: State<'_, Server>,
    id: String,
    url: String,
    title: String,
) -> Result<(), String> {
    start(&state, &server, &id, &url, &title).await
}

async fn start(
    state: &Casting,
    server: &Server,
    id: &str,
    url: &str,
    title: &str,
) -> Result<(), String> {
    let renderer = state
        .devices
        .try_lock()
        .map_err(|_| "请等待设备搜索完成")?
        .iter()
        .find(|r| r.device.id == id)
        .cloned()
        .ok_or("找不到电视，请重新搜索")?;
    let mut current = state.session.try_lock().map_err(|_| "投屏操作正在进行")?;
    current.take_if(|s| s.expired());
    if current.is_some() {
        return Err("请先停止当前投屏".into());
    }
    let (_, token) = server
        .endpoint
        .rsplit_once('/')
        .ok_or("本机媒体服务地址无效")?;
    if url.contains(token) || title.contains(token) {
        return Err("不能投屏本机服务地址".into());
    }
    let expires = Instant::now() + SESSION_LIMIT;
    let (uri, share) = source(server, url, renderer.ip, expires)
        .await
        .map_err(|e| e.to_string())?;
    if share.is_none() {
        net::check_public_host(&uri)
            .await
            .map_err(|_| "投屏需要公网视频地址".to_string())?;
    }
    let client = client().map_err(|e| e.to_string())?;
    soap(
        &client,
        &renderer,
        "SetAVTransportURI",
        &media_fields(&uri, title),
    )
    .await
    .map_err(|e| e.to_string())?;
    soap(&client, &renderer, "Play", "<Speed>1</Speed>")
        .await
        .map_err(|e| e.to_string())?;
    *current = Some(Session {
        renderer,
        client,
        share,
        expires,
    });
    Ok(())
}

#[tauri::command]
pub async fn cast_control(state: State<'_, Casting>, action: String) -> Result<(), String> {
    control(&state, &action).await
}

async fn control(state: &Casting, action: &str) -> Result<(), String> {
    let (method, fields) = match action {
        "play" => ("Play", "<Speed>1</Speed>"),
        "pause" => ("Pause", ""),
        "stop" => ("Stop", ""),
        _ => return Err("不支持的投屏操作".into()),
    };
    let mut current = state.session.try_lock().map_err(|_| "投屏操作正在进行")?;
    current.take_if(|s| s.expired());
    let session = current.as_mut().ok_or("投屏会话已结束，请重新投屏")?;
    if action == "stop" {
        session.share.take();
    }
    let result = soap(&session.client, &session.renderer, method, fields).await;
    if action == "stop" {
        *current = None;
    }
    result.map_err(|e| e.to_string())
}
