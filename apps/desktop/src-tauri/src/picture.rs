use serde::{Deserialize, Serialize};
use tauri::{
    utils::config::BackgroundThrottlingPolicy, webview::NewWindowResponse, AppHandle, Emitter,
    Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

const LABEL: &str = "picture";

#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn new(origin: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> Self {
        Self {
            x: origin.x.into(),
            y: origin.y.into(),
            width: size.width.into(),
            height: size.height.into(),
        }
    }

    fn area(screen: &Monitor) -> Self {
        let area = screen.work_area();
        Self::new(area.position, area.size)
    }

    fn contains_center(self, frame: Self) -> bool {
        let x = frame.x + frame.width / 2.;
        let y = frame.y + frame.height / 2.;
        (self.x..self.x + self.width).contains(&x) && (self.y..self.y + self.height).contains(&y)
    }

    fn fit(self, ratio: f64, scale: f64, saved: Option<Self>) -> Self {
        let max = self.width.min(self.height * ratio);
        let min = minimum_width(ratio) * scale;
        let width = saved
            .map_or(384. * scale, |r| r.width)
            .max(min)
            .min(max)
            .round();
        let height = (width / ratio).round();
        let right = self.x + self.width - width;
        let bottom = self.y + self.height - height;
        Self {
            x: saved
                .map_or(right - 16. * scale, |r| r.x)
                .min(right)
                .max(self.x)
                .round(),
            y: saved
                .map_or(bottom - 16. * scale, |r| r.y)
                .min(bottom)
                .max(self.y)
                .round(),
            width,
            height,
        }
    }

    fn resize(self, area: Self, scale: f64, ratio: f64, width: f64, corner: Corner) -> Self {
        let left = matches!(corner, Corner::Nw | Corner::Sw);
        let top = matches!(corner, Corner::Nw | Corner::Ne);
        let room_x = if left {
            self.x + self.width - area.x
        } else {
            area.x + area.width - self.x
        };
        let room_y = if top {
            self.y + self.height - area.y
        } else {
            area.y + area.height - self.y
        };
        let limit = room_x.min(room_y * ratio);
        let width = (width * scale)
            .min(limit)
            .max(minimum_width(ratio) * scale)
            .round();
        let height = (width / ratio).round();
        Self {
            x: if left {
                self.x + self.width - width
            } else {
                self.x
            },
            y: if top {
                self.y + self.height - height
            } else {
                self.y
            },
            width,
            height,
        }
    }
}

