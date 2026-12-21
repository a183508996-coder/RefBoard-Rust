#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;
mod native_drop;
mod project;
mod pur;
mod windows_media;

use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, webview::NewWindowResponse,
};

type Reply = Result<Value, String>;
type Position = PhysicalPosition<i32>;

struct Desktop {
    directory: PathBuf,
    prefs: Mutex<Value>,
    project: Mutex<Option<PathBuf>>,
    pending_open: Mutex<Option<PathBuf>>,
    renderer_ready: AtomicBool,
    drag_offset: Mutex<Option<Position>>,
    pur_job: Mutex<Option<Arc<AtomicBool>>>,
}

fn error(err: impl std::fmt::Display) -> String {
    err.to_string()
}

fn path_arg(args: &Value, key: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(args[key].as_str().ok_or("需要本地文件路径")?);
    if !path.is_absolute() {
        return Err("需要本地文件绝对路径".into());
    }
    Ok(path)
}

fn project_arg(args: impl IntoIterator<Item = String>) -> Option<PathBuf> {
    args.into_iter().map(PathBuf::from).find(|path| {
        path.is_absolute() && matches!(project::extension(path).as_str(), "refboard" | "pur")
    })
}

fn permit_media(app: &AppHandle, path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || !project::MEDIA_EXTENSIONS.contains(&project::extension(path).as_str())
    {
        return Err("需要本地图片或视频路径".into());
    }
    app.asset_protocol_scope().allow_file(path).map_err(error)
}

fn dialog(window: &WebviewWindow, title: &str) -> rfd::FileDialog {
    rfd::FileDialog::new().set_title(title).set_parent(window)
}

fn confirm(window: &WebviewWindow, close: bool) -> bool {
    let message = if close {
        "参考板还没有保存。要放弃更改并关闭吗？"
    } else {
        "打开其他工程前，要放弃当前更改吗？"
    };
    rfd::MessageDialog::new()
        .set_parent(window)
        .set_title("有尚未保存的更改")
        .set_description(message)
        .set_level(rfd::MessageLevel::Warning)
        .set_buttons(rfd::MessageButtons::YesNo)
        .show()
        == rfd::MessageDialogResult::Yes
}

fn prefs_patch(window: &WebviewWindow, state: &Desktop, patch: &Value) -> Reply {
    let mut old = state.prefs.lock().map_err(error)?;
    let mut updated = old.clone();
    if let Some(patch) = patch.as_object() {
        updated.as_object_mut().unwrap().extend(patch.clone());
    }
    let updated = project::prefs(&updated);
    project::save_atomic(&state.directory.join("refboard-prefs.json"), &updated)?;
    if updated["alwaysOnTop"] != old["alwaysOnTop"] {
        window
            .set_always_on_top(updated["alwaysOnTop"] == true)
            .map_err(error)?;
    }
    if updated["frameless"] != old["frameless"] {
        window
            .set_decorations(updated["frameless"] != true)
            .map_err(error)?;
    }
    *old = updated.clone();
    Ok(updated)
}

fn open_project(window: &WebviewWindow, state: &Desktop, args: &Value) -> Reply {
    let file = if args["file"].is_null() {
        dialog(window, "打开参考板")
            .add_filter("参考板工程", &["refboard", "pur"])
            .pick_file()
    } else {
        Some(path_arg(args, "file")?)
    };
    let Some(file) = file else {
        return Ok(Value::Null);
    };
    match project::extension(&file).as_str() {
        "pur" => return Ok(json!({ "purPath": file })),
        "refboard" => {}
        _ => return Err("请选择本地 .refboard 或 .pur 工程文件".into()),
    }
    let bytes = project::read_limited(&file, project::MEDIA_LIMIT).map_err(error)?;
    let data: Value = serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        .map_err(error)?;
    project::validate_board(&data)?;
    *state.project.lock().map_err(error)? = Some(file.clone());
    Ok(json!({ "path": file, "data": data }))
}

