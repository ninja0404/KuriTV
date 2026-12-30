use crate::server::Server;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::Manager;

const COMPAT_TEMP_PREFIX: &str = "kuritv-";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub cache_bytes: u64,
    pub downloads_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClearCacheResult {
    pub freed_bytes: u64,
    pub usage: StorageUsage,
}

fn cache_subdirs(cache_dir: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        ["WebKit/NetworkCache", "WebKit/CacheStorage"]
            .into_iter()
            .map(|sub| cache_dir.join(sub))
            .collect()
    }
    #[cfg(not(target_os = "macos"))]
    {
        [
            "Cache",
            "Code Cache",
            "GPUCache",
            "NetworkCache",
            "CacheStorage",
            "WebStorage/CacheStorage",
        ]
        .into_iter()
        .map(|sub| cache_dir.join(sub))
        .collect()
    }
}

pub(crate) fn dir_size(root: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(root) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                }
            } else if ft.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    total
}

fn stale_compat_dirs(temp_root: &Path, active_compat: Option<&Path>) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(temp_root) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with(COMPAT_TEMP_PREFIX) {
            continue;
        }
        if active_compat.is_some_and(|active| active == path) {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
            dirs.push(path);
        }
    }
    dirs
}

fn measure_cache_bytes(
    cache_dir: Option<&Path>,
    temp_root: &Path,
    active_compat: Option<&Path>,
) -> u64 {
    let mut cache_bytes = 0u64;
    if let Some(dir) = cache_dir {
        for sub in cache_subdirs(dir) {
            cache_bytes = cache_bytes.saturating_add(dir_size(&sub));
        }
    }
    for stale in stale_compat_dirs(temp_root, active_compat) {
        cache_bytes = cache_bytes.saturating_add(dir_size(&stale));
    }
    cache_bytes
}

pub(crate) fn measure_usage(
    cache_dir: Option<&Path>,
    downloads_dir: &Path,
    temp_root: &Path,
    active_compat: Option<&Path>,
) -> StorageUsage {
    let cache_bytes = measure_cache_bytes(cache_dir, temp_root, active_compat);
    let downloads_bytes = dir_size(downloads_dir);
    StorageUsage {
        cache_bytes,
        downloads_bytes,
    }
}

pub(crate) fn clean_stale_compat_dirs(temp_root: &Path, active_compat: Option<&Path>) {
    for dir in stale_compat_dirs(temp_root, active_compat) {
        let _ = fs::remove_dir_all(dir);
    }
}

#[cfg(not(target_os = "macos"))]
fn clean_disk_cache_dirs(cache_dir: Option<&Path>) {
    let Some(dir) = cache_dir else {
        return;
    };
    for sub in cache_subdirs(dir) {
        if fs::symlink_metadata(&sub).is_ok_and(|meta| meta.is_dir()) {
            let _ = fs::remove_dir_all(&sub);
        }
    }
}

#[cfg(target_os = "macos")]
async fn clear_webkit_caches(app: &tauri::AppHandle) -> Result<(), String> {
    use block2::RcBlock;
    use objc2_foundation::{NSDate, NSSet};
    use objc2_web_kit::{
        WKWebView, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeFetchCache,
        WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeOfflineWebApplicationCache,
    };
    use std::{sync::Mutex, time::Duration};
    use tokio::sync::oneshot;

    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    let (tx, rx) = oneshot::channel::<()>();
    let tx = Mutex::new(Some(tx));
    window
        .with_webview(move |platform| {
            // SAFETY: Tauri executes `with_webview` on the macOS main thread with a live WKWebView pointer.
            unsafe {
                let webview = &*(platform.inner().cast::<WKWebView>());
                let store = webview.configuration().websiteDataStore();
                let types = NSSet::from_slice(&[
                    WKWebsiteDataTypeDiskCache,
                    WKWebsiteDataTypeMemoryCache,
                    WKWebsiteDataTypeFetchCache,
                    WKWebsiteDataTypeOfflineWebApplicationCache,
                ]);
                let epoch = NSDate::dateWithTimeIntervalSince1970(0.0);
                let handler = RcBlock::new(move || {
                    if let Some(sender) = tx.lock().unwrap().take() {
                        let _ = sender.send(());
                    }
                });
                store.removeDataOfTypes_modifiedSince_completionHandler(&types, &epoch, &handler);
            }
        })
        .map_err(|e| format!("清理浏览器缓存失败：{e}"))?;
    let _ = tokio::time::timeout(Duration::from_secs(5), rx).await;
    Ok(())
}

