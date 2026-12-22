//! 媒体:导入/探测/缩略图/波形/代理/节拍/素材元数据(自动拆分自 main.rs)。
use crate::diag;
use crate::render::SeekResult;
use crate::state::AppState;
use crate::state::EditorState as State;
use crate::util::{base64_encode, uuid_of};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::Manager;
use veditor_core::{Asset, SetAssetMeta, TagAsset};
use veditor_media::MediaInfo;

#[tauri::command(async)]
pub(crate) fn read_media_base64(path: String) -> Result<String, String> {
    use std::io::Read;
    let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    diag::log_cmd("read_b64", &format!("{} bytes", buf.len()));
    let mime = if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".jpg") || path.ends_with(".jpeg") {
        "image/jpeg"
    } else {
        "application/octet-stream"
    };
    Ok(format!("data:{mime};base64,{}", base64_encode(&buf)))
}

/// 预览层帧的 fx 子集(抠像/调色/LUT;与导出 colorkey/eq/lut3d 同语义)。
#[derive(Deserialize, Serialize, Default)]
pub(crate) struct PreviewFx {
    #[serde(default)]
    chroma_key: Option<veditor_core::ChromaKey>,
    #[serde(default)]
    grade: Option<veditor_core::ColorGrade>,
    #[serde(default)]
    lut: Option<veditor_core::LutApply>,
}

impl PreviewFx {
    fn signature(&self) -> u64 {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        // fx 结构无 Hash,借 JSON 文本哈希(字段集固定,足够做缓存键)
        let text = serde_json::to_string(self).unwrap_or_default();
        let mut h = DefaultHasher::new();
        text.hash(&mut h);
        h.finish()
    }

    fn filters(&self) -> String {
        let mut vf = String::from("scale=640:-2");
        if let Some(ck) = &self.chroma_key {
            if ck.enabled() {
                let color = ck.color.trim_start_matches('#');
                vf.push_str(&format!(
                    ",format=yuva420p,colorkey=0x{color}:similarity={:.3}:blend={:.3}",
                    ck.similarity, ck.blend
                ));
            }
        }
        if let Some(g) = &self.grade {
            if (g.brightness - 0.0).abs() > 1e-3
                || (g.contrast - 1.0).abs() > 1e-3
                || (g.saturation - 1.0).abs() > 1e-3
            {
                vf.push_str(&format!(
                    ",eq=brightness={:.3}:contrast={:.3}:saturation={:.3}",
                    g.brightness, g.contrast, g.saturation
                ));
            }
            if (g.temperature - 0.0).abs() > 1e-3 {
                let kelvin = (6500.0 - g.temperature * 3500.0).clamp(3000.0, 10000.0) as u32;
                vf.push_str(&format!(",colortemperature=temperature={kelvin}"));
            }
        }
        if let Some(lut) = &self.lut {
            if lut.enabled() {
                let p = lut.path.replace('\\', "/").replace(':', "\\:");
                vf.push_str(&format!(",lut3d=file='{p}'"));
            }
        }
        vf
    }
}

/// 层帧预览:fx(抠像/调色/LUT)直接烧进帧,预览即所见;输出 PNG(抠像保留 alpha)。
/// 命令层 = 代理解析 + 懒生成触发;帧生成核心在 render_preview_frame(可测)。
#[tauri::command(async)]
pub(crate) fn preview_asset_frame(
    path: String,
    secs: f64,
    fx: Option<PreviewFx>,
    asset_id: Option<String>,
    app: tauri::AppHandle,
) -> SeekResult {
    let fx = fx.unwrap_or_default();
    let source = asset_id
        .as_deref()
        .and_then(|aid| resolve_proxy_source(&app, aid, &path))
        .unwrap_or_else(|| path.clone());
    render_preview_frame(path, source, secs, fx)
}