fn save_project(window: &WebviewWindow, state: &Desktop, args: &Value) -> Reply {
    let data = &args["data"];
    project::validate_board(data)?;
    let current = state.project.lock().map_err(error)?.clone();
    let mut target = if args["saveAs"] == true {
        None
    } else {
        args["file"]
            .as_str()
            .map(PathBuf::from)
            .or_else(|| current.clone())
    };
    if target.is_none() {
        let filename = current
            .as_deref()
            .and_then(Path::file_name)
            .and_then(|n| n.to_str())
            .unwrap_or("untitled.refboard");
        let mut picker = dialog(window, "保存参考板")
            .add_filter("RefBoard 工程", &["refboard"])
            .set_file_name(filename);
        if let Some(parent) = current.as_deref().and_then(Path::parent) {
            picker = picker.set_directory(parent);
        }
        target = picker.save_file();
    }
    let Some(mut target) = target else {
        return Ok(Value::Null);
    };
    if !target.is_absolute() || project::extension(&target) == "pur" {
        return Err("表示 PureRef 的 .pur 原文件不能被覆盖，请另存为 .refboard".into());
    }
    if target.extension().is_none() {
        target.set_extension("refboard");
    }
    if project::extension(&target) != "refboard" {
        return Err("请使用 .refboard 扩展名".into());
    }
    let mut current = state.project.lock().map_err(error)?;
    project::save_atomic(&target, data)?;
    *current = Some(target.clone());
    Ok(json!(target))
}