#[tauri::command]
pub async fn storage_usage(
    app: tauri::AppHandle,
    state: tauri::State<'_, Server>,
) -> Result<StorageUsage, String> {
    let cache_dir = app.path().app_cache_dir().ok();
    let downloads_dir = state.downloads_dir.clone();
    let active_compat = state.compat.active_dir();
    let temp_root = std::env::temp_dir();
    tokio::task::spawn_blocking(move || {
        measure_usage(
            cache_dir.as_deref(),
            &downloads_dir,
            &temp_root,
            active_compat.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("读取存储信息失败：{e}"))
}

#[tauri::command]
pub async fn clear_cache(
    app: tauri::AppHandle,
    state: tauri::State<'_, Server>,
) -> Result<ClearCacheResult, String> {
    let cache_dir = app.path().app_cache_dir().ok();
    let downloads_dir = state.downloads_dir.clone();
    let active_compat = state.compat.active_dir();
    let temp_root = std::env::temp_dir();

    let before_cache = {
        let cache_dir = cache_dir.clone();
        let active_compat = active_compat.clone();
        let temp_root = temp_root.clone();
        tokio::task::spawn_blocking(move || {
            measure_cache_bytes(cache_dir.as_deref(), &temp_root, active_compat.as_deref())
        })
        .await
        .map_err(|e| format!("读取缓存大小失败：{e}"))?
    };

    state.clear_cache();

    #[cfg(target_os = "macos")]
    clear_webkit_caches(&app).await?;

    let after = tokio::task::spawn_blocking(move || {
        clean_stale_compat_dirs(&temp_root, active_compat.as_deref());
        #[cfg(not(target_os = "macos"))]
        clean_disk_cache_dirs(cache_dir.as_deref());
        measure_usage(
            cache_dir.as_deref(),
            &downloads_dir,
            &temp_root,
            active_compat.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("刷新缓存大小失败：{e}"))?;

    Ok(ClearCacheResult {
        freed_bytes: before_cache.saturating_sub(after.cache_bytes),
        usage: after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_cache_and_downloads_while_preserving_active_compat_and_user_data() {
        let root = tempfile::tempdir().unwrap();
        let cache_dir = root.path().join("cache");
        let downloads_dir = root.path().join("downloads");
        let temp_root = root.path().join("temp");
        let active_compat = temp_root.join("kuritv-active123");
        let stale_compat = temp_root.join("kuritv-stale456");
        let unrelated_temp = temp_root.join("other-app");

        let net_cache = cache_subdirs(&cache_dir).into_iter().next().unwrap();
        let user_data = cache_dir.join("IndexedDB");
        fs::create_dir_all(&net_cache).unwrap();
        fs::create_dir_all(&user_data).unwrap();
        fs::create_dir_all(&downloads_dir).unwrap();
        fs::create_dir_all(&active_compat).unwrap();
        fs::create_dir_all(&stale_compat).unwrap();
        fs::create_dir_all(&unrelated_temp).unwrap();

        fs::write(net_cache.join("poster.bin"), vec![1u8; 4096]).unwrap();
        fs::write(user_data.join("kuritv.idb"), vec![2u8; 2048]).unwrap();
        fs::write(downloads_dir.join("movie.mp4"), vec![3u8; 8192]).unwrap();
        fs::write(active_compat.join("0.ts"), vec![4u8; 1024]).unwrap();
        fs::write(stale_compat.join("0.ts"), vec![5u8; 3072]).unwrap();
        fs::write(unrelated_temp.join("keep.tmp"), vec![6u8; 512]).unwrap();

        let before = measure_usage(
            Some(&cache_dir),
            &downloads_dir,
            &temp_root,
            Some(&active_compat),
        );
        assert_eq!(before.cache_bytes, 4096 + 3072);
        assert_eq!(before.downloads_bytes, 8192);

        clean_stale_compat_dirs(&temp_root, Some(&active_compat));
        assert!(!stale_compat.exists());
        assert!(active_compat.exists());
        assert!(unrelated_temp.exists());
        assert!(user_data.join("kuritv.idb").exists());
        assert!(downloads_dir.join("movie.mp4").exists());

        let after = measure_usage(
            Some(&cache_dir),
            &downloads_dir,
            &temp_root,
            Some(&active_compat),
        );
        assert_eq!(after.cache_bytes, 4096);
        assert_eq!(after.downloads_bytes, 8192);
    }

    #[cfg(unix)]
    #[test]
    fn dir_size_ignores_symlinks() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("outside.bin");
        let dir = root.path().join("dir");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&target, vec![9u8; 5000]).unwrap();
        fs::write(dir.join("real.bin"), vec![1u8; 1234]).unwrap();
        symlink(&target, dir.join("link.bin")).unwrap();
        assert_eq!(dir_size(&dir), 1234);
    }
}
