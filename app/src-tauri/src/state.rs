//! 应用状态:AppState/Inner(文档、命令栈、双渲染引擎、自动快照)。
use veditor_core::{Clip, Command, CommandStack, Document, Track, TrackKind};
use veditor_render::{ProxyRenderer, Renderer};

// 桌面 IPC 仍由 Tauri 注入托管状态。原生命令也可在隔离的草稿上复用。
pub(crate) struct EditorState<'a, T>(pub &'a T);
impl<T> Clone for EditorState<'_, T> {
    fn clone(&self) -> Self {
        Self(self.0)
    }
}
impl<T> std::ops::Deref for EditorState<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        self.0
    }
}
impl<'a, 'de: 'a, T: Send + Sync + 'static, R: tauri::Runtime> tauri::ipc::CommandArg<'de, R>
    for EditorState<'a, T>
{
    fn from_command(cmd: tauri::ipc::CommandItem<'de, R>) -> Result<Self, tauri::ipc::InvokeError> {
        let state: tauri::State<'a, T> = tauri::ipc::CommandArg::from_command(cmd)?;
        Ok(Self(state.inner()))
    }
}

#[derive(Default)]
pub(crate) struct AppState {
    pub(crate) inner: std::sync::Mutex<Inner>,
}

#[derive(Default)]
pub(crate) struct Inner {
    pub(crate) isolated: bool,
    pub(crate) saved_revision: Option<String>,
    pub(crate) generated: Option<std::path::PathBuf>,
    pub(crate) doc: Document,
    pub(crate) stack: CommandStack,
    pub(crate) renderer: Option<ProxyRenderer>,
    /// 实时引擎(v1.1):播放时用,管道帧流。
    pub(crate) realtime: Option<veditor_render::RealtimeRenderer>,
    /// 当前渲染模式。
    pub(crate) render_mode: RenderMode,
    /// 首次 get_document 后 realtime 已同步。
    pub(crate) rt_synced: bool,
    pub(crate) snapshot_failed: std::sync::atomic::AtomicBool,
    /// 项目文件路径(保存后有效)。
    pub(crate) project_path: Option<std::path::PathBuf>,
}

#[derive(Default, Clone, Copy, PartialEq)]
pub(crate) enum RenderMode {
    #[default]
    Proxy,
    Realtime,
}

pub(crate) fn autosave_path() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
        .join(".veditor/autosave.json")
}

pub(crate) fn recent_path() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
        .join(".veditor/recent.json")
}

