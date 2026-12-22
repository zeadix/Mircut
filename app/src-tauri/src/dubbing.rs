//! 每条字幕生成独立试听文件。只允许将本进程生成且对应同一工程版本的文件上轨。
use crate::state::AppState;
use crate::state::EditorState as State;
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use veditor_core::{
    AddClip, AddTrack, Asset, AssetRef, Clip, Command, Compound, Document, Lane, SubtitleCue,
};

struct Take {
    revision: String,
    index: usize,
    asset: Asset,
    ticks: i64,
}
static TAKES: LazyLock<Mutex<HashMap<String, Take>>> = LazyLock::new(Default::default);
static COUNTER: AtomicU64 = AtomicU64::new(0);

fn seconds(path: &Path) -> Result<f64, String> {
    veditor_media::probe(path)
        .map_err(|e| e.to_string())?
        .duration_secs()
        .filter(|v| *v > 0.)
        .ok_or("配音文件为空".into())
}
fn fit(path: &Path, limit: f64) -> Result<(f64, f64), String> {
    let length = seconds(path)?;
    if length <= limit {
        return Ok((length, 1.));
    }
    let speed = (length / limit * 1.025).min(1.35);
    let too_long = format!("原声长 {length:.1} 秒，字幕仅 {limit:.1} 秒，请精简文字或延长字幕");
    if length / limit > 1.35 {
        return Err(too_long);
    }
    let tmp = path.with_extension("fit.wav");
    let result = std::process::Command::new("ffmpeg")
        .args(["-v", "error", "-nostdin", "-y", "-i"])
        .arg(path)
        .args(["-af", &format!("atempo={speed:.6}")])
        .arg(&tmp)
        .status();
    let fitted = (|| {
        if !result.is_ok_and(|s| s.success()) {
            return Err("语速调整失败，请检查 FFmpeg".into());
        }
        let duration = seconds(&tmp)?;
        if duration > limit {
            return Err(too_long);
        }
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
        Ok((duration, speed))
    })();
    let _ = std::fs::remove_file(tmp);
    fitted
}

fn window(cues: &[SubtitleCue], index: usize) -> Result<(&SubtitleCue, i64), String> {
    let cue = cues.get(index).ok_or("字幕已变化")?;
    let mut end = cue.end;
    for (i, c) in cues.iter().enumerate() {
        if i == index || c.text.trim().is_empty() {
            continue;
        }
        if c.start == cue.start {
            return Err("存在同一时间开始的字幕，请先合并或错开".into());
        }
        if c.start > cue.start {
            end = end.min(c.start)
        }
    }
    if cue.start < 0 || end <= cue.start || cue.text.trim().is_empty() {
        return Err("请检查字幕文字和时间".into());
    }
    Ok((cue, end - cue.start))
}

#[tauri::command(async)]
pub(crate) fn dub_line(
    state: State<'_, AppState>,
    revision: String,
    index: usize,
    expected: SubtitleCue,
    voice: String,
) -> Result<serde_json::Value, String> {
    let (text, tb, span) = {
        let inner = state.inner.lock().unwrap();
        crate::rough_cut::check_revision(&inner, &revision)
            .map_err(|_| "工程已更改，请重新打开字幕配音")?;
        let (cue, span) = window(&inner.doc.subtitles.cues, index)?;
        if *cue != expected {
            return Err("工程已更改，请重新打开字幕配音".into());
        }
        (
            cue.text.split_whitespace().collect::<Vec<_>>().join(" "),
            inner.doc.timebase,
            span,
        )
    };
    let id = format!(
        "dub-{}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let tts = veditor_ai::Tts {
        engine: "piper".into(),
        out_dir: state.inner.lock().unwrap().generated_dir("dubbing")?,
        voice: Some(crate::ai::voice_file(Some(&voice))?),
    };
    let path = tts.synthesize(&text, &id).map_err(|e| e.to_string())?;
    let (duration, speed) = fit(&path, tb.secs(span)).inspect_err(|_| {
        let _ = std::fs::remove_file(&path);
    })?;
    let ticks = ((duration * tb.fps()).ceil() as i64).clamp(1, span);
    let asset = Asset {
        id: id.clone(),
        path: path.to_string_lossy().into_owned(),
        duration_secs: duration,
        has_video: false,
        has_audio: true,
        width: None,
        height: None,
        fps: None,
        name: Some(format!(
            "配音 {} · {}",
            index + 1,
            text.chars().take(16).collect::<String>()
        )),
        tags: vec!["字幕配音".into(), format!("字幕原文:{}", expected.text)],
        size_bytes: path.metadata().map(|m| m.len()).unwrap_or_default(),
    };
    let response = serde_json::json!({"id":id,"path":asset.path,"duration":duration,"speed":speed});
    TAKES.lock().unwrap().insert(
        id,
        Take {
            revision,
            index,
            asset,
            ticks,
        },
    );
    Ok(response)
}

