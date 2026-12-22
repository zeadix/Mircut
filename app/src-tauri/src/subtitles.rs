//! 字幕:SRT/ASS/ASR/字幕轨编辑(自动拆分自 main.rs)。
use crate::state::AppState;
use crate::state::EditorState as State;
use serde::Serialize;
use std::path::PathBuf;
use veditor_ai::Transcriber;

#[derive(Serialize)]
pub(crate) struct AsrResult {
    pub(crate) segments: Vec<veditor_ai::TranscriptSegment>,
    engine: String,
    /// true = 用户取消等待(推理可能仍在后台进行,结果丢弃)。
    #[serde(default)]
    pub cancelled: bool,
}

/// 识别单个媒体文件(whisper 优先,降级静音切分)。
/// progress = whisper 进度通道(0-100;仅进程内引擎支持,外部 CLI/静音切分忽略)。
/// model = 用户所选模型文件(必须存在;None = 缺省顺序 small→base)。
/// language = 识别语言(whisper 语言代码;None = auto)。
pub(crate) fn transcribe_media(
    media: &std::path::Path,
    progress: Option<std::sync::mpsc::Sender<i32>>,
    model_id: Option<String>,
    language: Option<String>,
) -> Result<AsrResult, String> {
    let models_dir =
        std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".veditor/models");
    let model = match model_id {
        Some(id) => {
            let p = models_dir.join(&id);
            if !p.exists() {
                return Err(format!("所选模型不存在: {}", id));
            }
            Some(p)
        }
        None => ["ggml-small.bin", "ggml-base.bin"]
            .iter()
            .map(|n| models_dir.join(n))
            .find(|p| p.exists()),
    };
    let lang = language.unwrap_or_else(|| "auto".into());
    // 优先内置引擎(whisper-rs 进程内推理,模型即用);再退回外部 whisper-cli;最后静音切分
    let engine;
    let segments = if let Some(model) = &model {
        let mut emb = veditor_ai::embedded::WhisperEmbedded::new(model);
        emb.language = lang.clone();
        match match progress {
            Some(tx) => emb.transcribe_with_progress(media, tx),
            None => emb.transcribe(media),
        } {
            Ok(s) => {
                engine = "whisper-embedded".into();
                s
            }
            Err(e) => {
                eprintln!("内置引擎识别失败,尝试外部 whisper-cli: {e}");
                if let Some(cli) = crate::config::resolve_whisper_cli() {
                    let mut w = veditor_ai::WhisperCli::new(model).with_cli_path(cli);
                    w.language = lang.clone();
                    match w.transcribe(media) {
                        Ok(s) => {
                            engine = "whisper-cli".into();
                            s
                        }
                        Err(_) => {
                            let mut sil = veditor_ai::SilenceSegments::default();
                            engine = "silence".into();
                            sil.transcribe(media).map_err(|e| e.to_string())?
                        }
                    }
                } else {
                    let mut sil = veditor_ai::SilenceSegments::default();
                    engine = "silence".into();
                    sil.transcribe(media).map_err(|e| e.to_string())?
                }
            }
        }
    } else {
        let mut sil = veditor_ai::SilenceSegments::default();
        engine = "silence".into();
        sil.transcribe(media).map_err(|e| e.to_string())?
    };
    Ok(AsrResult {
        segments,
        engine,
        cancelled: false,
    })
}

/// 取消标记(单会话单任务;true = 用户要求放弃等待)。
static ASR_CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 取消识别:放弃等待(whisper-rs 0.14 无中断 API,推理任务转后台跑完丢弃)。
#[tauri::command]
pub(crate) fn transcribe_cancel() -> bool {
    ASR_CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
    true
}

