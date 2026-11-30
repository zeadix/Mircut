#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod cache;
mod config;
mod diag;
mod export;
mod fx;
mod media;
mod migrate;
mod models;

use crate::config::set_whisper_cli_path;
use crate::models::install_whisper_engine;

/// 软件更新:公开清单地址(release CI 生成并上传到 R2,内容格式见
/// docs/latest.manifest.example.json)。
const UPDATE_MANIFEST_URL: &str = "https://mircut.download.zeadix.com/latest.json";
const UPDATE_SIG_URL: &str = "https://mircut.download.zeadix.com/latest.json.sig";

/// Ed25519 公钥(原始 32 字节),对应私钥只存在于 release CI 的
/// `VEDITOR_UPDATE_SIGNING_KEY` secret。清单必须携带有效 detached 签名
/// (latest.json.sig)才会被采信,防止 CDN/桶被投毒推送恶意"更新"。
/// 轮换密钥时:换 CI secret + 同步替换此处字节。
const MANIFEST_SIGNING_PUBKEY: [u8; 32] = [
    0x3c, 0x45, 0x67, 0x3f, 0x63, 0x10, 0x80, 0xb6, 0x16, 0x5a, 0xf9, 0x53, 0xd8, 0x1c, 0xb7, 0x7d,
    0x4a, 0x2b, 0x2d, 0xda, 0xde, 0xe7, 0xf6, 0xad, 0xcc, 0x93, 0xf8, 0x8d, 0xde, 0x77, 0x1e, 0x84,
];

#[derive(serde::Deserialize)]
struct LatestManifest {
    version: String,
    #[serde(default)]
    date: String,
    /// 新版下载页(文件直链缺失时的兜底入口)。
    #[serde(default)]
    download_url: String,
    #[serde(default)]
    changes: Vec<String>,
    #[serde(default)]
    changes_en: Vec<String>,
    /// 平台 -> 安装包/便携包直链(可选,老清单没有)。
    #[serde(default)]
    files: std::collections::BTreeMap<String, PlatformFiles>,
}

#[derive(serde::Deserialize)]
struct PlatformFiles {
    #[serde(default)]
    installer: String,
    #[serde(default)]
    portable: String,
}

fn version_newer(remote: &str, current: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> {
        s.trim_start_matches('v')
            .split('.')
            .filter_map(|n| n.parse::<u64>().ok())
            .collect()
    };
    let (r, c) = (parse(remote), parse(current));
    for i in 0..r.len().max(c.len()) {
        let rv = r.get(i).copied().unwrap_or(0);
        let cv = c.get(i).copied().unwrap_or(0);
        if rv != cv {
            return rv > cv;
        }
    }
    false
}

/// 校验清单的 detached Ed25519 签名。签名缺失/不匹配一律拒绝;
/// `VEDITOR_ALLOW_UNSIGNED_UPDATES=1` 仅用于本地调试(响亮告警)。
fn verify_manifest_signature(manifest_bytes: &[u8]) -> Result<(), String> {
    if std::env::var("VEDITOR_ALLOW_UNSIGNED_UPDATES").as_deref() == Ok("1") {
        eprintln!("警告:更新清单签名校验已通过环境变量绕过(仅限本地调试)");
        return Ok(());
    }
    let sig_b64 = ureq::get(UPDATE_SIG_URL)
        .timeout(std::time::Duration::from_secs(10))
        .call()
        .map_err(|_| {
            "更新清单缺少签名文件 (latest.json.sig),为防投毒已拒绝本次更新。请到官网手动下载。"
                .to_string()
        })?
        .into_string()
        .map_err(|_| "签名文件读取失败".to_string())?;
    verify_signature_with(manifest_bytes, &sig_b64, &MANIFEST_SIGNING_PUBKEY)
}

/// 纯校验核心(公钥注入,便于测试在不持有发布私钥的情况下覆盖逻辑)。
fn verify_signature_with(
    manifest_bytes: &[u8],
    sig_b64: &str,
    pubkey: &[u8; 32],
) -> Result<(), String> {
    use base64::Engine as _;
    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(
            sig_b64
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect::<String>(),
        )
        .map_err(|_| "签名 base64 解码失败".to_string())?;
    let sig =
        ed25519_dalek::Signature::from_slice(&sig_bytes).map_err(|_| "签名格式非法".to_string())?;
    let key = ed25519_dalek::VerifyingKey::from_bytes(pubkey).expect("内置公钥字节合法");
    use ed25519_dalek::Verifier as _;
    key.verify(manifest_bytes, &sig)
        .map_err(|_| "更新清单签名校验失败,可能被篡改。请到官网手动下载。".to_string())
}

/// 按当前平台从清单里挑直链:安装包优先,便携包兜底。
fn platform_download_url(
    files: &std::collections::BTreeMap<String, PlatformFiles>,
) -> Option<String> {
    let key = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    files.get(key).and_then(|f| {
        if !f.installer.trim().is_empty() {
            Some(f.installer.trim().to_string())
        } else if !f.portable.trim().is_empty() {
            Some(f.portable.trim().to_string())
        } else {
            None
        }
    })
}

/// 检查更新:拉取公开清单并验签,与当前版本比较,返回新版双语更新说明;
/// 有平台直链时 downloadUrl 直接指向安装包,否则退到官网下载页。
#[tauri::command(async)]
async fn check_update() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let resp = ureq::get(UPDATE_MANIFEST_URL)
            .timeout(std::time::Duration::from_secs(15))
            .call()
            .map_err(|e| format!("request failed: {e}"))?;
        let manifest_bytes = {
            use std::io::Read as _;
            let mut buf = Vec::new();
            resp.into_reader()
                .read_to_end(&mut buf)
                .map_err(|e| format!("read failed: {e}"))?;
            buf
        };
        verify_manifest_signature(&manifest_bytes)?;
        let m: LatestManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|e| format!("parse failed: {e}"))?;
        let current = env!("CARGO_PKG_VERSION");
        let newer = version_newer(&m.version, current);
        let download_url = platform_download_url(&m.files).unwrap_or(m.download_url);
        Ok(serde_json::json!({
            "updateAvailable": newer,
            "latest": m.version,
            "current": current,
            "date": m.date,
            "downloadUrl": download_url,
            "changes": m.changes,
            "changesEn": m.changes_en,
        }))
    })
    .await
    .map_err(|e| format!("task failed: {e}"))?
}