#[tauri::command]
pub(crate) fn discard_dub(ids: Vec<String>) {
    let mut takes = TAKES.lock().unwrap();
    for id in ids {
        if let Some(t) = takes.remove(&id) {
            let _ = std::fs::remove_file(t.asset.path);
        }
    }
}

struct VoiceAsset(Asset);
impl Command for VoiceAsset {
    fn label(&self) -> &str {
        "导入配音"
    }
    fn apply(&mut self, d: &mut Document) {
        d.assets.push(self.0.clone());
    }
    fn undo(&mut self, d: &mut Document) {
        d.assets.retain(|a| a.id != self.0.id);
    }
}
fn build(doc: &Document, lines: &[&Take]) -> Result<Compound, String> {
    if lines.is_empty() {
        return Err("请先生成配音".into());
    }
    let mut seq = doc.clips.len();
    let mut track = crate::timeline::fresh_file_track(doc, &mut seq);
    track.name = "字幕配音".into();
    let track_id = track.id.clone();
    let mut commands: Vec<Box<dyn Command>> = Vec::new();
    let mut created = false;
    let mut used = std::collections::HashSet::new();
    for t in lines {
        let (cue, span) = window(&doc.subtitles.cues, t.index)?;
        if !used.insert(t.index)
            || doc.asset(&t.asset.id).is_some()
            || t.ticks > span
            || !Path::new(&t.asset.path).is_file()
        {
            return Err("配音重复或文件已失效，请重新生成".into());
        }
        let existing: Vec<_> = doc
            .clips
            .iter()
            .filter(|c| c.start == cue.start && voice(doc, c))
            .collect();
        if existing.len() > 1 {
            return Err("同一时间有多段配音，请先整理配音轨".into());
        }
        let target = if let Some(old) = existing.first() {
            if doc.track(&old.track_id).is_none_or(|t| t.locked) {
                return Err("配音轨已锁定".into());
            }
            if doc.clips.iter().any(|c| {
                c.id != old.id
                    && c.track_id == old.track_id
                    && c.start < cue.start + t.ticks
                    && c.end() > cue.start
            }) {
                return Err("新配音会覆盖其他声音，请先缩短字幕".into());
            }
            commands.push(Box::new(veditor_core::RemoveClip::new(old.id.clone())));
            old.track_id.clone()
        } else {
            if !created {
                commands.push(Box::new(AddTrack {
                    track: track.clone(),
                }));
                created = true;
            }
            track_id.clone()
        };
        commands.push(Box::new(VoiceAsset(t.asset.clone())));
        commands.push(Box::new(AddClip {
            clip: Clip {
                id: crate::timeline::next_typed_clip_id(doc, "a", &mut seq),
                track_id: target,
                start: cue.start,
                duration: t.ticks,
                asset: AssetRef {
                    asset_id: t.asset.id.clone(),
                    source_in: 0.,
                    source_out: t.asset.duration_secs,
                },
                speed: 1.,
                volume: existing.first().map_or(1., |c| c.volume),
                muted: existing.first().is_some_and(|c| c.muted),
                lane: Some(Lane::Audio),
                fx: existing.first().map(|c| c.fx.clone()).unwrap_or_default(),
                text: None,
            },
        }));
    }
    Ok(Compound::new("字幕配音", commands))
}