/// 与旧版正方形代理分开，避免升级后继续使用变形的画面。
pub(crate) fn proxy_path(asset_id: &str) -> PathBuf {
    std::env::temp_dir().join(format!("veditor-media-cache/proxy_v2_{asset_id}.mp4"))
}

/// 代理解析:代理存在 → 返回其路径;否则触发懒生成并回退原片。
fn resolve_proxy_source(app: &tauri::AppHandle, asset_id: &str, original: &str) -> Option<String> {
    let proxy = proxy_path(asset_id);
    if proxy.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        Some(proxy.to_string_lossy().into_owned())
    } else {
        spawn_lazy_proxy(app.clone(), asset_id.to_string(), original.to_string());
        None
    }
}

/// 帧生成核心:缓存键取 original_path(代理/原片产物共享);解码用 source(代理优先)。
static FRAME_GEN: AtomicU64 = AtomicU64::new(0);

pub(crate) fn render_preview_frame(
    original_path: String,
    source_path: String,
    secs: f64,
    fx: PreviewFx,
) -> SeekResult {
    let dir = std::env::temp_dir().join("veditor-render-cache/asset-v2");
    let _ = std::fs::create_dir_all(&dir);
    // 文件名含路径哈希 + fx 签名:多层同刻并行写互不覆盖,fx 变化不串缓存
    let path_hash = {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        let mut h = DefaultHasher::new();
        original_path.hash(&mut h);
        fx.signature().hash(&mut h);
        h.finish()
    };
    let has_fx = fx.chroma_key.as_ref().is_some_and(|c| c.enabled())
        || fx.grade.as_ref().is_some_and(|g| {
            (g.brightness - 0.0).abs() > 1e-3
                || (g.contrast - 1.0).abs() > 1e-3
                || (g.saturation - 1.0).abs() > 1e-3
                || (g.temperature - 0.0).abs() > 1e-3
        })
        || fx.lut.as_ref().is_some_and(|l| l.enabled());
    // 有 fx 时输出 PNG(colorkey 需 alpha 才能在前端层叠透出);无 fx 维持 jpg 旧路径
    let (out_path, out_args): (PathBuf, Vec<String>) = if has_fx {
        (
            dir.join(format!("{path_hash:x}_{}.png", (secs * 1000.0) as i64)),
            vec![],
        )
    } else {
        (
            dir.join(format!("{path_hash:x}_{}.jpg", (secs * 1000.0) as i64)),
            vec!["-q:v".into(), "3".into()],
        )
    };
    let vf = fx.filters();
    let key = out_path.to_string_lossy().into_owned();
    // 缓存命中:同帧重访(回看/重渲染/双预览面板)直接返回,不再 fork ffmpeg
    if out_path.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        return SeekResult {
            jpeg_path: Some(out_path.to_string_lossy().to_string()),
            error: None,
        };
    }
    // 在途去重:同一帧已被另一请求生成中 → 短暂等其产物落盘,避免双 ffmpeg 竞写同一文件
    let claimed = frame_inflight_claim(&key, &out_path);
    if claimed.is_none() {
        return SeekResult {
            jpeg_path: Some(out_path.to_string_lossy().to_string()),
            error: None,
        };
    }
    let mut source = secs;
    // 有界并发:全局 3 槽位(多图层同时取帧/刮擦风暴不再无限 fork ffmpeg)
    let _slot = FrameSlotGuard::acquire();
    // 缓存治理:每 300 次生成触发一次帧目录清扫(启动时另有全量清扫)
    let gen_n = FRAME_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    if gen_n.is_multiple_of(300) {
        let dir = std::env::temp_dir().join("veditor-render-cache");
        std::thread::spawn(move || crate::cache::sweep_dir(&dir, crate::cache::FRAMES_BUDGET));
    }
    let result = (|| {
        for _ in 0..4 {
            let mut cmd = std::process::Command::new("ffmpeg");
            cmd.args([
                "-y",
                "-nostdin",
                "-ss",
                &format!("{:.6}", (source * 1_000_000.).floor() / 1_000_000.),
                "-i",
                &source_path,
                "-frames:v",
                "1",
                "-vf",
                &vf,
            ]);
            cmd.args(&out_args).arg(&out_path);
            let out = cmd.output();
            match out {
                Ok(o)
                    if o.status.success()
                        && out_path.metadata().map(|m| m.len() > 0).unwrap_or(false) =>
                {
                    return SeekResult {
                        jpeg_path: Some(out_path.to_string_lossy().to_string()),
                        error: None,
                    };
                }
                Ok(o) => {
                    if source <= 0.0 {
                        return SeekResult {
                            jpeg_path: None,
                            error: Some(format!(
                                "取帧失败: {}",
                                String::from_utf8_lossy(&o.stderr)
                                    .chars()
                                    .take(160)
                                    .collect::<String>()
                            )),
                        };
                    }
                    source = (source - 0.5).max(0.0);
                }
                Err(e) => {
                    return SeekResult {
                        jpeg_path: None,
                        error: Some(format!("启动 ffmpeg 失败: {e}")),
                    };
                }
            }
        }
        SeekResult {
            jpeg_path: None,
            error: Some("取帧失败: 多次回退后仍无帧".into()),
        }
    })();
    frame_inflight_release(&key);
    result
}