fn import_pur(window: &WebviewWindow, state: &Desktop, args: &Value) -> Reply {
    let file = if args["file"].is_null() {
        dialog(window, "导入 PureRef 场景")
            .add_filter("PureRef 场景", &["pur"])
            .pick_file()
    } else {
        Some(path_arg(args, "file")?)
    };
    let Some(file) = file else {
        return Ok(Value::Null);
    };
    if project::extension(&file) != "pur" {
        return Err("请选择本地 .pur 文件".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut job = state.pur_job.lock().map_err(error)?;
        if job.is_some() {
            return Err("已有 PureRef 文件正在导入".into());
        }
        *job = Some(cancel.clone());
    }
    let result = pur::import(
        &file,
        &state.directory.join("pur-imports"),
        &cancel,
        |progress| {
            let _ = window.emit("refboard:pur-progress", progress);
        },
    );
    *state.pur_job.lock().map_err(error)? = None;
    result.map(|mut result| {
        result["source"] = json!(file);
        result
    })
}

fn dispatch_sync(window: WebviewWindow, action: String, args: Value) -> Reply {
    let app = window.app_handle();
    let state = app.state::<Desktop>();
    let root = &state.directory;
    match action.as_str() {
        "getPrefs" => {
            let mut prefs = state.prefs.lock().map_err(error)?.clone();
            prefs["fullscreen"] = json!(window.is_fullscreen().map_err(error)?);
            prefs["projectPath"] = json!(*state.project.lock().map_err(error)?);
            Ok(prefs)
        }
        "ready" => {
            state.renderer_ready.store(true, Ordering::Release);
            Ok(json!(state.pending_open.lock().map_err(error)?.take()))
        }
        "setPrefs" => prefs_patch(&window, &state, &args["patch"]),
        "setFrameless" => prefs_patch(&window, &state, &json!({ "frameless": args["value"] })),
        "setFullscreen" => {
            let next = args["value"]
                .as_bool()
                .unwrap_or(!window.is_fullscreen().map_err(error)?);
            window.set_fullscreen(next).map_err(error)?;
            Ok(json!(next))
        }
        "minimize" => window.minimize().map(|_| Value::Null).map_err(error),
        "toggleMaximize" => {
            let maximize = !window.is_maximized().map_err(error)?;
            if maximize {
                window.maximize()
            } else {
                window.unmaximize()
            }
            .map_err(error)?;
            Ok(json!(maximize))
        }
        "close" => window.close().map(|_| Value::Null).map_err(error),
        "startTitleDrag" => window.start_dragging().map(|_| Value::Null).map_err(error),
        "finishClose" => {
            if args["dirty"] == false || confirm(&window, true) {
                window.destroy().map_err(error)?;
            }
            Ok(Value::Null)
        }
        "beginWindowDrag" => {
            if window.is_maximized().map_err(error)? || window.is_fullscreen().map_err(error)? {
                return Ok(Value::Null);
            }
            let pos = window.outer_position().map_err(error)?;
            let cursor = window.cursor_position().map_err(error)?;
            *state.drag_offset.lock().map_err(error)? = Some(Position::new(
                pos.x - cursor.x as i32,
                pos.y - cursor.y as i32,
            ));
            Ok(json!(pos))
        }
        "moveWindow" => {
            if let Some(offset) = *state.drag_offset.lock().map_err(error)? {
                let cursor = window.cursor_position().map_err(error)?;
                window
                    .set_position(Position::new(
                        cursor.x as i32 + offset.x,
                        cursor.y as i32 + offset.y,
                    ))
                    .map_err(error)?;
            }
            Ok(Value::Null)
        }
        "endWindowDrag" => {
            *state.drag_offset.lock().map_err(error)? = None;
            Ok(Value::Null)
        }
        "confirmDiscard" => Ok(json!(confirm(&window, false))),
        "openFiles" => {
            let paths = dialog(&window, "添加参考素材")
                .add_filter(
                    "图片与视频",
                    &[project::MEDIA_EXTENSIONS, &["refboard", "pur"]].concat(),
                )
                .add_filter("全部文件", &["*"])
                .pick_files()
                .unwrap_or_default();
            Ok(json!(paths))
        }
        "saveProject" => save_project(&window, &state, &args),
        "openProject" => open_project(&window, &state, &args),
        "newProject" => {
            *state.project.lock().map_err(error)? = None;
            Ok(json!(true))
        }
        "permitMedia" => {
            permit_media(app, &path_arg(&args, "file")?)?;
            Ok(json!(true))
        }
        "panoramaInfo" => Ok(media::panorama_metadata(&path_arg(&args, "file")?)),
        "panoramaSources" => {
            let paths = media::panorama_sources(&path_arg(&args, "file")?)?;
            for path in &paths {
                permit_media(app, path)?;
            }
            Ok(json!({ "paths": paths, "dual": paths.len() == 2 }))
        }
        "saveCapture" => Ok(json!(media::save_capture(
            root,
            args["dataUrl"].as_str().unwrap_or_default(),
            args["label"].as_str().unwrap_or("shot")
        )?)),
        "copyText" => {
            arboard::Clipboard::new()
                .and_then(|mut clipboard| {
                    clipboard.set_text(args["text"].as_str().unwrap_or_default())
                })
                .map_err(error)?;
            Ok(json!(true))
        }
        "pasteImage" => Ok(json!(media::paste_image(root)?)),
        "saveWebImage" => Ok(json!(media::save_web_image(root, &args["payload"])?)),
        "discardWebImage" => {
            media::discard_web_image(root, &path_arg(&args, "file")?)?;
            Ok(json!(true))
        }
        "importPur" => import_pur(&window, &state, &args),
        "cancelPur" => {
            if let Some(job) = &*state.pur_job.lock().map_err(error)? {
                job.store(true, Ordering::Release);
            }
            Ok(json!(true))
        }
        "ocr" => match media::png_data(args["dataUrl"].as_str().unwrap_or_default()) {
            Ok(data) => Ok(windows_media::recognize(data)
                .unwrap_or_else(|err| json!({ "ok": false, "error": err.to_string() }))),
            Err(err) => Ok(json!({ "ok": false, "error": err })),
        },
        "filesExist" => {
            let mut result = serde_json::Map::new();
            if let Some(paths) = args["paths"].as_array() {
                for path in paths.iter().filter_map(Value::as_str) {
                    result.insert(path.into(), json!(fs::File::open(path).is_ok()));
                }
            }
            Ok(Value::Object(result))
        }
        _ => Err("未知 RefBoard 操作".into()),
    }
}

#[tauri::command]
async fn desktop(window: WebviewWindow, action: String, args: Value) -> Reply {
    match action.as_str() {
        "captureColorFrame" => Ok(json!(windows_media::data_url(
            &windows_media::preview(&window).await?
        ))),
        "capture" => {
            let image = windows_media::preview(&window).await?;
            tauri::async_runtime::spawn_blocking(move || {
                let path = dialog(&window, "导出画布截图")
                    .add_filter("PNG 图片", &["png"])
                    .set_file_name("refboard.png")
                    .save_file();
                if let Some(path) = &path {
                    fs::write(path, image).map_err(error)?;
                }
                Ok(json!(path))
            })
            .await
            .map_err(error)?
        }
        _ => tauri::async_runtime::spawn_blocking(move || dispatch_sync(window, action, args))
            .await
            .map_err(error)?,
    }
}

#[tauri::command]
async fn decode_heic(window: WebviewWindow, file: PathBuf) -> Result<tauri::ipc::Response, String> {
    permit_media(window.app_handle(), &file)?;
    tauri::async_runtime::spawn_blocking(move || media::decode_heic(&file))
        .await
        .map_err(error)?
        .map(tauri::ipc::Response::new)
}

fn launch() -> tauri::Result<()> {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
                if let Some(path) = project_arg(args) {
                    let state = app.state::<Desktop>();
                    if state.renderer_ready.load(Ordering::Acquire) {
                        let _ = window.emit("refboard:open", path);
                    } else if let Ok(mut pending) = state.pending_open.lock() {
                        *pending = Some(path);
                    }
                }
            }
        }))
        .invoke_handler(tauri::generate_handler![desktop, decode_heic])
        .setup(|app| {
            let custom_profile = std::env::var_os("REFBOARD_PROFILE")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute());
            let directory = custom_profile.clone().unwrap_or(app.path().app_data_dir()?);
            fs::create_dir_all(&directory)?;
            let original_prefs = || {
                app.path()
                    .config_dir()
                    .ok()
                    .and_then(|d| fs::read(d.join("RefBoard").join("refboard-prefs.json")).ok())
            };
            let preferences = fs::read(directory.join("refboard-prefs.json"))
                .ok()
                .or_else(|| custom_profile.is_none().then(original_prefs).flatten());
            let prefs = project::prefs(
                &preferences
                    .and_then(|p| serde_json::from_slice(&p).ok())
                    .unwrap_or(Value::Null),
            );
            app.manage(Desktop {
                directory: directory.clone(),
                prefs: Mutex::new(prefs.clone()),
                project: Mutex::new(None),
                pending_open: Mutex::new(project_arg(std::env::args().skip(1))),
                renderer_ready: AtomicBool::new(false),
                drag_offset: Mutex::new(None),
                pur_job: Mutex::new(None),
            });
            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("RefBoard")
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(480.0, 320.0)
                    .decorations(prefs["frameless"] != true)
                    .always_on_top(prefs["alwaysOnTop"] == true)
                    .background_color(tauri::window::Color(22, 22, 23, 255))
                    .data_directory(directory.join("webview"))
                    .disable_drag_drop_handler()
                    .on_navigation(|url| {
                        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
                    })
                    .on_new_window(|_, _| NewWindowResponse::Deny);
            if custom_profile.is_some() && std::env::var_os("REFBOARD_PROFILE_HIDDEN").is_some() {
                builder = builder.visible(false);
            }
            let window = builder.build()?;
            native_drop::install(&window)?;
            let close_window = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = close_window.emit("refboard:close-request", ());
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
}

fn main() {
    if let Err(error) = launch() {
        rfd::MessageDialog::new()
            .set_title("RefBoard")
            .set_description(error.to_string())
            .set_level(rfd::MessageLevel::Error)
            .show();
    }
}
