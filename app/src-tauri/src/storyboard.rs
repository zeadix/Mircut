//! 分镜只投影主轨。先验证完整计划，再提交单个可撤销操作。
use crate::state::AppState;
use crate::state::EditorState as State;
use crate::timeline::{fresh_file_track, is_animated_gif, next_typed_clip_id};
use veditor_core::{
    AddClip, AddTrack, AssetRef, Clip, Command, Compound, Document, Lane, MoveClip, RemoveClip,
    SetClipRange, TrackKind,
};

pub(crate) fn main_track(doc: &Document) -> Option<&veditor_core::Track> {
    doc.main_picture_track().or_else(|| {
        doc.tracks.iter().rev().find(|t| {
            t.kind == TrackKind::File && !t.hidden && doc.clips_on_track(&t.id).is_empty()
        })
    })
}

pub(crate) fn append(doc: &Document, ids: Vec<String>) -> Result<(Compound, String), String> {
    let mut commands: Vec<Box<dyn Command>> = vec![];
    let mut seq = doc.clips.len();
    let track = match main_track(doc) {
        Some(t) if t.locked || !t.video_on || t.kind != TrackKind::File => {
            return Err("请在时间轴中检查主轨类型、锁定和可见性".into())
        }
        Some(t) => t.id.clone(),
        None => {
            let track = fresh_file_track(doc, &mut seq);
            let id = track.id.clone();
            commands.push(Box::new(AddTrack { track }));
            id
        }
    };
    let mut cursor = doc
        .clips
        .iter()
        .filter(|c| c.track_id == track)
        .map(|c| c.start + c.duration)
        .max()
        .unwrap_or(0);
    let mut first = None;
    for aid in ids {
        let asset = doc.asset(&aid).ok_or("素材已移除")?;
        if !asset.has_video || asset.path.starts_with("text://") {
            return Err("请选择视频或图片".into());
        }
        let still = !asset.has_audio && asset.duration_secs < 0.2 && !is_animated_gif(&asset.path);
        let seconds = if still { 3.0 } else { asset.duration_secs };
        let duration =
            (seconds * doc.timebase.num as f64 / doc.timebase.den.max(1) as f64).round() as i64;
        if duration <= 0 {
            return Err("素材时长无效".into());
        }
        for lane in [Lane::Video, Lane::Audio] {
            if lane == Lane::Audio && !asset.has_audio {
                continue;
            }
            let prefix = if still {
                "img"
            } else if lane == Lane::Audio {
                "a"
            } else {
                "v"
            };
            let id = next_typed_clip_id(doc, prefix, &mut seq);
            first.get_or_insert(id.clone());
            commands.push(Box::new(AddClip {
                clip: Clip {
                    id,
                    track_id: track.clone(),
                    start: cursor,
                    duration,
                    asset: AssetRef {
                        asset_id: aid.clone(),
                        source_in: 0.,
                        source_out: asset.duration_secs,
                    },
                    speed: if still { 0. } else { 1. },
                    volume: 1.,
                    muted: false,
                    lane: Some(lane),
                    fx: Default::default(),
                    text: None,
                },
            }));
        }
        cursor += duration;
    }
    Ok((
        Compound::new("追加分镜", commands),
        first.ok_or("请选择素材")?,
    ))
}

#[tauri::command]
pub(crate) fn append_shots(
    asset_ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let mut inner = state.inner.lock().unwrap();
    let (command, id) = append(&inner.doc, asset_ids)?;
    inner.exec(Box::new(command));
    Ok(id)
}

// order 是改动后的片段 id 与帧数，未包含的镜头从工程移除。expected 防止基于陈旧列表提交。
type Shot = (String, i64);
#[cfg(test)]
fn arrange(doc: &Document, expected: Vec<Shot>, order: Vec<Shot>) -> Result<Compound, String> {
    arrange_from(doc, expected, order, Default::default())
}