/// 在途帧集合(claim/release 必须共享同一份;函数内 static 会是两份独立集合)。
static INFLIGHT: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

/// 在途帧生成标记:返回 None = 命中他人产物(直接用);Some = 已认领(调用方负责 release)。
fn frame_inflight_claim(key: &str, out_path: &std::path::Path) -> Option<()> {
    let set = INFLIGHT.get_or_init(Default::default);
    let started = std::time::Instant::now();
    loop {
        {
            let mut s = set.lock().unwrap();
            if s.insert(key.to_string()) {
                return Some(());
            }
        }
        // 已有人在生成:等它落盘(ffmpeg 单帧一般 <1s;上限 3s 防生成者卡死)
        if out_path.metadata().map(|m| m.len() > 0).unwrap_or(false) {
            return None;
        }
        if started.elapsed() > std::time::Duration::from_millis(3000) {
            // 超时接管:把原 key 换成自己的持有(set 不含也未插入 → insert 即认领)
            let mut s = set.lock().unwrap();
            s.insert(key.to_string());
            return Some(());
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
}

fn frame_inflight_release(key: &str) {
    let set = INFLIGHT.get_or_init(Default::default);
    set.lock().unwrap().remove(key);
}

/// 取帧槽位(全局 3 个):Rust 侧限流,超出则排队等待。
/// 槽位计数器必须模块级单例(acquire/Drop 各自 static 会是两份独立计数,Drop 必下溢)。
#[derive(Default)]
struct FrameSlots {
    busy: std::sync::Mutex<usize>,
    cv: std::sync::Condvar,
}
static FRAME_SLOTS: std::sync::OnceLock<FrameSlots> = std::sync::OnceLock::new();
const FRAME_SLOT_LIMIT: usize = 3;

struct FrameSlotGuard;
impl FrameSlotGuard {
    fn acquire() -> Self {
        let s = FRAME_SLOTS.get_or_init(FrameSlots::default);
        let mut n = s.busy.lock().unwrap();
        while *n >= FRAME_SLOT_LIMIT {
            n = s.cv.wait(n).unwrap();
        }
        *n += 1;
        Self
    }
}
impl Drop for FrameSlotGuard {
    fn drop(&mut self) {
        let s = FRAME_SLOTS.get_or_init(FrameSlots::default);
        *s.busy.lock().unwrap() -= 1;
        s.cv.notify_one();
    }
}

/// 懒生成代理:首个预览请求触发;全局串行(一次转码一个);失败进会话黑名单不重试。
fn spawn_lazy_proxy(app: tauri::AppHandle, asset_id: String, source: String) {
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};
    static QUEUED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    static FAILED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    static GEN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    {
        let failed = FAILED.get_or_init(|| Mutex::new(HashSet::new()));
        if failed.lock().unwrap().contains(&asset_id) {
            return;
        }
        let mut q = QUEUED
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .unwrap();
        if q.contains(&asset_id) {
            return;
        }
        q.insert(asset_id.clone());
    }
    std::thread::spawn(move || {
        // 串行:一次只转码一个代理(后台线程,不占 tokio worker)
        let gen = GEN_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
        let out = proxy_path(&asset_id);
        let spec = veditor_media::ProxySpec {
            source: PathBuf::from(&source),
            out_path: out,
            max_edge: 720,
        };
        let r = veditor_media::make_proxy(&spec);
        drop(gen);
        QUEUED
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .unwrap()
            .remove(&asset_id);
        match r {
            Ok(p) => {
                let st = app.state::<AppState>();
                let mut inner = st.inner.lock().unwrap();
                inner.ensure();
                if let Some(rn) = inner.renderer.as_mut() {
                    rn.set_proxy(&asset_id, p.clone());
                }
                if let Some(rt) = inner.realtime.as_mut() {
                    rt.set_proxy(&asset_id, p);
                }
            }
            Err(_) => {
                // 音频素材/坏文件:会话内不再重试
                FAILED
                    .get_or_init(|| Mutex::new(HashSet::new()))
                    .lock()
                    .unwrap()
                    .insert(asset_id);
            }
        }
    });
}

#[tauri::command(async)]
pub(crate) fn probe_media(path: String) -> Result<MediaInfo, String> {
    veditor_media::probe(&PathBuf::from(&path)).map_err(|e| e.to_string())
}

/// 从媒体库列表移除素材(连同引用片段,可撤销;不动磁盘文件)。
#[tauri::command(async)]
pub(crate) fn remove_asset(asset_id: String, state: State<'_, AppState>) -> bool {
    let mut inner = state.inner.lock().unwrap();
    inner.exec(Box::new(veditor_core::RemoveAsset::new(asset_id)));
    true
}

/// 删除素材:从列表移除并删除磁盘文件(文件删除不可撤销)。
#[tauri::command(async)]
pub(crate) fn delete_asset_file(
    asset_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let path = {
        let mut inner = state.inner.lock().unwrap();
        inner.ensure();
        let Some(a) = inner.doc.asset(&asset_id) else {
            return Err("素材不存在".into());
        };
        let p = a.path.clone();
        if crate::examples::is_shared_source(std::path::Path::new(&p)) {
            return Err("这是内置示例的共享素材，请使用「移出工程」".into());
        }
        inner.exec(Box::new(veditor_core::RemoveAsset::new(asset_id)));
        p
    };
    if path.contains("://") {
        return Ok(true); // 合成素材(text:// 等)无磁盘文件
    }
    match std::fs::remove_file(&path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(format!("删除文件失败: {e}")),
    }
}

/// 文件对话框、素材库、目录扫描和 Agent 读取同一份扩展名清单。
pub(crate) static MEDIA_EXTS: std::sync::LazyLock<Vec<&'static str>> =
    std::sync::LazyLock::new(|| {
        let groups: std::collections::BTreeMap<&str, Vec<&str>> =
            serde_json::from_str(include_str!("../../src/mediaExtensions.json"))
                .expect("invalid media extensions");
        groups.into_values().flatten().collect()
    });

/// 扫描目录下的媒体文件(递归,上限 200 个)—— 文件夹批量导入用。
/// 覆盖音频/视频/图片(与"导入"文件对话框一致的媒体语义)。
#[tauri::command(async)]
pub(crate) fn scan_media_dir(dir: String) -> Result<Vec<String>, String> {
    let root = PathBuf::from(&dir);
    if !root.is_dir() {
        return Err("不是目录".into());
    }
    let mut out: Vec<String> = Vec::new();
    let mut stack = vec![root];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            let p = entry.path();
            if kind.is_dir() {
                stack.push(p);
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            if MEDIA_EXTS.contains(&ext.as_str()) {
                out.push(p.to_string_lossy().to_string());
                if out.len() >= 200 {
                    return Ok(out);
                }
            }
        }
    }
    out.sort();
    Ok(out)
}

