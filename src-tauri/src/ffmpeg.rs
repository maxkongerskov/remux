use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

use crate::{Job, MappedStream};

const MEDIA_EXT: &[&str] = &[
    "mp4", "m4v", "m4a", "m4b", "mkv", "mka", "webm", "mov", "qt", "avi", "wmv", "asf", "flv",
    "f4v", "ts", "m2ts", "mts", "m2t", "mpg", "mpeg", "vob", "ogv", "ogg", "ogm", "oga", "3gp",
    "3g2", "mxf", "nut", "ivf", "rm", "rmvb", "divx", "mp3", "aac", "flac", "wav", "aiff", "aif",
    "wma", "opus", "caf", "ac3", "eac3", "dts", "dtshd", "amr", "wv", "ape", "tta", "tak", "alac",
    "mp2", "mpga",
];

fn which_bin(name: &str) -> PathBuf {
    if let Ok(custom) = std::env::var(name.to_uppercase()) {
        return PathBuf::from(custom);
    }
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/opt/local/bin"),
    ];
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(PathBuf::from(home).join(".local/bin"));
    }
    if let Ok(path) = std::env::var("PATH") {
        for part in path.split(':') {
            dirs.push(PathBuf::from(part));
        }
    }
    for dir in dirs {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    if let Ok(out) = Command::new("/bin/zsh")
        .args(["-lc", &format!("command -v {name}")])
        .output()
    {
        if out.status.success() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
    }
    PathBuf::from(name)
}

fn ffmpeg() -> PathBuf {
    which_bin("ffmpeg")
}

fn ffprobe() -> PathBuf {
    which_bin("ffprobe")
}

pub fn version() -> Result<String, String> {
    let out = Command::new(ffmpeg())
        .arg("-version")
        .output()
        .map_err(|e| {
            format!("FFmpeg not found. Install it with brew install ffmpeg ({e})")
        })?;
    if !out.status.success() {
        return Err("FFmpeg did not run. Install it with brew install ffmpeg.".into());
    }
    let line = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    let ver = line
        .strip_prefix("ffmpeg version ")
        .unwrap_or(&line)
        .split_whitespace()
        .next()
        .unwrap_or("unknown")
        .to_string();
    Ok(ver)
}

pub fn probe_file(path: &str) -> Result<Value, String> {
    let abs = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !abs.is_file() {
        return Err("Not a file".into());
    }
    let meta = std::fs::metadata(&abs).map_err(|e| e.to_string())?;
    let out = Command::new(ffprobe())
        .args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            "-show_chapters",
        ])
        .arg(&abs)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = err
            .trim()
            .lines()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" ");
        return Err(if msg.is_empty() {
            "ffprobe failed".into()
        } else {
            msg.chars().take(400).collect()
        });
    }
    let info: Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("ffprobe json: {e}"))?;
    let format = info.get("format").cloned().unwrap_or(json!({}));
    let streams = info
        .get("streams")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default();
    let normalized: Vec<Value> = streams
        .iter()
        .enumerate()
        .map(|(i, s)| normalize_stream(s, i))
        .collect();
    let duration = format
        .get("duration")
        .and_then(|d| d.as_str().and_then(|s| s.parse().ok()).or_else(|| d.as_f64()))
        .or_else(|| {
            normalized.iter().find_map(|s| s.get("duration").and_then(|d| d.as_f64()))
        })
        .unwrap_or(0.0);
    let chapters = info
        .get("chapters")
        .and_then(|c| c.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = abs
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_ascii_lowercase()))
        .unwrap_or_default();
    Ok(json!({
        "path": abs.to_string_lossy(),
        "name": name,
        "dir": abs.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        "ext": ext,
        "size": meta.len(),
        "duration": duration,
        "bitRate": format.get("bit_rate").and_then(|v| v.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| v.as_u64())).unwrap_or(0),
        "formatName": format.get("format_name").and_then(|v| v.as_str()).unwrap_or(""),
        "formatLongName": format.get("format_long_name").and_then(|v| v.as_str()).unwrap_or(""),
        "tags": format.get("tags").cloned().unwrap_or(json!({})),
        "chapters": chapters,
        "streams": normalized,
    }))
}