fn arrange_from(
    doc: &Document,
    expected: Vec<Shot>,
    order: Vec<Shot>,
    mut offsets: std::collections::BTreeMap<String, i64>,
) -> Result<Compound, String> {
    let track = main_track(doc).ok_or("无主轨")?;
    let advanced = "工程包含关联轨道、间隙或特效，请在时间轴中调整";
    if track.locked
        || track.kind != TrackKind::File
        || !doc.transitions.is_empty()
        || !doc.subtitles.cues.is_empty()
        || !doc.markers.is_empty()
        || !doc.image_overlays.is_empty()
        || !doc.text_overlays.is_empty()
        || doc
            .clips
            .iter()
            .any(|c| c.track_id != track.id || c.text.is_some())
    {
        return Err(advanced.into());
    }
    let mut shots: Vec<_> = doc
        .clips
        .iter()
        .filter(|c| c.lane != Some(Lane::Audio))
        .collect();
    shots.sort_by_key(|c| c.start);
    if shots
        .iter()
        .map(|c| (c.id.clone(), c.duration))
        .ne(expected)
    {
        return Err("时间轴已变化，请重新操作".into());
    }
    let mut groups = std::collections::BTreeMap::new();
    let mut cursor = 0;
    for c in shots {
        if c.start != cursor {
            return Err(advanced.into());
        }
        cursor += c.duration;
        groups.insert(c.id.clone(), vec![c]);
    }
    for a in doc.clips.iter().filter(|c| c.lane == Some(Lane::Audio)) {
        let pair = groups
            .values_mut()
            .find(|g| {
                g.len() == 1
                    && g[0].start == a.start
                    && g[0].duration == a.duration
                    && g[0].asset.asset_id == a.asset.asset_id
            })
            .ok_or(advanced)?;
        pair.push(a);
    }
    let mut commands: Vec<Box<dyn Command>> = vec![];
    cursor = 0;
    for (id, len) in order {
        let offset = offsets.remove(&id).unwrap_or_default();
        for clip in groups.remove(&id).ok_or("镜头重复或不存在")? {
            if len < 1 || len > clip.duration || offset < 0 || offset > clip.duration - len {
                return Err("片段长度无效".into());
            }
            if len != clip.duration {
                if !clip.fx.speed.keyframes.is_empty()
                    || (offset > 0 && (clip.speed <= 0. || crate::transcript::time_effects(clip)))
                {
                    return Err(advanced.into());
                }
                commands.push(Box::new(SetClipRange::new(
                    clip.id.clone(),
                    cursor,
                    len,
                    doc.timebase.secs(offset) * clip.speed,
                )));
            } else if cursor != clip.start {
                commands.push(Box::new(MoveClip::new(
                    clip.id.clone(),
                    cursor,
                    track.id.clone(),
                )));
            }
        }
        cursor += len;
    }
    if !offsets.is_empty() {
        return Err("入点对应的镜头不存在".into());
    }
    for c in groups.into_values().flatten() {
        commands.push(Box::new(RemoveClip::new(c.id.clone())))
    }
    Ok(Compound::new("调整分镜", commands))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // 兼容现有 Tauri IPC 参数
pub(crate) fn arrange_shots(
    expected: Vec<Shot>,
    order: Vec<Shot>,
    revision: Option<String>,
    music_id: Option<String>,
    preview: Option<bool>,
    canvas: Option<(u32, u32)>,
    offsets: Option<std::collections::BTreeMap<String, i64>>,
    state: State<'_, AppState>,
) -> Result<Option<Document>, String> {
    let mut inner = state.inner.lock().unwrap();
    if let Some(version) = revision.as_ref() {
        crate::rough_cut::check_revision(&inner, version)?;
    }
    let total = order.iter().map(|(_, len)| *len).sum();
    let mut cmd = arrange_from(&inner.doc, expected, order, offsets.unwrap_or_default())?;
    if let Some(id) = music_id {
        cmd = crate::rough_cut::with_music(&inner.doc, cmd, &id, total)?;
    }
    if let Some((w, h)) = canvas {
        if !matches!((w, h), (1080, 1920) | (1920, 1080) | (1080, 1080)) {
            return Err("不支持的画幅".into());
        }
        if (w, h) != (inner.doc.width, inner.doc.height) {
            cmd = Compound::new(
                "调整短版与画幅",
                vec![Box::new(cmd), Box::new(CanvasSize(w, h))],
            );
        }
    }
    if preview.unwrap_or(false) {
        let mut draft = inner.doc.clone();
        drop(inner);
        cmd.apply(&mut draft);
        return Ok(Some(draft));
    }
    inner.exec(Box::new(cmd));
    Ok(None)
}

pub struct CanvasSize(pub u32, pub u32);
impl Command for CanvasSize {
    fn label(&self) -> &str {
        "画布尺寸"
    }
    fn apply(&mut self, d: &mut Document) {
        std::mem::swap(&mut self.0, &mut d.width);
        std::mem::swap(&mut self.1, &mut d.height)
    }
    fn undo(&mut self, d: &mut Document) {
        self.apply(d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn story_with_audio() -> (Document, String) {
        let mut doc = Document::default();
        doc.assets.push(veditor_core::Asset {
            id: "a".into(),
            path: "a.mp4".into(),
            has_audio: true,
            has_video: true,
            duration_secs: 3.,
            width: None,
            height: None,
            name: None,
            fps: None,
            tags: vec![],
            size_bytes: 0,
        });
        let (mut add, id) = append(&doc, vec!["a".into()]).unwrap();
        add.apply(&mut doc);
        (doc, id)
    }

    #[test]
    fn precision_split_and_story_reorder_share_history() {
        use veditor_core::{CommandStack, SplitClip};
        let (mut doc, id) = story_with_audio();
        let mut history = CommandStack::new();
        let commands = doc
            .clips
            .iter()
            .map(|c| Box::new(SplitClip::new(c.id.clone(), 30)) as Box<dyn Command>)
            .collect();
        history.execute(&mut doc, Box::new(Compound::new("分割片段", commands)));
        let right = format!("{id}-s30");
        let expected = vec![(id.clone(), 30), (right.clone(), 60)];
        let order = expected.iter().rev().cloned().collect();
        let edit = arrange(&doc, expected, order).unwrap();
        history.execute(&mut doc, Box::new(edit));
        let reopened: Document =
            serde_json::from_slice(&serde_json::to_vec(&doc).unwrap()).unwrap();
        let track = &main_track(&reopened).unwrap().id;
        for lane in [Lane::Video, Lane::Audio] {
            let clips = reopened.clips_on_lane(track, lane);
            assert_eq!(clips.len(), 2);
            assert_eq!(
                (clips[0].start, clips[0].duration, clips[0].asset.source_in),
                (0, 60, 1.)
            );
            assert_eq!(
                (clips[1].start, clips[1].duration, clips[1].asset.source_in),
                (60, 30, 0.)
            );
        }
        assert!(history.undo(&mut doc));
        assert_eq!(doc.clip(&right).unwrap().start, 30);
        assert!(history.undo(&mut doc));
        assert_eq!(doc.clips.len(), 2);
        assert!(doc.clips.iter().all(|c| c.start == 0 && c.duration == 90));
        assert!(history.redo(&mut doc));
        assert!(history.redo(&mut doc));
        assert_eq!(
            serde_json::to_value(doc).unwrap(),
            serde_json::to_value(reopened).unwrap()
        );
    }

    #[test]
    fn text_below_picture_does_not_take_over_story() {
        let (mut doc, id) = story_with_audio();
        let mut title = doc.clip(&id).unwrap().clone();
        let picture_id = title.track_id.clone();
        let mut track = doc.track(&picture_id).unwrap().clone();
        track.id = "title".into();
        title.id = "title1".into();
        title.track_id = track.id.clone();
        title.text = Some(serde_json::from_str(r#"{"content":"标题"}"#).unwrap());
        doc.tracks.push(track);
        doc.clips.push(title);
        assert_eq!(main_track(&doc).unwrap().id, picture_id);
        let (mut append_more, next) = append(&doc, vec!["a".into()]).unwrap();
        append_more.apply(&mut doc);
        assert_eq!(doc.clip(&next).unwrap().track_id, picture_id);
        assert_eq!(doc.clip(&next).unwrap().start, 90);
    }

    #[test]
    fn paired_story_roundtrip() {
        let mut d = Document::default();
        for (i, secs) in [3., 5.].iter().enumerate() {
            d.assets.push(veditor_core::Asset {
                id: i.to_string(),
                path: "test.mp4".into(),
                has_audio: true,
                has_video: true,
                duration_secs: *secs,
                width: None,
                height: None,
                name: None,
                fps: None,
                tags: vec![],
                size_bytes: 0,
            });
        }
        let (mut add, _) = append(&d, vec!["0".into(), "1".into()]).unwrap();
        add.apply(&mut d);
        let old: Vec<_> = d
            .clips
            .iter()
            .step_by(2)
            .map(|c| (c.id.clone(), c.duration))
            .collect();
        assert_eq!(d.clips.len(), 4);
        assert!(arrange(&d, vec![], vec![]).is_err());
        let mut edit = arrange(
            &d,
            old.clone(),
            vec![(old[1].0.clone(), 60), old[0].clone()],
        )
        .unwrap();
        edit.apply(&mut d);
        assert_eq!(
            d.clips
                .iter()
                .map(|c| (c.start, c.duration))
                .collect::<Vec<_>>(),
            vec![(60, 90), (60, 90), (0, 60), (0, 60)]
        );
        edit.undo(&mut d);
        assert_eq!(d.clips[3].start, 90);
        assert_eq!(d.clips[3].duration, 150);
        let mut highlight = arrange_from(
            &d,
            old.clone(),
            vec![old[0].clone(), (old[1].0.clone(), 60)],
            [(old[1].0.clone(), 45)].into(),
        )
        .unwrap();
        highlight.apply(&mut d);
        for c in &d.clips[2..] {
            assert_eq!(c.asset.source_in, 1.5);
            assert_eq!(c.asset.source_out, 3.5);
        }
        highlight.undo(&mut d);
        assert_eq!(d.clips[2].asset.source_in, 0.);
        assert!(
            arrange_from(&d, old.clone(), old.clone(), [(old[0].0.clone(), 1)].into()).is_err()
        );
        let mut music = d.assets[0].clone();
        music.has_video = false;
        music.id = "music".into();
        d.assets.push(music);
        let cut = arrange(&d, old.clone(), vec![(old[0].0.clone(), 45)]).unwrap();
        let mut music_edit = crate::rough_cut::with_music(&d, cut, "music", 45).unwrap();
        music_edit.apply(&mut d);
        assert_eq!(d.clips.len(), 3);
        assert_eq!(d.clips[2].duration, 45);
        assert_eq!(d.clips[2].asset.asset_id, "music");
        music_edit.undo(&mut d);
        assert_eq!(d.clips.len(), 4);
        assert_eq!(d.tracks.len(), 1);
        d.tracks[0].locked = true;
        assert!(arrange(&d, old, vec![]).is_err());
        add.undo(&mut d);
        assert!(d.clips.is_empty());
    }
}

#[test]
#[ignore = "需要带 flite 的 FFmpeg 和本地 Whisper base 模型"]
fn storyboard_whisper_mix() {
    use std::process::Command as Process;
    let root = std::env::temp_dir().join(format!("mircut-test-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let src = root.join("voice.mp4");
    let out = root.join("mix.wav");
    assert!(Process::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=s=160x90:d=4",
            "-f",
            "lavfi",
            "-i",
            "flite=text='Welcome to the beautiful city of London':voice=slt",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac"
        ])
        .arg(&src)
        .status()
        .unwrap()
        .success());
    let mut doc = Document::default();
    doc.assets.push(veditor_core::Asset {
        id: "voice".into(),
        path: src.to_string_lossy().into_owned(),
        has_audio: true,
        has_video: true,
        duration_secs: 4.,
        width: Some(160),
        height: Some(90),
        name: None,
        fps: Some(25.),
        tags: vec![],
        size_bytes: 0,
    });
    let (mut add, _) = append(&doc, vec!["voice".into()]).unwrap();
    add.apply(&mut doc);
    let args = crate::subtitles::story_audio(&doc, out.clone()).unwrap();
    veditor_export::run_export(&args).unwrap();
    let result = crate::subtitles::transcribe_media(
        &out,
        None,
        Some("ggml-base.bin".into()),
        Some("en".into()),
    )
    .unwrap();
    let text = result
        .segments
        .iter()
        .map(|s| s.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    println!("Whisper: {text}");
    assert!(text.to_lowercase().contains("london"));
    doc.clips[1].muted = true;
    assert!(crate::subtitles::timeline_audio(&doc, out.clone()).is_err());
    std::fs::remove_file(src).unwrap();
    std::fs::remove_file(out).unwrap();
    std::fs::remove_dir(root).unwrap();
}

#[test]
fn music_cut_exports_and_undoes() {
    use std::process::Command as Process;
    if Process::new("ffmpeg").arg("-version").output().is_err() {
        return;
    }
    let dir = std::env::temp_dir().join(format!("mircut-music-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let src = dir.join("scene.mp4");
    let music = dir.join("music.wav");
    assert!(Process::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=320x180:d=2:r=30",
            "-c:v",
            "mpeg4"
        ])
        .arg(&src)
        .status()
        .unwrap()
        .success());
    assert!(Process::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=3",
            "-af",
            "volume='if(lt(mod(t,0.5),0.1),1,0)':eval=frame"
        ])
        .arg(&music)
        .status()
        .unwrap()
        .success());
    let beats = crate::rhythm::rhythm_map(music.to_string_lossy().into_owned())
        .unwrap()
        .beats;
    assert!(beats.len() >= 3, "beats: {beats:?}");
    let mut doc = Document::default();
    for (id, path, video, duration) in [("scene", &src, true, 2.), ("music", &music, false, 3.)] {
        doc.assets.push(veditor_core::Asset {
            id: id.into(),
            path: path.to_string_lossy().into_owned(),
            has_audio: !video,
            has_video: video,
            duration_secs: duration,
            width: video.then_some(320),
            height: video.then_some(180),
            name: None,
            fps: video.then_some(30.),
            tags: vec![],
            size_bytes: 0,
        });
    }
    let (mut add, _) = append(&doc, vec!["scene".into(), "scene".into()]).unwrap();
    add.apply(&mut doc);
    let original = doc.clone();
    let expected: Vec<_> = doc
        .clips
        .iter()
        .map(|c| (c.id.clone(), c.duration))
        .collect();
    let cut = doc.timebase.ticks(
        beats
            .iter()
            .copied()
            .find(|t| *t > 0.9 && *t < 1.5)
            .unwrap(),
    );
    let order = vec![
        (expected[0].0.clone(), cut),
        (expected[1].0.clone(), 60 - cut),
    ];
    let mut cmd =
        crate::rough_cut::with_music(&doc, arrange(&doc, expected, order).unwrap(), "music", 60)
            .unwrap();
    cmd.apply(&mut doc);
    let reopened: Document = serde_json::from_slice(&serde_json::to_vec(&doc).unwrap()).unwrap();
    // Music-only exports must not feed song lyrics into quick captions.
    assert!(crate::subtitles::story_audio(&reopened, dir.join("voice.wav")).is_err());
    let params = veditor_export::ExportParams {
        out_path: dir.join("cut.mp4"),
        width: 320,
        height: 180,
        ..Default::default()
    };
    let out = veditor_export::run_export(&veditor_export::compile_ffmpeg_cmd(&reopened, &params))
        .unwrap();
    let info = veditor_media::probe(&out).unwrap();
    assert!(info.audio().is_some() && info.video().is_some());
    assert!((info.duration_secs().unwrap() - 2.).abs() < 0.035);
    let peaks = veditor_media::waveform(&out, 50).unwrap().peaks;
    assert!(peaks.iter().any(|p| *p > 0.01));
    cmd.undo(&mut doc);
    assert_eq!(doc, original);
    for path in [src, music, out] {
        std::fs::remove_file(path).unwrap();
    }
    std::fs::remove_dir(dir).unwrap();
}