#[tauri::command(async)]
pub(crate) async fn transcribe(
    path: String,
    model_id: Option<String>,
    language: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<AsrResult, String> {
    transcribe_native(path, model_id, language, Some(app), state).await
}

pub(crate) async fn transcribe_native(
    path: String,
    model_id: Option<String>,
    language: Option<String>,
    app: Option<tauri::AppHandle>,
    state: State<'_, AppState>,
) -> Result<AsrResult, String> {
    use std::sync::atomic::Ordering;
    use tauri::Emitter;
    let _ = state;
    ASR_CANCEL.store(false, Ordering::SeqCst);
    // 推理放阻塞线程池;whisper 进度(0-100)经通道转发为 Tauri 事件
    let (tx, rx) = std::sync::mpsc::channel::<i32>();
    let progress = app.is_some().then_some(tx);
    let p = path.clone();
    let task = tauri::async_runtime::spawn_blocking(move || {
        transcribe_media(std::path::Path::new(&p), progress, model_id, language)
    });
    loop {
        if ASR_CANCEL.load(Ordering::SeqCst) {
            // 放弃等待:任务脱离(spawn_blocking 继续跑完,结果随通道关闭丢弃)
            return Ok(AsrResult {
                segments: Vec::new(),
                engine: "cancelled".into(),
                cancelled: true,
            });
        }
        match rx.recv_timeout(std::time::Duration::from_millis(60)) {
            Ok(percent) => {
                let _ = app.as_ref().map(|app| {
                    app.emit(
                        "transcribe-progress",
                        serde_json::json!({ "percent": percent }),
                    )
                });
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                // 部分推理引擎保留进度回调。任务已结束时不再等待发送端释放。
                if task.inner().is_finished() {
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    let r = task.await.map_err(|e| format!("识别任务失败: {e}"))??;
    let _ = app
        .as_ref()
        .map(|app| app.emit("transcribe-progress", serde_json::json!({ "percent": 100 })));
    Ok(r)
}

/// 从与视频导出相同的时间轴快照生成语音输入，不持有工程锁。
pub(crate) fn timeline_audio(
    doc: &veditor_core::Document,
    out: PathBuf,
) -> Result<Vec<String>, String> {
    // 导出会给静音片段保留等长静音流，单看 -map 不能判断是否有声音。
    if !doc.tracks.iter().any(|track| {
        track.audio_on
            && !track.muted
            && doc
                .clips_on_lane(&track.id, veditor_core::Lane::Audio)
                .iter()
                .any(|c| {
                    !c.muted
                        && (c.volume > 0. || !c.fx.volume.keyframes.is_empty())
                        && doc
                            .asset(&c.asset.asset_id)
                            .is_some_and(|asset| asset.has_audio)
                })
    }) {
        return Err("时间轴没有可用的音频，请检查素材与轨道静音设置".into());
    }
    let params = veditor_export::ExportParams {
        out_path: out,
        audio_only: true,
        format: Some("wav".into()),
        ..Default::default()
    };
    let mut args = veditor_export::compile_ffmpeg_cmd(doc, &params);
    if !args.windows(2).any(|w| w[0] == "-map" && w[1] == "[aout]") {
        return Err("时间轴没有可用的音频，请检查素材与轨道静音设置".into());
    }
    args.splice(
        args.len() - 1..args.len() - 1,
        ["-ar", "16000", "-ac", "1"].map(String::from),
    );
    Ok(args)
}

/// 主画面字幕只听主轨原声，避免把配乐和后加的旁白当作对白。
pub(crate) fn story_audio(
    doc: &veditor_core::Document,
    out: PathBuf,
) -> Result<Vec<String>, String> {
    let main = crate::storyboard::main_track(doc).ok_or("请先添加含原声的镜头")?;
    let mut source = doc.clone();
    source.tracks.retain(|t| t.id == main.id);
    source.clips.retain(|c| c.track_id == main.id);
    timeline_audio(&source, out)
}

fn check_caption_revision(inner: &crate::state::Inner, version: &str) -> Result<(), String> {
    crate::rough_cut::check_revision(inner, version)
        .map_err(|_| "工程已变化，请重新识别字幕".to_string())?;

    Ok(())
}

#[tauri::command]
pub(crate) fn apply_story_captions(
    revision: String,
    replace: Option<bool>,
    mixdown: Option<bool>,
    cues: Vec<veditor_core::SubtitleCue>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut inner = state.inner.lock().unwrap();
    check_caption_revision(&inner, &revision)?;
    if !inner.doc.subtitles.cues.is_empty() && replace != Some(true) {
        return Err("已有字幕，请先核对替换范围".into());
    }
    let main = crate::storyboard::main_track(&inner.doc);
    let end = inner
        .doc
        .clips
        .iter()
        .filter(|c| mixdown == Some(true) || main.is_some_and(|t| t.id == c.track_id))
        .map(|c| c.start + c.duration)
        .max()
        .unwrap_or(0);
    if cues.is_empty()
        || cues.iter().any(|cue| {
            cue.text.trim().is_empty() || cue.start < 0 || cue.end <= cue.start || cue.end > end
        })
        || cues.windows(2).any(|p| p[0].start > p[1].start)
    {
        return Err("请检查字幕内容和起止时间".into());
    }
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(cues)));
    Ok(())
}

#[tauri::command(async)]
pub(crate) async fn transcribe_timeline(
    model_id: Option<String>,
    language: Option<String>,
    replace: bool,
    draft_revision: Option<String>,
    mixdown: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<AsrResult, String> {
    transcribe_timeline_native(
        model_id,
        language,
        replace,
        draft_revision,
        mixdown,
        Some(app),
        state,
    )
    .await
}

pub(crate) async fn transcribe_timeline_native(
    model_id: Option<String>,
    language: Option<String>,
    replace: bool,
    draft_revision: Option<String>,
    mixdown: Option<bool>,
    app: Option<tauri::AppHandle>,
    state: State<'_, AppState>,
) -> Result<AsrResult, String> {
    use std::sync::atomic::Ordering;
    static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err("上一次识别尚未结束".into());
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            BUSY.store(false, Ordering::SeqCst)
        }
    }
    let _guard = Guard;
    ASR_CANCEL.store(false, Ordering::SeqCst);
    let snapshot = {
        let inner = state.inner.lock().unwrap();
        if let Some(version) = &draft_revision {
            check_caption_revision(&inner, version)?;
        }
        inner.doc.clone()
    };
    if !snapshot.subtitles.cues.is_empty() && !replace {
        return Err("已有字幕，请确认后重新识别".into());
    }
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let wav = std::env::temp_dir().join(format!("mircut-asr-{}-{nonce}.wav", std::process::id()));
    let args = if draft_revision.is_some() && mixdown != Some(true) {
        story_audio(&snapshot, wav.clone())?
    } else {
        timeline_audio(&snapshot, wav.clone())?
    };
    let work = async {
        tauri::async_runtime::spawn_blocking(move || veditor_export::run_export(&args))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        if ASR_CANCEL.load(Ordering::SeqCst) {
            return Err("已取消识别".into());
        }
        transcribe_native(
            wav.to_string_lossy().into_owned(),
            model_id,
            language,
            app,
            state.clone(),
        )
        .await
    }
    .await;
    let _ = std::fs::remove_file(wav);
    let mut result = work?;
    if result.cancelled || ASR_CANCEL.load(Ordering::SeqCst) {
        return Err("已取消识别".into());
    }
    if result.engine == "silence" {
        return Err("语音模型不可用，请先下载或检查 Whisper 模型".into());
    }
    let end = snapshot
        .clips
        .iter()
        .map(|c| c.start + c.duration)
        .max()
        .unwrap_or(0);
    let tps = snapshot.timebase.num as f64 / snapshot.timebase.den.max(1) as f64;
    let tick = |s: f64| ((s * tps).round() as i64).clamp(0, end);
    result.segments.retain(|s| {
        !matches!(s.text.trim(), "" | "[BLANK_AUDIO]") && tick(s.end_secs) > tick(s.start_secs)
    });
    if result.segments.is_empty() {
        return Err("未检测到语音，原字幕已保留".into());
    }
    if let Some(version) = draft_revision {
        check_caption_revision(&state.inner.lock().unwrap(), &version)?;
        return Ok(result);
    }
    let cues = result
        .segments
        .iter()
        .map(|s| veditor_core::SubtitleCue {
            start: tick(s.start_secs),
            end: tick(s.end_secs),
            text: s.text.clone(),
        })
        .collect();
    let mut inner = state.inner.lock().unwrap();
    if inner.doc != snapshot {
        return Err("识别期间工程发生变化，请重新识别。原字幕已保留".into());
    }
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(cues)));
    Ok(result)
}
#[tauri::command]
pub(crate) fn apply_subtitle_segments(
    segments: Vec<veditor_ai::TranscriptSegment>,
    offset_ticks: i64,
    state: State<'_, AppState>,
) -> bool {
    let mut inner = state.inner.lock().unwrap();
    let tb = inner.doc.timebase;
    let tps = tb.num as f64 / tb.den.max(1) as f64;
    let cues: Vec<veditor_core::SubtitleCue> = segments
        .into_iter()
        .map(|s| veditor_core::SubtitleCue {
            start: ((s.start_secs * tps).round() as i64) + offset_ticks,
            end: ((s.end_secs * tps).round() as i64) + offset_ticks,
            text: s.text,
        })
        .collect();
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(cues)));
    true
}

