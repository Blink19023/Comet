//! Comet 串口助手 —— Tauri 2 外壳。
//!
//! G1：IPC 打通（配置/枚举/开关/发送/批量接收/统计）。界面在 G2/G3 完整化。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autosave;
mod commands;
#[cfg(debug_assertions)]
mod devhooks;
mod engine;
mod error;
mod events;
mod hotplug;

use std::sync::Arc;

use tauri::{Emitter, Manager};

fn main() {
    let app = tauri::Builder::default()
        .manage(Arc::new(engine::Engine::new()))
        .invoke_handler(tauri::generate_handler![
            commands::get_config,
            commands::default_config,
            commands::set_config,
            commands::read_clipboard_text,
            commands::list_ports,
            commands::open_port,
            commands::close_port,
            commands::send_bytes,
            commands::control,
            commands::loop_start,
            commands::loop_cancel,
            commands::loop_cancel_all,
            commands::cancel_all,
            commands::send_file,
            commands::send_file_cancel,
            commands::send_file_pause,
            commands::stat_file,
            commands::choose_open_file,
            commands::choose_open_path,
            commands::read_text_file,
            commands::write_text_file,
            commands::autosave_start,
            commands::autosave_stop,
            commands::autosave_status,
            commands::get_stats,
            commands::diagnostics,
            commands::choose_save_path,
            commands::save_buffer,
            commands::debug_log,
            commands::dev_flags,
            commands::get_window_state,
            commands::apply_window_state,
            commands::show_main_window,
            commands::set_always_on_top,
            commands::window_minimize,
            commands::window_toggle_maximize,
            commands::window_is_maximized,
            commands::window_close,
            commands::window_start_drag,
        ])
        .setup(|app| {
            #[cfg(debug_assertions)]
            devhooks::install(app.handle());
            // G7：热插拔监听线程（1s 兜底轮询 + 200ms 去抖 + WM_DEVICECHANGE）
            let engine = app.state::<Arc<engine::Engine>>().inner().clone();
            // G7-fix：窗口配置为 visible=false 创建；显示前先按上次关闭的窗口几何/置顶预定位。
            // 窗口由前端首屏配置/布局完成后调用 show_main_window 显示（见 ui/js/main.js boot）。
            let saved = engine.config_snapshot();
            let _ = commands::apply_saved_window(app.handle(), &saved);
            // 校正后的实际几何（含副屏断开时回退主屏）立即写回配置，保证前端读取与下次启动一致
            if let Some(g) = commands::window_geometry(app.handle()) {
                engine.persist_window_geometry(g.width, g.height, g.x, g.y, g.maximized);
            }
            if let Some(win) = app.get_webview_window("main") {
                // 兜底：若前端未能调用 show_main_window（脚本异常等），4s 后显示（避免窗口一直隐藏）。
                let fallback = win.clone();
                let _ = std::thread::Builder::new()
                    .name("comet-show-fallback".into())
                    .spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(4));
                        if !fallback.is_visible().unwrap_or(false) && fallback.show().is_ok() {
                            let _ = fallback.set_focus();
                        }
                    });
            }
            let hp = hotplug::spawn(app.handle().clone(), engine);
            app.manage(hp);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Comet");

    let mut last_geo_emit = std::time::Instant::now() - std::time::Duration::from_secs(2);
    let mut exit_persisted = false;
    app.run(move |app_handle, event| match &event {
        tauri::RunEvent::WindowEvent { label, event, .. } if label == "main" => match event {
            // G3：尺寸/位置变化 → 通知前端更新 config.window（前端防抖保存）
            tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. } => {
                if last_geo_emit.elapsed() >= std::time::Duration::from_millis(40) {
                    last_geo_emit = std::time::Instant::now();
                    if let Some(g) = commands::window_geometry(app_handle) {
                        let _ = app_handle.emit("window://geometry", g);
                    }
                }
            }
            _ => {}
        },
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            if !exit_persisted {
                exit_persisted = true;
                if let (Some(g), Some(engine)) = (
                    commands::window_geometry(app_handle),
                    app_handle.try_state::<Arc<engine::Engine>>(),
                ) {
                    engine.persist_window_geometry(g.width, g.height, g.x, g.y, g.maximized);
                }
            }
            if let Some(hp) = app_handle.try_state::<hotplug::HotplugState>() {
                hp.stop();
            }
            if let Some(engine) = app_handle.try_state::<Arc<engine::Engine>>() {
                // G7：退出前停止自动保存并等待 flush/关闭文件
                engine.autosave_stop(app_handle);
                engine.close(app_handle);
            }
        }
        _ => {}
    });
}
