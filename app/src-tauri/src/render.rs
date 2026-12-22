//! 渲染:预览取帧(代理/实时管道)/引擎切换/示波器(自动拆分自 main.rs)。
use crate::diag;
use crate::state::EditorState as State;
use crate::state::{AppState, RenderMode};
use serde::Serialize;
use std::path::PathBuf;
use veditor_core::{Lane, Ticks, TrackKind};
use veditor_render::Renderer;

#[tauri::command(async)]
pub(crate) fn analyze_scopes(
    t: Ticks,
    state: State<'_, AppState>,
) -> Result<veditor_media::ScopeData, String> {
    let (path, clip_start, source_in) = {
        let inner = state.inner.lock().unwrap();
        // 视频片段 = 未隐藏的非音频轨上、lane 非 Audio 的非文字块
        // (文件轨单区化:视频元素都在 File 轨上,不能按 kind==Video 筛)
        let clip = inner
            .doc
            .clips
            .iter()
            .filter(|c| c.start <= t && t < c.start + c.duration)
            .filter(|c| c.lane != Some(Lane::Audio) && c.text.is_none())
            .filter(|c| {
                inner
                    .doc
                    .track(&c.track_id)
                    .is_some_and(|tr| tr.kind != TrackKind::Audio && !tr.hidden)
            })
            .max_by_key(|c| {
                inner
                    .doc
                    .tracks
                    .iter()
                    .position(|tr| tr.id == c.track_id)
                    .unwrap_or(0)
            });
        let Some(clip) = clip else {
            return Err("该位置无视频片段".into());
        };
        let asset = inner.doc.asset(&clip.asset.asset_id).ok_or("素材缺失")?;
        (asset.path.clone(), clip.start, clip.asset.source_in)
    };
    let tb = {
        let inner = state.inner.lock().unwrap();
        inner.doc.timebase
    };
    // 片内时间换算到素材时间轴:入点偏移(source_in)+ 片内 ticks
    // 片内时间换算到素材时间轴:入点偏移(source_in,秒)+ 片内 ticks→秒
    let t_secs = source_in + tb.secs(t - clip_start);
    veditor_media::analyze_frame_scopes(&PathBuf::from(path), t_secs).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub(crate) struct SeekResult {
    pub(crate) jpeg_path: Option<String>,
    pub(crate) error: Option<String>,
}

#[tauri::command(async)]
pub(crate) fn seek_frame(t: Ticks, state: State<'_, AppState>) -> SeekResult {
    diag::log_cmd("seek_frame", &format!("t={t} begin"));
    let mut inner = state.inner.lock().unwrap();
    inner.ensure();
    let res = inner.renderer.as_mut().unwrap().seek(t);
    diag::log_cmd(
        "seek_frame",
        &format!("t={t} {}", if res.is_ok() { "ok" } else { "err" }),
    );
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
}

#[tauri::command(async)]
pub(crate) fn realtime_frame(t: Ticks, state: State<'_, AppState>) -> SeekResult {
    diag::log_cmd("realtime_frame", &format!("t={t} begin"));
    // 锁内只做解码读帧;PNG 编码(ffmpeg 子进程)在锁外执行,
    // 避免播放时长时间持锁阻塞所有其他命令。
    let frame = {
        let mut inner = state.inner.lock().unwrap();
        inner.ensure();
        let Some(rt) = inner.realtime.as_mut() else {
            return SeekResult {
                jpeg_path: None,
                error: Some("实时引擎未初始化".into()),
            };
        };
        rt.next_frame(t)
    };
    match frame {
        Ok(frame) => {
            let dir = std::env::temp_dir().join("veditor-render-cache-rt");
            let _ = std::fs::create_dir_all(&dir);
            let png = dir.join(format!("{}.png", t));
            use std::io::Write;
            let child = std::process::Command::new("ffmpeg")
                .args([
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "rgb24",
                    "-s",
                    &format!("{}x{}", frame.width, frame.height),
                    "-i",
                    "pipe:0",
                    "-frames:v",
                    "1",
                    "-y",
                ])
                .arg(&png)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
            match child {
                Ok(mut c) => {
                    if let Some(stdin) = c.stdin.as_mut() {
                        let _ = stdin.write_all(&frame.data);
                    }
                    let _ = c.wait();
                    SeekResult {
                        jpeg_path: Some(png.to_string_lossy().to_string()),
                        error: None,
                    }
                }
                Err(e) => SeekResult {
                    jpeg_path: None,
                    error: Some(e.to_string()),
                },
            }
        }
        Err(e) => SeekResult {
            jpeg_path: None,
            error: Some(e.to_string()),
        },
    }
}

#[tauri::command]
pub(crate) fn set_render_mode(mode: String, state: State<'_, AppState>) -> bool {
    let mut inner = state.inner.lock().unwrap();
    inner.render_mode = if mode == "realtime" {
        RenderMode::Realtime
    } else {
        RenderMode::Proxy
    };
    true
}

/// 设置合成画布分辨率(预览舞台与导出画面的共同真源;立即生效)。
#[tauri::command]
pub(crate) fn set_comp_size(width: u32, height: u32, state: State<'_, AppState>) -> bool {
    let mut inner = state.inner.lock().unwrap();
    inner.exec(Box::new(crate::storyboard::CanvasSize(
        width.clamp(16, 8192),
        height.clamp(16, 8192),
    )));
    true
}

/// 磁盘缓存目录统计(递归:文件数 + 字节)。
#[derive(Serialize)]
pub(crate) struct CacheDirStat {
    pub(crate) files: u64,
    pub(crate) bytes: u64,
}

fn dir_stat(dir: &std::path::Path) -> CacheDirStat {
    let mut st = CacheDirStat { files: 0, bytes: 0 };
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            match e.metadata() {
                Ok(m) if m.is_file() => {
                    st.files += 1;
                    st.bytes += m.len();
                }
                Ok(m) if m.is_dir() => {
                    let sub = dir_stat(&e.path());
                    st.files += sub.files;
                    st.bytes += sub.bytes;
                }
                _ => {}
            }
        }
    }
    st
}