#[tauri::command]
pub(crate) fn get_subtitles(state: State<'_, AppState>) -> veditor_core::SubtitleTrack {
    let inner = state.inner.lock().unwrap();
    inner.doc.subtitles.clone()
}

/// 设置字幕样式(字号/颜色/描边/粗细/垂直位置;可撤销,导出与预览实时生效)。
#[tauri::command]
pub(crate) fn set_subtitle_style(
    style: veditor_core::SubtitleStyle,
    state: State<'_, AppState>,
) -> bool {
    let mut inner = state.inner.lock().unwrap();
    inner.exec(Box::new(veditor_core::SetSubtitleStyle::new(style)));
    true
}

#[tauri::command]
pub(crate) fn set_subtitle_cue(
    index: usize,
    cue: veditor_core::SubtitleCue,
    state: State<'_, AppState>,
) -> bool {
    let mut inner = state.inner.lock().unwrap();
    if index >= inner.doc.subtitles.cues.len() {
        return false;
    }
    let mut next = inner.doc.subtitles.cues.clone();
    next[index] = cue;
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(next)));
    true
}

#[tauri::command]
pub(crate) fn add_subtitle_cue(cue: veditor_core::SubtitleCue, state: State<'_, AppState>) -> bool {
    let mut inner = state.inner.lock().unwrap();
    let mut next = inner.doc.subtitles.cues.clone();
    next.push(cue);
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(next)));
    true
}