fn minimum_width(ratio: f64) -> f64 {
    180_f64.max(100. * ratio)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Corner {
    Nw,
    Ne,
    Sw,
    Se,
}

fn frame(window: &WebviewWindow) -> tauri::Result<Rect> {
    Ok(Rect::new(window.outer_position()?, window.inner_size()?))
}

fn save(window: &WebviewWindow) -> anyhow::Result<()> {
    let dir = window.path().app_config_dir()?;
    std::fs::create_dir_all(&dir)?;
    std::fs::write(
        dir.join("picture.json"),
        serde_json::to_vec(&frame(window)?)?,
    )?;
    Ok(())
}

fn remember(window: &WebviewWindow) {
    if let Err(err) = save(window) {
        eprintln!("保存画中画位置失败: {err}");
    }
}

fn picture(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window(LABEL)
        .ok_or_else(|| "画中画窗口已关闭".to_string())
}

#[tauri::command]
pub fn picture_size(
    window: WebviewWindow,
    ratio: f64,
    resize: Option<(Corner, f64)>,
) -> Result<(), String> {
    if !ratio.is_finite() || !(0.05..=20.).contains(&ratio) {
        return Err("视频比例无效".into());
    }
    let pip = picture(window.app_handle())?;
    let apply = || -> anyhow::Result<()> {
        let visible = pip.is_visible()?;
        let saved = if visible {
            Some(frame(&pip)?)
        } else {
            let path = window.path().app_config_dir()?.join("picture.json");
            match std::fs::read(path) {
                Ok(bytes) => Some(serde_json::from_slice(&bytes)?),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(e.into()),
            }
        };
        let screen = if visible {
            pip.current_monitor()?
        } else {
            window
                .available_monitors()?
                .into_iter()
                .find(|screen| saved.is_some_and(|r| Rect::area(screen).contains_center(r)))
                .or(window.current_monitor()?)
        }
        .ok_or_else(|| anyhow::anyhow!("无法确定画中画所在屏幕"))?;
        let area = Rect::area(&screen);
        let scale = screen.scale_factor();
        let rect = match (resize, saved) {
            (Some((corner, width)), Some(previous)) => {
                previous.resize(area, scale, ratio, width, corner)
            }
            _ => area.fit(ratio, scale, saved),
        };
        apply_frame(&pip, rect, scale)?;
        if !visible {
            pip.show()?;
        }
        Ok(())
    };
    apply().map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn apply_frame(pip: &WebviewWindow, rect: Rect, scale: f64) -> tauri::Result<()> {
    use objc2_app_kit::{NSColor, NSWindow};
    let window = pip.clone();
    pip.run_on_main_thread(move || {
        let Ok(ptr) = window.ns_window() else { return };
        let ns = unsafe { &*ptr.cast::<NSWindow>() };
        let mut bounds = ns.frame();
        let Ok(origin) = window.outer_position() else {
            return;
        };
        bounds.origin.y += bounds.size.height
            + origin.y as f64 / window.scale_factor().unwrap_or(scale)
            - (rect.y + rect.height) / scale;
        bounds.origin.x = rect.x / scale;
        bounds.size.width = rect.width / scale;
        bounds.size.height = rect.height / scale;
        ns.setFrame_display(bounds, true);
        if ns.isOpaque() {
            ns.setCollectionBehavior(
                ns.collectionBehavior()
                    | objc2_app_kit::NSWindowCollectionBehavior::FullScreenAuxiliary,
            );
            ns.setOpaque(false);
            ns.setBackgroundColor(Some(&NSColor::clearColor()));
            if let Some(view) = ns.contentView() {
                view.setWantsLayer(true);
                if let Some(layer) = view.layer() {
                    layer.setCornerRadius(24.);
                    layer.setMasksToBounds(true);
                }
            }
        }
    })
}

#[cfg(not(target_os = "macos"))]
fn apply_frame(pip: &WebviewWindow, rect: Rect, _: f64) -> tauri::Result<()> {
    pip.set_size(PhysicalSize::new(rect.width as u32, rect.height as u32))?;
    pip.set_position(PhysicalPosition::new(rect.x as i32, rect.y as i32))
}

#[tauri::command]
pub fn picture_drag(app: AppHandle, offset: Option<(f64, f64)>) -> Result<(), String> {
    let pip = picture(&app)?;
    #[cfg(target_os = "macos")]
    if let Some((x, y)) = offset {
        let window = pip.clone();
        return pip
            .run_on_main_thread(move || {
                let Ok(ptr) = window.ns_window() else { return };
                let ns = unsafe { &*ptr.cast::<objc2_app_kit::NSWindow>() };
                let mut point = objc2_app_kit::NSEvent::mouseLocation();
                point.x -= x;
                point.y += y;
                ns.setFrameTopLeftPoint(point);
            })
            .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = offset;
    pip.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn picture_close(window: WebviewWindow, restore: bool) -> Result<(), String> {
    if let Some(pip) = window.get_webview_window(LABEL) {
        remember(&pip);
        pip.destroy().map_err(|e| e.to_string())?;
    }
    if restore {
        window
            .unminimize()
            .and_then(|_| window.set_focus())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn build_main(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle().clone();
    let main = WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .on_new_window(move |url, features| {
            if url.as_str() != "about:blank" || handle.get_webview_window(LABEL).is_some() {
                return NewWindowResponse::Deny;
            }
            let result = WebviewWindowBuilder::new(&handle, LABEL, WebviewUrl::External(url))
                .window_features(features)
                .title("KuriTV 画中画")
                .visible(false)
                .decorations(false)
                .resizable(false)
                .maximizable(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .accept_first_mouse(true)
                .disable_drag_drop_handler()
                .skip_taskbar(true)
                .on_navigation(|url| url.as_str() == "about:blank")
                .build();
            let window = match result {
                Ok(window) => window,
                Err(err) => {
                    eprintln!("画中画窗口创建失败: {err}");
                    return NewWindowResponse::Deny;
                }
            };
            let app = handle.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { .. } = event {
                    if let Some(pip) = app.get_webview_window(LABEL) {
                        remember(&pip);
                    }
                    let _ = app.emit_to("main", "picture:closed", ());
                }
            });
            NewWindowResponse::Create { window }
        })
        .build()?;
    let app = app.handle().clone();
    main.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            if let Some(pip) = app.get_webview_window(LABEL) {
                remember(&pip);
                let _ = pip.destroy();
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Rect = Rect {
        x: 0.,
        y: 30.,
        width: 1900.,
        height: 1020.,
    };
    const WIDE: f64 = 16. / 9.;

    #[test]
    fn corners_grow_and_shrink_around_the_opposite_corner() {
        let start = Rect {
            x: 500.,
            y: 400.,
            width: 320.,
            height: 180.,
        };
        for (corner, x, y) in [
            (Corner::Nw, 180., 220.),
            (Corner::Ne, 500., 220.),
            (Corner::Sw, 180., 400.),
            (Corner::Se, 500., 400.),
        ] {
            let larger = start.resize(AREA, 1., WIDE, 640., corner);
            assert_eq!(
                larger,
                Rect {
                    x,
                    y,
                    width: 640.,
                    height: 360.
                }
            );
            assert_eq!(larger.resize(AREA, 1., WIDE, 320., corner), start);
        }
    }

    #[test]
    fn lower_right_window_can_grow_to_the_display_limit() {
        let start = AREA.fit(WIDE, 2., None);
        assert_eq!(
            start,
            Rect {
                x: 1100.,
                y: 586.,
                width: 768.,
                height: 432.
            }
        );
        let large = start.resize(AREA, 2., WIDE, 3000., Corner::Nw);
        assert_eq!(large.y, AREA.y);
        assert!(large.x >= AREA.x);
        assert_eq!(large.x + large.width, start.x + start.width);
        assert_eq!(large.y + large.height, start.y + start.height);
    }

    #[test]
    fn restore_keeps_a_connected_screen_or_fits_the_remaining_one() {
        let other = Rect {
            x: 1900.,
            y: -1100.,
            ..AREA
        };
        let saved = other.fit(WIDE, 1., None);
        assert!(other.contains_center(saved));
        assert!(!AREA.contains_center(saved));
        assert_eq!(other.fit(WIDE, 1., Some(saved)), saved);
        for ratio in [1906. / 650., 9. / 16.] {
            let current = AREA.fit(ratio, 1., Some(saved));
            assert!(current.x >= AREA.x && current.x + current.width <= AREA.x + AREA.width);
            assert!(current.y >= AREA.y && current.y + current.height <= AREA.y + AREA.height);
            assert!((current.width / ratio - current.height).abs() <= 0.5);
        }
    }
}
