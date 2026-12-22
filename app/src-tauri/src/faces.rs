use crate::state::AppState;
use crate::state::EditorState as State;

#[tauri::command(async)]
pub(crate) fn face_samples(
    state: State<'_, AppState>,
    clip_id: String,
    revision: String,
    chunk: u32,
    thumbnails: bool,
) -> Result<serde_json::Value, String> {
    let (path, start, remaining) = {
        let inner = state.inner.lock().unwrap();
        crate::rough_cut::check_revision(&inner, &revision)?;
        let doc = &inner.doc;
        let c = doc.clip(&clip_id).ok_or("镜头已移除")?;
        let asset = doc.asset(&c.asset.asset_id).ok_or("找不到原素材")?;
        if !asset.has_video || c.speed <= 0. || !c.fx.speed.keyframes.is_empty() {
            return Err("人物跟随需要恒速视频".into());
        }
        let offset = f64::from(chunk) * 5.;
        (
            asset.path.clone(),
            c.asset.source_in + offset,
            c.source_span_secs(&doc.timebase) - offset,
        )
    };
    if remaining <= 0. {
        return Err("取样超出镜头范围".into());
    }
    let output = std::process::Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-I", "-c", include_str!("faces.py")])
        .arg(path)
        .arg(format!("{start:.6}"))
        .arg(format!("{:.6}", remaining.min(5.)))
        .arg(if thumbnails { "yes" } else { "no" })
        .output()
        .map_err(|_| "请安装 Python 3 和 opencv-python")?;
    if output.status.code() == Some(2) {
        return Err("无法读取镜头，请检查素材和 FFmpeg".into());
    }
    if !output.status.success() {
        return Err("本地检测不可用，请检查 Python、OpenCV 和正脸检测模型".into());
    }
    let mut result: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|_| "无法读取检测结果")?;
    result["start"] = start.into();
    result["more"] = (remaining > 5.000001).into();
    Ok(result)
}
