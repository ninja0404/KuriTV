#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cast;
mod compat;
mod download;
mod picture;
mod server;
mod storage;
mod updater;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(updater::plugin())
        .setup(|app| {
            app.manage(cast::Casting::default());
            app.manage(updater::UpdaterManager::new(app.handle()));
            let server = tauri::async_runtime::block_on(server::Server::start(
                app.path().app_local_data_dir()?,
                app.path().download_dir()?.join("KuriTV"),
            ))?;
            app.manage(server);
            picture::build_main(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cast::airplay_address,
            cast::cast_devices,
            cast::cast_start,
            cast::cast_control,
            compat::compat_start,
            compat::compat_stop,
            picture::picture_close,
            picture::picture_drag,
            picture::picture_size,
            server::endpoint,
            server::open_folder,
            server::choose_files,
            server::save_frame,
            storage::storage_usage,
            storage::clear_cache,
            updater::updater_state,
            updater::updater_check,
            updater::updater_download,
            updater::updater_install,
            updater::updater_open_releases
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 KuriTV")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(server) = app.try_state::<server::Server>() {
                    server.compat.clear();
                }
            }
        });
}