fn parse_fps(rate: &str) -> f64 {
    if rate.is_empty() || rate == "0/0" {
        return 0.0;
    }
    if let Some((a, b)) = rate.split_once('/') {
        let a: f64 = a.parse().unwrap_or(0.0);
        let b: f64 = b.parse().unwrap_or(0.0);
        if b != 0.0 {
            return a / b;
        }
    }
    rate.parse().unwrap_or(0.0)
}

fn canon_codec(name: &str) -> String {
    let raw: String = name
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    match raw.as_str() {
        "h264" | "avc" | "avc1" | "avc3" => "h264".into(),
        "hevc" | "h265" | "hvc1" | "hev1" => "hevc".into(),
        "mpeg4" | "mp4v" | "xvid" | "divx" => "mpeg4".into(),
        "aac" | "mp4a" => "aac".into(),
        "dca" => "dts".into(),
        "libopus" => "opus".into(),
        "wmav1" | "wmav2" | "wmapro" | "wma" => "wma".into(),
        "amr_nb" | "amr_wb" | "amrnb" | "amrwb" => "amr".into(),
        "subrip" => "srt".into(),
        "ssa" => "ass".into(),
        "hdmv_pgs_subtitle" | "pgssub" => "pgs".into(),
        "dvd_subtitle" => "dvdsub".into(),
        "dvb_subtitle" => "dvbsub".into(),
        other if other.starts_with("pcm") => "pcm".into(),
        other => other.into(),
    }
}

fn normalize_stream(s: &Value, fallback: usize) -> Value {
    let tags = s.get("tags").cloned().unwrap_or(json!({}));
    let disp = s.get("disposition").cloned().unwrap_or(json!({}));
    let fps = s
        .get("avg_frame_rate")
        .and_then(|v| v.as_str())
        .map(parse_fps)
        .filter(|v| *v > 0.0)
        .or_else(|| s.get("r_frame_rate").and_then(|v| v.as_str()).map(parse_fps))
        .unwrap_or(0.0);
    let codec_name = s.get("codec_name").and_then(|v| v.as_str()).unwrap_or("unknown");
    let num = |key: &str| {
        s.get(key)
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .unwrap_or(0)
    };
    json!({
        "index": s.get("index").and_then(|v| v.as_u64()).unwrap_or(fallback as u64),
        "codec_type": s.get("codec_type").and_then(|v| v.as_str()).unwrap_or(""),
        "codec_name": codec_name,
        "codec": canon_codec(codec_name),
        "codec_long_name": s.get("codec_long_name").and_then(|v| v.as_str()).unwrap_or(""),
        "profile": s.get("profile").and_then(|v| v.as_str()).unwrap_or(""),
        "width": num("width"),
        "height": num("height"),
        "pix_fmt": s.get("pix_fmt").and_then(|v| v.as_str()).unwrap_or(""),
        "fps": fps,
        "sample_rate": s.get("sample_rate").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0),
        "channels": num("channels"),
        "channel_layout": s.get("channel_layout").and_then(|v| v.as_str()).unwrap_or(""),
        "bit_rate": s.get("bit_rate").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0),
        "duration": s.get("duration").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0.0),
        "language": tags.get("language").or_else(|| tags.get("LANGUAGE")).and_then(|v| v.as_str()).unwrap_or(""),
        "title": tags.get("title").and_then(|v| v.as_str()).unwrap_or(""),
        "disposition": {
            "default": disp.get("default").and_then(|v| v.as_u64()).unwrap_or(0) == 1,
            "forced": disp.get("forced").and_then(|v| v.as_u64()).unwrap_or(0) == 1,
            "attached_pic": disp.get("attached_pic").and_then(|v| v.as_u64()).unwrap_or(0) == 1,
        }
    })
}

