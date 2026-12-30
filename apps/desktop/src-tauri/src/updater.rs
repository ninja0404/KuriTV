use crate::server::Server;
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::{Error as UpdaterError, Update, Updater, UpdaterExt};

pub const RELEASES_PAGE_URL: &str = "https://github.com/ninja0404/KuriTV/releases";
const UPDATER_EVENT: &str = "updater:state";
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Available,
    Downloading,
    Ready,
    UpToDate,
    Error,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRelease {
    pub version: String,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pub_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSnapshot {
    pub current_version: String,
    pub configured: bool,
    pub phase: UpdatePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<UpdateRelease>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<UpdateProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub release_url: String,
}

struct PendingUpdate {
    update: Update,
    downloaded_bytes: Option<Vec<u8>>,
}

struct UpdaterInner {
    snapshot: UpdateSnapshot,
    pending: Option<PendingUpdate>,
    installing: bool,
}

#[derive(Clone)]
pub struct UpdaterManager {
    inner: Arc<Mutex<UpdaterInner>>,
}

fn compiled_pubkey() -> Option<&'static str> {
    option_env!("KURITV_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn is_valid_pubkey(pubkey: &str) -> bool {
    let trimmed = pubkey.trim();
    trimmed.len() >= 32
        && !trimmed.contains(' ')
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_'))
}

fn configured_pubkey<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    if let Some(key) = compiled_pubkey() {
        return is_valid_pubkey(key).then(|| key.to_string());
    }
    let config_key = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(|value| value.as_str())?;
    is_valid_pubkey(config_key).then(|| config_key.trim().to_string())
}

pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R, tauri_plugin_updater::Config> {
    let mut builder = tauri_plugin_updater::Builder::new();
    if let Some(key) = compiled_pubkey() {
        builder = builder.pubkey(key);
    }
    builder.build()
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn release_from_update(update: &Update) -> UpdateRelease {
    let pub_date = update
        .raw_json
        .get("pub_date")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let notes = update
        .body
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    UpdateRelease {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        pub_date,
        notes,
    }
}

fn is_signature_error(err: &UpdaterError) -> bool {
    matches!(
        err,
        UpdaterError::Minisign(_)
            | UpdaterError::Base64(_)
            | UpdaterError::SignatureUtf8(_)
            | UpdaterError::SignedVersionMismatch { .. }
            | UpdaterError::MissingSignedVersion
    )
}

fn friendly_error(err: &UpdaterError) -> String {
    match err {
        UpdaterError::EmptyEndpoints => "未配置更新地址，请前往发布页手动查看最新版本".into(),
        UpdaterError::ReleaseNotFound => "暂未找到可用的正式发布版本，请稍后再试".into(),
        UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_) => {
            "新版本暂未提供当前系统的自动更新包，请前往发布页手动下载".into()
        }
        e if is_signature_error(e) => "更新包签名校验未通过，已中止更新以保护安全".into(),
        UpdaterError::AuthenticationFailed => "未获得系统管理员授权，已取消覆盖安装".into(),
        UpdaterError::TempDirNotOnSameMountPoint
        | UpdaterError::PreviousAppNotRestored(_)
        | UpdaterError::FailedToDetermineExtractPath => {
            "无法原地覆盖当前安装目录，请前往发布页下载完整安装包".into()
        }
        UpdaterError::DebInstallFailed | UpdaterError::PackageInstallFailed => {
            "系统安装包覆盖失败，请前往发布页手动下载安装".into()
        }
        UpdaterError::Reqwest(e) => {
            if e.is_timeout() {
                "连接更新服务器超时，请检查网络或代理设置后重试".into()
            } else {
                "无法连接更新服务器，请检查网络或代理设置后重试".into()
            }
        }
        UpdaterError::Network(msg) => format!("下载更新包失败，请重试（{msg}）"),
        UpdaterError::Io(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            "没有写入应用目录的权限，请检查授权后重试".into()
        }
        other => format!("更新操作失败：{other}"),
    }
}

