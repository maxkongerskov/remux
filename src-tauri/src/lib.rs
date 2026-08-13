mod ffmpeg;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

pub struct RemuxState {
    cancelled: AtomicBool,
    current_pid: Mutex<Option<u32>>,
}

impl Default for RemuxState {
    fn default() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            current_pid: Mutex::new(None),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    ready: bool,
    version: Option<String>,
    error: Option<String>,
    desktop: bool,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MappedStream {
    pub index: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub action: String,
    #[serde(default)]
    pub codec: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub source: String,
    pub output: String,
    pub muxer: String,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub mapped: Vec<MappedStream>,
    #[serde(default)]
    pub extra_args: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RemuxEvent {
    kind: String,
    index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    job: Option<Job>,
    #[serde(skip_serializing_if = "Option::is_none")]
    percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
}

#[tauri::command]
fn status() -> Status {
    match ffmpeg::version() {
        Ok(version) => Status {
            ready: true,
            version: Some(version),
            error: None,
            desktop: true,
        },
        Err(err) => Status {
            ready: false,
            version: None,
            error: Some(err),
            desktop: true,
        },
    }
}

#[tauri::command]
fn pick_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Choose video or audio to remux")
        .add_filter(
            "Media",
            &[
                "mp4", "m4v", "m4a", "m4b", "mkv", "mka", "webm", "mov", "qt", "avi", "wmv",
                "asf", "flv", "f4v", "ts", "m2ts", "mts", "mpg", "mpeg", "vob", "ogv", "ogg",
                "oga", "3gp", "3g2", "mxf", "mp3", "aac", "flac", "wav", "aiff", "aif", "wma",
                "opus", "caf", "ac3", "eac3", "dts", "amr", "wv",
            ],
        )
        .add_filter("All files", &["*"])
        .blocking_pick_files();

    Ok(match picked {
        Some(files) => files
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        None => vec![],
    })
}

#[tauri::command]
fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Choose output folder")
        .blocking_pick_folder();
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
fn expand_paths(paths: Vec<String>) -> Result<Vec<String>, String> {
    Ok(ffmpeg::expand_media_paths(&paths))
}

#[tauri::command]
fn probe(paths: Vec<String>) -> Result<serde_json::Value, String> {
    let results: Vec<serde_json::Value> = paths
        .into_iter()
        .take(200)
        .map(|p| match ffmpeg::probe_file(&p) {
            Ok(media) => serde_json::json!({ "ok": true, "media": media }),
            Err(error) => {
                let name = std::path::Path::new(&p)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| p.clone());
                serde_json::json!({ "ok": false, "path": p, "name": name, "error": error })
            }
        })
        .collect();
    Ok(serde_json::json!({ "results": results }))
}

#[tauri::command]
fn paths_exist(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|p| std::path::Path::new(p).exists())
        .collect()
}

#[tauri::command]
fn reveal(path: String) -> Result<(), String> {
    ffmpeg::reveal(&path)
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    ffmpeg::open_path(&path)
}

#[tauri::command]
fn cancel_remux(state: State<RemuxState>) {
    state.cancelled.store(true, Ordering::SeqCst);
    if let Ok(guard) = state.current_pid.lock() {
        if let Some(pid) = *guard {
            ffmpeg::kill_pid(pid);
        }
    }
}

#[tauri::command]
async fn remux(app: tauri::AppHandle, state: State<'_, RemuxState>, jobs: Vec<Job>) -> Result<(), String> {
    if jobs.is_empty() {
        return Err("Nothing to remux".into());
    }
    state.cancelled.store(false, Ordering::SeqCst);
    for (index, job) in jobs.iter().enumerate() {
        if state.cancelled.load(Ordering::SeqCst) {
            let _ = app.emit(
                "remux",
                RemuxEvent {
                    kind: "job-error".into(),
                    index,
                    job: Some(job.clone()),
                    percent: None,
                    speed: None,
                    error: Some("Cancelled".into()),
                    status: Some("cancelled".into()),
                },
            );
            continue;
        }

        let _ = app.emit(
            "remux",
            RemuxEvent {
                kind: "job-start".into(),
                index,
                job: Some(job.clone()),
                percent: None,
                speed: None,
                error: None,
                status: None,
            },
        );

        let app_progress = app.clone();
        let job_clone = job.clone();
        let result = ffmpeg::run_job(job, |percent, speed| {
            let _ = app_progress.emit(
                "remux",
                RemuxEvent {
                    kind: "progress".into(),
                    index,
                    job: Some(job_clone.clone()),
                    percent,
                    speed,
                    error: None,
                    status: None,
                },
            );
        }, |pid| {
            if let Ok(mut guard) = state.current_pid.lock() {
                *guard = Some(pid);
            }
        });

        if let Ok(mut guard) = state.current_pid.lock() {
            *guard = None;
        }

        match result {
            Ok(()) => {
                let _ = app.emit(
                    "remux",
                    RemuxEvent {
                        kind: "job-done".into(),
                        index,
                        job: Some(job.clone()),
                        percent: Some(100.0),
                        speed: None,
                        error: None,
                        status: Some("done".into()),
                    },
                );
            }
            Err(error) => {
                let cancelled = state.cancelled.load(Ordering::SeqCst);
                let _ = app.emit(
                    "remux",
                    RemuxEvent {
                        kind: "job-error".into(),
                        index,
                        job: Some(job.clone()),
                        percent: None,
                        speed: None,
                        error: Some(error),
                        status: Some(if cancelled { "cancelled" } else { "error" }.into()),
                    },
                );
            }
        }
    }

    let _ = app.emit(
        "remux",
        RemuxEvent {
            kind: "complete".into(),
            index: 0,
            job: None,
            percent: None,
            speed: None,
            error: None,
            status: None,
        },
    );
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(RemuxState::default())
        .invoke_handler(tauri::generate_handler![
            status,
            pick_files,
            pick_folder,
            expand_paths,
            probe,
            paths_exist,
            reveal,
            open_path,
            remux,
            cancel_remux
        ])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("Remux");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Remux");
}