pub(crate) fn load_recent() -> Vec<String> {
    std::fs::read_to_string(recent_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

pub(crate) fn push_recent(path: &str) {
    let mut v = load_recent();
    v.retain(|p| p != path);
    v.insert(0, path.to_string());
    v.truncate(10);
    if let Some(parent) = recent_path().parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(&v) {
        let _ = std::fs::write(recent_path(), json);
    }
}

/// File 轨块级修正项。
#[derive(Debug, Clone)]
pub(crate) enum FileFixup {
    Move { id: String, start: i64 },
}

/// File 轨块级修正(就地应用到 doc):
/// 1) 只组合区间完全相同的音视频,旧工程不猜测配对;
/// 2) 块按起点排序扫描,与前一块重叠的块级联右移(视频+音频一起移动,保持配对)。
///
/// anchor_ids 中的块位置固定不动(被移动/新插入的块保位)。
/// 返回变更列表(供调用方生成可撤销命令或直接静默应用)。
pub(crate) fn file_track_fixup(
    doc: &mut Document,
    track_id: &str,
    anchor_ids: &[String],
) -> Vec<FileFixup> {
    let mut fixups: Vec<FileFixup> = Vec::new();
    if doc.track(track_id).map(|t| t.kind) != Some(TrackKind::File) {
        return fixups;
    }
    // 锚块优先匹配同次移动的原声，避免拖到同素材另一个剪点后串音。
    let mut used_audio = Vec::new();
    let mut blocks = Vec::new();
    for v in doc
        .clips
        .iter()
        .filter(|c| c.track_id == track_id && c.lane != Some(veditor_core::Lane::Audio))
    {
        let aid = doc
            .clips
            .iter()
            .find(|a| {
                a.track_id == track_id
                    && a.lane == Some(veditor_core::Lane::Audio)
                    && a.asset.asset_id == v.asset.asset_id
                    && a.start == v.start
                    && a.duration == v.duration
                    && anchor_ids.contains(&a.id) == anchor_ids.contains(&v.id)
                    && !used_audio.contains(&a.id)
            })
            .map(|a| a.id.clone());
        if let Some(id) = aid.as_ref() {
            used_audio.push(id.clone());
        }
        blocks.push((Some(v.id.clone()), aid, v.start, v.duration));
    }
    // 纯音频块:未被任何视频配对占用的音频 clip(视频块列表之外的独立块)
    for a in doc
        .clips
        .iter()
        .filter(|c| c.track_id == track_id && c.lane == Some(veditor_core::Lane::Audio))
    {
        if !used_audio.contains(&a.id) {
            blocks.push((None, Some(a.id.clone()), a.start, a.duration));
        }
    }
    blocks.sort_by_key(|(_, _, st, _)| *st);
    let is_anchor = |ids: &(Option<String>, Option<String>)| {
        ids.0
            .as_deref()
            .is_some_and(|v| anchor_ids.iter().any(|a| a == v))
            || ids
                .1
                .as_deref()
                .is_some_and(|v| anchor_ids.iter().any(|a| a == v))
    };
    let (anchor_start, anchor_end) = {
        let anchored: Vec<(i64, i64)> = blocks
            .iter()
            .filter(|(vid, aid, _, _)| is_anchor(&(vid.clone(), aid.clone())))
            .map(|(_, _, st, dur)| (*st, st + *dur))
            .collect();
        if anchored.is_empty() {
            (0i64, 0i64)
        } else {
            (
                anchored.iter().map(|(s, _)| *s).min().unwrap(),
                anchored.iter().map(|(_, e)| *e).max().unwrap(),
            )
        }
    };
    let mut placed_end: i64 = anchor_end;
    for (vid, aid, st, dur) in &blocks {
        if is_anchor(&(vid.clone(), aid.clone())) {
            continue; // 锚块保位(其末端已计入 placed_end)
        }
        if *st + *dur <= anchor_start && anchor_end > 0 {
            continue; // 完全在锚之前:原样保留
        }
        let ns = (*st).max(placed_end);
        if ns != *st {
            if let Some(v) = vid
                .as_deref()
                .and_then(|id| doc.clips.iter_mut().find(|c| c.id == id))
            {
                v.start = ns;
                fixups.push(FileFixup::Move {
                    id: vid.clone().unwrap(),
                    start: ns,
                });
            }
            if let Some(a) = aid
                .as_deref()
                .and_then(|id| doc.clips.iter_mut().find(|c| c.id == id))
            {
                a.start = ns;
                fixups.push(FileFixup::Move {
                    id: aid.clone().unwrap(),
                    start: ns,
                });
            }
        }
        placed_end = ns + dur;
    }
    fixups
}

/// 基于副本模拟计算 File 轨块级修正命令(不改动传入 doc)。
/// 返回命令列表(空 = 无需修正)。
pub(crate) fn file_track_fixup_commands(
    doc: &Document,
    track_id: &str,
    anchor_ids: &[String],
) -> Vec<Box<dyn Command>> {
    let mut sim = doc.clone();
    let fixups = file_track_fixup(&mut sim, track_id, anchor_ids);
    fixups
        .into_iter()
        .map(|f| match f {
            FileFixup::Move { id, start } => {
                Box::new(veditor_core::MoveClip::new(id, start, track_id.to_string()))
                    as Box<dyn Command>
            }
        })
        .collect()
}

impl Inner {
    pub(crate) fn generated_dir(&self, name: &str) -> Result<std::path::PathBuf, String> {
        match &self.generated {
            Some(folder) => Ok(folder.clone()),
            None => crate::ai::generated_dir(name),
        }
    }

    /// 磁吸推挤:对指定轨道消重叠(moved 保位),生成追加 MoveClip 命令。
    /// 返回是否有变更。
    pub(crate) fn schedule_track(&mut self, track_id: &str, moved_id: Option<&str>) -> bool {
        // File 轨按 lane 分别调度(视频块/音频块各自时序独立)
        let moved_lane = moved_id
            .and_then(|id| self.doc.clip(id))
            .and_then(|c| c.lane);
        let mut changed = false;
        let lanes: Vec<Option<veditor_core::Lane>> = match moved_lane {
            Some(_) => vec![moved_lane],
            None => vec![
                None,
                Some(veditor_core::Lane::Video),
                Some(veditor_core::Lane::Audio),
            ],
        };
        for lane in lanes {
            changed |= self.schedule_lane(track_id, lane, moved_id);
        }
        changed
    }

    pub(crate) fn schedule_lane(
        &mut self,
        track_id: &str,
        lane: Option<veditor_core::Lane>,
        moved_id: Option<&str>,
    ) -> bool {
        let on_track: Vec<&Clip> = self
            .doc
            .clips
            .iter()
            .filter(|c| c.track_id == track_id && c.lane == lane)
            .collect();
        if on_track.is_empty() {
            return false;
        }
        let sched: Vec<veditor_core::SchedClip> = on_track
            .iter()
            .map(|c| veditor_core::SchedClip {
                idx: 0, // 占位,下面重填
                start: c.start,
                duration: c.duration,
            })
            .collect();
        // 用 doc.clips 全量索引映射 idx -> clip_id
        let id_of: Vec<(String, i64, i64)> = on_track
            .iter()
            .map(|c| (c.id.clone(), c.start, c.duration))
            .collect();
        let sched: Vec<veditor_core::SchedClip> = sched
            .into_iter()
            .enumerate()
            .map(|(i, mut s)| {
                s.idx = i;
                s
            })
            .collect();
        let moved_idx = moved_id.and_then(|id| id_of.iter().position(|(cid, ..)| cid == id));
        let changes = veditor_core::resolve_overlaps(&sched, moved_idx);
        if changes.is_empty() {
            return false;
        }
        for (i, new_start) in changes {
            let cid = id_of[i].0.clone();
            self.exec(Box::new(veditor_core::MoveClip::new(
                cid,
                new_start,
                track_id.to_string(),
            )));
        }
        true
    }

    /// 全轨道整理(启动/打开工程恢复脏数据用,不进撤销栈)。
    /// File 轨:块级整理(音视频配对对齐 + 块重叠级联);
    /// 普通轨:lane 级贪心消重叠。
    #[cfg(test)]
    pub(crate) fn schedule_all_tracks_silent(&mut self) {
        let track_ids: Vec<String> = self.doc.tracks.iter().map(|t| t.id.clone()).collect();
        for tid in track_ids {
            if self.doc.track(&tid).map(|t| t.kind) == Some(TrackKind::File) {
                let _ = file_track_fixup(&mut self.doc, &tid, &[]);
                continue;
            }
            let on_track: Vec<(String, i64, i64)> = self
                .doc
                .clips
                .iter()
                .filter(|c| c.track_id == tid)
                .map(|c| (c.id.clone(), c.start, c.duration))
                .collect();
            if on_track.is_empty() {
                continue;
            }
            let sched: Vec<veditor_core::SchedClip> = on_track
                .iter()
                .enumerate()
                .map(|(i, (_, s, d))| veditor_core::SchedClip {
                    idx: i,
                    start: *s,
                    duration: *d,
                })
                .collect();
            let changes = veditor_core::resolve_overlaps(&sched, None);
            for (i, new_start) in changes {
                let cid = &on_track[i].0;
                if let Some(c) = self.doc.clips.iter_mut().find(|c| c.id == *cid) {
                    c.start = new_start;
                }
            }
        }
    }

    /// 快照失败不打断编辑，通过工程状态栏提示。
    pub(crate) fn autosave(&self) {
        #[cfg(not(test))]
        if !self.isolated {
            let path = autosave_path();
            let ok = path
                .parent()
                .is_some_and(|dir| std::fs::create_dir_all(dir).is_ok())
                && crate::project::write_document(&path, &self.doc).is_ok();
            self.snapshot_failed
                .store(!ok, std::sync::atomic::Ordering::Relaxed);
        }
    }

    pub(crate) fn ensure(&mut self) {
        if self.renderer.is_none() {
            // 恢复副本与手动打开共用解析、路径解析和迁移逻辑。
            if !self.isolated {
                if let Ok(restored) = crate::project::read_project(&autosave_path()) {
                    self.doc = restored;
                }
            }
            if self.doc.tracks.is_empty() {
                self.doc.tracks.push(Track {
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
            }
            // Track even changes to an empty project's settings before an update.
            if !self.isolated
                && self.project_path.is_none()
                && self.doc.assets.is_empty()
                && self.doc.clips.is_empty()
                && self.doc.subtitles.cues.is_empty()
            {
                self.saved_revision = crate::rough_cut::revision(self).ok();
            }
            let r = ProxyRenderer::new(
                self.doc.clone(),
                std::env::temp_dir().join("veditor-render-cache"),
            );
            // 实时引擎必须持有同一份文档(恢复 autosave 后否则永远黑屏)
            let mut rt = veditor_render::RealtimeRenderer::new();
            rt.invalidate(&self.doc);
            self.renderer = Some(r);
            self.realtime = Some(rt);
        }
    }

    /// 执行命令后同步渲染器文档(失效缓存)并自动快照。
    pub(crate) fn exec(&mut self, cmd: Box<dyn Command>) {
        {
            let Inner { doc, stack, .. } = self;
            stack.execute(doc, cmd);
        }
        let snapshot = self.doc.clone();
        if let Some(r) = self.renderer.as_mut() {
            r.invalidate(&snapshot);
        }
        if let Some(rt) = self.realtime.as_mut() {
            rt.invalidate(&snapshot);
        }
        self.autosave();
    }

    /// 同步双引擎文档。
    pub(crate) fn sync_renderers(&mut self) {
        let snapshot = self.doc.clone();
        if let Some(r) = self.renderer.as_mut() {
            r.invalidate(&snapshot);
        }
        if let Some(rt) = self.realtime.as_mut() {
            rt.invalidate(&snapshot);
        }
    }
}

pub(crate) fn reschedule_clip_track(inner: &mut Inner, clip_id: &str) {
    let tid = inner
        .doc
        .clip(clip_id)
        .map(|c| c.track_id.clone())
        .unwrap_or_default();
    if !tid.is_empty() {
        inner.schedule_track(&tid, Some(clip_id));
    }
}
