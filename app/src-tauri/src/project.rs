//! 工程:新建/打开/保存/最近/剪映草稿导入(自动拆分自 main.rs)。
use crate::state::{load_recent, push_recent, AppState};
use std::path::PathBuf;
use tauri::State;
use veditor_core::{CommandStack, Document, Track, TrackKind};
use veditor_render::Renderer;

/// 同目录临时文件写完才替换旧版本。失败时保留原路径与文件。
pub(crate) fn write_document(path: &std::path::Path, doc: &Document) -> Result<(), String> {
    use std::io::Write;
    let mut name = path.file_name().ok_or("请选择工程文件")?.to_os_string();
    name.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let temp = path.with_file_name(name);
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let result = (|| -> Result<(), String> {
        let json = serde_json::to_vec(doc).map_err(|e| e.to_string())?;
        f.write_all(&json)
            .and_then(|_| f.sync_all())
            .map_err(|e| e.to_string())?;
        drop(f);
        std::fs::rename(&temp, path).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

#[tauri::command(async)]
pub(crate) fn save_project(path: String, state: State<'_, AppState>) -> Result<Document, String> {
    let mut inner = state.inner.lock().unwrap();
    let target = PathBuf::from(&path);
    write_document(&target, &inner.doc)?;
    inner.project_path = Some(target);
    inner.saved_revision = Some(crate::rough_cut::revision(&inner)?);
    push_recent(&path);
    Ok(inner.doc.clone())
}

#[tauri::command]
pub(crate) fn new_project(state: State<'_, AppState>) -> Result<Document, String> {
    let mut inner = state.inner.lock().unwrap();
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
    inner.project_path = None;
    inner.saved_revision = Some(crate::rough_cut::revision(&inner)?);
    inner.autosave();
    inner.stack = CommandStack::new();
    let snapshot = inner.doc.clone();
    if let Some(r) = inner.renderer.as_mut() {
        r.invalidate(&snapshot);
    }
    if let Some(rt) = inner.realtime.as_mut() {
        rt.invalidate(&snapshot);
    }
    Ok(inner.doc.clone())
}

#[tauri::command]
pub(crate) fn list_recent_projects() -> Vec<String> {
    load_recent()
}

#[derive(serde::Serialize)]
pub(crate) struct ProjectSummary {
    modified: Option<u64>,
    pub(crate) seconds: f64,
    width: u32,
    height: u32,
    pub(crate) cover: Option<(String, f64)>,
}

// 只读元数据，不修改当前工程、渲染器或最近打开顺序。
#[tauri::command(async)]
pub(crate) fn project_summary(path: String) -> Result<ProjectSummary, String> {
    let path = std::path::Path::new(&path);
    let doc = read_project(path)?;
    let modified = path
        .metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|t| t.as_secs());
    let end = doc
        .clips
        .iter()
        .map(|c| c.start.saturating_add(c.duration))
        .chain(doc.subtitles.cues.iter().map(|c| c.end))
        .max()
        .unwrap_or(0);
    let track = doc.main_picture_track();
    let cover = doc
        .clips
        .iter()
        .filter(|c| {
            c.lane != Some(veditor_core::Lane::Audio)
                && c.text.is_none()
                && track.is_some_and(|t| t.id == c.track_id)
        })
        .min_by_key(|c| c.start)
        .and_then(|c| {
            doc.asset(&c.asset.asset_id)
                .map(|a| (a.path.clone(), c.asset.source_in))
        })
        .filter(|(path, _)| std::path::Path::new(path).is_file());
    Ok(ProjectSummary {
        modified,
        seconds: doc.timebase.secs(end),
        width: doc.width,
        height: doc.height,
        cover,
    })
}

#[tauri::command]
pub(crate) fn get_project_path(state: State<'_, AppState>) -> Option<String> {
    let inner = state.inner.lock().unwrap();
    inner
        .project_path
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub(crate) fn open_project(path: String, state: State<'_, AppState>) -> Result<Document, String> {
    let mut inner = state.inner.lock().unwrap();
    let doc = read_project(std::path::Path::new(&path))?;
    inner.doc = doc.clone();
    inner.project_path = Some(PathBuf::from(&path));
    inner.saved_revision = Some(crate::rough_cut::revision(&inner)?);
    inner.stack = CommandStack::new();
    // 保留旧工程中所有人工留白和错位，打开时不改动剪点。
    inner.autosave();
    inner.sync_renderers();
    push_recent(&path);
    Ok(inner.doc.clone())
}

#[tauri::command(async)]
pub(crate) fn import_jianying(
    draft_dir: String,
    state: State<'_, AppState>,
) -> Result<Document, String> {
    let mut doc = veditor_media::import_jianying_draft(&PathBuf::from(&draft_dir))
        .map_err(|e| e.to_string())?;
    doc.migrate_to_file_tracks();
    crate::migrate::migrate_legacy_overlays(&mut doc);
    let mut inner = state.inner.lock().unwrap();
    inner.doc = doc.clone();
    inner.stack = CommandStack::new();
    inner.project_path = None;
    inner.sync_renderers();
    inner.autosave();
    Ok(doc)
}

#[tauri::command]
pub(crate) fn snapshot_failed(state: State<'_, AppState>) -> bool {
    state
        .inner
        .lock()
        .unwrap()
        .snapshot_failed
        .load(std::sync::atomic::Ordering::Relaxed)
}

/// 收集时同时处理时间轴以外的素材、配音、贴纸、调色文件和抠像序列。
pub(crate) fn map_sources(
    doc: &mut Document,
    mut map: impl FnMut(&str, bool, u64) -> Result<String, String>,
) -> Result<(), String> {
    for a in &mut doc.assets {
        if !a.path.is_empty() && !a.path.contains("://") {
            a.path = map(&a.path, false, a.size_bytes)?;
        }
    }
    for image in &mut doc.image_overlays {
        image.path = map(&image.path, false, 0)?;
    }
    for clip in &mut doc.clips {
        let fx = &mut clip.fx;
        if !fx.lut.path.is_empty() {
            fx.lut.path = map(&fx.lut.path, false, 0)?;
        }
        if let Some(alpha) = &mut fx.alpha_matting {
            alpha.dir = map(&alpha.dir, true, 0)?;
        }
    }
    Ok(())
}

pub(crate) fn read_project(path: &std::path::Path) -> Result<Document, String> {
    let json = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut doc: Document = serde_json::from_slice(&json).map_err(|e| e.to_string())?;
    if doc.timebase.num <= 0 || doc.timebase.den <= 0 {
        return Err("工程帧率无效，已保留当前工程".into());
    }
    let base = path.parent().ok_or("工程路径无效")?;
    map_sources(&mut doc, |name, _, _| {
        let file = std::path::Path::new(name);
        Ok(if file.is_absolute() {
            name.into()
        } else {
            base.join(file).to_string_lossy().into_owned()
        })
    })?;
    doc.migrate_to_file_tracks();
    crate::migrate::migrate_legacy_overlays(&mut doc);
    Ok(doc)
}

fn collect_into(mut doc: Document, parent: &std::path::Path) -> Result<PathBuf, String> {
    use std::fs;
    let folder = parent.join(format!(
        "MirCut-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    ));
    fs::create_dir(&folder).map_err(|e| e.to_string())?;
    let mut copied = std::collections::HashMap::<String, String>::new();
    let result = (|| {
        map_sources(&mut doc, |name, is_dir, _| {
            if let Some(dest) = copied.get(name) {
                return Ok(dest.clone());
            }
            let src = std::path::Path::new(name);
            let leaf = src
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or("素材文件名无效")?;
            let relative = format!("media/{}/{}", copied.len() + 1, leaf);
            let dest = folder.join(&relative);
            fs::create_dir_all(dest.parent().unwrap()).map_err(|e| e.to_string())?;
            if is_dir {
                fs::create_dir(&dest).map_err(|e| e.to_string())?;
                let mut count = 0;
                for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
                    let entry = entry.map_err(|e| e.to_string())?;
                    let file = entry.file_name();
                    let n = file.to_string_lossy();
                    if n.starts_with("rvm_")
                        && n.ends_with(".png")
                        && entry.file_type().is_ok_and(|t| t.is_file())
                    {
                        fs::copy(entry.path(), dest.join(&file)).map_err(|e| e.to_string())?;
                        count += 1;
                    }
                }
                if count == 0 {
                    return Err("抠像序列缺失".into());
                }
            } else {
                if !src.is_file() {
                    return Err(format!("请先重链 {leaf}"));
                }
                fs::copy(src, dest).map_err(|e| format!("{leaf} · {e}"))?;
            }
            copied.insert(name.into(), relative.clone());
            Ok(relative)
        })?;
        let project = folder.join("MirCut.json");
        write_document(&project, &doc)?;
        Ok(project)
    })();
    // 只清理本次独占创建的未完成副本。
    if result.is_err() {
        let _ = fs::remove_dir_all(folder);
    }
    result
}

#[tauri::command(async)]
pub(crate) fn collect_project(
    directory: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let doc = state.inner.lock().unwrap().doc.clone();
    collect_into(doc, std::path::Path::new(&directory)).map(|p| p.to_string_lossy().into_owned())
}

struct Relink(Document);
impl veditor_core::Command for Relink {
    fn label(&self) -> &str {
        "重链素材"
    }
    fn apply(&mut self, d: &mut Document) {
        std::mem::swap(&mut self.0, d);
    }
    fn undo(&mut self, d: &mut Document) {
        self.apply(d);
    }
}

fn relink(doc: &mut Document, base: &std::path::Path) -> Result<(usize, usize), String> {
    let mut linked = 0;
    let mut missing = 0;
    map_sources(doc, |name, is_dir, size| {
        let src = std::path::Path::new(name);
        if !src.exists() {
            let leaf = name.rsplit(['/', '\\']).next().ok_or("文件名无效")?;
            let dest = base.join(leaf);
            if !is_dir
                && dest.is_file()
                && (size == 0 || dest.metadata().is_ok_and(|m| m.len() == size))
            {
                linked += 1;
                return Ok(dest.to_string_lossy().into_owned());
            }
            missing += 1;
        }
        Ok(name.to_owned())
    })?;
    Ok((linked, missing))
}
#[tauri::command(async)]
pub(crate) fn relink_project(
    directory: String,
    state: State<'_, AppState>,
) -> Result<(usize, usize), String> {
    let mut inner = state.inner.lock().unwrap();
    let mut doc = inner.doc.clone();
    let result = relink(&mut doc, std::path::Path::new(&directory))?;
    if result.0 > 0 {
        inner.exec(Box::new(Relink(doc)));
    }
    Ok(result)
}

fn cover(doc: Document, tick: i64, path: &std::path::Path) -> Result<(), String> {
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("png"))
    {
        return Err("封面请保存为 PNG".into());
    }
    let bytes = cover_bytes(doc, tick)?;
    use std::io::Write;
    let mut out = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|e| format!("请选用新文件名 · {e}"))?;
    out.write_all(&bytes)
        .and_then(|_| out.sync_all())
        .map_err(|e| e.to_string())
}

pub(crate) fn cover_bytes(mut doc: Document, tick: i64) -> Result<Vec<u8>, String> {
    let end = doc
        .clips
        .iter()
        .map(|c| c.end())
        .max()
        .filter(|t| *t > 0)
        .ok_or("时间轴为空")?;
    for track in &mut doc.tracks {
        track.audio_on = false;
    }
    let p = veditor_export::ExportParams {
        width: doc.width,
        height: doc.height,
        fps: (doc.timebase.num as f64 / doc.timebase.den as f64)
            .round()
            .max(1.) as u32,
        ..Default::default()
    };
    let mut args = veditor_export::compile_ffmpeg_cmd(&doc, &p);
    let map = args
        .iter()
        .position(|a| a == "-map")
        .ok_or("没有可用画面")?;
    args.truncate(map + 2);
    let position =
        (doc.timebase.secs(tick.clamp(0, end - 1)) * p.fps as f64).floor() / p.fps as f64;
    args.extend([
        "-ss".into(),
        format!("{position:.8}"),
        "-frames:v".into(),
        "1".into(),
        "-c:v".into(),
        "png".into(),
        "-f".into(),
        "image2pipe".into(),
        "pipe:1".into(),
    ]);
    let output = std::process::Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error"])
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() || !output.stdout.starts_with(b"\x89PNG") {
        return Err(format!(
            "封面导出失败 {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(output.stdout)
}

#[tauri::command(async)]
pub(crate) fn export_cover(
    path: String,
    tick: i64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let doc = state.inner.lock().unwrap().doc.clone();
    cover(doc, tick, std::path::Path::new(&path))
}

#[tauri::command(async)]
pub(crate) fn missing_sources(state: State<'_, AppState>) -> Result<usize, String> {
    let mut doc = state.inner.lock().unwrap().doc.clone();
    let mut missing = 0;
    map_sources(&mut doc, |source, folder, _| {
        let path = std::path::Path::new(source);
        if !(if folder {
            path.is_dir()
        } else {
            path.is_file()
        }) {
            missing += 1;
        }
        Ok(source.into())
    })?;
    Ok(missing)
}

#[cfg(test)]
mod project_tests {
    use super::*;
    use veditor_core::{Asset, AssetRef, Clip, Command, Lane};
    #[test]
    fn legacy_audio_survives_open_and_save_as() {
        let folder = std::env::temp_dir().join(format!("mircut-legacy-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("old.json");
        let copy = folder.join("new.json");
        let original = serde_json::json!({
            "timebase":{"num":30000,"den":1001},
            "tracks":[
                {"id":"v","kind":"Video","name":"海岸","locked":false,"hidden":false,"muted":false},
                {"id":"a","kind":"Audio","name":"配乐","locked":true,"hidden":false,"muted":true}
            ],
            "assets":[{"id":"src","path":"海岸.mp4","duration_secs":10.0,"has_video":true,"has_audio":true}],
            "clips":[
                {"id":"c1","track_id":"v","start":5,"duration":30,"speed":1,"volume":1,"muted":false,
                 "asset":{"asset_id":"src","source_in":1.0,"source_out":2.001}},
                {"id":"c2","track_id":"a","start":5,"duration":30,"speed":1,"volume":1,"muted":false,
                 "asset":{"asset_id":"src","source_in":1.0,"source_out":2.001}}
            ]
        }).to_string();
        std::fs::write(&path, &original).unwrap();
        let migrated = read_project(&path).unwrap();
        assert_eq!(migrated.tracks.len(), 2);
        let music = migrated.track("a").unwrap();
        assert!(music.locked && music.muted);
        assert_eq!(migrated.clips_on_lane("a", Lane::Audio)[0].start, 5);
        assert_eq!(
            migrated.clips_on_lane("v", Lane::Video)[0].asset.source_in,
            1.
        );
        write_document(&copy, &migrated).unwrap();
        assert_eq!(read_project(&copy).unwrap(), migrated);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn portable_copy_and_cover() {
        let folder = std::env::temp_dir().join(format!(
            "mircut-portable-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&folder).unwrap();
        let fixture = veditor_media::tests_fixture();
        let mut d = Document {
            width: 320,
            height: 240,
            ..Default::default()
        };
        d.tracks.push(crate::timeline::fresh_file_track(&d, &mut 0));
        let id = d.tracks[0].id.clone();
        d.assets.push(Asset {
            id: "v".into(),
            path: fixture.to_string_lossy().into_owned(),
            has_video: true,
            has_audio: true,
            duration_secs: 3.,
            name: None,
            width: None,
            height: None,
            fps: None,
            tags: vec![],
            size_bytes: 0,
        });
        for (name, lane) in [("video", Lane::Video), ("audio", Lane::Audio)] {
            d.clips.push(Clip {
                id: name.into(),
                asset: AssetRef {
                    asset_id: "v".into(),
                    source_in: 0.,
                    source_out: 1.,
                },
                track_id: id.clone(),
                start: 10,
                duration: 30,
                speed: 1.,
                volume: 1.,
                lane: Some(lane),
                muted: false,
                text: None,
                fx: Default::default(),
            });
        }
        let archive = collect_into(d.clone(), &folder).unwrap();
        let moved = folder.join("已移动");
        std::fs::rename(archive.parent().unwrap(), &moved).unwrap();
        let mut reopened = read_project(&moved.join("MirCut.json")).unwrap();
        let path = PathBuf::from(&reopened.assets[0].path);
        assert!(path.is_file());
        assert_eq!(reopened.clips, d.clips);
        let out = folder.join("封面.png");
        cover(reopened.clone(), 40, &out).unwrap();
        assert!(out.metadata().unwrap().len() > 100);
        assert!(cover(reopened.clone(), 10, &out).is_err());
        let params = veditor_export::ExportParams {
            out_path: folder.join("成片.mp4"),
            width: 320,
            height: 240,
            ..Default::default()
        };
        veditor_export::run_export(&veditor_export::compile_ffmpeg_cmd(&reopened, &params))
            .unwrap();
        std::fs::rename(&path, folder.join(path.file_name().unwrap())).unwrap();
        let mut next = reopened.clone();
        assert_eq!(relink(&mut next, &folder).unwrap(), (1, 0));
        let mut cmd = Relink(next);
        cmd.apply(&mut reopened);
        assert!(std::path::Path::new(&reopened.assets[0].path).exists());
        cmd.undo(&mut reopened);
        assert_eq!(PathBuf::from(&reopened.assets[0].path), path);
        assert!(write_document(&moved, &d).is_err());
        assert!(moved.join("MirCut.json").exists());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