pub fn expand_media_paths(paths: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for p in paths {
        let path = Path::new(p);
        if path.is_dir() {
            if let Ok(rd) = std::fs::read_dir(path) {
                let mut kids: Vec<_> = rd.filter_map(|e| e.ok()).collect();
                kids.sort_by_key(|e| e.path());
                for e in kids {
                    let child = e.path();
                    if child.is_file() && is_media(&child) {
                        out.push(child.to_string_lossy().into_owned());
                    }
                }
            }
        } else if path.is_file() {
            out.push(path.to_string_lossy().into_owned());
        }
    }
    out
}

fn is_media(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| MEDIA_EXT.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn build_args(job: &Job) -> Result<Vec<String>, String> {
    if job.mapped.is_empty() {
        return Err("No streams to copy".into());
    }
    let mut args = vec![
        "-hide_banner".into(),
        "-nostdin".into(),
        "-y".into(),
        "-progress".into(),
        "pipe:1".into(),
        "-nostats".into(),
        "-i".into(),
        job.source.clone(),
    ];
    for m in &job.mapped {
        args.push("-map".into());
        args.push(format!("0:{}", m.index));
    }
    let adapt: Vec<&MappedStream> = job.mapped.iter().filter(|m| m.action == "adapt-sub").collect();
    if !adapt.is_empty() {
        args.extend(["-c:v".into(), "copy".into(), "-c:a".into(), "copy".into()]);
        let subs: Vec<&MappedStream> = job.mapped.iter().filter(|m| m.kind == "subtitle").collect();
        for m in adapt {
            if let Some(order) = subs.iter().position(|s| s.index == m.index) {
                args.push(format!("-c:s:{order}"));
                args.push(m.codec.clone());
            } else {
                args.extend(["-c:s".into(), m.codec.clone()]);
            }
        }
    } else {
        args.extend(["-c".into(), "copy".into()]);
    }
    args.extend(["-map_metadata".into(), "0".into(), "-map_chapters".into(), "0".into()]);
    args.extend(job.extra_args.clone());
    args.extend(["-f".into(), job.muxer.clone(), job.output.clone()]);
    Ok(args)
}

pub fn run_job(
    job: &Job,
    mut on_progress: impl FnMut(Option<f64>, Option<String>),
    on_pid: impl FnOnce(u32),
) -> Result<(), String> {
    if let Some(parent) = Path::new(&job.output).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let args = build_args(job)?;
    let mut child = Command::new(ffmpeg())
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not start FFmpeg: {e}"))?;
    on_pid(child.id());
    let stdout = child.stdout.take();
    if let Some(out) = stdout {
        let reader = BufReader::new(out);
        for line in reader.lines().map_while(Result::ok) {
            let Some((k, v)) = line.split_once('=') else { continue };
            let key = k.trim();
            let val = v.trim();
            if key == "out_time_ms" || key == "out_time_us" || key == "progress" || key == "speed" {
                let out_us: f64 = if key == "out_time_ms" || key == "out_time_us" {
                    val.parse().unwrap_or(0.0)
                } else {
                    0.0
                };
                let percent = if job.duration > 0.0 && out_us > 0.0 {
                    Some(((out_us / 1_000_000.0) / job.duration * 100.0).clamp(0.0, 99.0))
                } else {
                    None
                };
                let speed = if key == "speed" {
                    Some(val.to_string())
                } else {
                    None
                };
                if percent.is_some() || speed.is_some() {
                    on_progress(percent, speed);
                }
            }
        }
    }
    let result = child.wait_with_output().map_err(|e| e.to_string())?;
    if result.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&result.stderr);
    let tail = err
        .trim()
        .lines()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    Err(if tail.is_empty() {
        format!("ffmpeg exited {}", result.status)
    } else {
        tail
    })
}

pub fn kill_pid(pid: u32) {
    let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
}

pub fn reveal(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", path])
            .status()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        let parent = Path::new(path).parent().unwrap_or(Path::new(path));
        Command::new("xdg-open")
            .arg(parent)
            .status()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .args(["/select,", path])
            .status()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
}

pub fn open_path(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(path).status().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open").arg(path).status().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/c", "start", "", path])
            .status()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
}
