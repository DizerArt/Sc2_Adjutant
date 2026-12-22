//! Desktop adapter. The core store/runtime do not depend on Tauri.
use crate::{replay::ReplayRunner, runtime::Runtime, storage::Store};
use serde_json::{Value, json};
use std::{
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

struct Desktop {
    store: Arc<Store>,
    runtime: Runtime,
    resources: PathBuf,
    compact: Mutex<Option<crate::window_mode::RestoreBounds>>,
    smoke_report: Option<PathBuf>,
    offline: bool,
    coach_gate: tokio::sync::Mutex<()>,
    update_gate: tokio::sync::Mutex<()>,
    feedback_gate: tokio::sync::Mutex<()>,
    feedback_replay: Arc<crate::feedback::ReplaySlot>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn smoke_postmatch_counts(value: &Value) -> Value {
    json!({"players":value["players"].as_array().map(Vec::len),
        "teams":value["teams"].as_array().map(Vec::len),
        "losses":value["events"].as_array().map(Vec::len),
        "lifecycle":value["story"]["events"].as_array().map(Vec::len),
        "movement":value["story"]["movement"]["samples"].as_array().map(Vec::len)})
}

/// Explicit smoke diagnostics may preserve the cause, but never the selected/resource paths.
fn smoke_replay_error(error: String, replay: &Path, resources: &Path) -> String {
    let mut message = error;
    for original in [replay, resources] {
        for path in [
            original.to_path_buf(),
            crate::replay::standard_path(original),
        ] {
            let value = path.to_string_lossy();
            for spelling in [
                value.to_string(),
                value.replace('\\', "/"),
                value.replace('\\', "\\\\"),
            ] {
                if let Ok(pattern) = regex::RegexBuilder::new(&regex::escape(&spelling))
                    .case_insensitive(true)
                    .build()
                {
                    message = pattern.replace_all(&message, "<local-path>").into_owned();
                }
            }
        }
    }
    message
        .chars()
        .filter(|c| !c.is_control())
        .take(1024)
        .collect()
}

struct TrayLabels {
    show: tauri::menu::MenuItem<tauri::Wry>,
    quit: tauri::menu::MenuItem<tauri::Wry>,
}

fn tray_text(language: &Value) -> (&'static str, &'static str) {
    if language == "de" {
        ("SC2 Adjutant öffnen", "Beenden")
    } else if language == "ru" {
        ("Открыть SC2 Adjutant", "Выход")
    } else {
        ("Open SC2 Adjutant", "Quit")
    }
}

fn setup_tray(app: &tauri::App, language: &Value) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let (open_text, quit_text) = tray_text(language);
    let show = MenuItem::with_id(app, "show", open_text, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", quit_text, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut tray = TrayIconBuilder::with_id("compose-main")
        .tooltip("SC2 Adjutant Compose")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
                && let Some(window) = tray.app_handle().get_webview_window("main")
            {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.manage(TrayLabels { show, quit });
    Ok(())
}

fn local_resource(resources: &Path, request_path: &str) -> Result<PathBuf, String> {
    let text = percent_encoding::percent_decode_str(request_path)
        .decode_utf8()
        .map_err(err)?;
    let text = text.trim_start_matches('/');
    let (kind, filename) = text.split_once('/').ok_or("Missing resource filename")?;
    let folder = match kind {
        "local" | "models" => "voice-models",
        "wasm" => "voice-wasm",
        _ => return Err("Unknown resource kind".into()),
    };
    let path = Path::new(filename);
    if path
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Invalid resource path".into());
    }
    let base = resources.join(folder).canonicalize().map_err(err)?;
    let file = base.join(path).canonicalize().map_err(err)?;
    if !file.starts_with(&base) || !file.is_file() {
        return Err("Resource is unavailable".into());
    }
    Ok(file)
}

fn resource_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        Ok(Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources"))
    } else {
        app.path().resource_dir().map_err(err)
    }
}

fn profile_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("SC2_ASSISTANT_DATA_DIR") {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err("SC2_ASSISTANT_DATA_DIR must be an absolute profile directory".into());
        }
        return Ok(path);
    }
    app.path()
        .app_data_dir()
        .map(|p| p.join("data"))
        .map_err(err)
}

fn show_overlay(app: &tauri::AppHandle, desktop: &Desktop) -> Result<(), String> {
    let settings = desktop.store.settings()?;
    let window = match app.get_webview_window("overlay") {
        Some(window) => window,
        None => WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
            .title("SC2 Adjutant Overlay")
            .inner_size(360., 128.)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .build()
            .map_err(err)?,
    };
    position_overlay(&window, &settings)?;
    let placement = settings["overlayPlacementMode"].as_bool().unwrap_or(false);
    window.set_ignore_cursor_events(!placement).map_err(err)?;
    window.show().map_err(err)
}

