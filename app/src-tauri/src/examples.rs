//! 启动页示例是无保存路径的独立工程，素材离线生成，用户另存后仍可引用。
use crate::state::{AppState, EditorState};
use std::{
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
};
use veditor_core::{
    Asset, AssetRef, Clip, Command, CommandStack, Document, Interpolation, Lane, SubtitleCue,
};

const FOLDER: &str = "mircut-examples-v1";
const NAMES: [&str; 4] = ["海风人像", "沿海列车", "车窗边的相机", "日落灯塔"];
#[derive(serde::Deserialize)]
struct Example {
    id: String,
    shots: Vec<usize>,
    seconds: f64,
    #[serde(default)]
    captions: Vec<String>,
    #[serde(default)]
    music: bool,
}

pub(crate) fn is_shared_source(path: &Path) -> bool {
    path.parent()
        .and_then(Path::file_name)
        .is_some_and(|name| name == FOLDER)
}

// 同一版本只复用内容一致的文件，绝不覆盖用户改动。
fn source(dir: &Path, name: &str, bytes: &[u8]) -> anyhow::Result<PathBuf> {
    let path = dir.join(name);
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut file) => {
            if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
                drop(file);
                let _ = fs::remove_file(&path);
                return Err(error.into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            anyhow::ensure!(
                fs::read(&path)? == bytes,
                "示例素材 {} 已被修改，已保留原文件",
                path.display()
            );
        }
        Err(e) => return Err(e.into()),
    }
    Ok(path)
}

// 与主页使用同一张四格素材，避开拼接线并保持 16:9。
fn photos(dir: &Path, doc: &mut Document, shots: &[usize]) -> anyhow::Result<()> {
    let sheet = include_bytes!("../../src/assets/coast.png");
    let mut reader = png::Decoder::new(Cursor::new(sheet)).read_info()?;
    let mut pixels = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut pixels)?;
    anyhow::ensure!(
        info.width == 1672
            && info.height == 941
            && info.color_type == png::ColorType::Rgb
            && info.bit_depth == png::BitDepth::Eight,
        "无法识别示例素材"
    );
    for (i, name) in NAMES.iter().enumerate() {
        if !shots.contains(&i) {
            continue;
        }
        let (x, y) = (i % 2 * 836 + 2, i / 2 * 471 + 1);
        let mut frame = Vec::with_capacity(832 * 468 * 3);
        for row in y..y + 468 {
            let start = (row * 1672 + x) * 3;
            frame.extend_from_slice(&pixels[start..start + 832 * 3]);
        }
        let mut bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut bytes, 832, 468);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_compression(png::Compression::Fast);
            encoder.write_header()?.write_image_data(&frame)?;
        }
        let path = source(dir, &format!("coast-{i}.png"), &bytes)?;
        doc.assets.push(Asset {
            id: format!("example-{i}"),
            name: Some(name.to_string()),
            path: path.to_string_lossy().into_owned(),
            has_video: true,
            has_audio: false,
            width: Some(832),
            height: Some(468),
            fps: None,
            duration_secs: 0.,
            tags: vec!["示例".into()],
            size_bytes: bytes.len() as u64,
        });
    }
    Ok(())
}