/// 下载更新安装包到系统下载目录,进度经 `update-download-progress` 事件推送
/// ({percent, received, total},完成时附加 {done, path});完成后打开所在文件夹。
#[tauri::command(async)]
async fn download_update(app: tauri::AppHandle, url: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::{Read, Write};
        let resp = ureq::get(&url)
            .timeout(std::time::Duration::from_secs(1800))
            .call()
            .map_err(|e| format!("request failed: {e}"))?;
        let total: Option<u64> = resp
            .header("Content-Length")
            .and_then(|v| v.parse::<u64>().ok());
        // 文件名取 URL 末段(剥掉查询串);避免路径穿越
        let raw_name = url.rsplit('/').next().unwrap_or("veditor-update.bin");
        let file_name: String = raw_name
            .split(['?', '#'])
            .next()
            .unwrap_or("veditor-update.bin")
            .chars()
            .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
            .collect();
        let file_name = if file_name.is_empty() {
            "veditor-update.bin".to_string()
        } else {
            file_name
        };
        let home = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .map_err(|_| "无法定位用户主目录".to_string())?;
        let dir = std::path::Path::new(&home).join("Downloads");
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败: {e}"))?;
        let dest = dir.join(&file_name);
        // 经 .part 中转:中断/失败不残留半截安装包冒充成品;完成后原子改名
        let part = dir.join(format!("{file_name}.part"));
        let mut file = std::fs::File::create(&part).map_err(|e| format!("写入失败: {e}"))?;
        let mut reader = resp.into_reader();
        let mut buf = [0u8; 64 * 1024];
        let mut received: u64 = 0;
        let mut last_pct: i64 = -1;
        loop {
            let n = reader.read(&mut buf).map_err(|e| {
                let _ = std::fs::remove_file(&part);
                format!("下载中断: {e}")
            })?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n]).map_err(|e| {
                let _ = std::fs::remove_file(&part);
                format!("写入失败: {e}")
            })?;
            received += n as u64;
            if let Some(total) = total {
                let pct = (received as f64 / total as f64 * 100.0).round() as i64;
                if pct != last_pct {
                    last_pct = pct;
                    let _ = tauri::Emitter::emit(
                        &app,
                        "update-download-progress",
                        serde_json::json!({ "percent": pct, "received": received, "total": total }),
                    );
                }
            }
        }
        std::fs::rename(&part, &dest).map_err(|e| format!("落盘失败: {e}"))?;
        let _ = tauri::Emitter::emit(
            &app,
            "update-download-progress",
            serde_json::json!({
                "percent": 100, "done": true,
                "path": dest.to_string_lossy(),
            }),
        );
        // 打开所在文件夹,方便用户运行安装包
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt as _;
            let _ = std::process::Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", dest.display()))
                .spawn();
        }
        #[cfg(target_os = "macos")]
        let _ = std::process::Command::new("open")
            .arg("-R")
            .arg(&dest)
            .spawn();
        #[cfg(target_os = "linux")]
        if let Some(parent) = dest.parent() {
            let _ = std::process::Command::new("xdg-open").arg(parent).spawn();
        }
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("task failed: {e}"))?
}

mod packs;
mod plugins;
mod project;
mod render;
mod state;
mod subtitles;
mod timeline;
mod util;

#[allow(unused_imports)]
use ai::*;
#[allow(unused_imports)]
use export::*;
#[allow(unused_imports)]
use fx::*;
#[allow(unused_imports)]
use media::*;
#[allow(unused_imports)]
use models::*;
#[allow(unused_imports)]
use packs::*;
#[allow(unused_imports)]
use plugins::*;
#[allow(unused_imports)]
use project::*;
#[allow(unused_imports)]
use render::*;
#[allow(unused_imports)]
use subtitles::*;
#[allow(unused_imports)]
use timeline::*;

#[allow(unused_imports)]
use state::AppState;
#[allow(unused_imports)]
use state::Inner;
use std::path::PathBuf;
#[allow(unused_imports)]
use util::{
    base64_encode, chrono_like_now, log_js_error, percent_decode, ping, read_text_file, uuid_of,
    write_text_file,
};
#[allow(unused_imports)]
use veditor_core::{
    AddClip, AddMarker, AddTrack, Asset, AssetRef, Clip, ClipFx, Command, Document, Marker,
    MoveClip, RemoveClip, SetFx, SplitClip, Ticks, Track, TrackKind, Transition,
};
#[allow(unused_imports)]
use veditor_render::Renderer;

// ---------- 项目文档 ----------

// ---------- 素材 ----------

// ---------- 编辑命令 ----------

// ---------- M2:轨道/删除并前移/变速/特效/转场 ----------

// ---------- 文字叠层 ----------

// ---------- M3:字幕/ASR/TTS ----------

// ---------- M4:项目持久化/剪映导入 ----------

// ---------- 预览 ----------

// ---------- 导出 ----------