fn position_overlay(window: &WebviewWindow, settings: &Value) -> Result<(), String> {
    let monitor = window
        .primary_monitor()
        .map_err(err)?
        .ok_or("No display available")?;
    let scale = monitor.scale_factor();
    let width = (360. * scale) as i32;
    let height = (128. * scale) as i32;
    let margin = (16. * scale) as i32;
    let area = monitor.work_area();
    let left = area.position.x + margin;
    let right = area.position.x + area.size.width as i32 - width - margin;
    let top = area.position.y + margin;
    let bottom = area.position.y + area.size.height as i32 - height - margin;
    let position = settings["overlayPosition"].as_str().unwrap_or("top-right");
    let (mut x, mut y) = if let Some(slot) = position
        .strip_prefix("bottom-")
        .and_then(|s| s.parse::<i32>().ok())
    {
        (left + (right - left) * (slot.clamp(1, 6) - 1) / 5, bottom)
    } else {
        (
            if position.ends_with("left") {
                left
            } else if position.ends_with("center") {
                (left + right) / 2
            } else {
                right
            },
            if position.starts_with("middle") {
                (top + bottom) / 2
            } else {
                top
            },
        )
    };
    if let (Some(cx), Some(cy)) = (
        settings["overlayCustomPosition"]["x"].as_i64(),
        settings["overlayCustomPosition"]["y"].as_i64(),
    ) {
        x = ((cx as f64 * scale).round() as i32).clamp(left, right.max(left));
        y = ((cy as f64 * scale).round() as i32).clamp(top, bottom.max(top));
    }
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(err)
}

fn open_explorer(path: &Path) -> Result<Value, String> {
    if !path.exists() {
        return Err("The selected path is unavailable".into());
    }
    let mut command = std::process::Command::new("explorer.exe");
    command.arg(crate::replay::standard_path(path));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.spawn().map_err(err)?;
    Ok(Value::Null)
}

#[tauri::command]
async fn analysis_map(
    window: WebviewWindow,
    state: tauri::State<'_, Desktop>,
    hash: String,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "main" {
        return Err("unavailable".into());
    }
    let root = state.store.root().to_path_buf();
    let bank = state.resources.join("map-bank");
    tokio::task::spawn_blocking(move || {
        crate::map_background::image(&root, &hash)
            .or_else(|_| crate::map_background::preview(&bank, &hash))
    })
    .await
    .map_err(err)?
    .map(tauri::ipc::Response::new)
}

#[tauri::command]
async fn analysis_positions(
    window: WebviewWindow,
    state: tauri::State<'_, Desktop>,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "main" {
        return Err("unavailable".into());
    }
    #[cfg(windows)]
    {
        let runtime = state.runtime.clone();
        tokio::task::spawn_blocking(move || runtime.position_data(&id))
            .await
            .map_err(|_| "position_cache")?
            .map(tauri::ipc::Response::new)
    }
    #[cfg(not(windows))]
    {
        let _ = (state, id);
        Err("unavailable".into())
    }
}

