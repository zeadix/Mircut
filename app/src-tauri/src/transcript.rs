//! 按字幕区间波纹删除。试听和提交共用同一套帧级切分逻辑。
use crate::state::AppState;
use crate::state::EditorState as State;
use std::collections::BTreeSet;
use veditor_core::{Clip, Command, Document, Lane, Marker, SubtitleCue};

pub(crate) fn time_effects(c: &Clip) -> bool {
    let f = &c.fx;
    [
        &f.opacity,
        &f.scale,
        &f.rotate,
        &f.x_offset,
        &f.y_offset,
        &f.speed,
        &f.volume,
    ]
    .iter()
    .any(|a| !a.keyframes.is_empty())
        || f.audio_offset_secs != 0.
        || f.alpha_matting.is_some()
        || f.enter.is_some()
        || f.exit.is_some()
}

struct TranscriptEdit {
    clips: Vec<Clip>,
    cues: Vec<SubtitleCue>,
    markers: Vec<Marker>,
}
impl Command for TranscriptEdit {
    fn label(&self) -> &str {
        "按字幕剪辑"
    }
    fn apply(&mut self, doc: &mut Document) {
        std::mem::swap(&mut self.clips, &mut doc.clips);
        std::mem::swap(&mut self.cues, &mut doc.subtitles.cues);
        std::mem::swap(&mut self.markers, &mut doc.markers);
    }
    fn undo(&mut self, doc: &mut Document) {
        self.apply(doc)
    }
}

fn plan(
    doc: &Document,
    lines: &BTreeSet<usize>,
    gaps: &BTreeSet<usize>,
) -> Result<TranscriptEdit, String> {
    let cues = &doc.subtitles.cues;
    let end = doc.clips.iter().map(Clip::end).max().unwrap_or(0);
    if !doc.transitions.is_empty()
        || !doc.image_overlays.is_empty()
        || !doc.text_overlays.is_empty()
    {
        return Err("包含转场或叠层，请在时间轴中调整".into());
    }
    if lines.iter().chain(gaps).any(|&i| i >= cues.len()) || gaps.contains(&0) {
        return Err("字幕已变化，请重新打开".into());
    }
    let pad = doc.timebase.ticks(0.15);
    let mut ranges = Vec::new();
    for (i, c) in cues.iter().enumerate() {
        if c.start < 0 || c.end <= c.start || c.end > end || i > 0 && cues[i - 1].end > c.start {
            return Err("字幕重叠、顺序异常或超出时间轴，请先修正".into());
        }
        if gaps.contains(&i) {
            let last = cues[i - 1].end;
            if c.start - last < doc.timebase.ticks(0.8) || c.start - last <= 2 * pad {
                return Err("字幕间隔太短".into());
            }
            ranges.push((last + pad, c.start - pad));
        }
        if lines.contains(&i) {
            ranges.push((c.start, c.end))
        }
    }
    if ranges.is_empty() {
        return Err("请选择要剪掉的区间".into());
    }
    // 前缀和让长字幕列表的时间映射保持对数复杂度。
    let mut removed = vec![0];
    for &(start, stop) in &ranges {
        removed.push(removed.last().unwrap() + (stop - start))
    }
    let map = |t: i64| {
        let i = ranges.partition_point(|&(_, b)| b <= t);
        t - removed[i] - ranges.get(i).map_or(0, |&(a, _)| (t - a).max(0))
    };
    let mut clips = Vec::new();
    let mut seq = doc.clips.len();
    for c in &doc.clips {
        if c.end() <= ranges[0].0 {
            clips.push(c.clone());
            continue;
        }
        if doc.track(&c.track_id).is_none_or(|t| t.locked) {
            return Err("剪点后有锁定轨道，请先解锁".into());
        }
        let mut pos = c.start;
        let mut first = true;
        let begin = ranges.partition_point(|&(_, b)| b <= pos);
        for &(a, b) in ranges[begin..].iter().chain(std::iter::once(&(end, end))) {
            let stop = a.min(c.end());
            if stop > pos {
                let mut part = c.clone();
                part.start = map(pos);
                part.duration = stop - pos;
                if !first {
                    part.id = crate::timeline::next_typed_clip_id(
                        doc,
                        if c.lane == Some(Lane::Audio) {
                            "a"
                        } else {
                            "v"
                        },
                        &mut seq,
                    )
                }
                first = false;
                if part.duration != c.duration {
                    if time_effects(c) || c.text.is_some() {
                        return Err("切点与动画、变速曲线或文字片段相交，请在时间轴中处理".into());
                    }
                    if c.speed > 0. {
                        part.asset.source_in =
                            c.asset.source_in + doc.timebase.secs(pos - c.start) * c.speed;
                        part.asset.source_out =
                            part.asset.source_in + doc.timebase.secs(part.duration) * c.speed;
                    }
                    if pos > c.start {
                        part.fx.audio_fx.fade_in = 0.
                    }
                    if stop < c.end() {
                        part.fx.audio_fx.fade_out = 0.
                    }
                }
                clips.push(part);
            }
            pos = pos.max(b);
            if pos >= c.end() {
                break;
            }
        }
    }
    if clips.is_empty() {
        return Err("请至少保留一段素材".into());
    }
    let remaining = cues
        .iter()
        .enumerate()
        .filter(|(i, _)| !lines.contains(i))
        .map(|(_, c)| SubtitleCue {
            start: map(c.start),
            end: map(c.end),
            text: c.text.clone(),
        })
        .collect();
    let markers = doc
        .markers
        .iter()
        .filter(|m| !ranges.iter().any(|&(a, b)| a <= m.t && m.t < b))
        .map(|m| Marker {
            t: map(m.t),
            ..m.clone()
        })
        .collect();
    Ok(TranscriptEdit {
        clips,
        cues: remaining,
        markers,
    })
}