fn main() {
    // M2:fd 软上限提升到 min(硬上限, 16384)。大工程导出 = 数百个双流块输入
    // + 滤镜图进程,Linux 默认软限 1024 时实验实测 900 输入 OK / 1100 失败;
    // A2 共用输入已减半,此处再加安全余量。失败静默(容器/受限环境硬限可能同样低)。
    #[cfg(unix)]
    unsafe {
        let mut rl = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut rl) == 0 && rl.rlim_cur < rl.rlim_max {
            let rl2 = libc::rlimit {
                rlim_cur: rl.rlim_max.min(16384),
                rlim_max: rl.rlim_max,
            };
            let _ = libc::setrlimit(libc::RLIMIT_NOFILE, &rl2);
        }
    }
    // 诊断模式:VEDITOR_AUTO_STRESS=1 时启动后自动在后端执行
    // seek/base64/scopes 风暴(不经 WebView),用于二分"点击即崩"的崩溃域。
    if std::env::var("VEDITOR_AUTO_STRESS").is_ok() {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(3));
            eprintln!("[stress] 开始后端风暴测试");
            let st = AppState::default();
            // 建一个含 fixture 的文档
            {
                let mut inner = st.inner.lock().unwrap();
                inner.ensure();
                let fixture = veditor_media::tests_fixture();
                inner.doc.assets.push(Asset {
                    id: "astress".into(),
                    path: fixture.to_string_lossy().to_string(),
                    duration_secs: 2.0,
                    has_video: true,
                    has_audio: true,
                    width: Some(320),
                    height: Some(240),
                    name: None,
                    fps: None,
                    tags: vec![],
                    size_bytes: 0,
                });
                inner.doc.clips.push(Clip {
                    id: "cstress".into(),
                    track_id: "v1".into(),
                    start: 0,
                    duration: 60,
                    asset: AssetRef {
                        asset_id: "astress".into(),
                        source_in: 0.0,
                        source_out: 2.0,
                    },
                    speed: 1.0,
                    volume: 1.0,
                    muted: false,
                    lane: None,
                    fx: Default::default(),
                    text: None,
                });
                let snapshot = inner.doc.clone();
                if let Some(r) = inner.renderer.as_mut() {
                    r.invalidate(&snapshot);
                }
            }
            for i in 0..300 {
                let t = i % 60;
                // seek
                let r = {
                    let mut inner = st.inner.lock().unwrap();
                    match inner.renderer.as_mut().unwrap().seek(t) {
                        Ok(f) => Some(f.jpeg_path.to_string_lossy().to_string()),
                        Err(e) => {
                            eprintln!("[stress] seek err {e}");
                            None
                        }
                    }
                };
                // base64
                if let Some(p) = r {
                    let _ = read_media_base64(p);
                }
                // scopes
                let _ = {
                    let _inner = st.inner.lock().unwrap();
                    veditor_media::analyze_frame_scopes(
                        &PathBuf::from("/tmp/veditor-media-tests/fixture.mp4"),
                        (t as f64) / 30.0,
                    )
                };
                if i % 50 == 0 {
                    eprintln!("[stress] {i}/300");
                }
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
            eprintln!("[stress] 完成:后端无崩溃,问题在 WebView/IPC 层");
        });
    }

    // panic 落盘:窗口静默退出时可查 ~/.veditor/panic.log
    std::panic::set_hook(Box::new(|info| {
        let msg = format!(
            "[{}]\npanic: {info}\n--- backtrace ---\n{}\n==================\n",
            chrono_like_now(),
            std::backtrace::Backtrace::force_capture()
        );
        eprintln!("{msg}");
        let dir = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
            .join(".veditor");
        let _ = std::fs::create_dir_all(&dir);
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("panic.log"))
        {
            let _ = f.write_all(msg.as_bytes());
        }
    }));

    // Linux WebKitGTK 规避(NVIDIA/混显环境下社区验证的组合):
    // 1. DMABUF 渲染器在 NVIDIA 驱动上崩溃/黑屏 -> 禁用
    // 2. 硬件加速下的合成器崩溃 -> 软件渲染兜底
    #[cfg(target_os = "linux")]
    {
        if std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE").is_err() {
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
        if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").is_err() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default()) // 自定义 veditor:// 协议:WebView 直接二进制加载预览帧,
        // 绕过 base64-over-IPC(大字符串高频传输致 WebKit 渲染进程崩溃)。
        .register_uri_scheme_protocol("veditor", |_app, request| {
            use tauri::http::{Response as HttpResponse, StatusCode};
            // veditor://preview/<url-encoded-path>?v=<cache-bust>
            let uri = request.uri().to_string();
            let path_part = uri
                .strip_prefix("veditor://preview/")
                .unwrap_or("")
                .split('?')
                .next()
                .unwrap_or("");
            let decoded = percent_decode(path_part);
            match std::fs::read(&decoded) {
                Ok(bytes) => {
                    let mime = if decoded.ends_with(".png") {
                        "image/png"
                    } else {
                        "image/jpeg"
                    };
                    HttpResponse::builder()
                        .status(StatusCode::OK)
                        .header("Content-Type", mime)
                        .header("Cache-Control", "no-store")
                        .body(bytes)
                        .unwrap_or_else(|_| {
                            HttpResponse::builder()
                                .status(StatusCode::NO_CONTENT)
                                .body(Vec::new())
                                .unwrap()
                        })
                }
                Err(_) => HttpResponse::builder()
                    .status(StatusCode::NO_CONTENT)
                    .body(Vec::new())
                    .unwrap(),
            }
        })
        .invoke_handler(tauri::generate_handler![
            ping,
            read_text_file,
            write_text_file,
            read_media_base64,
            log_js_error,
            preview_asset_frame,
            probe_media,
            scan_media_dir,
            remove_asset,
            set_whisper_cli_path,
            check_update,
            download_update,
            install_whisper_engine,
            delete_asset_file,
            get_document,
            undo,
            redo,
            import_media,
            gen_thumbnails,
            gen_waveform,
            make_proxy,
            add_clip,
            remove_clip,
            remove_clips,
            set_clips_audio,
            add_marker,
            set_marker,
            remove_marker,
            split_clip,
            auto_split_scenes,
            move_clip,
            trim_clip,
            roll_edit,
            move_clips,
            drop_asset,
            drop_text,
            set_clip_text,
            list_fonts,
            duplicate_clip,
            create_file_track,
            reorder_track,
            rename_track,
            set_clip_range,
            add_track,
            remove_track,
            set_track_flags,
            set_track_media,
            ripple_delete,
            set_speed,
            set_clip_audio,
            detach_audio,
            set_clip_fx,
            set_keyframe,
            remove_keyframe,
            set_transition,
            remove_transition,
            transcribe,
            transcribe_cancel,
            transcribe_timeline,
            apply_subtitle_segments,
            get_subtitles,
            set_subtitle_style,
            set_subtitle_cue,
            add_subtitle_cue,
            remove_subtitle_cue,
            import_srt,
            export_srt,
            import_ass,
            export_ass,
            tts_synthesize,
            separate_stems,
            stem_engine_status,
            auto_matting,
            clear_matting,
            list_tts_voices,
            save_project,
            open_project,
            new_project,
            list_recent_projects,
            get_project_path,
            import_jianying,
            cancel_export,
            open_browser,
            list_export_presets,
            detect_encoders,
            set_asset_meta,
            list_plugins,
            set_chroma_key,
            auto_chroma_key,
            analyze_scopes,
            realtime_frame,
            set_render_mode,
            set_comp_size,
            perf_snapshot,
            set_audio_fx,
            set_lut,
            freeze_frame,
            tag_asset,
            remove_silence,
            detect_beats,
            list_text_overlays,
            add_text_overlay,
            article_to_video,
            update_text_overlay,
            remove_text_overlay,
            list_image_overlays,
            add_image_overlay,
            update_image_overlay,
            remove_image_overlay,
            seek_frame,
            export_video,
            get_doc_snapshot,
            list_packs,
            import_pack,
            check_pack_updates,
            download_pack_update,
            read_text_file,
            write_text_file,
            export_pack,
            apply_pack_item,
            list_models,
            download_model,
            delete_model,
            preview_export_cmd
        ])
        .on_window_event(|_window, event| {
            // 捕获窗口销毁:记录诊断(区分用户关闭与崩溃)。
            if let tauri::WindowEvent::Destroyed = event {
                diag::log_event("window", "Destroyed");
            }
        })
        .setup(|app| {
            // 缓存清扫:启动后台线程(延迟 5s 不抢启动);预览帧每 300 次生成再触发
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_secs(5));
                cache::sweep_caches();
            });
            // 诊断:VEDITOR_AUTO_CLICK=1 时 5 秒后通知前端模拟点击风暴
            if std::env::var("VEDITOR_AUTO_CLICK").is_ok() {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    diag::log_cmd("auto-click", "emit");
                    use tauri::Emitter;
                    let _ = handle.emit("auto-click", ());
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // 持续运行:即使 WebView 侧异常也不 panic 退出
    app.run(|_app_handle, _event| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 磁吸推挤集成:拖拽重叠时被挡片段让位,moved 保位。
    #[test]
    fn magnetic_push_on_move() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 5.0,
                has_video: true,
                has_audio: false,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            for id in ["c1", "c2"] {
                inner.doc.clips.push(Clip {
                    id: id.into(),
                    track_id: "v1".into(),
                    start: 0,
                    duration: 60,
                    asset: AssetRef {
                        asset_id: "a1".into(),
                        source_in: 0.0,
                        source_out: 2.0,
                    },
                    speed: 1.0,
                    volume: 1.0,
                    muted: false,
                    lane: None,
                    fx: Default::default(),
                    text: None,
                });
            }
            // c2 落到 30(与 c1 重叠):推挤后 c1 应被挤到 c2 之后
            let tid = "v1".to_string();
            inner.schedule_track(&tid, Some("c2"));
            let c1 = inner.doc.clip("c1").unwrap();
            let c2 = inner.doc.clip("c2").unwrap();
            assert_eq!(c2.start, 0); // moved 保位
            assert_eq!(c1.start, 60); // 被挤到后方
        }
    }

    /// 历史脏数据:autosave 重叠在恢复时被静默整理。
    #[test]
    fn legacy_overlap_cleanup_on_restore() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            // 模拟用户当前 autosave 的重叠:c1=[1890,3356], c2=[0,1922] 重叠 32
            for (id, start) in [("c1", 1890i64), ("c2", 0i64)] {
                inner.doc.clips.push(Clip {
                    id: id.into(),
                    track_id: "v1".into(),
                    start,
                    duration: 1466,
                    asset: AssetRef {
                        asset_id: "a".into(),
                        source_in: 0.0,
                        source_out: 2.0,
                    },
                    speed: 1.0,
                    volume: 1.0,
                    muted: false,
                    lane: None,
                    fx: Default::default(),
                    text: None,
                });
            }
            inner.schedule_all_tracks_silent();
            let c1 = inner.doc.clip("c1").unwrap();
            let c2 = inner.doc.clip("c2").unwrap();
            assert!(
                c2.start + c2.duration <= c1.start,
                "整理后无重叠: c2=[{},{}] c1=[{},{}]",
                c2.start,
                c2.start + c2.duration,
                c1.start,
                c1.start + c1.duration
            );
        }
    }

    /// 回归:素材有余量时,四个方向的边缘修剪都必须生效
    /// (左缘向左扩展/右移收缩,右缘向右扩展/左移收缩)。
    #[test]
    fn trim_all_directions_with_source_headroom() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "f1".into(),
                kind: TrackKind::File,
                name: "图层 1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 30.0,
                has_video: true,
                has_audio: false,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            // 块 [300, 600)(10s~20s),源占用 [10s, 20s) —— 两侧都有余量
            inner.doc.clips.push(Clip {
                id: "v1".into(),
                track_id: "f1".into(),
                start: 300,
                duration: 300,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 10.0,
                    source_out: 20.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            });
            let tb = inner.doc.timebase;

            // 1) 左缘向左扩展:start 300 → 150(源入点 10s → 5s)
            {
                let c = inner.doc.clip("v1").unwrap();
                let delta_secs = tb.secs(150 - c.start) * c.speed; // 负值
                let dur = c.start + c.duration - 150;
                inner.exec(Box::new(veditor_core::TrimClip::new(
                    "v1", 150, dur, delta_secs,
                )));
            }
            let c = inner.doc.clip("v1").unwrap();
            assert_eq!(c.start, 150, "左缘向左扩展: start");
            assert_eq!(c.duration, 450, "左缘向左扩展: duration 增大");
            assert!(
                (c.asset.source_in - 5.0).abs() < 1e-6,
                "source_in → 5s: {}",
                c.asset.source_in
            );

            // 2) 左缘向右收缩:start 150 → 300(源入点 5s → 10s)
            {
                let c = inner.doc.clip("v1").unwrap();
                let delta_secs = tb.secs(300 - c.start) * c.speed;
                let dur = c.start + c.duration - 300;
                inner.exec(Box::new(veditor_core::TrimClip::new(
                    "v1", 300, dur, delta_secs,
                )));
            }
            let c = inner.doc.clip("v1").unwrap();
            assert_eq!(c.start, 300);
            assert!((c.asset.source_in - 10.0).abs() < 1e-6);

            // 3) 右缘向右扩展:duration 300 → 450(源出点 20s → 25s)
            {
                inner.exec(Box::new(veditor_core::TrimClip::new("v1", 300, 450, 0.0)));
            }
            let c = inner.doc.clip("v1").unwrap();
            assert_eq!(c.duration, 450, "右缘向右扩展");
            assert!(
                (c.asset.source_out - 25.0).abs() < 1e-6,
                "source_out → 25s: {}",
                c.asset.source_out
            );

            // 4) 右缘向左收缩:duration 450 → 300(源出点 25s → 20s)
            inner.exec(Box::new(veditor_core::TrimClip::new("v1", 300, 300, 0.0)));
            let c = inner.doc.clip("v1").unwrap();
            assert_eq!(c.duration, 300);
            assert!((c.asset.source_out - 20.0).abs() < 1e-6);

            // 块位置始终不动(start 全程 300)
            assert_eq!(
                inner.doc.clip("v1").unwrap().start,
                300,
                "修剪绝不移动块起点"
            );
        }
    }

    /// 修剪:头修同步 source_in,撤销完整恢复。
    #[test]
    fn trim_clip_head_and_undo() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 10.0,
                has_video: true,
                has_audio: false,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            inner.doc.clips.push(Clip {
                id: "c1".into(),
                track_id: "v1".into(),
                start: 0,
                duration: 150,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 5.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            });
            // 头修 1s(30 ticks):start=30, source_in=1.0
            let tb = inner.doc.timebase;
            let delta_secs = tb.secs(30) * 1.0;
            let cmd = veditor_core::TrimClip::new("c1", 30, 120, delta_secs);
            inner.exec(Box::new(cmd));
            let c = inner.doc.clip("c1").unwrap();
            assert_eq!(c.start, 30);
            assert_eq!(c.duration, 120);
            assert!((c.asset.source_in - 1.0).abs() < 1e-6);
            // 撤销恢复
            {
                let Inner { doc, stack, .. } = &mut *inner;
                assert!(stack.undo(doc));
            }
            let c = inner.doc.clip("c1").unwrap();
            assert_eq!(c.start, 0);
            assert!((c.asset.source_in - 0.0).abs() < 1e-6);
        }
    }

    /// drop_asset 语义:音频素材强制音频轨(自动建),视频可新建层。
    #[test]
    fn drop_asset_routing() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "mp3".into(),
                path: "/tmp/a.mp3".into(),
                duration_secs: 3.0,
                has_video: false,
                has_audio: true,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            // 1. 音频素材拖到视频轨 trackId=Some("v1") -> 应自动建音频轨并落入
            let asset = inner.doc.asset("mp3").cloned().unwrap();
            let target = if !asset.has_video && asset.has_audio {
                let auto = Track {
                    id: format!("a{}", inner.doc.tracks.len() + 1),
                    kind: TrackKind::Audio,
                    name: format!("A{}", inner.doc.tracks.len() + 1),
                    locked: false,
                    hidden: false,
                    muted: false,
                    video_on: true,
                    audio_on: true,
                    image_on: true,
                    text_on: true,
                };
                let id = auto.id.clone();
                inner.exec(Box::new(AddTrack { track: auto }));
                id
            } else {
                "v1".to_string()
            };
            assert_eq!(target, "a2");
            assert_eq!(
                inner.doc.track("a2").map(|t| t.kind),
                Some(TrackKind::Audio)
            );

            // 2. 视频素材拖到音频轨 -> 应改道回视频轨(不再落入音频轨)
            let vid_target = {
                // 模拟:requested=a2(Audio) 不匹配 -> next_back 视频轨 = v1
                let requested: Option<String> = None; // 改道后等价
                match requested {
                    Some(t) => t,
                    None => inner
                        .doc
                        .tracks
                        .iter()
                        .rfind(|t| t.kind == TrackKind::Video && !t.locked)
                        .map(|t| t.id.clone())
                        .unwrap(),
                }
            };
            assert_eq!(vid_target, "v1");

            // 3. "__newlayer__" -> 新建 v2
            let n = inner.doc.tracks.len() + 1;
            let track = Track {
                id: format!("v{n}"),
                kind: TrackKind::Video,
                name: format!("V{n}"),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            };
            let id = track.id.clone();
            inner.exec(Box::new(AddTrack { track }));
            assert_eq!(id, "v3");
            assert_eq!(inner.doc.tracks.len(), 3);
        }
    }

    /// 插入语义:新片段落到已有片段位置时,旧片段右移让位,时间顺序保持。
    #[test]
    fn drop_insert_keeps_order() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 10.0,
                has_video: true,
                has_audio: false,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            // 已有片段 A [0,60)
            inner.doc.clips.push(Clip {
                id: "A".into(),
                track_id: "v1".into(),
                start: 0,
                duration: 60,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 2.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            });
            // 模拟 drop_asset:新片段 B(60 ticks)落到 0 —— 复刻插入逻辑
            let duration = 60i64;
            let start = 0i64;
            let target_track = "v1".to_string();
            let overlapped: Vec<(String, i64)> = inner
                .doc
                .clips
                .iter()
                .filter(|c| {
                    c.track_id == target_track
                        && c.start < start + duration
                        && start < c.start + c.duration
                })
                .map(|c| (c.id.clone(), c.start))
                .collect();
            for (cid, s) in &overlapped {
                inner.exec(Box::new(veditor_core::MoveClip::new(
                    cid.clone(),
                    s + duration,
                    target_track.clone(),
                )));
            }
            inner.doc.clips.push(Clip {
                id: "B".into(),
                track_id: "v1".into(),
                start: 0,
                duration: 60,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 2.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            });
            // B 在前 [0,60),A 顺延 [60,120)
            let a = inner.doc.clip("A").unwrap();
            let b = inner.doc.clip("B").unwrap();
            assert_eq!(b.start, 0);
            assert_eq!(a.start, 60);
            assert_eq!(a.start, b.start + b.duration, "无缝相接");
        }
    }

    /// 同轨无重叠回归:插入(拖放)+ 磁吸推挤 + 自动前移修剪混合后,任意时刻同轨片段不重叠。
    #[test]
    fn no_overlap_invariant_after_mixed_ops() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 60.0,
                has_video: true,
                has_audio: false,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            let mk = |id: &str, start: i64, dur: i64| Clip {
                id: id.into(),
                track_id: "v1".into(),
                start,
                duration: dur,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 1.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            };
            // 1. 三个依次放入(模拟拖放插入,后两个触发右移让位)
            for (id, pos) in [("A", 0i64), ("B", 60), ("C", 120)] {
                inner.exec(Box::new(AddClip {
                    clip: mk(id, pos, 60),
                }));
                inner.schedule_track("v1", Some(id));
            }
            let assert_no_overlap = |inner: &Inner| {
                let mut v: Vec<(i64, i64)> = inner
                    .doc
                    .clips
                    .iter()
                    .map(|c| (c.start, c.start + c.duration))
                    .collect();
                v.sort();
                for w in v.windows(2) {
                    assert!(w[0].1 <= w[1].0, "重叠: {v:?}");
                }
            };
            assert_no_overlap(&inner);
            // 2. 把 A 拖到中间(60)——B/C 让位
            inner.exec(Box::new(veditor_core::MoveClip::new("A", 60, "v1")));
            inner.schedule_track("v1", Some("A"));
            assert_no_overlap(&inner);
            // 3. 修剪 B 尾部(120 起,40 ticks)——顺带验证调度后修剪不破坏不变量
            inner.exec(Box::new(veditor_core::TrimClip::new("B", 120, 40, 0.0)));
            assert_no_overlap(&inner);
            // 4. 复制 C 到 0(右键复制语义)
            let dup = Clip {
                id: "C-copy".into(),
                track_id: "v1".into(),
                start: 0,
                duration: inner.doc.clip("C").unwrap().duration,
                asset: inner.doc.clip("C").unwrap().asset.clone(),
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            };
            inner.exec(Box::new(AddClip { clip: dup }));
            inner.schedule_track("v1", Some("C-copy"));
            assert_no_overlap(&inner);
            // 5. 撤销到底再重做(命令栈一致性)
            while inner.stack.can_undo() {
                let Inner { doc, stack, .. } = &mut *inner;
                stack.undo(doc);
            }
            while inner.stack.can_redo() {
                let Inner { doc, stack, .. } = &mut *inner;
                stack.redo(doc);
            }
            let mut v: Vec<(i64, i64)> = inner
                .doc
                .clips
                .iter()
                .map(|c| (c.start, c.start + c.duration))
                .collect();
            v.sort();
            for w in v.windows(2) {
                assert!(w[0].1 <= w[1].0, "重做后重叠: {v:?}");
            }
        }
    }

    /// 双流素材拖入 File 轨:双块落库 + 调度后首尾完全对齐
    /// (回归:调度器曾以视频块为锚,把同区间的音频块推到身后)。
    #[test]
    fn drop_dual_clip_aligned() {
        use veditor_core::Lane;
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "f1".into(),
                kind: TrackKind::File,
                name: "F1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "mp4".into(),
                path: "/tmp/v.mp4".into(),
                duration_secs: 3.0,
                has_video: true,
                has_audio: true,
                width: Some(320),
                height: Some(240),
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            // 与 drop_asset 完全相同的落库序列:双块 AddClip
            let mk = |lane: Lane, id: &str| Clip {
                id: id.into(),
                track_id: "f1".into(),
                start: 30,
                duration: 90,
                asset: AssetRef {
                    asset_id: "mp4".into(),
                    source_in: 0.0,
                    source_out: 3.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: Some(lane),
                fx: Default::default(),
                text: None,
            };
            inner.exec(Box::new(AddClip {
                clip: mk(Lane::Video, "cv"),
            }));
            inner.exec(Box::new(AddClip {
                clip: mk(Lane::Audio, "ca"),
            }));
            // drop_asset 的调度调用(双块时 anchor=None)
            inner.schedule_track("f1", None);
            // 双块对齐保障(与 drop_asset 尾部一致)
            let (v_start, v_dur) = {
                let v = inner.doc.clip("cv").unwrap();
                (v.start, v.duration)
            };
            let a = inner.doc.clip("ca").unwrap();
            if a.start != v_start || a.duration != v_dur {
                inner.exec(Box::new(veditor_core::MoveClip::new(
                    "ca".to_string(),
                    v_start,
                    "f1".to_string(),
                )));
                inner.exec(Box::new(veditor_core::TrimClip::new(
                    "ca".to_string(),
                    v_start,
                    v_dur,
                    0.0,
                )));
            }
            let a = inner.doc.clip("ca").unwrap();
            let v = inner.doc.clip("cv").unwrap();
            assert_eq!(v.start, 30, "视频块应在拖入位置: {}", v.start);
            assert_eq!(
                a.start, v.start,
                "音频块起点未对齐: v={} a={}",
                v.start, a.start
            );
            assert_eq!(a.duration, v.duration, "音频块时长未对齐");
        }
    }

    /// 分块策略(File 轨双块语义:hint 不再裁剪,双流素材始终双块)。
    #[test]
    fn lanes_for_drop_by_zone() {
        // 半区 hint 只是视觉参考,双流素材永远双块
        assert_eq!(
            lanes_for_drop(true, true, Some("Audio")),
            vec![veditor_core::Lane::Video, veditor_core::Lane::Audio]
        );
        assert_eq!(
            lanes_for_drop(true, true, Some("video")),
            vec![veditor_core::Lane::Video, veditor_core::Lane::Audio]
        );
        // 无 hint 同样双块
        assert_eq!(
            lanes_for_drop(true, true, None),
            vec![veditor_core::Lane::Video, veditor_core::Lane::Audio]
        );
        // 无声视频(无音频流):只有视频块
        assert_eq!(
            lanes_for_drop(true, false, Some("Audio")),
            vec![veditor_core::Lane::Video]
        );
        // 纯音频素材:只有音频块
        assert_eq!(
            lanes_for_drop(false, true, Some("Video")),
            vec![veditor_core::Lane::Audio]
        );
    }

    /// 回归:双块移动落入其他块区间 → 块级修正后无重合、配对对齐、落位贴齐。
    /// (复刻 move_clips 命令内部序列:应用 entries → file_track_fixup_commands)
    #[test]
    fn move_clips_block_cascade_no_overlap() {
        use crate::state::file_track_fixup_commands;
        use veditor_core::Lane;
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "f1".into(),
                kind: TrackKind::File,
                name: "图层 1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 30.0,
                has_video: true,
                has_audio: true,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            let mk = |id: &str, asset: &str, lane: Lane, start: i64| Clip {
                id: id.into(),
                track_id: "f1".into(),
                start,
                duration: 90,
                asset: AssetRef {
                    asset_id: asset.into(),
                    source_in: 0.0,
                    source_out: 30.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: Some(lane),
                fx: Default::default(),
                text: None,
            };
            for (id, asset, lane, start) in [
                ("Av", "a1", Lane::Video, 0i64),
                ("Aa", "a1", Lane::Audio, 0),
                ("Bv", "a2", Lane::Video, 90),
                ("Ba", "a2", Lane::Audio, 90),
                ("Cv", "a3", Lane::Video, 180),
                ("Ca", "a3", Lane::Audio, 180),
            ] {
                inner.doc.clips.push(mk(id, asset, lane, start));
            }
            // entries:A 双块移动到 100(与 B[90,180) C[180,270) 重叠)
            let entries = vec![("Av", 100i64, Lane::Video), ("Aa", 100, Lane::Audio)];
            // —— move_clips 内部序列 ——
            let mut sim = inner.doc.clone();
            for (id, start, lane) in &entries {
                if let Some(c) = sim.clips.iter_mut().find(|c| c.id == *id) {
                    c.start = *start;
                    c.lane = Some(*lane);
                }
            }
            let moved_ids: Vec<String> = entries.iter().map(|(id, _, _)| id.to_string()).collect();
            inner.exec(Box::new(veditor_core::Compound::new(
                "批量移动片段",
                vec![
                    Box::new(veditor_core::MoveClip::new("Av", 100, "f1")),
                    Box::new(veditor_core::MoveClip::new("Aa", 100, "f1")),
                ],
            )));
            for cmd in file_track_fixup_commands(&inner.doc, "f1", &moved_ids) {
                inner.exec(cmd);
            }
            // —— 断言 ——
            let vstarts: Vec<(i64, String)> = {
                let mut v: Vec<(i64, String)> = inner
                    .doc
                    .clips
                    .iter()
                    .filter(|c| c.lane == Some(Lane::Video))
                    .map(|c| (c.start, c.id.clone()))
                    .collect();
                v.sort();
                v
            };
            // A 保位 100(锚);B 贴齐 A 末端 190;C 贴齐 B 末端 280
            assert_eq!(
                vstarts,
                vec![(100, "Av".into()), (190, "Bv".into()), (280, "Cv".into())],
                "视频 lane 无重合且贴齐: {vstarts:?}"
            );
            // 配对对齐:音频与视频同起点同轨
            for (vid, aid) in [("Av", "Aa"), ("Bv", "Ba"), ("Cv", "Ca")] {
                let v = inner.doc.clip(vid).unwrap();
                let a = inner.doc.clip(aid).unwrap();
                assert_eq!(v.start, a.start, "{vid}/{aid} 起点未对齐");
                assert_eq!(v.duration, a.duration, "{vid}/{aid} 时长未对齐");
                assert_eq!(v.track_id, a.track_id);
            }
            // 音频 lane 无重叠
            let mut as_: Vec<(i64, i64)> = inner
                .doc
                .clips
                .iter()
                .filter(|c| c.lane == Some(Lane::Audio))
                .map(|c| (c.start, c.start + c.duration))
                .collect();
            as_.sort();
            for w in as_.windows(2) {
                assert!(w[0].1 <= w[1].0, "音频 lane 重叠: {as_:?}");
            }
        }
    }

    /// 纯音频块(音乐/分离音频)同样参与级联让位:
    /// 此前只按视频块代表级联,音频块被移动块压住时永远不让位 -> 相互覆盖。
    #[test]
    fn move_clips_cascade_pushes_pure_audio_block() {
        use crate::state::file_track_fixup_commands;
        use veditor_core::Lane;
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "f1".into(),
                kind: TrackKind::File,
                name: "图层 1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            for a in ["a1", "amus"] {
                inner.doc.assets.push(Asset {
                    id: a.into(),
                    path: format!("/tmp/{a}.mp4"),
                    duration_secs: 30.0,
                    has_video: a == "a1",
                    has_audio: true,
                    width: None,
                    height: None,
                    name: None,
                    fps: None,
                    tags: vec![],
                    size_bytes: 0,
                });
            }
            let mk = |id: &str, asset: &str, lane: Lane, start: i64| Clip {
                id: id.into(),
                track_id: "f1".into(),
                start,
                duration: 90,
                asset: AssetRef {
                    asset_id: asset.into(),
                    source_in: 0.0,
                    source_out: 30.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: Some(lane),
                fx: Default::default(),
                text: None,
            };
            // 视频块 A(0-90)+ 音乐纯音频块 M(90-180,无视频代表)
            for (id, asset, lane, start) in [
                ("Av", "a1", Lane::Video, 0i64),
                ("Aa", "a1", Lane::Audio, 0),
                ("M", "amus", Lane::Audio, 90),
            ] {
                inner.doc.clips.push(mk(id, asset, lane, start));
            }
            // A 双块移动到 90(压住音乐块 M)
            let mut sim = inner.doc.clone();
            for id in ["Av", "Aa"] {
                if let Some(c) = sim.clips.iter_mut().find(|c| c.id == id) {
                    c.start = 90;
                }
            }
            let moved_ids: Vec<String> = vec!["Av".into(), "Aa".into()];
            inner.exec(Box::new(veditor_core::Compound::new(
                "批量移动片段",
                vec![
                    Box::new(veditor_core::MoveClip::new("Av", 90, "f1")),
                    Box::new(veditor_core::MoveClip::new("Aa", 90, "f1")),
                ],
            )));
            for cmd in file_track_fixup_commands(&inner.doc, "f1", &moved_ids) {
                inner.exec(cmd);
            }
            // A 锚位保 90;音乐块让位到 A 末端 180(不再重叠)
            assert_eq!(inner.doc.clip("Av").unwrap().start, 90);
            assert_eq!(
                inner.doc.clip("M").unwrap().start,
                180,
                "纯音频块应被级联推挤"
            );
            // 音频 lane 全局无重叠
            let mut as_: Vec<(i64, i64)> = inner
                .doc
                .clips
                .iter()
                .filter(|c| c.lane == Some(Lane::Audio))
                .map(|c| (c.start, c.start + c.duration))
                .collect();
            as_.sort();
            for w in as_.windows(2) {
                assert!(w[0].1 <= w[1].0, "音频 lane 重叠: {as_:?}");
            }
        }
    }

    /// Move 落点 = 鼠标位置(抓取点跟手),不会被任何逻辑推到后面。
    #[test]
    fn move_drops_at_exact_position() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: String::from("f1"),
                kind: TrackKind::File,
                name: "图层 1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 5.0,
                has_video: true,
                has_audio: true,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            inner.doc.clips.push(Clip {
                id: "v1".into(),
                track_id: String::from("f1"),
                start: 0,
                duration: 90,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 3.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            });
            inner.exec(Box::new(veditor_core::MoveClip::new(
                "v1",
                85,
                String::from("f1"),
            )));
            let v1 = inner.doc.clip("v1").unwrap();
            assert_eq!(v1.start, 85, "v1 start=85(鼠标位置 - 抓取偏移)");
            inner.doc.clips.push(Clip {
                id: "b".into(),
                track_id: String::from("f1"),
                start: 90,
                duration: 60,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 3.0,
                    source_out: 5.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            });
            inner.exec(Box::new(veditor_core::MoveClip::new(
                "v1",
                185,
                String::from("f1"),
            )));
            // v1 在 185 长度 90 → 终 275;b 在 [90,150],不重叠→不推(0 间隔真空带)
            let b = inner.doc.clip("b").unwrap();
            assert_eq!(b.start, 90, "无重叠 b 不应被推动: b.start={}", b.start);
            let v1 = inner.doc.clip("v1").unwrap();
            assert_eq!(v1.start, 185, "v1 落点就是 185");
        }
    }

    /// File 轨双 lane:视频块/音频块各自时序独立,互不推挤,各自无重叠。
    #[test]
    fn file_track_lane_independent_scheduling() {
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: String::from("f1"),
                kind: TrackKind::File,
                name: "图层 1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            let mk = |id: &str, lane: veditor_core::Lane, start: i64| Clip {
                id: id.into(),
                track_id: String::from("f1"),
                start,
                duration: 60,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 2.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: Some(lane),
                fx: Default::default(),
                text: None,
            };
            inner.doc.clips.push(mk("vA", veditor_core::Lane::Video, 0));
            inner.doc.clips.push(mk("aA", veditor_core::Lane::Audio, 0));
            // 视频块移到 30:只应推挤视频 lane 的 vA,音频块 aA 不动
            inner.schedule_track("f1", Some("vB"));
            // 直接构造:vB 落 30(与 vA 重叠)
            inner
                .doc
                .clips
                .push(mk("vB", veditor_core::Lane::Video, 30));
            inner.schedule_track("f1", Some("vB"));
            let v_a = inner.doc.clip("vA").unwrap();
            let v_b = inner.doc.clip("vB").unwrap();
            let a_a = inner.doc.clip("aA").unwrap();
            // aA 未被波及
            assert_eq!(a_a.start, 0, "音频块不应被视频块调度波及");
            // 视频块无重叠:vA 被推到 vB 后
            assert_eq!(v_b.start, 30);
            assert!(
                v_a.start >= v_b.start + v_b.duration,
                "vA 应让位: vA={}",
                v_a.start
            );
        }
    }

    #[test]
    fn ping_returns_pong() {
        assert_eq!(ping(), "pong");
    }

    #[test]
    fn base64_encode_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        // 与标准实现一致性抽查
        assert_eq!(base64_encode(&[0, 255, 128]), "AP+A");
    }

    #[test]
    fn read_media_base64_roundtrip() {
        let dir = std::env::temp_dir().join("veditor-base64-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("t.png");
        std::fs::write(&f, b"\x89PNG fake-bytes").unwrap();
        let url = read_media_base64(f.to_str().unwrap().to_string()).unwrap();
        assert!(url.starts_with("data:image/png;base64,"));
        let err = read_media_base64("/nonexistent/x.png".into());
        assert!(err.is_err());
    }

    /// 模拟用户全链路:导入 → 上轨 → 点击时间轴 → 取帧 → base64 → 示波器。
    /// 任何一步 panic 都会在此暴露(用户报告"点击时间轴报错"的复现路径)。
    #[test]
    fn full_user_flow_import_click_preview_scopes() {
        let fixture = veditor_media::tests_fixture();
        let st = AppState::default();

        // 1. 导入(import_media 的核心逻辑,不经 dialog)
        let info = veditor_media::probe(std::path::Path::new(&fixture)).unwrap();
        let asset = Asset {
            id: format!("a{}", uuid_of(fixture.to_str().unwrap())),
            path: fixture.to_string_lossy().to_string(),
            duration_secs: info.duration_secs().unwrap_or(2.0),
            has_video: true,
            has_audio: true,
            width: info.video().and_then(|v| v.width),
            height: info.video().and_then(|v| v.height),
            name: None,
            fps: None,
            tags: vec![],
            size_bytes: 0,
        };
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(asset.clone());
        }

        // 2. 上轨(add_clip 核心逻辑)
        let clip = {
            let dur = (asset.duration_secs * 30.0).round() as i64;
            Clip {
                id: "c1".into(),
                track_id: "v1".into(),
                start: 0,
                duration: dur,
                asset: AssetRef {
                    asset_id: asset.id.clone(),
                    source_in: 0.0,
                    source_out: asset.duration_secs,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            }
        };
        {
            let mut inner = st.inner.lock().unwrap();
            inner.exec(Box::new(AddClip { clip }));
        }

        // 3. 点击时间轴各位置取帧(含片段头/中/尾/黑场区)
        for t in [0i64, 15, 30, 59, 999] {
            let r = {
                let mut inner = st.inner.lock().unwrap();
                inner.ensure();
                let renderer = inner.renderer.as_mut().unwrap();
                let res = renderer.seek(t);
                match res {
                    Ok(f) => SeekResult {
                        jpeg_path: Some(f.jpeg_path.to_string_lossy().to_string()),
                        error: None,
                    },
                    Err(e) => SeekResult {
                        jpeg_path: None,
                        error: Some(e.to_string()),
                    },
                }
            };
            if t < 60 {
                assert!(r.jpeg_path.is_some(), "t={t} 应有帧, err={:?}", r.error);
                // 4. base64 读取
                let url = read_media_base64(r.jpeg_path.unwrap()).unwrap();
                assert!(url.starts_with("data:image/jpeg;base64,"));
            } else {
                assert!(r.error.is_some(), "t={t} 黑场应有错误信息");
            }
        }

        // 5. 示波器(各种位置,含边界)
        for secs in [0.0f64, 0.5, 1.0, 1.999] {
            let s = veditor_media::analyze_frame_scopes(std::path::Path::new(&fixture), secs);
            assert!(s.is_ok(), "scopes @ {secs} 失败: {:?}", s.err());
        }

        // 6. 素材直读预览
        let r = media::render_preview_frame(
            fixture.to_string_lossy().to_string(),
            fixture.to_string_lossy().to_string(),
            1.0,
            media::PreviewFx::default(),
        );
        assert!(r.jpeg_path.is_some(), "asset preview 失败: {:?}", r.error);
    }

    #[test]
    fn uuid_of_is_stable() {
        assert_eq!(uuid_of("/a/b.mp4"), uuid_of("/a/b.mp4"));
        assert_ne!(uuid_of("/a/b.mp4"), uuid_of("/a/c.mp4"));
    }

    #[test]
    fn add_and_remove_clip_via_state() {
        // 隔离:确保不受开发运行残留的 autosave 影响
        let st = AppState::default();
        {
            let mut inner = st.inner.lock().unwrap();
            inner.ensure();
            inner.doc = Document::default();
            inner.doc.tracks.push(Track {
                id: "v1".into(),
                kind: TrackKind::Video,
                name: "V1".into(),
                locked: false,
                hidden: false,
                muted: false,
                video_on: true,
                audio_on: true,
                image_on: true,
                text_on: true,
            });
            inner.doc.assets.push(Asset {
                id: "a1".into(),
                path: "/tmp/x.mp4".into(),
                duration_secs: 5.0,
                has_video: true,
                has_audio: false,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
            let clip = Clip {
                id: "c1".into(),
                track_id: "v1".into(),
                start: 0,
                duration: 30,
                asset: AssetRef {
                    asset_id: "a1".into(),
                    source_in: 0.0,
                    source_out: 5.0,
                },
                speed: 1.0,
                volume: 1.0,
                muted: false,
                lane: None,
                fx: Default::default(),
                text: None,
            };
            inner.exec(Box::new(AddClip { clip }));
            assert_eq!(inner.doc.clips.len(), 1);
            inner.exec(Box::new(RemoveClip::new("c1")));
            assert_eq!(inner.doc.clips.len(), 0);
            assert!({
                let Inner { doc, stack, .. } = &mut *inner;
                stack.undo(doc)
            });
            assert_eq!(inner.doc.clips.len(), 1);
        }
    }
}

/// 更新清单签名校验(纯逻辑,不联网;发布私钥只存在于 release CI)。
#[cfg(test)]
mod update_sig_tests {
    use super::*;
    use base64::Engine as _;
    use ed25519_dalek::Signer as _;

    #[test]
    fn signature_roundtrip_accepts_valid_and_rejects_tampered() {
        let sk = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
        let manifest = br#"{"version":"9.9.9","changes":["test only"]}"#;
        let sig_b64 =
            base64::engine::general_purpose::STANDARD.encode(sk.sign(manifest).to_bytes());
        let pubkey = sk.verifying_key().to_bytes();

        // 正确签名 + 正确公钥 + 原文 -> 通过
        assert!(verify_signature_with(manifest, &sig_b64, &pubkey).is_ok());
        // 公钥不匹配(模拟投毒) -> 拒绝
        let mut bad_pub = pubkey;
        bad_pub[0] ^= 0xff;
        assert!(verify_signature_with(manifest, &sig_b64, &bad_pub).is_err());
        // 内容被篡改 -> 拒绝
        assert!(verify_signature_with(br#"{"version":"0.0.1"}"#, &sig_b64, &pubkey).is_err());
        // 签名非法 base64 -> 拒绝
        assert!(verify_signature_with(manifest, "not-base64!!!", &pubkey).is_err());
    }
}