#[tauri::command]
async fn dispatch(
    app: tauri::AppHandle,
    window: WebviewWindow,
    command: String,
    payload: Value,
    state: tauri::State<'_, Desktop>,
) -> Result<Value, String> {
    if window.label() != "main"
        && ![
            "getSettings",
            "getMonitoringStatus",
            "listOpponents",
            "listMatches",
            "getAppVersion",
            "startDragging",
        ]
        .contains(&command.as_str())
    {
        return Err("This command is only available in the main window".into());
    }
    // Consume sensitive payloads before dispatching or cloning general requests.
    match command.as_str() {
        "feedbackStatus" => return Ok(json!(crate::feedback::status(state.offline))),
        "discardFeedbackReplay" => {
            let ticket = payload.as_str().ok_or("feedback_replay")?;
            state.feedback_replay.clear(ticket);
            return Ok(Value::Null);
        }
        "chooseFeedbackReplay" => {
            if crate::feedback::status(state.offline) != "enabled" {
                return Err("feedback_offline".into());
            }
            let _guard = state
                .feedback_gate
                .try_lock()
                .map_err(|_| "feedback_busy")?;
            let expected = match payload {
                Value::Null => None,
                Value::String(id)
                    if id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()) =>
                {
                    Some(id)
                }
                _ => return Err("feedback_replay".into()),
            };
            if let Some(id) = &expected
                && state.runtime.postmatch_status()["id"] != *id
            {
                return Err("feedback_replay_changed".into());
            }
            // The coach can attach only the reviewed file. General reports
            // use a native picker. No filesystem path crosses view IPC.
            #[cfg(windows)]
            let current = expected
                .as_deref()
                .and_then(|id| state.runtime.feedback_source(id));
            #[cfg(not(windows))]
            let current: Option<PathBuf> = None;
            let directory = state
                .runtime
                .configured_replay_directory(&state.store.settings()?);
            let slot = state.feedback_replay.clone();
            return tokio::task::spawn_blocking(move || {
                let selected = current.filter(|p| p.is_file()).or_else(|| {
                    let mut dialog = rfd::FileDialog::new()
                        .set_parent(&window)
                        .add_filter("StarCraft II replay", &["SC2Replay"]);
                    if let Some(root) = directory.filter(|root| root.is_dir()) {
                        dialog = dialog.set_directory(crate::replay::standard_path(&root));
                    }
                    dialog.pick_file()
                });
                match selected {
                    None => Ok(Value::Null),
                    Some(path) => slot.pick(&path, expected.as_deref()).map_err(String::from),
                }
            })
            .await
            .map_err(|_| "feedback_replay")?;
        }
        "sendFeedback" => {
            let _guard = state
                .feedback_gate
                .try_lock()
                .map_err(|_| "feedback_busy")?;
            return crate::feedback::send(
                payload,
                state.offline,
                &app.package_info().version.to_string(),
                &state.feedback_replay,
            )
            .await;
        }
        "saveCoachKey" => {
            let _guard = state.coach_gate.try_lock().map_err(|_| "coach_busy")?;
            let (id, key) = match payload {
                Value::String(key) => ("openai".to_owned(), key),
                Value::Object(mut v) => {
                    let Some(Value::String(key)) = v.remove("key") else {
                        return Err("key_invalid".into());
                    };
                    (v["provider"].as_str().unwrap_or("").to_string(), key)
                }
                _ => return Err("key_invalid".into()),
            };
            let key = zeroize::Zeroizing::new(key);
            crate::credentials::save(&state.store, crate::coach::Provider::parse(&id)?, key)?;
            return Ok(Value::Null);
        }
        "removeCoachKey" => {
            let _guard = state.coach_gate.try_lock().map_err(|_| "coach_busy")?;
            let provider = if payload.is_null() {
                crate::coach::Provider::OpenAi
            } else {
                crate::coach::Provider::parse(payload.as_str().ok_or("coach_provider")?)?
            };
            state.store.replace_encrypted_key(provider.id(), None)?;
            return Ok(Value::Null);
        }
        "coachKeyStatus" => return crate::coach::status(&state.store, state.offline),
        "coachUsage" => {
            return state
                .store
                .usage_summary(payload.as_str().ok_or("coach_storage")?)
                .map_err(|_| "coach_storage".into());
        }
        "checkCoachKey" | "refreshRouterModels" => {
            if state.offline {
                return Err("coach_offline".into());
            }
            let _guard = state.coach_gate.try_lock().map_err(|_| "coach_busy")?;
            if command == "refreshRouterModels" {
                return Ok(json!(crate::coach::refresh(&state.store).await?));
            }
            let provider =
                crate::coach::Provider::parse(payload.as_str().ok_or("coach_provider")?)?;
            return crate::coach::check_key(&state.store, provider).await;
        }
        "saveCoachPreferences" => {
            crate::coach::save_preferences(&state.store, &payload)?;
            return Ok(Value::Null);
        }
        "positionStatus" | "refinePositions" | "cancelPositions" => {
            if state.offline
                && !(cfg!(debug_assertions)
                    && state.smoke_report.is_some()
                    && std::env::var("SC2_COMPOSE_SMOKE_POSITIONS").as_deref() == Ok("1"))
            {
                return Ok(json!({"status":"unavailable"}));
            }
            #[cfg(windows)]
            return state
                .runtime
                .position_command(&command, payload["id"].as_str().ok_or("replay_changed")?);
            #[cfg(not(windows))]
            return Ok(json!({"status":"unavailable"}));
        }
        "analysisCache" => {
            if !payload.is_null() {
                return Err("invalid_cache".into());
            }
            let store = state.store.clone();
            #[cfg(windows)]
            let runtime = state.runtime.clone();
            return tokio::task::spawn_blocking(move || {
                #[cfg(windows)]
                let positions = runtime.position_cache_stats()?;
                #[cfg(not(windows))]
                let positions = json!({"count":0,"bytes":0,"active":false,"queued":0});
                Ok(json!({"positions":positions, "coach":store.coach_cache_stats().map_err(|_|"coach_storage")?}))
            }).await.map_err(err)?;
        }
        "clearAnalysisCache" => {
            // Never route cache maintenance through clearStats. In particular
            // keep the current replay, match history, settings and key intact.
            let (positions, coach) = match payload.as_str() {
                Some("positions") => (true, false),
                Some("coach") => (false, true),
                Some("all") => (true, true),
                _ => return Err("invalid_cache".into()),
            };
            let _coach = if coach {
                Some(state.coach_gate.try_lock().map_err(|_| "coach_busy")?)
            } else {
                None
            };
            let _gate = state.runtime.operation_gate.lock().await;
            let store = state.store.clone();
            let runtime = state.runtime.clone();
            return tokio::task::spawn_blocking(move || {
                if positions {
                    #[cfg(windows)]
                    runtime.clear_position_cache()?;
                    #[cfg(not(windows))]
                    let _ = runtime;
                }
                if coach {
                    store.clear_coach_cache().map_err(|_| "coach_storage")?;
                }
                Ok(Value::Null)
            })
            .await
            .map_err(err)?;
        }
        "coachHistory" => {
            let id = payload["id"].as_str().ok_or("replay_changed")?;
            if state.runtime.postmatch_status()["id"] != id {
                return Err("replay_changed".into());
            }
            let pid = payload["pid"].as_u64().ok_or("replay_changed")?;
            let language = payload["language"].as_str().ok_or("coach_language")?;
            return Ok(Value::Array(crate::coach::history(
                &state.store,
                id,
                pid,
                language,
            )?));
        }
        "replayTags" | "suggestTags" => {
            if command == "replayTags" {
                return Ok(state.runtime.tag_evidence(&payload).await?.local());
            }
            if state.offline {
                return Err("coach_offline".into());
            }
            let _guard = state.coach_gate.try_lock().map_err(|_| "coach_busy")?;
            let language = payload["language"].as_str().ok_or("coach_language")?;
            let model = payload["model"].as_str().ok_or("coach_model")?;
            return state
                .runtime
                .tag_evidence(&payload)
                .await?
                .request(&state.store, language, model)
                .await;
        }
        "previewCoach" | "requestCoach" => {
            let preview = command == "previewCoach";
            let _guard = if preview {
                None
            } else {
                if state.offline {
                    return Err("coach_offline".into());
                }
                Some(state.coach_gate.try_lock().map_err(|_| "coach_busy")?)
            };
            let id = payload["id"].as_str().ok_or("replay_changed")?;
            let pid = payload["pid"].as_u64().ok_or("replay_changed")?;
            let language = payload["language"].as_str().ok_or("replay_changed")?;
            let model = payload["model"].as_str().ok_or("coach_model")?;
            let data = state.runtime.analysis_data(id).await?;
            let result = if preview {
                crate::coach::preview(&state.store, data, pid, language, model).await?
            } else {
                crate::coach::request(&state.store, data, pid, language, model).await?
            };
            if state.runtime.postmatch_status()["id"] != id {
                return Err("replay_changed".into());
            }
            return Ok(result);
        }
        "chooseAnalysisReplay" => {
            if !payload.is_null() || state.smoke_report.is_some() {
                return Err("invalid_selection".into());
            }
            let directory = state
                .runtime
                .configured_replay_directory(&state.store.settings()?);
            let selected = tokio::task::spawn_blocking(move || {
                let mut dialog = rfd::FileDialog::new()
                    .set_parent(&window)
                    .add_filter("StarCraft II replay", &["SC2Replay"]);
                if let Some(root) = directory.filter(|root| root.is_dir()) {
                    dialog = dialog.set_directory(crate::replay::standard_path(&root));
                }
                dialog.pick_file()
            })
            .await
            .map_err(err)?;
            let _gate = state.runtime.operation_gate.lock().await;
            return state
                .runtime
                .prepare_selected_postmatch(selected.as_deref());
        }
        _ => {}
    }
    if let Some(result) = state.runtime.dispatch(&command, payload.clone()).await {
        return result;
    }
    match command.as_str() {
        "getAppVersion" => Ok(json!({"version":app.package_info().version.to_string()})),
        "minimizeWindow" => {
            window.minimize().map_err(err)?;
            Ok(Value::Null)
        }
        "startDragging" => {
            if window.label() == "overlay"
                && state.store.settings()?["overlayPlacementMode"] != true
            {
                return Err("Overlay placement mode is disabled".into());
            }
            window.start_dragging().map_err(err)?;
            Ok(Value::Null)
        }
        "closeWindow" => {
            window.close().map_err(err)?;
            Ok(Value::Null)
        }
        "composeUpdate" => {
            let _guard = state.update_gate.try_lock().map_err(|_| "update_busy")?;
            crate::updater::check(&app, state.offline, payload["install"] == true).await
        }
        "openLocalStorage" => open_explorer(state.store.root()),
        "openExternalUrl" => {
            let url = url::Url::parse(payload["url"].as_str().ok_or("Missing external URL")?)
                .map_err(err)?;
            if url.scheme() != "https"
                || !url.username().is_empty()
                || url.password().is_some()
                || (!["github.com", "paypal.me", "www.donationalerts.com"]
                    .contains(&url.host_str().unwrap_or(""))
                    && url.as_str() != "https://discord.gg/xrY5E3VmCY")
            {
                return Err("External URL is not approved".into());
            }
            let mut process = std::process::Command::new("rundll32.exe");
            process.arg("url.dll,FileProtocolHandler").arg(url.as_str());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                process.creation_flags(0x08000000);
            }
            process.spawn().map_err(err)?;
            Ok(Value::Null)
        }
        "revealReplay" => {
            let runtime = state.runtime.clone();
            tokio::task::spawn_blocking(move || {
                let file = runtime.history_replay(&payload)?;
                crate::reveal::select_file(&file)
            })
            .await
            .map_err(err)??;
            Ok(Value::Null)
        }
        "listAvailableVoices" => {
            let folder = state.resources.join("voice-models");
            let mut available = Vec::new();
            if folder.is_dir() {
                for entry in std::fs::read_dir(&folder).map_err(err)? {
                    let path = entry.map_err(err)?.path();
                    if path.extension().is_some_and(|e| e == "onnx")
                        && path.with_extension("onnx.json").is_file()
                        && let Some(id) = path.file_stem().and_then(|s| s.to_str())
                    {
                        available.push(id.to_string());
                    }
                }
            }
            available.sort();
            Ok(json!({"available":available}))
        }
        "getWindowState" => crate::window_mode::status(&window),
        "toggleMaximizeWindow" | "toggleFullscreenWindow" => {
            if state.compact.lock().map_err(err)?.is_some() {
                return Err("Exit compact mode first".into());
            }
            crate::window_mode::toggle(&window, command == "toggleFullscreenWindow")
        }
        "setCompactWindow" => {
            let mut saved = state.compact.lock().map_err(err)?;
            crate::window_mode::compact(&window, &mut saved, &payload)?;
            Ok(Value::Null)
        }
        "showOverlay" | "hideOverlay" | "setOverlayPosition" | "setOverlayPlacementMode" => {
            let _gate = state.runtime.operation_gate.lock().await;
            match command.as_str() {
                "showOverlay" => {
                    state.store.save_settings(json!({"overlayEnabled":true}))?;
                    show_overlay(&app, &state)?;
                }
                "hideOverlay" => {
                    state.store.save_settings(json!({"overlayEnabled":false}))?;
                    if let Some(w) = app.get_webview_window("overlay") {
                        w.hide().map_err(err)?;
                    }
                }
                "setOverlayPosition" => {
                    if payload["position"].as_str().is_none() {
                        return Err("Invalid overlay position".into());
                    }
                    state.store.save_settings(
                        json!({"overlayPosition":payload["position"],"overlayCustomPosition":null}),
                    )?;
                    if let Some(w) = app.get_webview_window("overlay") {
                        position_overlay(&w, &state.store.settings()?)?;
                    }
                }
                _ => {
                    let enabled = payload["enabled"]
                        .as_bool()
                        .ok_or("Invalid placement mode")?;
                    state
                        .store
                        .save_settings(json!({"overlayPlacementMode":enabled}))?;
                    if enabled {
                        show_overlay(&app, &state)?;
                    } else if let Some(w) = app.get_webview_window("overlay") {
                        w.set_ignore_cursor_events(true).map_err(err)?;
                    }
                }
            }
            Ok(Value::Null)
        }
        "smokeReport" => {
            let path = state
                .smoke_report
                .as_ref()
                .ok_or("Smoke reporting is disabled")?;
            std::fs::write(path, payload.to_string()).map_err(err)?;
            app.exit(if payload["ok"] == true { 0 } else { 1 });
            Ok(Value::Null)
        }
        "smokeWindowState" | "smokeWindowSize" => {
            if state.smoke_report.is_none() {
                return Err("Native window checks are disabled".into());
            }
            if command == "smokeWindowSize" {
                let dimension = |key: &str| {
                    payload[key]
                        .as_u64()
                        .filter(|v| (300..=3840).contains(v))
                        .ok_or("Invalid smoke size")
                        .map(|v| v as f64)
                };
                window
                    .set_size(tauri::LogicalSize::new(
                        dimension("width")?,
                        dimension("height")?,
                    ))
                    .map_err(err)?;
            }
            let scale = window.scale_factor().map_err(err)?;
            let size = window.inner_size().map_err(err)?;
            Ok(
                json!({"width":size.width as f64/scale,"height":size.height as f64/scale,
                "checkVoices":std::env::var("SC2_COMPOSE_SMOKE_VOICES").as_deref()==Ok("1"),
                "resizable":window.is_resizable().map_err(err)?, "mode":crate::window_mode::status(&window)?}),
            )
        }
        "smokePreparePostmatch" => {
            if state.smoke_report.is_none() || !payload.is_null() {
                return Err("Explicit native smoke replay preparation is disabled".into());
            }
            let Some(selected) = std::env::var_os("SC2_COMPOSE_SMOKE_REPLAY") else {
                return Ok(json!({"requested":false}));
            };
            let path = PathBuf::from(selected);
            if !path.is_absolute() {
                return Err("Smoke replay must be an absolute path".into());
            }
            // Exercise the same Tauri host/resources as the real application before cache reuse.
            let parser = state.resources.join("compose-runtime");
            let facts = ReplayRunner::new(parser.join("node.exe"), parser.join("worker.mjs"))
                .postmatch(&path)
                .await
                .map_err(|e| {
                    format!(
                        "Native smoke replay decode: {}",
                        smoke_replay_error(e, &path, &state.resources)
                    )
                })?;
            let initial = state.runtime.postmatch_status();
            let _gate = state.runtime.operation_gate.lock().await;
            state.runtime.prepare_selected_postmatch(Some(&path))?;
            Ok(
                json!({"requested":true,"decoded":smoke_postmatch_counts(&facts),"initialStatus":initial["status"]}),
            )
        }
        "smokePostmatchCounts" => {
            if state.smoke_report.is_none() || !payload.is_null() {
                return Err("Explicit native smoke replay preparation is disabled".into());
            }
            let Some(value) = state.runtime.postmatch_data()? else {
                return Ok(Value::Null);
            };
            Ok(smoke_postmatch_counts(&value))
        }
        "smokeMapBackground" => {
            if state.smoke_report.is_none()
                || !payload.is_null()
                || std::env::var_os("SC2_COMPOSE_SMOKE_REPLAY").is_none()
            {
                return Err("Explicit native map smoke is disabled".into());
            }
            let facts = state
                .runtime
                .postmatch_data()?
                .ok_or("Prepared facts are missing")?;
            let map_sha = facts["map_sha256"]
                .as_str()
                .ok_or("Replay omitted primary map identity")?;
            if std::env::var_os("SC2_COMPOSE_SMOKE_MINIMAP").is_some() {
                let parser = state.resources.join("compose-runtime");
                let raw = ReplayRunner::new(parser.join("node.exe"), parser.join("worker.mjs"))
                    .request("mapImage", json!({"mapSha256":map_sha}))
                    .await
                    .map_err(|_| "Native minimap extraction failed")?;
                crate::map_background::minimap(state.store.root(), map_sha, &raw)?;
            }
            let facts = state
                .runtime
                .postmatch_data()?
                .ok_or("Prepared facts are missing")?;
            let background = facts["map_background"].clone();
            if background["status"] == "ready" {
                let image_sha = background["image_sha256"]
                    .as_str()
                    .ok_or("Missing map hash")?;
                // Validate the cached PNG directly. No server or browser URL is involved.
                crate::map_background::image(state.store.root(), image_sha)?;
            }
            Ok(background)
        }
        _ => {
            // Serialize every native mutation with snapshot read/compute/commit operations.
            let _gate = state.runtime.operation_gate.lock().await;
            if command == "saveSettings" {
                state.runtime.validate_review_settings(&payload)?;
            }
            // UI-only preferences must not restart SC2 monitoring or clear the live session.
            let ui_only = payload.as_object().is_some_and(|p| {
                p.keys().all(|key| {
                    matches!(
                        key.as_str(),
                        "autoSwitchToCurrentMatch" | "language" | "voice"
                    )
                })
            });
            let auto_only = payload
                .as_object()
                .is_some_and(|p| p.len() == 1 && p.contains_key("autoRefinePositions"));
            let update_tray = command == "saveSettings" && payload.get("language").is_some();
            let result = state.store.handle(&command, payload)?;
            if update_tray && let Some(items) = app.try_state::<TrayLabels>() {
                let (show, quit) = tray_text(&result["settings"]["language"]);
                let _ = items.show.set_text(show);
                let _ = items.quit.set_text(quit);
            }
            if command == "saveSettings" && !ui_only {
                // A background preference is independent of the current
                // match. Preserve the active link watcher and voice state.
                if auto_only {
                    #[cfg(windows)]
                    state.runtime.apply_auto_refine_setting()?;
                } else {
                    state.runtime.reload_settings()?;
                }
            }
            Ok(result)
        }
    }
}