impl UpdaterManager {
    pub fn new<R: Runtime>(app: &AppHandle<R>) -> Self {
        let configured = configured_pubkey(app).is_some();
        Self::with_config(app.package_info().version.to_string(), configured)
    }

    pub fn with_config(current_version: String, configured: bool) -> Self {
        let snapshot = UpdateSnapshot {
            current_version,
            configured,
            phase: UpdatePhase::Idle,
            release: None,
            progress: None,
            checked_at: None,
            error: None,
            release_url: RELEASES_PAGE_URL.into(),
        };
        Self {
            inner: Arc::new(Mutex::new(UpdaterInner {
                snapshot,
                pending: None,
                installing: false,
            })),
        }
    }

    pub fn snapshot(&self) -> UpdateSnapshot {
        self.inner.lock().unwrap().snapshot.clone()
    }

    fn emit<R: Runtime>(&self, app: &AppHandle<R>, snapshot: &UpdateSnapshot) {
        let _ = app.emit(UPDATER_EVENT, snapshot);
    }

    fn update_snapshot<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        mutate: impl FnOnce(&mut UpdaterInner),
    ) -> UpdateSnapshot {
        let snapshot = {
            let mut inner = self.inner.lock().unwrap();
            mutate(&mut inner);
            inner.snapshot.clone()
        };
        self.emit(app, &snapshot);
        snapshot
    }

    fn fail_unconfigured<R: Runtime>(&self, app: &AppHandle<R>) -> UpdateSnapshot {
        self.update_snapshot(app, |inner| {
            inner.snapshot.phase = UpdatePhase::Error;
            inner.snapshot.error =
                Some("当前安装包未配置更新签名公钥，请前往发布页手动下载".into());
            inner.snapshot.checked_at = Some(now_millis());
        })
    }

    pub async fn check<R: Runtime>(&self, app: &AppHandle<R>, silent: bool) -> UpdateSnapshot {
        let configured = self.inner.lock().unwrap().snapshot.configured;
        if !configured {
            return if silent {
                self.snapshot()
            } else {
                self.fail_unconfigured(app)
            };
        }
        let updater = match app.updater_builder().timeout(CHECK_TIMEOUT).build() {
            Ok(updater) => updater,
            Err(err) => {
                if silent {
                    return self.snapshot();
                }
                return self.update_snapshot(app, |inner| {
                    inner.snapshot.phase = UpdatePhase::Error;
                    inner.snapshot.error = Some(friendly_error(&err));
                    inner.snapshot.checked_at = Some(now_millis());
                });
            }
        };
        self.check_with_updater(app, updater, silent).await
    }

    pub async fn check_with_updater<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        updater: Updater,
        silent: bool,
    ) -> UpdateSnapshot {
        let transition = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.snapshot.configured {
                Err(None)
            } else if inner.installing
                || matches!(
                    inner.snapshot.phase,
                    UpdatePhase::Checking | UpdatePhase::Downloading
                )
            {
                Err(Some(inner.snapshot.clone()))
            } else {
                let previous = inner.snapshot.clone();
                inner.snapshot.phase = UpdatePhase::Checking;
                if !silent {
                    inner.snapshot.error = None;
                }
                Ok((previous, inner.snapshot.clone()))
            }
        };
        let previous = match transition {
            Ok((previous, snapshot)) => {
                if !silent {
                    self.emit(app, &snapshot);
                }
                previous
            }
            Err(Some(snapshot)) => return snapshot,
            Err(None) => {
                return if silent {
                    self.snapshot()
                } else {
                    self.fail_unconfigured(app)
                };
            }
        };

        let checked_at = now_millis();
        match updater.check().await {
            Ok(Some(update)) => {
                let release = release_from_update(&update);
                self.update_snapshot(app, |inner| {
                    inner.snapshot.checked_at = Some(checked_at);
                    inner.snapshot.error = None;
                    let already_ready = inner.pending.as_ref().is_some_and(|pending| {
                        pending.update.version == update.version
                            && pending.downloaded_bytes.is_some()
                    });
                    if already_ready {
                        inner.snapshot.phase = UpdatePhase::Ready;
                        inner.snapshot.release = Some(release);
                        return;
                    }
                    inner.pending = Some(PendingUpdate {
                        update,
                        downloaded_bytes: None,
                    });
                    inner.snapshot.phase = UpdatePhase::Available;
                    inner.snapshot.release = Some(release);
                    inner.snapshot.progress = None;
                })
            }
            Ok(None) | Err(UpdaterError::ReleaseNotFound) => self.update_snapshot(app, |inner| {
                inner.pending = None;
                inner.snapshot.phase = UpdatePhase::UpToDate;
                inner.snapshot.release = None;
                inner.snapshot.progress = None;
                inner.snapshot.error = None;
                inner.snapshot.checked_at = Some(checked_at);
            }),
            Err(err) => {
                if silent {
                    let mut inner = self.inner.lock().unwrap();
                    inner.snapshot = previous;
                    inner.snapshot.checked_at = Some(checked_at);
                    return inner.snapshot.clone();
                }
                self.update_snapshot(app, |inner| {
                    inner.snapshot.phase = UpdatePhase::Error;
                    inner.snapshot.error = Some(friendly_error(&err));
                    inner.snapshot.checked_at = Some(checked_at);
                })
            }
        }
    }

    pub async fn download<R: Runtime>(&self, app: &AppHandle<R>) -> UpdateSnapshot {
        let step = {
            let mut inner = self.inner.lock().unwrap();
            if inner.installing || inner.snapshot.phase == UpdatePhase::Downloading {
                Err((inner.snapshot.clone(), false))
            } else if inner
                .pending
                .as_ref()
                .is_some_and(|pending| pending.downloaded_bytes.is_some())
            {
                inner.snapshot.phase = UpdatePhase::Ready;
                inner.snapshot.error = None;
                Err((inner.snapshot.clone(), true))
            } else if let Some(update) = inner.pending.as_ref().map(|p| p.update.clone()) {
                inner.snapshot.phase = UpdatePhase::Downloading;
                inner.snapshot.error = None;
                inner.snapshot.progress = Some(UpdateProgress {
                    downloaded_bytes: 0,
                    total_bytes: None,
                });
                Ok((update, inner.snapshot.clone()))
            } else {
                inner.snapshot.phase = UpdatePhase::Error;
                inner.snapshot.error = Some("请先检查更新后再下载安装包".into());
                Err((inner.snapshot.clone(), true))
            }
        };
        let update = match step {
            Ok((update, snapshot)) => {
                self.emit(app, &snapshot);
                update
            }
            Err((snapshot, should_emit)) => {
                if should_emit {
                    self.emit(app, &snapshot);
                }
                return snapshot;
            }
        };

        let mut downloaded_bytes = 0u64;
        let mut last_emit = Instant::now()
            .checked_sub(PROGRESS_EMIT_INTERVAL)
            .unwrap_or_else(Instant::now);

        let result = update
            .download(
                |chunk_len, content_length| {
                    downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                    let now = Instant::now();
                    if now.duration_since(last_emit) >= PROGRESS_EMIT_INTERVAL
                        || content_length.is_some_and(|total| downloaded_bytes >= total)
                    {
                        last_emit = now;
                        let _ = self.update_snapshot(app, |inner| {
                            inner.snapshot.progress = Some(UpdateProgress {
                                downloaded_bytes,
                                total_bytes: content_length,
                            });
                        });
                    }
                },
                || {},
            )
            .await;

        match result {
            Ok(bytes) => {
                let final_size = bytes.len() as u64;
                self.update_snapshot(app, |inner| {
                    if let Some(pending) = inner.pending.as_mut() {
                        pending.downloaded_bytes = Some(bytes);
                    }
                    inner.snapshot.phase = UpdatePhase::Ready;
                    inner.snapshot.error = None;
                    inner.snapshot.progress = Some(UpdateProgress {
                        downloaded_bytes: final_size,
                        total_bytes: Some(final_size),
                    });
                })
            }
            Err(err) => {
                let drop_pending = is_signature_error(&err);
                self.update_snapshot(app, |inner| {
                    if drop_pending {
                        inner.pending = None;
                    }
                    inner.snapshot.phase = UpdatePhase::Error;
                    inner.snapshot.progress = None;
                    inner.snapshot.error = Some(friendly_error(&err));
                })
            }
        }
    }

    pub async fn install_and_relaunch<R: Runtime>(&self, app: &AppHandle<R>) -> Result<(), String> {
        let (update, bytes) = {
            let mut inner = self.inner.lock().unwrap();
            if inner.installing {
                return Err("正在安装更新，请稍候".into());
            }
            let Some(pending) = inner.pending.as_mut() else {
                return Err("当前没有可安装的更新包，请先检查并下载更新".into());
            };
            let Some(bytes) = pending.downloaded_bytes.take() else {
                return Err("更新包尚未下载完成，请先下载更新".into());
            };
            let update = pending.update.clone();
            inner.installing = true;
            (update, bytes)
        };

        if let Some(server) = app.try_state::<Server>() {
            server.compat.clear();
        }

        let (bytes, result) = tokio::task::spawn_blocking(move || {
            let outcome = update.install(&bytes);
            (bytes, outcome)
        })
        .await
        .map_err(|e| format!("安装更新线程异常：{e}"))?;

        match result {
            Ok(()) => {
                #[cfg(not(windows))]
                {
                    app.restart();
                }
                #[cfg(windows)]
                {
                    let mut inner = self.inner.lock().unwrap();
                    inner.installing = false;
                    Ok(())
                }
            }
            Err(err) => {
                let message = friendly_error(&err);
                let invalid_package = is_signature_error(&err);
                self.update_snapshot(app, |inner| {
                    inner.installing = false;
                    if invalid_package {
                        inner.pending = None;
                        inner.snapshot.phase = UpdatePhase::Error;
                        inner.snapshot.progress = None;
                        inner.snapshot.error = Some(message.clone());
                    } else {
                        if let Some(pending) = inner.pending.as_mut() {
                            pending.downloaded_bytes = Some(bytes);
                        }
                        inner.snapshot.phase = UpdatePhase::Ready;
                        inner.snapshot.error = None;
                    }
                });
                Err(message)
            }
        }
    }
}