#[derive(Serialize)]
pub(crate) struct ImportResult {
    asset: Asset,
    info: MediaInfo,
}

#[tauri::command(async)]
pub(crate) fn import_media(
    path: String,
    state: State<'_, AppState>,
) -> Result<ImportResult, String> {
    // 文本素材(txt/srt/ass/md/lrc):无媒体流,直接建素材(时长 0,拖入轨道生成文字块)
    let ext = PathBuf::from(&path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(ext.as_str(), "txt" | "srt" | "ass" | "md" | "lrc") {
        let asset = Asset {
            id: format!("a{}", uuid_of(&path)),
            path: path.clone(),
            duration_secs: 0.0,
            has_video: false,
            has_audio: false,
            width: None,
            height: None,
            name: None,
            fps: None,
            tags: vec![],
            size_bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
        };
        let mut inner = state.inner.lock().unwrap();
        inner.ensure();
        if inner.doc.asset(&asset.id).is_none() {
            inner.doc.assets.push(asset.clone());
        }
        return Ok(ImportResult {
            asset,
            info: veditor_media::MediaInfo::default_for_text(),
        });
    }
    let info = veditor_media::probe(&PathBuf::from(&path)).map_err(|e| e.to_string())?;
    if info.video().is_none() && info.audio().is_none() {
        return Err("找不到可用的视频或音频流，请检查素材格式".into());
    }
    let asset = Asset {
        id: format!("a{}", uuid_of(&path)),
        path: path.clone(),
        duration_secs: info.duration_secs().unwrap_or(0.0),
        has_video: info.video().is_some(),
        has_audio: info.audio().is_some(),
        width: info.video().and_then(|v| v.width),
        height: info.video().and_then(|v| v.height),
        name: None,
        fps: info.video().and_then(|v| v.fps),
        tags: vec![],
        size_bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
    };
    {
        let mut inner = state.inner.lock().unwrap();
        inner.ensure();
        if inner.doc.asset(&asset.id).is_none() {
            inner.doc.assets.push(asset.clone());
        }
    }
    Ok(ImportResult { asset, info })
}

#[derive(Serialize)]
pub(crate) struct ThumbResult {
    files: Vec<String>,
}

#[tauri::command(async)]
pub(crate) fn gen_thumbnails(path: String, count: u32) -> Result<ThumbResult, String> {
    let dir = std::env::temp_dir().join("veditor-media-cache/thumbs");
    let r =
        veditor_media::thumbnails(&PathBuf::from(&path), &dir, count).map_err(|e| e.to_string())?;
    Ok(ThumbResult {
        files: r
            .files
            .iter()
            .map(|f| f.to_string_lossy().to_string())
            .collect(),
    })
}

#[tauri::command(async)]
pub(crate) fn gen_waveform(path: String) -> Result<veditor_media::Waveform, String> {
    veditor_media::waveform(&PathBuf::from(&path), 10).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub(crate) fn make_proxy(
    path: String,
    asset_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let out = proxy_path(&asset_id);
    let spec = veditor_media::ProxySpec {
        source: PathBuf::from(&path),
        out_path: out,
        max_edge: 720,
    };
    let p = veditor_media::make_proxy(&spec).map_err(|e| e.to_string())?;
    {
        let mut inner = state.inner.lock().unwrap();
        if let Some(r) = inner.renderer.as_mut() {
            r.set_proxy(&asset_id, p.clone());
        }
        if let Some(rt) = inner.realtime.as_mut() {
            rt.set_proxy(&asset_id, p.clone());
        }
    }
    Ok(p.to_string_lossy().to_string())
}

#[tauri::command]
pub(crate) fn tag_asset(asset_id: String, tag: String, state: State<'_, AppState>) -> bool {
    let mut inner = state.inner.lock().unwrap();
    inner.exec(Box::new(TagAsset::add(asset_id, tag)));
    true
}

#[tauri::command(async)]
pub(crate) fn detect_beats(path: String) -> Result<Vec<f64>, String> {
    let w = veditor_media::waveform(&PathBuf::from(&path), 50).map_err(|e| e.to_string())?;
    // 简单峰值拾取:局部极大且高于均值 1.4 倍,最小间隔 0.3s
    let peaks = &w.peaks;
    let mean: f32 = peaks.iter().sum::<f32>() / peaks.len().max(1) as f32;
    let min_gap = (0.3 * w.samples_per_sec as f32) as usize;
    let mut beats = Vec::new();
    let mut last = usize::MAX;
    for i in 1..peaks.len().saturating_sub(1) {
        if peaks[i] > mean * 1.4
            && peaks[i] >= peaks[i - 1]
            && peaks[i] > peaks[i + 1]
            && (last == usize::MAX || i - last >= min_gap)
        {
            beats.push(i as f64 / w.samples_per_sec as f64);
            last = i;
        }
    }
    Ok(beats)
}

#[tauri::command]
pub(crate) fn set_asset_meta(
    asset_id: String,
    name: Option<String>,
    tags: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> bool {
    let mut inner = state.inner.lock().unwrap();
    if !inner.doc.assets.iter().any(|a| a.id == asset_id) {
        return false;
    }
    inner.exec(Box::new(SetAssetMeta::new(asset_id, name, tags)));
    true
}

#[test]
fn preview_proxy_keeps_landscape_and_portrait_pixels() {
    let dir = std::env::temp_dir().join(format!("mircut-preview-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (size, ratio) in [("640x360", 16.0 / 9.0), ("360x640", 9.0 / 16.0)] {
        let source = dir.join(format!("{size}.mp4"));
        assert!(std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
            .arg(format!("testsrc2=size={size}:rate=30:duration=0.2"))
            .arg(&source)
            .status()
            .unwrap()
            .success());
        let proxy = veditor_media::make_proxy(&veditor_media::ProxySpec {
            source: source.clone(),
            out_path: dir.join(format!("proxy-{size}.mp4")),
            max_edge: 320,
        })
        .unwrap();
        let frame = render_preview_frame(
            source.to_string_lossy().into_owned(),
            proxy.to_string_lossy().into_owned(),
            5. / 30.,
            PreviewFx::default(),
        );
        let jpeg = PathBuf::from(frame.jpeg_path.expect("代理片尾应可读"));
        let info = veditor_media::probe(&jpeg).unwrap();
        let stream = info.video().unwrap();
        let actual = stream.width.unwrap() as f64 / stream.height.unwrap() as f64;
        assert!(
            (actual - ratio).abs() < 0.01,
            "{size} preview ratio {actual}"
        );
        for file in [source, proxy, jpeg] {
            std::fs::remove_file(file).unwrap();
        }
    }
    std::fs::remove_dir(dir).unwrap();
}

#[test]
fn folder_scan_recognizes_camera_formats_and_ignores_unrelated_files() {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("mircut-scan-{}-{nonce}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let nested = root.join("camera");
    std::fs::create_dir(&nested).unwrap();
    for name in [
        "take.MXF",
        "video.MtS",
        "episode.m2ts",
        "record.ts",
        "movie.rmvb",
        "music.AIFF",
        "notes.json",
    ] {
        std::fs::write(nested.join(name), []).unwrap();
    }
    let found = scan_media_dir(root.to_string_lossy().into_owned()).unwrap();
    assert_eq!(found.len(), 6);
    assert!(found.iter().all(|p| !p.ends_with(".json")));
    std::fs::remove_dir_all(root).unwrap();
}