// The native smoke modifies preferences, inserts test records and clears
// caches. An inherited report variable must never target a normal profile.
fn smoke_profile(explicit: Option<&std::ffi::OsStr>, report: &Path) -> Result<PathBuf, String> {
    let path = Path::new(explicit.ok_or("Missing smoke test profile")?);
    let fail = "Use an isolated smoke profile and its own report.json";
    if !path.is_absolute() || !report.is_absolute() {
        return Err(fail.into());
    }
    let root = path.canonicalize().map_err(|_| fail)?;
    let id = root
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix("smoke-"))
        .and_then(|s| uuid::Uuid::parse_str(s).ok());
    if id.is_none()
        || !root
            .parent()
            .is_some_and(|p| p.ends_with(".compose-test-data"))
        || !report.is_file()
        || report.canonicalize().map_err(|_| fail)? != root.join("report.json")
    {
        return Err(fail.into());
    }
    Ok(root)
}

fn visual_review_profile(explicit: Option<&std::ffi::OsStr>) -> Result<PathBuf, String> {
    use std::io::Read;
    let requested =
        PathBuf::from(explicit.ok_or("Visual review requires an explicit SC2_ASSISTANT_DATA_DIR")?);
    if !requested.is_absolute() {
        return Err("Visual review profile must be an absolute path".into());
    }
    let root = requested
        .canonicalize()
        .map_err(|_| "Visual review profile does not exist")?;
    let marker = root.join(".compose-visual-review.json");
    let resolved = marker
        .canonicalize()
        .map_err(|_| "Visual review profile marker is missing")?;
    if resolved.parent() != Some(root.as_path()) || !resolved.is_file() {
        return Err("Visual review marker escaped its profile".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&resolved)
        .map_err(|_| "Cannot read visual review marker")?
        .take(4097)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read visual review marker")?;
    if bytes.len() > 4096 {
        return Err("Visual review marker exceeds its limit".into());
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid visual review marker")?;
    let identity = value["profile"]
        .as_str()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .and_then(|p| p.canonicalize().ok());
    if value["schemaVersion"] != 1
        || value["kind"] != "sc2-compose-visual-review"
        || identity.as_ref() != Some(&root)
        || value["instanceId"]
            .as_str()
            .and_then(|s| uuid::Uuid::parse_str(s).ok())
            .is_none()
    {
        return Err("Visual review marker does not identify this profile".into());
    }
    Ok(root)
}

pub fn run() {
    let visual_review = std::env::var("SC2_COMPOSE_VISUAL_REVIEW").is_ok_and(|value| value == "1");
    // Validate before the single-instance plugin and Store::open: invalid review mode must never touch a real profile.
    let test_root = if visual_review {
        assert!(
            std::env::var_os("SC2_COMPOSE_SMOKE_REPORT").is_none(),
            "Visual review and automated smoke must use separate instances"
        );
        Some(
            visual_review_profile(std::env::var_os("SC2_ASSISTANT_DATA_DIR").as_deref())
                .expect("Refusing unmarked visual review profile"),
        )
    } else {
        std::env::var_os("SC2_COMPOSE_SMOKE_REPORT").map(|report| {
            smoke_profile(
                std::env::var_os("SC2_ASSISTANT_DATA_DIR").as_deref(),
                Path::new(&report),
            )
            .expect("Refusing non-isolated smoke profile")
        })
    };
    let builder = tauri::Builder::default().plugin(tauri_plugin_updater::Builder::new().build());
    // Isolated verification must not attach to or focus the user's running instance.
    let builder = if std::env::var_os("SC2_COMPOSE_SMOKE_REPORT").is_none() && !visual_review {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
    } else {
        builder
    };
    builder
        .register_uri_scheme_protocol("voice-model",|context,request|{
            let response=(||->Result<_,String>{
                let root=resource_root(context.app_handle())?;
                let path=local_resource(&root,request.uri().path())?;
                let data=std::fs::read(&path).map_err(err)?;
                let mime=if path.extension().is_some_and(|e|e=="mjs"){"text/javascript".to_string()}else{mime_guess::from_path(&path).first_or_octet_stream().to_string()};
                Ok(tauri::http::Response::builder().status(200).header("Content-Type",mime).header("Access-Control-Allow-Origin","*").body(data).unwrap())
            })();
            response.unwrap_or_else(|_|tauri::http::Response::builder().status(404).body(Vec::new()).unwrap())
        })
        .invoke_handler(tauri::generate_handler![dispatch,analysis_map,analysis_positions])
        .setup(move |app|{
            let root=if let Some(root)=test_root.clone(){root}else{profile_root(app.handle())?};
            let store=Arc::new(Store::open(root)?);
            let resources=resource_root(app.handle())?;
            let parser=resources.join("compose-runtime");
            let replay=ReplayRunner::new(parser.join("node.exe"),parser.join("worker.mjs"));
            let handle=app.handle().clone();
            let smoke_report=std::env::var_os("SC2_COMPOSE_SMOKE_REPORT").map(PathBuf::from);
            let runtime=Runtime::new(store.clone(),replay,Arc::new(move |event,value|{let _=handle.emit(event,value);}))?;
            let runtime=if visual_review{runtime.for_visual_review()?}else if smoke_report.is_some(){runtime.without_network()}else{runtime};
            if smoke_report.is_none(){
                // Interactive startup only, matching incumbent automatic SC2 detection.
                if !visual_review {tauri::async_runtime::block_on(async {runtime.start_autostart();});}
                setup_tray(app, &store.settings()?["language"])?;
            }
            app.manage(Desktop {
                store, runtime, resources,
                feedback_gate: tokio::sync::Mutex::new(()),
                feedback_replay: Arc::default(),
                update_gate: tokio::sync::Mutex::new(()),
                coach_gate: tokio::sync::Mutex::new(()),
                compact: Mutex::new(None),
                offline: visual_review || smoke_report.is_some(),
                smoke_report: smoke_report.clone(),
            });
            if let Some(window)=app.get_webview_window("main") {
                if smoke_report.is_some(){
                    let script=include_str!("smoke.js");
                    let w=window.clone();
                    tauri::async_runtime::spawn(async move{tokio::time::sleep(std::time::Duration::from_secs(2)).await;let _=w.eval(script);});
                } else {
                    if visual_review { window.set_title("SC2 Adjutant Compose — визуальная проверка (тестовый профиль)")?; }
                    window.show()?;
                    if app.state::<Desktop>().store.settings()?["overlayEnabled"]==true {show_overlay(app.handle(),&app.state::<Desktop>())?;}
                }
            }
            Ok(())
        })
        .on_window_event(|window,event|{
            if window.label()=="main"
                && let tauri::WindowEvent::CloseRequested{api,..}=event {api.prevent_close();let _=window.hide();}
            if window.label()=="overlay"
                && let tauri::WindowEvent::Moved(position)=event {
                    let state=window.state::<Desktop>();
                    if state.store.settings().is_ok_and(|s|s["overlayPlacementMode"]==true) {
                        let scale=window.scale_factor().unwrap_or(1.);
                        let _=state.store.save_settings(json!({"overlayCustomPosition":{"x":(position.x as f64/scale).round(),"y":(position.y as f64/scale).round()}}));
                    }
                }
        })
        .build(tauri::generate_context!()).expect("Unable to build SC2 Adjutant Compose")
        .run(|app,event|{if matches!(event,tauri::RunEvent::Exit){let state=app.state::<Desktop>();state.runtime.shutdown();}});
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_smoke_errors_preserve_cause_without_selected_or_resource_paths() {
        let replay = Path::new(r"C:\private\selected.SC2Replay");
        let resources = Path::new(r"D:\private\resources");
        let message=smoke_replay_error(
            "Cannot load C:/PRIVATE/selected.SC2Replay from D:\\private\\resources\\worker.mjs\nDecode error".into(),
            replay,resources);
        assert!(message.contains("Cannot load <local-path>"));
        assert!(message.contains("Decode error"));
        assert!(!message.contains("private"));
        assert!(!message.contains('\n'));
        #[cfg(windows)]
        {
            for (path, exposed) in [
                (
                    r"\\?\D:\private\resources",
                    r"D:\private\resources\worker.mjs",
                ),
                (
                    r"\\?\UNC\server\private\resources",
                    r"\\server\private\resources\worker.mjs",
                ),
            ] {
                let cleaned =
                    smoke_replay_error(format!("Cannot load {exposed}"), replay, Path::new(path));
                assert!(!cleaned.contains("private"));
                assert!(cleaned.contains("<local-path>"));
            }
        }
    }
    #[test]
    fn smoke_never_opens_the_default_or_an_unrelated_profile() {
        let temp = tempfile::tempdir().unwrap();
        let other = temp.path().join("report.json");
        let test = temp
            .path()
            .join(".compose-test-data")
            .join(format!("smoke-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&test).unwrap();
        let report = test.join("report.json");
        std::fs::write(&report, b"").unwrap();
        std::fs::write(&other, b"").unwrap();
        assert!(smoke_profile(None, &report).is_err());
        assert!(smoke_profile(Some(temp.path().as_os_str()), &other).is_err());
        assert!(smoke_profile(Some(test.as_os_str()), &other).is_err());
        assert_eq!(
            smoke_profile(Some(test.as_os_str()), &report).unwrap(),
            test.canonicalize().unwrap()
        );
    }

    #[test]
    fn visual_review_requires_an_explicit_absolute_profile_with_its_own_marker() {
        assert!(visual_review_profile(None).is_err());
        assert!(visual_review_profile(Some(std::ffi::OsStr::new("relative"))).is_err());
        let root = tempfile::tempdir().unwrap();
        assert!(visual_review_profile(Some(root.path().as_os_str())).is_err());
        let canonical = root.path().canonicalize().unwrap();
        let marker = canonical.join(".compose-visual-review.json");
        let mut value = json!({"schemaVersion":1,"kind":"sc2-compose-visual-review","instanceId":uuid::Uuid::new_v4().to_string(),"profile":canonical});
        std::fs::write(&marker, serde_json::to_vec(&value).unwrap()).unwrap();
        assert_eq!(
            visual_review_profile(Some(root.path().as_os_str())).unwrap(),
            canonical
        );
        let other = tempfile::tempdir().unwrap();
        value["profile"] = json!(other.path());
        std::fs::write(&marker, serde_json::to_vec(&value).unwrap()).unwrap();
        assert!(visual_review_profile(Some(root.path().as_os_str())).is_err());
    }
    #[test]
    fn resource_paths_are_contained() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("voice-models")).unwrap();
        std::fs::write(root.path().join("voice-models/voice.onnx"), b"fixture").unwrap();
        assert!(local_resource(root.path(), "/local/voice.onnx").is_ok());
        assert!(local_resource(root.path(), "/local/%2e%2e/Cargo.toml").is_err());
        assert!(local_resource(root.path(), "/secret/file").is_err());
    }
}
