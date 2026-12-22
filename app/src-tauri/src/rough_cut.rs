//! 分镜分析仅取样，不写入工程。每个镜头独立请求，允许前端中止后续工作。
use crate::state::EditorState as State;
use crate::state::{AppState, Inner};
use serde::Serialize;
use std::hash::{Hash, Hasher};
use veditor_core::{AddClip, AddTrack, AssetRef, Clip, Command, Compound, Document, Lane};

pub(crate) fn revision(inner: &Inner) -> Result<String, String> {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    inner.project_path.hash(&mut hash);
    serde_json::to_vec(&inner.doc)
        .map_err(|e| e.to_string())?
        .hash(&mut hash);
    Ok(format!("{:016x}", hash.finish()))
}
#[tauri::command]
pub(crate) fn short_revision(state: State<'_, AppState>) -> Result<String, String> {
    revision(&state.inner.lock().unwrap())
}
pub(crate) fn check_revision(inner: &Inner, expected: &str) -> Result<(), String> {
    if revision(inner)? != expected {
        return Err("工程已更改，请关闭后重新制作短版".into());
    }
    Ok(())
}

const W: usize = 96;
const H: usize = 54;
#[derive(Serialize)]
pub(crate) struct Sample {
    // 16×9 颜色分布用于近似比较，保留色彩以区分同亮度画面。
    colors: Vec<u8>,
    scene: Option<String>,
    pub(crate) scene_error: bool,
    light: f64,
    detail: f64,
}
fn measure(rgb: &[u8]) -> Sample {
    let mut colors = vec![0u32; 16 * 9 * 3];
    let mut y = vec![0.; W * H];
    for (i, p) in rgb.as_chunks::<3>().0.iter().enumerate() {
        let k = ((i / W / 6) * 16 + (i % W) / 6) * 3;
        for ch in 0..3 {
            colors[k + ch] += p[ch] as u32;
        }
        y[i] = 0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64;
    }
    let mut detail = 0.;
    for row in 1..H - 1 {
        for col in 1..W - 1 {
            let i = row * W + col;
            detail += (4. * y[i] - y[i - W] - y[i + W] - y[i - 1] - y[i + 1]).powi(2);
        }
    }
    Sample {
        scene: None,
        scene_error: false,
        colors: colors.into_iter().map(|n| (n / 36) as u8).collect(),
        light: y.iter().sum::<f64>() / y.len() as f64,
        detail: (detail / ((W - 2) * (H - 2)) as f64).sqrt(),
    }
}
fn sample(path: &str, secs: f64) -> Result<Sample, String> {
    Ok(measure(&pixels(path, secs, W, H)?))
}
pub(crate) fn pixels(
    path: &str,
    secs: f64,
    width: usize,
    height: usize,
) -> Result<Vec<u8>, String> {
    let mut cmd = std::process::Command::new("ffmpeg");
    cmd.args(["-nostdin", "-v", "error", "-threads", "1"]);
    if secs > 0. {
        cmd.args(["-ss", &format!("{secs:.6}")]);
    }
    let out = cmd
        .arg("-i")
        .arg(path)
        .args([
            "-an",
            "-frames:v",
            "1",
            "-vf",
            &format!("scale={width}:{height}:flags=area"),
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() || out.stdout.len() != width * height * 3 {
        return Err("无法提取画面".into());
    }
    Ok(out.stdout)
}
#[tauri::command(async)]
pub(crate) fn sample_shot(
    clip_id: String,
    classify: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Vec<Sample>, String> {
    let (path, times) = {
        let inner = state.inner.lock().unwrap();
        let doc = &inner.doc;
        let c = doc.clip(&clip_id).ok_or("镜头已移除")?;
        let path = doc
            .asset(&c.asset.asset_id)
            .ok_or("找不到原素材")?
            .path
            .clone();
        let mut times = vec![];
        for n in [1, 5, 9] {
            let t = c.asset.source_in
                + c.source_secs_at(&doc.timebase, (c.duration - 1).max(0) * n / 10);
            if !times.contains(&t) {
                times.push(t);
            }
        }
        (path, times)
    };
    let mut frames = times
        .iter()
        .map(|t| sample(&path, *t))
        .collect::<Result<Vec<_>, _>>()?;
    if classify.unwrap_or(false) {
        let mid = times.len() / 2;
        let model = crate::models::models_dir().join(crate::scene::MODEL);
        match pixels(&path, times[mid], 224, 224).and_then(|p| crate::scene::classify(&model, &p)) {
            Ok(scene) => frames[mid].scene = scene,
            Err(_) => frames[mid].scene_error = true,
        }
    }
    Ok(frames)
}

pub(crate) fn with_music(
    doc: &Document,
    edit: Compound,
    music_id: &str,
    total: i64,
) -> Result<Compound, String> {
    let asset = doc
        .asset(music_id)
        .filter(|a| a.has_audio && !a.has_video)
        .ok_or("请选择素材库中的音频")?;
    let duration = total.min(doc.timebase.ticks(asset.duration_secs));
    if duration <= 0 {
        return Err("配乐或成片时长无效".into());
    }
    let mut seq = doc.clips.len();
    let mut track = crate::timeline::fresh_file_track(doc, &mut seq);
    track.name = "短版配乐".into();
    let clip = Clip {
        id: crate::timeline::next_typed_clip_id(doc, "a", &mut seq),
        track_id: track.id.clone(),
        start: 0,
        duration,
        asset: AssetRef {
            asset_id: asset.id.clone(),
            source_in: 0.,
            source_out: doc.timebase.secs(duration).min(asset.duration_secs),
        },
        speed: 1.,
        volume: 0.25,
        muted: false,
        lane: Some(Lane::Audio),
        fx: Default::default(),
        text: None,
    };
    let commands: Vec<Box<dyn Command>> = vec![
        Box::new(edit),
        Box::new(AddTrack { track }),
        Box::new(AddClip { clip }),
    ];
    Ok(Compound::new("制作配乐短版", commands))
}

#[tauri::command]
pub(crate) fn frame_shot(
    state: State<'_, AppState>,
    clip_id: String,
    revision: String,
    anchor: Option<f64>,
    follow_path: Option<Vec<(f64, f64, f64)>>,
) -> Result<(), String> {
    let mut inner = state.inner.lock().unwrap();
    check_revision(&inner, &revision)?;
    let doc = &inner.doc;
    let clip = doc.clip(&clip_id).ok_or("镜头已移除")?;
    let track = doc.track(&clip.track_id).ok_or("轨道已移除")?;
    if track.locked
        || clip.lane == Some(Lane::Audio)
        || clip.text.is_some()
        || !clip.fx.scale.keyframes.is_empty()
        || !clip.fx.x_offset.keyframes.is_empty()
        || !clip.fx.y_offset.keyframes.is_empty()
    {
        return Err("该镜头已锁定或带位置动画，请在时间轴中调整".into());
    }
    let mut fx = clip.fx.clone();
    fx.rect = None;
    fx.fill_anchor = anchor.map(|a| a.clamp(0., 1.));
    fx.follow_path = follow_path.unwrap_or_default();
    let path = &fx.follow_path;
    if !path.is_empty()
        && (anchor.is_none()
            || !(2..=48).contains(&path.len())
            || path.iter().any(|&(t, x, y)| {
                !t.is_finite() || t < 0. || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y)
            })
            || path.windows(2).any(|p| p[0].0 >= p[1].0))
    {
        return Err("跟随轨迹无效".into());
    }
    if fx != clip.fx {
        inner.exec(Box::new(veditor_core::SetFx::new(clip_id, fx)));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_frame_features() {
        if std::process::Command::new("ffmpeg")
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let path = std::env::temp_dir().join(format!("mircut-rough-{}.ppm", std::process::id()));
        let mut data = b"P6\n96 54\n255\n".to_vec();
        data.extend(vec![0u8; W * H * 3]);
        std::fs::write(&path, &data).unwrap();
        let black = sample(path.to_str().unwrap(), 0.).unwrap();
        assert!(black.light < 1. && black.detail < 1.);
        let off = data.len() - W * H * 3;
        for (i, v) in data[off..].iter_mut().enumerate() {
            *v = if i / 12 % 2 == 0 { 255 } else { 0 };
        }
        std::fs::write(&path, data).unwrap();
        let stripes = sample(path.to_str().unwrap(), 0.).unwrap();
        assert!(stripes.detail > 50. && stripes.light > 100.);
        std::fs::remove_file(path).unwrap();
    }
}

// 等距采样 12 个时间区间，联合分类以避免逐帧加载模型。
#[tauri::command(async)]
pub(crate) fn highlight_samples(
    state: State<'_, AppState>,
    clip_id: String,
    revision: String,
    classify: bool,
) -> Result<Vec<Sample>, String> {
    let (path, start, span) = {
        let inner = state.inner.lock().unwrap();
        check_revision(&inner, &revision)?;
        let doc = &inner.doc;
        let c = doc.clip(&clip_id).ok_or("镜头已移除")?;
        if c.speed <= 0. || crate::transcript::time_effects(c) {
            return Err("跳过定格或带动画的镜头".into());
        }
        let a = doc.asset(&c.asset.asset_id).ok_or("找不到素材")?;
        (
            a.path.clone(),
            c.asset.source_in,
            c.source_span_secs(&doc.timebase),
        )
    };
    scan_window(&path, start, span, classify)
}

pub(crate) fn scan_window(
    path: &str,
    start: f64,
    span: f64,
    classify: bool,
) -> Result<Vec<Sample>, String> {
    let mut batch = Vec::new();
    let mut samples = Vec::new();
    for i in 0..12 {
        let t = start + span * (i as f64 + 0.5) / 12.;
        if classify {
            let rgb = pixels(path, t, 224, 224)?;
            let mut thumb = Vec::with_capacity(W * H * 3);
            for y in 0..H {
                for x in 0..W {
                    let j = 3 * ((y * 224 / H) * 224 + x * 224 / W);
                    thumb.extend_from_slice(&rgb[j..j + 3]);
                }
            }
            samples.push(measure(&thumb));
            batch.extend_from_slice(&rgb);
        } else {
            samples.push(sample(path, t)?)
        }
    }
    if classify {
        let model = crate::models::models_dir().join(crate::scene::MODEL);
        match crate::scene::classify_batch(&model, &batch) {
            Ok(tags) if tags.len() == samples.len() => {
                for (s, tag) in samples.iter_mut().zip(tags) {
                    s.scene = tag
                }
            }
            _ => {
                for s in &mut samples {
                    s.scene_error = true
                }
            }
        }
    }
    Ok(samples)
}