#[tauri::command]
pub fn updater_state(state: tauri::State<'_, UpdaterManager>) -> UpdateSnapshot {
    state.snapshot()
}

#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    state: tauri::State<'_, UpdaterManager>,
    silent: Option<bool>,
) -> Result<UpdateSnapshot, String> {
    Ok(state.check(&app, silent.unwrap_or(false)).await)
}

#[tauri::command]
pub async fn updater_download(
    app: AppHandle,
    state: tauri::State<'_, UpdaterManager>,
) -> Result<UpdateSnapshot, String> {
    Ok(state.download(&app).await)
}

#[tauri::command]
pub async fn updater_install(
    app: AppHandle,
    state: tauri::State<'_, UpdaterManager>,
) -> Result<(), String> {
    state.install_and_relaunch(&app).await
}

#[tauri::command]
pub async fn updater_open_releases() -> Result<(), String> {
    open::that(RELEASES_PAGE_URL).map_err(|e| format!("无法打开浏览器：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};
    use serde_json::json;
    use tokio::net::TcpListener;

    const TEST_PAYLOAD: &[u8] = b"kuritv-update-test-payload";
    const TEST_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQzQTVFMDk2MDcxNzlBQkIKUldTN21oY0hsdUNsUTlNVTZoN2dxZ0xIT29tL1ZvRG9Yby90T1JTM2J1eSsvWVdsc3ZPdU9LMmoK";
    const TEST_SIG_090: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTN21oY0hsdUNsUXp6dXdkNGdDakVWZTZxYjhyR3Y2aEJxWTNCS2dBMFdTTjhmdk9KNHpMVHdQeklMeTBjUmc5V2pEQzNOQWlGeFNNWWsxNktSVDNWRGNseFNDSFJJREFBPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NTY5NTUyCWZpbGU6cGF5bG9hZC5iaW4JdmVyc2lvbjowLjkuMApmRUx5SnR2dDZQYWduNE11aXpaOVI0MVJncXVpLzh6SlpoaUFLZUMvWm9jS1pzUTJSTlRYTE1qTEdYMytCMzhQbDdCYUMwUG9zeHUyQVJIVWFhM1JCQT09Cg==";
    const TEST_SIG_030: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTN21oY0hsdUNsUXpZY2ZCRW9hK3RtbEc2elorNU9WUC8vRmNWU011aFg2RzVZU1FNODlyZzdPeUdUQW83SUczc0FxYWhpQTMxVFlmeUJjbUNiSWNZSHFEaHZwR3dCd0FVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NTY5NTUyCWZpbGU6cGF5bG9hZC5iaW4JdmVyc2lvbjowLjMuMApvNzdiRllCUWV4azZYbEFxU2N6V1R6akh3dzE5MGw1b2tSb3p5a0NaNzFUbTNYak1xMEVDbFErYWFicmZNeklsZUJXdFV6Si9lemk4YXVJSW5tWENDUT09Cg==";

    async fn start_mock_update_server(
        version: &'static str,
        signature: &'static str,
        payload: &'static [u8],
    ) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let download_url = format!("{base}/bundle.bin");
        let manifest = json!({
            "version": version,
            "notes": "修复播放稳定性并优化启动速度",
            "pub_date": "2026-12-30T00:00:00Z",
            "url": download_url,
            "signature": signature,
        });
        let router = Router::new()
            .route("/latest.json", get(move || async move { Json(manifest) }))
            .route("/bundle.bin", get(move || async move { payload }));
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        base
    }

    fn build_mock_app(
        pubkey: &str,
        endpoints: Vec<url::Url>,
    ) -> tauri::App<tauri::test::MockRuntime> {
        let mut config = tauri::test::mock_context(tauri::test::noop_assets());
        let updater_cfg = json!({
            "pubkey": pubkey,
            "requireSignedVersion": true,
            "dangerousInsecureTransportProtocol": true,
            "endpoints": endpoints.iter().map(url::Url::as_str).collect::<Vec<_>>(),
        });
        config
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), updater_cfg);
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(config)
            .unwrap()
    }

    #[tokio::test]
    async fn unconfigured_pubkey_reports_clear_error_without_network_call() {
        let app = build_mock_app("", vec![]);
        let manager = UpdaterManager::with_config("0.2.0".into(), false);
        assert!(!manager.snapshot().configured);
        let snap = manager.check(app.handle(), false).await;
        assert_eq!(snap.phase, UpdatePhase::Error);
        assert!(snap.error.as_deref().unwrap_or("").contains("签名公钥"));
    }

    #[tokio::test]
    async fn check_and_download_verifies_signed_release_to_ready_state() {
        let base = start_mock_update_server("0.9.0", TEST_SIG_090, TEST_PAYLOAD).await;
        let endpoint = url::Url::parse(&format!("{base}/latest.json")).unwrap();
        let app = build_mock_app(TEST_PUBKEY, vec![endpoint.clone()]);
        let manager = UpdaterManager::with_config("0.2.0".into(), true);

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint])
            .unwrap()
            .build()
            .unwrap();
        let checked = manager
            .check_with_updater(app.handle(), updater, false)
            .await;
        assert_eq!(checked.phase, UpdatePhase::Available);
        assert_eq!(checked.release.as_ref().unwrap().version, "0.9.0");
        assert_eq!(
            checked.release.as_ref().unwrap().notes.as_deref(),
            Some("修复播放稳定性并优化启动速度")
        );

        let ready = manager.download(app.handle()).await;
        assert_eq!(ready.phase, UpdatePhase::Ready);
        assert_eq!(
            ready.progress,
            Some(UpdateProgress {
                downloaded_bytes: TEST_PAYLOAD.len() as u64,
                total_bytes: Some(TEST_PAYLOAD.len() as u64),
            })
        );
    }

    #[tokio::test]
    async fn rejects_tampered_payload_signature() {
        let base = start_mock_update_server("0.9.0", TEST_SIG_090, b"tampered-bytes").await;
        let endpoint = url::Url::parse(&format!("{base}/latest.json")).unwrap();
        let app = build_mock_app(TEST_PUBKEY, vec![endpoint.clone()]);
        let manager = UpdaterManager::with_config("0.2.0".into(), true);

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint])
            .unwrap()
            .build()
            .unwrap();
        let checked = manager
            .check_with_updater(app.handle(), updater, false)
            .await;
        assert_eq!(checked.phase, UpdatePhase::Available);

        let failed = manager.download(app.handle()).await;
        assert_eq!(failed.phase, UpdatePhase::Error);
        assert!(failed
            .error
            .as_deref()
            .unwrap_or("")
            .contains("签名校验未通过"));
    }

    #[tokio::test]
    async fn rejects_downgrade_mismatch_via_require_signed_version() {
        let base = start_mock_update_server("0.9.0", TEST_SIG_030, TEST_PAYLOAD).await;
        let endpoint = url::Url::parse(&format!("{base}/latest.json")).unwrap();
        let app = build_mock_app(TEST_PUBKEY, vec![endpoint.clone()]);
        let manager = UpdaterManager::with_config("0.2.0".into(), true);

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint])
            .unwrap()
            .build()
            .unwrap();
        let checked = manager
            .check_with_updater(app.handle(), updater, false)
            .await;
        assert_eq!(checked.phase, UpdatePhase::Available);

        let failed = manager.download(app.handle()).await;
        assert_eq!(failed.phase, UpdatePhase::Error);
        assert!(failed
            .error
            .as_deref()
            .unwrap_or("")
            .contains("签名校验未通过"));
    }

    #[tokio::test]
    async fn same_or_older_version_reports_up_to_date() {
        let base = start_mock_update_server("0.1.0", TEST_SIG_030, TEST_PAYLOAD).await;
        let endpoint = url::Url::parse(&format!("{base}/latest.json")).unwrap();
        let app = build_mock_app(TEST_PUBKEY, vec![endpoint.clone()]);
        let manager = UpdaterManager::with_config("0.2.0".into(), true);

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint])
            .unwrap()
            .build()
            .unwrap();
        let checked = manager
            .check_with_updater(app.handle(), updater, false)
            .await;
        assert_eq!(checked.phase, UpdatePhase::UpToDate);
        assert!(checked.release.is_none());
    }

    #[tokio::test]
    async fn missing_release_manifest_404_reports_up_to_date() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = Router::new().route(
            "/latest.json",
            get(|| async { axum::http::StatusCode::NOT_FOUND }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let endpoint = url::Url::parse(&format!("http://{addr}/latest.json")).unwrap();
        let app = build_mock_app(TEST_PUBKEY, vec![endpoint.clone()]);
        let manager = UpdaterManager::with_config("0.2.0".into(), true);

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint])
            .unwrap()
            .build()
            .unwrap();
        let checked = manager
            .check_with_updater(app.handle(), updater, false)
            .await;
        assert_eq!(checked.phase, UpdatePhase::UpToDate);
        assert!(checked.release.is_none());
        assert!(checked.error.is_none());
    }

    #[tokio::test]
    async fn silent_check_network_error_preserves_clean_state_while_manual_reports_error() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);

        let endpoint = url::Url::parse(&format!("http://{addr}/latest.json")).unwrap();
        let app = build_mock_app(TEST_PUBKEY, vec![endpoint.clone()]);
        let manager = UpdaterManager::with_config("0.2.0".into(), true);

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint.clone()])
            .unwrap()
            .build()
            .unwrap();
        let silent = manager
            .check_with_updater(app.handle(), updater, true)
            .await;
        assert_eq!(silent.phase, UpdatePhase::Idle);
        assert!(silent.error.is_none());

        let updater = app
            .updater_builder()
            .no_proxy()
            .endpoints(vec![endpoint])
            .unwrap()
            .build()
            .unwrap();
        let manual = manager
            .check_with_updater(app.handle(), updater, false)
            .await;
        assert_eq!(manual.phase, UpdatePhase::Error);
        assert!(manual
            .error
            .as_deref()
            .unwrap_or("")
            .contains("无法连接更新服务器"));
    }
}