#[tauri::command]
pub(crate) fn cut_transcript(
    state: State<'_, AppState>,
    revision: String,
    expected: Vec<SubtitleCue>,
    lines: BTreeSet<usize>,
    gaps: BTreeSet<usize>,
    preview: bool,
) -> Result<Option<Document>, String> {
    let mut inner = state.inner.lock().unwrap();
    crate::rough_cut::check_revision(&inner, &revision)
        .map_err(|_| "工程已更改，请重新打开字幕剪辑")?;
    if inner.doc.subtitles.cues != expected {
        return Err("字幕已变化，请重新打开".into());
    }
    let mut edit = plan(&inner.doc, &lines, &gaps)?;
    if preview {
        let mut draft = inner.doc.clone();
        edit.apply(&mut draft);
        return Ok(Some(draft));
    }
    inner.exec(Box::new(edit));
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use veditor_core::{AssetRef, TrackKind};
    fn fixture() -> Document {
        let mut d = Document::default();
        let mut track = crate::timeline::fresh_file_track(&d, &mut 0);
        track.kind = TrackKind::File;
        d.tracks.push(track.clone());
        for (i, lane) in [Lane::Video, Lane::Audio].into_iter().enumerate() {
            d.clips.push(Clip {
                id: format!("c{i}"),
                track_id: track.id.clone(),
                start: 0,
                duration: 180,
                asset: AssetRef {
                    asset_id: "a".into(),
                    source_in: 1.,
                    source_out: 13.,
                },
                speed: 2.,
                volume: 1.,
                muted: false,
                lane: Some(lane),
                fx: Default::default(),
                text: None,
            })
        }
        d.subtitles.cues = [(0, 30), (30, 60), (120, 150)]
            .into_iter()
            .map(|(start, end)| SubtitleCue {
                start,
                end,
                text: "句子".into(),
            })
            .collect();
        d
    }
    #[test]
    fn cross_lane_cut_and_undo() {
        let mut d = fixture();
        let before = serde_json::to_string(&d).unwrap();
        let mut edit = plan(&d, &[1].into(), &[2].into()).unwrap();
        edit.apply(&mut d);
        assert_eq!(d.clips.len(), 6);
        for pair in d.clips.as_chunks::<3>().0 {
            assert_eq!(
                pair.iter()
                    .map(|c| (c.start, c.duration))
                    .collect::<Vec<_>>(),
                [(0, 30), (30, 5), (35, 65)]
            );
            assert!((pair[2].asset.source_in - 1. - 115. / 15.).abs() < 1e-6);
        }
        assert_eq!(d.subtitles.cues[1].start, 40);
        edit.undo(&mut d);
        assert_eq!(serde_json::to_string(&d).unwrap(), before);
    }
    #[test]
    fn blocked_edits() {
        let mut d = fixture();
        assert!(plan(&d, &[4].into(), &BTreeSet::new()).is_err());
        d.tracks[0].locked = true;
        assert!(plan(&d, &[1].into(), &BTreeSet::new()).is_err());
        d.tracks[0].locked = false;
        d.subtitles.cues[1].start = 10;
        assert!(plan(&d, &[1].into(), &BTreeSet::new()).is_err());
    }
    #[test]
    fn real_timeline_removes_picture_and_sound() {
        use std::process::Command as Process;
        let dir = std::env::temp_dir().join(format!("mv-transcript-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("three.mkv");
        let Ok(status)=Process::new("ffmpeg").args(["-v","error","-y","-f","lavfi","-i",
        "color=black:s=160x90:r=30:d=1[a];color=lime:s=160x90:r=30:d=1[b];color=blue:s=160x90:r=30:d=1[c];[a][b][c]concat=n=3:v=1:a=0",
        "-f","lavfi","-i",r"aevalsrc=0.6*sin(2*PI*440*t)*between(t\,1.1\,1.9):s=48000:d=3","-c:v","mpeg4","-c:a","pcm_s16le"]).arg(&file).status() else{return};
        assert!(status.success());
        let mut d = fixture();
        for c in &mut d.clips {
            c.duration = 90;
            c.speed = 1.;
            c.asset.source_in = 0.;
            c.asset.source_out = 3.
        }
        d.subtitles.cues = vec![SubtitleCue {
            start: 30,
            end: 60,
            text: "删除".into(),
        }];
        let path = file.to_string_lossy().into_owned();
        d.assets.push(veditor_core::Asset {
            id: "a".into(),
            path: path.clone(),
            duration_secs: 3.,
            has_video: true,
            has_audio: true,
            width: Some(160),
            height: Some(90),
            fps: Some(30.),
            name: None,
            tags: vec![],
            size_bytes: 0,
        });
        let classify = crate::scene::scene_status() == "ready";
        let samples = crate::rough_cut::scan_window(&path, 0., 3., classify).unwrap();
        assert_eq!(samples.len(), 12);
        if classify {
            assert!(samples.iter().all(|s| !s.scene_error))
        }
        let mut edit = plan(&d, &[0].into(), &BTreeSet::new()).unwrap();
        edit.apply(&mut d);
        let params = veditor_export::ExportParams {
            out_path: dir.join("out.mp4"),
            width: 160,
            height: 90,
            ..Default::default()
        };
        let out =
            veditor_export::run_export(&veditor_export::compile_ffmpeg_cmd(&d, &params)).unwrap();
        let video = Process::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&out)
            .args([
                "-vf",
                "scale=1:1",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "-",
            ])
            .output()
            .unwrap();
        assert_eq!(video.stdout.len(), 60 * 3);
        for (i, px) in video.stdout.as_chunks::<3>().0.iter().enumerate() {
            assert!(px[1] < 25);
            assert_eq!(px[2] > 180, i >= 30);
        }
        let audio = Process::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&out)
            .args(["-ar", "16000", "-ac", "1", "-f", "s16le", "-"])
            .output()
            .unwrap();
        assert!(audio.stdout.len() >= 63000);
        assert!(audio
            .stdout
            .as_chunks::<2>()
            .0
            .iter()
            .all(|v| i16::from_le_bytes([v[0], v[1]]).unsigned_abs() < 100));
        std::fs::remove_file(out).unwrap();
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