#[tauri::command]
pub(crate) fn remove_subtitle_cue(index: usize, state: State<'_, AppState>) -> bool {
    let mut inner = state.inner.lock().unwrap();
    if index >= inner.doc.subtitles.cues.len() {
        return false;
    }
    let mut next = inner.doc.subtitles.cues.clone();
    next.remove(index);
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(next)));
    true
}

#[tauri::command]
pub(crate) fn import_srt(path: String, state: State<'_, AppState>) -> Result<usize, String> {
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut inner = state.inner.lock().unwrap();
    let tb = inner.doc.timebase;
    let tps = tb.num as f64 / tb.den.max(1) as f64;
    let cues = veditor_core::parse_srt(&content, tps);
    let n = cues.len();
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(cues)));
    Ok(n)
}

#[tauri::command(async)]
pub(crate) fn export_srt(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let inner = state.inner.lock().unwrap();
    let tb = inner.doc.timebase;
    let tps = tb.num as f64 / tb.den.max(1) as f64;
    let srt = veditor_core::to_srt(&inner.doc.subtitles.cues, tps);
    std::fs::write(&path, srt).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn import_ass(path: String, state: State<'_, AppState>) -> Result<usize, String> {
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut inner = state.inner.lock().unwrap();
    let tb = inner.doc.timebase;
    let tps = tb.num as f64 / tb.den.max(1) as f64;
    let cues = veditor_core::parse_ass(&content, tps);
    let n = cues.len();
    inner.exec(Box::new(veditor_core::SetSubtitleCues::new(cues)));
    Ok(n)
}

#[tauri::command(async)]
pub(crate) fn export_ass(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let inner = state.inner.lock().unwrap();
    let tb = inner.doc.timebase;
    let tps = tb.num as f64 / tb.den.max(1) as f64;
    let style = inner.doc.subtitles.style.clone();
    let ass = veditor_core::to_ass(&inner.doc.subtitles.cues, &style, tps, (1920, 1080));
    std::fs::write(&path, ass).map_err(|e| e.to_string())
}

/// 校对面板整批提交，不覆盖识别任务或另一窗口刚生成的字幕。
#[tauri::command]
pub(crate) fn edit_subtitle_cues(
    expected: Vec<veditor_core::SubtitleCue>,
    next: Vec<veditor_core::SubtitleCue>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut inner = state.inner.lock().unwrap();
    if expected != inner.doc.subtitles.cues {
        return Err("字幕已变化，请重新校对".into());
    }
    if next == expected {
        return Ok(());
    }
    if next
        .iter()
        .any(|c| c.start < 0 || c.end <= c.start || c.text.trim().is_empty())
        || next.windows(2).any(|w| w[1].start < w[0].start)
    {
        return Err("请检查字幕内容、时间和顺序".into());
    }
    let mut edits: Vec<Box<dyn veditor_core::Command>> = vec![];
    for (i, old) in expected.iter().enumerate() {
        if next.iter().any(|c| c.start == old.start) {
            continue;
        }
        for c in inner
            .doc
            .clips
            .iter()
            .filter(|c| c.start == old.start && crate::dubbing::voice(&inner.doc, c))
        {
            if expected.len() != next.len() {
                return Err("此句有对应旁白，请先在时间轴移除配音，再合并或删除".into());
            }
            let at = next[i].start;
            if inner.doc.track(&c.track_id).is_none_or(|t| t.locked)
                || inner.doc.clips.iter().any(|x| {
                    x.id != c.id
                        && x.track_id == c.track_id
                        && x.start < at + c.duration
                        && x.end() > at
                })
            {
                return Err("对应配音已锁定或会与其他片段重叠".into());
            }
            edits.push(Box::new(veditor_core::MoveClip::new(
                c.id.clone(),
                at,
                c.track_id.clone(),
            )));
        }
    }
    edits.push(Box::new(veditor_core::SetSubtitleCues::new(next)));
    inner.exec(Box::new(veditor_core::Compound::new("校对字幕", edits)));
    Ok(())
}