/// 性能面板快照(B0 覆盖层数据源,2s 轮询一次):
/// VEDITOR_PERF 开关、渲染模式、代理就绪度、各磁盘缓存占用。
#[derive(Serialize)]
pub(crate) struct PerfSnapshot {
    /// VEDITOR_PERF=1 时前端显示性能覆盖层
    pub(crate) perf_enabled: bool,
    pub(crate) render_mode: String,
    pub(crate) proxy_ready: usize,
    pub(crate) proxy_total: usize,
    pub(crate) frame_cache: CacheDirStat,
    pub(crate) rt_cache: CacheDirStat,
    pub(crate) media_cache: CacheDirStat,
}

#[tauri::command(async)]
pub(crate) fn perf_snapshot(state: State<'_, AppState>) -> PerfSnapshot {
    // 锁内只读文档/模式,目录递归统计在锁外(避免 2s 轮询与命令互斥)
    let (render_mode, video_asset_ids) = {
        let inner = state.inner.lock().unwrap();
        let mode = match inner.render_mode {
            RenderMode::Proxy => "proxy",
            RenderMode::Realtime => "realtime",
        };
        (
            mode.to_string(),
            inner
                .doc
                .assets
                .iter()
                .filter(|a| a.has_video)
                .map(|a| a.id.clone())
                .collect::<Vec<_>>(),
        )
    };
    let tmp = std::env::temp_dir();
    let media_dir = tmp.join("veditor-media-cache");
    let is_ready = |id: &str| {
        crate::media::proxy_path(id)
            .metadata()
            .map(|m| m.len() > 0)
            .unwrap_or(false)
    };
    PerfSnapshot {
        perf_enabled: std::env::var("VEDITOR_PERF").is_ok_and(|v| v == "1" || v == "true"),
        render_mode,
        proxy_ready: video_asset_ids.iter().filter(|id| is_ready(id)).count(),
        proxy_total: video_asset_ids.len(),
        frame_cache: dir_stat(&tmp.join("veditor-render-cache")),
        rt_cache: dir_stat(&tmp.join("veditor-render-cache-rt")),
        media_cache: dir_stat(&media_dir),
    }
}