// 原创 120 BPM 拨弦和底鼓，每两拍换镜头。
fn music(dir: &Path, doc: &mut Document, end: i64) -> anyhow::Result<()> {
    let duration = doc.timebase.secs(end);
    let rate = 24000;
    let mut bytes = Vec::new();
    {
        let mut writer = hound::WavWriter::new(
            Cursor::new(&mut bytes),
            hound::WavSpec {
                channels: 1,
                sample_rate: rate,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        let notes = [
            392., 493.88, 587.33, 739.99, 659.26, 493.88, 440., 329.63, 349.23, 440., 523.25,
            659.26, 587.33, 440., 392., 261.63,
        ];
        for n in 0..(rate as f64 * duration).round() as usize {
            let beat = n / (rate as usize / 2);
            let t = (n % (rate as usize / 2)) as f64 / rate as f64;
            let phase = std::f64::consts::TAU * notes[beat % notes.len()] * t;
            let pluck = (phase.sin() + 0.22 * (phase * 2.).sin()) * (-7. * t).exp();
            let kick = (std::f64::consts::TAU * (55. * t + 1.8 * (1. - (-44. * t).exp()))).sin()
                * (-21. * t).exp();
            let accent = if beat.is_multiple_of(2) { 1. } else { 0.4 };
            let gate = (t * 300.).min(1.) * ((0.5 - t) * 35.).min(1.);
            writer.write_sample(((pluck * 8200. + kick * accent * 12000.) * gate).round() as i16)?;
        }
        writer.finalize()?;
    }
    let path = source(dir, "summer-120.wav", &bytes)?;
    let mut track = crate::timeline::fresh_file_track(doc, &mut 0);
    track.name = "配乐".into();
    doc.assets.push(Asset {
        id: "example-song".into(),
        name: Some("追光 · 120 BPM".into()),
        path: path.to_string_lossy().into_owned(),
        duration_secs: duration,
        has_video: false,
        has_audio: true,
        width: None,
        height: None,
        fps: None,
        tags: vec!["示例".into(), "音乐".into()],
        size_bytes: bytes.len() as u64,
    });
    doc.clips.push(Clip {
        id: "example-music".into(),
        track_id: track.id.clone(),
        start: 0,
        duration: end,
        asset: AssetRef {
            asset_id: "example-song".into(),
            source_in: 0.,
            source_out: duration,
        },
        speed: 1.,
        volume: 1.,
        muted: false,
        lane: Some(Lane::Audio),
        fx: Default::default(),
        text: None,
    });
    doc.tracks.push(track);
    Ok(())
}

fn build(dir: &Path, id: &str) -> anyhow::Result<Document> {
    let examples: Vec<Example> = serde_json::from_str(include_str!("../../src/examples.json"))?;
    let spec = examples
        .into_iter()
        .find(|x| x.id == id)
        .ok_or_else(|| anyhow::anyhow!("找不到示例工程"))?;
    let mut doc = Document::default();
    photos(dir, &mut doc, &spec.shots)?;
    let ids = spec.shots.iter().map(|i| format!("example-{i}")).collect();
    let (mut append, _) = crate::storyboard::append(&doc, ids).map_err(anyhow::Error::msg)?;
    append.apply(&mut doc);
    let length = doc.timebase.ticks(spec.seconds);
    for (i, clip) in doc.clips.iter_mut().enumerate() {
        clip.start = i as i64 * length;
        clip.duration = length;
        if spec.id == "travel" {
            let (from, to) = if i % 2 == 0 { (1., 1.10) } else { (1.10, 1.) };
            clip.fx.scale.set(0, from, Interpolation::Smooth);
            clip.fx.scale.set(length - 1, to, Interpolation::Smooth);
        }
        if let Some(text) = spec.captions.get(i) {
            doc.subtitles.cues.push(SubtitleCue {
                start: clip.start,
                end: clip.end(),
                text: text.clone(),
            });
        }
    }
    if spec.music {
        music(dir, &mut doc, spec.shots.len() as i64 * length)?;
    }
    Ok(doc)
}

#[tauri::command(async)]
pub(crate) fn open_example(
    id: String,
    revision: String,
    state: EditorState<'_, AppState>,
) -> Result<Document, String> {
    let dir = state.inner.lock().unwrap().generated_dir(FOLDER)?;
    let doc = build(&dir, &id).map_err(|e| e.to_string())?;
    let mut inner = state.inner.lock().unwrap();
    crate::rough_cut::check_revision(&inner, &revision)
        .map_err(|_| "当前工程已更改，请重新打开示例")?;
    inner.doc = doc;
    inner.stack = CommandStack::new();
    inner.project_path = None;
    inner.saved_revision = None;
    inner.sync_renderers();
    inner.autosave();
    Ok(inner.doc.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "需要 FFmpeg、ffprobe 与 libx264"]
    fn example_export() {
        let dir =
            std::env::temp_dir().join(format!("mircut-example-export-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for (id, seconds) in [("travel", 12.), ("captions", 9.), ("beat", 8.)] {
            let doc = build(&dir, id).unwrap();
            for asset in doc.assets.iter().filter(|a| a.has_video) {
                let frame = crate::media::render_preview_frame(
                    asset.path.clone(),
                    asset.path.clone(),
                    0.,
                    Default::default(),
                );
                assert!(frame.jpeg_path.is_some(), "{:?}", frame.error);
            }
            let params = veditor_export::ExportParams {
                width: 640,
                height: 360,
                out_path: dir.join(format!("{id}.mp4")),
                ..Default::default()
            };
            let args = veditor_export::compile_ffmpeg_cmd(&doc, &params);
            let file = veditor_export::run_export(&args).unwrap();
            let probe = std::process::Command::new("ffprobe")
                .args([
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_type,duration",
                    "-of",
                    "json",
                ])
                .arg(&file)
                .output()
                .unwrap();
            let data: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
            let streams = data["streams"].as_array().unwrap();
            let video = streams.iter().find(|s| s["codec_type"] == "video").unwrap();
            assert!(
                (video["duration"].as_str().unwrap().parse::<f64>().unwrap() - seconds).abs() < 0.1,
                "{id} {data}"
            );
            if id == "beat" {
                assert!(streams.iter().any(|s| s["codec_type"] == "audio"));
                let rhythm =
                    crate::rhythm::rhythm_map(file.to_string_lossy().into_owned()).unwrap();
                assert!(rhythm.beats.len() >= 7, "{:?}", rhythm.beats);
            }
        }
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn example_round_trip() {
        let dir = std::env::temp_dir().join(format!(
            "mircut-examples-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let state = AppState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.isolated = true;
            inner.generated = Some(dir.clone());
            inner.project_path = Some(dir.join("original.json"));
        }
        let revision = || crate::rough_cut::revision(&state.inner.lock().unwrap()).unwrap();
        let open = |id: &str, rev| open_example(id.to_string(), rev, EditorState(&state));
        assert!(open("invalid", revision()).is_err());
        assert!(open("travel", "stale".into()).is_err());
        assert!(state.inner.lock().unwrap().project_path.is_some());
        for (id, n, seconds) in [("travel", 4, 12.), ("captions", 3, 9.), ("beat", 8, 8.)] {
            let doc = open(id, revision()).unwrap();
            assert!(state.inner.lock().unwrap().project_path.is_none());
            let path = dir.join(format!("{id}.json"));
            crate::project::write_document(&path, &doc).unwrap();
            assert_eq!(crate::project::read_project(&path).unwrap(), doc);
            let summary =
                crate::project::project_summary(path.to_string_lossy().into_owned()).unwrap();
            assert!(summary.cover.is_some());
            assert_eq!(summary.seconds, seconds);
            assert_eq!(
                doc.clips
                    .iter()
                    .filter(|c| c.lane == Some(Lane::Video))
                    .count(),
                n
            );
            assert_eq!(
                doc.subtitles.cues.len(),
                if id == "captions" { 3 } else { 0 }
            );
            assert!(doc.assets.iter().all(|a| Path::new(&a.path).is_file()));
            if id == "beat" {
                let wav = hound::WavReader::open(&doc.assets.last().unwrap().path).unwrap();
                assert_eq!(wav.duration(), 8 * 24000);
                assert_eq!(doc.tracks.len(), 2);
            }
        }
        let original = revision();
        fs::write(dir.join("coast-1.png"), b"custom").unwrap();
        assert!(open("travel", original.clone()).is_err());
        assert_eq!(revision(), original);
        fs::remove_dir_all(dir).unwrap();
    }
}