#[tauri::command]
pub(crate) fn apply_dub(
    state: State<'_, AppState>,
    revision: String,
    ids: Vec<String>,
) -> Result<(), String> {
    let mut inner = state.inner.lock().unwrap();
    crate::rough_cut::check_revision(&inner, &revision)
        .map_err(|_| "工程已更改，请重新打开字幕配音")?;
    let mut takes = TAKES.lock().unwrap();
    let lines = ids
        .iter()
        .map(|id| {
            takes
                .get(id)
                .filter(|t| t.revision == revision)
                .ok_or("试听文件已失效")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let cmd = build(&inner.doc, &lines)?;
    for id in ids {
        takes.remove(&id);
    }
    drop(takes);
    inner.exec(Box::new(cmd));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn cue(start: i64, end: i64) -> SubtitleCue {
        SubtitleCue {
            start,
            end,
            text: "今天我们出发去看海。".into(),
        }
    }
    #[test]
    fn windows_respect_overlaps() {
        assert_eq!(window(&[cue(10, 80), cue(60, 110)], 0).unwrap().1, 50);
        assert!(window(&[cue(10, 41), cue(10, 80)], 1).is_err());
        assert!(window(&[cue(10, 9)], 0).is_err());
    }
    #[test]
    #[ignore = "需要本地 Piper、华燕音色和 FFmpeg"]
    fn local_chinese_dub() {
        let dir = std::env::temp_dir().join(format!("mir-dubbing-{}", std::process::id()));
        let model = crate::ai::voice_file(Some("piper-zh_CN-huayan-medium")).unwrap();
        let engine = veditor_ai::Tts {
            engine: "piper".into(),
            voice: Some(model),
            out_dir: dir.clone(),
        };
        let mut doc = Document::default();
        doc.subtitles.cues = vec![cue(15, 120), cue(130, 245)];
        let original = serde_json::to_string(&doc).unwrap();
        let mut lines = vec![];
        for (i, c) in doc.subtitles.cues.iter().enumerate() {
            let id = format!("test-{i}");
            let path = engine.synthesize(&c.text, &id).unwrap();
            let length = seconds(&path).unwrap();
            assert!(fit(&path, length / 2.).is_err());
            let (duration, speed) =
                fit(&path, if i == 0 { length / 1.12 } else { length + 1. }).unwrap();
            assert_eq!(speed > 1., i == 0);
            lines.push(Take {
                index: i,
                ticks: doc.timebase.ticks(duration),
                revision: String::new(),
                asset: Asset {
                    id,
                    path: path.to_string_lossy().into_owned(),
                    duration_secs: duration,
                    has_audio: true,
                    has_video: false,
                    width: None,
                    height: None,
                    name: None,
                    fps: None,
                    tags: vec!["字幕配音".into(), format!("字幕原文:{}", c.text)],
                    size_bytes: 0,
                },
            });
        }
        assert!(build(&doc, &[&lines[0], &lines[0]]).is_err());
        let mut cmd = build(&doc, &[&lines[0], &lines[1]]).unwrap();
        cmd.apply(&mut doc);
        assert_eq!(
            doc.clips.iter().map(|c| c.start).collect::<Vec<_>>(),
            [15, 130]
        );
        assert_eq!(doc.assets.len(), 2);
        cmd.undo(&mut doc);
        assert_eq!(serde_json::to_string(&doc).unwrap(), original);
        cmd.apply(&mut doc);
        assert_eq!(doc.clips.len(), 2);
        // Replacing one line must not disturb the other take or its alignment.
        let prior = doc.clone();
        let mut asset = lines[0].asset.clone();
        asset.id = "replacement".into();
        let updated = Take {
            index: 0,
            asset,
            ticks: lines[0].ticks,
            revision: String::new(),
        };
        let mut replace = build(&doc, &[&updated]).unwrap();
        replace.apply(&mut doc);
        assert_eq!(doc.clips.len(), 2);
        assert!(doc.clips.contains(&prior.clips[1]));
        assert!(doc
            .clips
            .iter()
            .any(|c| c.start == 15 && c.asset.asset_id == "replacement"));
        replace.undo(&mut doc);
        assert_eq!(doc, prior);
        let mix = dir.join("mix.wav");
        let args = crate::subtitles::timeline_audio(&doc, mix.clone()).unwrap();
        veditor_export::run_export(&args).unwrap();
        let decode = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&mix)
            .args(["-ar", "16000", "-ac", "1", "-f", "s16le", "-"])
            .output()
            .unwrap();
        assert!(decode.status.success());
        let audible = |start: i64, end: i64| {
            let offset = |tick| (doc.timebase.secs(tick) * 16000.).round() as usize * 2;
            decode.stdout[offset(start)..offset(end)]
                .as_chunks::<2>()
                .0
                .iter()
                .any(|v| i16::from_le_bytes([v[0], v[1]]).unsigned_abs() > 500)
        };
        assert!(!audible(0, 14));
        assert!(audible(15, 45));
        assert!(!audible(100, 129));
        assert!(audible(130, 160));
        std::fs::remove_file(mix).unwrap();
        for line in lines {
            std::fs::remove_file(line.asset.path).unwrap();
        }
        std::fs::remove_dir(dir).unwrap();
    }
}

pub(crate) fn voice(doc: &Document, c: &Clip) -> bool {
    c.lane == Some(Lane::Audio)
        && doc
            .asset(&c.asset.asset_id)
            .is_some_and(|a| a.tags.iter().any(|t| t == "字幕配音"))
}

fn mix(doc: &Document, enable: bool) -> Result<Option<Compound>, String> {
    if enable
        && !doc.clips.iter().any(|c| {
            voice(doc, c)
                && !c.muted
                && c.volume > 0.
                && doc
                    .track(&c.track_id)
                    .is_some_and(|t| !t.muted && t.audio_on)
        })
    {
        return Err("请先添加或取消静音一段字幕配音".into());
    }
    let mut edits: Vec<Box<dyn Command>> = vec![];
    let mut eligible = false;
    for c in &doc.clips {
        if c.lane != Some(Lane::Audio)
            || voice(doc, c)
            || !doc
                .track(&c.track_id)
                .is_some_and(|t| !t.locked && (!enable || (!t.muted && t.audio_on && !c.muted)))
        {
            continue;
        }
        eligible = true;
        if c.fx.duck_voice != enable {
            let mut fx = c.fx.clone();
            fx.duck_voice = enable;
            edits.push(Box::new(veditor_core::SetFx::new(c.id.clone(), fx)));
        }
    }
    if !eligible {
        return Err("请先添加可用的配乐或原声，锁定和静音轨道会跳过".into());
    }
    Ok((!edits.is_empty()).then(|| Compound::new("旁白降音", edits)))
}

#[tauri::command]
pub(crate) fn voice_mix(
    state: State<'_, AppState>,
    revision: String,
    enable: bool,
    preview: bool,
) -> Result<Document, String> {
    let mut inner = state.inner.lock().unwrap();
    crate::rough_cut::check_revision(&inner, &revision)?;
    if let Some(mut edit) = mix(&inner.doc, enable)? {
        if preview {
            let mut draft = inner.doc.clone();
            edit.apply(&mut draft);
            return Ok(draft);
        }
        inner.exec(Box::new(edit));
    }
    Ok(inner.doc.clone())
}
