//! Allowlist of local editing operations. The session supplies the document and revision.
use super::{paths, Answer, AppState, EditorState};
use crate::{
    ai, dubbing, faces, fx, media, render, rough_cut, storyboard, subtitles, timeline, transcript,
};
use base64::Engine;
use serde_json::{json, Value};
use std::path::Path;

type Editor<'a> = EditorState<'a, AppState>;

fn checked(ok: bool) -> Answer {
    if !ok {
        return Err("操作未执行，请检查目标、时间范围和轨道锁定".into());
    }
    Ok(json!(true))
}
fn clip(state: &Editor<'_>, args: &Value) -> Result<veditor_core::Clip, String> {
    state
        .inner
        .lock()
        .unwrap()
        .doc
        .clip(args["clip_id"].as_str().ok_or("缺少片段编号")?)
        .cloned()
        .ok_or("找不到片段".into())
}
fn merge(dst: &mut Value, patch: &Value) {
    if let (Some(d), Some(p)) = (dst.as_object_mut(), patch.as_object()) {
        for (k, v) in p {
            merge(d.entry(k.clone()).or_insert(Value::Null), v);
        }
    } else {
        *dst = patch.clone();
    }
}
fn dub(state: Editor<'_>, version: String, args: &Value) -> Answer {
    let cues = state.inner.lock().unwrap().doc.subtitles.cues.clone();
    let indexes: Vec<usize> = if args["indexes"].is_null() {
        (0..cues.len()).collect()
    } else {
        serde_json::from_value(args["indexes"].clone()).map_err(|e| e.to_string())?
    };
    if indexes.is_empty() {
        return Err("没有可配音的字幕".into());
    }
    let voice = args["voice"].as_str().ok_or("请指定本地音色")?;
    let mut ids = Vec::new();
    let mut lines = Vec::new();
    let result = (|| -> Result<(), String> {
        for i in indexes {
            let cue = cues.get(i).ok_or("字幕编号无效")?.clone();
            let take = dubbing::dub_line(state.clone(), version.clone(), i, cue, voice.into())?;
            ids.push(take["id"].as_str().ok_or("生成失败")?.to_owned());
            lines.push(take);
        }
        dubbing::apply_dub(state, version, ids.clone())
    })();
    if let Err(e) = result {
        dubbing::discard_dub(ids);
        return Err(e);
    }
    Ok(json!(lines))
}

pub fn run(
    root: &Path,
    tool: &str,
    args: &Value,
    s: Editor<'_>,
    files: &mut paths::Generated,
) -> Answer {
    macro_rules! arg {
        ($k:literal) => {
            serde_json::from_value(args[$k].clone())
                .map_err(|e| format!("参数 {} 无效 · {e}", $k))?
        };
    }
    macro_rules! edit {
        ($f:path $(,$k:literal)*)=>{checked($f($(arg!($k),)*s))};
    }
    macro_rules! command {
        ($f:path $(,$k:literal)*)=>{Ok(json!($f($(arg!($k),)*s)?))};
    }
    // Several desktop commands expect the UI to have selected a valid target.
    // Verify references before invoking them on behalf of an external client.
    {
        let inner = s.inner.lock().unwrap();
        let doc = &inner.doc;
        if let Some(asset) = args["asset_id"].as_str() {
            if doc.asset(asset).is_none() {
                return Err("找不到素材".into());
            }
        }
        if let Some(id) = args["clip_id"].as_str() {
            if doc.clip(id).is_none() {
                return Err("找不到片段".into());
            }
        }
        if let Some(track) = args["track_id"].as_str() {
            if doc.track(track).is_none() {
                return Err("找不到轨道".into());
            }
        }
        if tool == "track_reorder"
            && ["from_idx", "to_idx"].iter().any(|key| {
                args[*key]
                    .as_u64()
                    .is_none_or(|n| n >= doc.tracks.len() as u64)
            })
        {
            return Err("轨道序号超出范围".into());
        }
        if matches!(tool, "transition_add" | "transition_remove") {
            let left = doc
                .clip(args["left_clip_id"].as_str().unwrap_or_default())
                .ok_or("找不到左侧片段")?;
            if doc.track(&left.track_id).is_none_or(|t| t.locked) {
                return Err("轨道已锁定或不存在".into());
            }
            if tool == "transition_add" {
                let right = doc
                    .clip(args["right_clip_id"].as_str().unwrap_or_default())
                    .ok_or("找不到右侧片段")?;
                if left.track_id != right.track_id
                    || left.lane != right.lane
                    || left.end() != right.start
                {
                    return Err("转场需要同一轨道上相邻的片段".into());
                }
            }
        }
    }
    let rev = rough_cut::short_revision(s.clone())?;
    let media_path = || -> Result<String, String> {
        let p = paths::input(root, &args["path"], &paths::MEDIA)?;
        Ok(p.to_string_lossy().into_owned())
    };
    if matches!(tool, "voice_generate" | "audio_separate" | "matting") {
        s.inner.lock().unwrap().generated = Some(files.directory(root)?);
    }
    match tool {
        "media_probe" => Ok(json!(media::probe_media(media_path()?)?)),
        "media_import" => {
            let mut added = vec![];
            let mut pictures = vec![];
            for item in args["paths"].as_array().ok_or("缺少素材列表")? {
                let path = paths::input(root, item, &paths::MEDIA)?;
                let entry = json!(media::import_media(
                    path.to_string_lossy().into_owned(),
                    s.clone()
                )?);
                if entry["asset"]["has_video"] == true {
                    pictures.push(entry["asset"]["id"].as_str().unwrap().to_string());
                }
                added.push(entry["asset"].clone());
            }
            if args["append"] == true && !pictures.is_empty() {
                storyboard::append_shots(pictures, s)?;
            }
            Ok(json!(added))
        }
        "media_meta" => edit!(media::set_asset_meta, "asset_id", "name", "tags"),
        "media_remove" => edit!(media::remove_asset, "asset_id"),
        "media_waveform" => Ok(json!(media::gen_waveform(media_path()?)?)),
        "beat_detect" => Ok(json!(crate::rhythm::rhythm_map(media_path()?)?)),
        "shots_append" => command!(storyboard::append_shots, "asset_ids"),
        "shots_arrange" => {
            storyboard::arrange_shots(
                arg!("expected"),
                arg!("order"),
                Some(rev),
                arg!("music_id"),
                Some(false),
                arg!("canvas"),
                arg!("offsets"),
                s,
            )?;
            Ok(json!(true))
        }
        "shot_sample" => command!(rough_cut::sample_shot, "clip_id", "classify"),
        "highlight_samples" => Ok(json!(rough_cut::highlight_samples(
            s,
            arg!("clip_id"),
            rev,
            args["classify"] == true
        )?)),
        "face_samples" => faces::face_samples(s, arg!("clip_id"), rev, arg!("chunk"), false),
        "crop" => {
            rough_cut::frame_shot(s, arg!("clip_id"), rev, arg!("anchor"), arg!("follow_path"))?;
            Ok(json!(true))
        }
        "track_create" if args["kind"] == "file" => {
            let mut track = timeline::create_file_track(s.clone())?;
            if let Some(name) = args["name"].as_str() {
                checked(timeline::rename_track(track.id.clone(), name.into(), s))?;
                track.name = name.into();
            }
            Ok(json!(track))
        }
        "track_create" => command!(timeline::add_track, "kind", "name"),
        "track_rename" => edit!(timeline::rename_track, "track_id", "name"),
        "track_remove" => edit!(timeline::remove_track, "track_id"),
        "track_reorder" => edit!(timeline::reorder_track, "from_idx", "to_idx"),
        "track_flags" => edit!(
            timeline::set_track_flags,
            "track_id",
            "locked",
            "hidden",
            "muted"
        ),
        "track_media" => edit!(
            timeline::set_track_media,
            "track_id",
            "video_on",
            "audio_on",
            "image_on",
            "text_on"
        ),
        "clip_add" => command!(
            timeline::drop_asset,
            "asset_id",
            "track_id",
            "start",
            "lane"
        ),
        "clip_duplicate" => command!(timeline::duplicate_clip, "clip_id", "track_id", "start"),
        "clip_split" => edit!(timeline::split_clip, "clip_id", "pos"),
        "clip_scenes" => command!(timeline::auto_split_scenes, "clip_id"),
        "clip_move" => edit!(
            timeline::move_clip,
            "clip_id",
            "new_start",
            "new_track_id",
            "lane"
        ),
        "clips_move" => edit!(timeline::move_clips, "entries"),
        "clip_trim" => command!(
            timeline::trim_clip,
            "clip_id",
            "edge",
            "new_start",
            "new_duration",
            "ripple"
        ),
        "clip_range" => command!(
            timeline::set_clip_range,
            "clip_id",
            "timeline_start_secs",
            "duration_secs",
            "source_in_secs"
        ),
        "clip_roll" => command!(timeline::roll_edit, "left_id", "right_id", "delta"),
        "clips_remove" => checked(timeline::remove_clips(arg!("clip_ids"), arg!("ripple"), s)?),
        "clip_speed" => edit!(timeline::set_speed, "clip_id", "speed"),
        "clip_freeze" => edit!(timeline::freeze_frame, "clip_id", "pos", "freeze_secs"),
        "clip_audio" => edit!(timeline::set_clip_audio, "clip_id", "volume", "muted"),
        "audio_detach" => edit!(timeline::detach_audio, "clip_id"),
        "audio_separate" => command!(ai::separate_stems, "clip_id"),
        "marker_add" => edit!(timeline::add_marker, "t", "label"),
        "marker_set" => edit!(timeline::set_marker, "t", "label", "color"),
        "marker_remove" => edit!(timeline::remove_marker, "t"),
        "canvas_set" => edit!(render::set_comp_size, "width", "height"),
        "clip_fx" => {
            let c = clip(&s, args)?;
            let mut fx = json!(c.fx);
            merge(&mut fx, &args["patch"]);
            checked(fx::set_clip_fx(
                c.id,
                serde_json::from_value(fx).map_err(|e| e.to_string())?,
                s,
            ))
        }
        "keyframe_set" => edit!(
            fx::set_keyframe,
            "clip_id",
            "prop",
            "t",
            "value",
            "interp",
            "bezier"
        ),
        "keyframe_remove" => edit!(fx::remove_keyframe, "clip_id", "prop", "t"),
        "transition_add" => edit!(
            fx::set_transition,
            "left_clip_id",
            "right_clip_id",
            "kind",
            "duration_secs"
        ),
        "transition_remove" => edit!(fx::remove_transition, "left_clip_id"),
        "chroma_key" => edit!(
            fx::set_chroma_key,
            "clip_id",
            "similarity",
            "color",
            "blend"
        ),
        "auto_chroma_key" => command!(fx::auto_chroma_key, "clip_id"),
        "matting" => command!(fx::auto_matting, "clip_id", "smooth_frames", "refine"),
        "matting_clear" => edit!(fx::clear_matting, "clip_id"),
        "text_add" => {
            let id = timeline::drop_text(arg!("start"), s.clone())?;
            timeline::set_clip_text(id.clone(), arg!("text"), s);
            Ok(json!(id))
        }
        "text_set" => {
            if clip(&s, args)?.text.is_none() {
                return Err("请选择文字片段".into());
            }
            edit!(timeline::set_clip_text, "clip_id", "text")
        }
        "article_to_video" => command!(fx::article_to_video, "text"),
        "text_overlay_add" => command!(fx::add_text_overlay, "overlay"),
        "text_overlay_set" => edit!(fx::update_text_overlay, "index", "overlay"),
        "text_overlay_remove" => edit!(fx::remove_text_overlay, "index"),
        "image_overlay_add" => command!(fx::add_image_overlay, "overlay"),
        "image_overlay_set" => edit!(fx::update_image_overlay, "index", "overlay"),
        "image_overlay_remove" => edit!(fx::remove_image_overlay, "index"),
        "scopes" => command!(render::analyze_scopes, "t"),
        "preview_frame" | "cover_export" => {
            let doc = s.inner.lock().unwrap().doc.clone();
            let frame = project_frame(doc, arg!("tick"))?;
            if tool == "cover_export" {
                let p = paths::output(root, &args["path"], &["png"])?;
                paths::write_new(&p, &frame)?;
                return Ok(json!(p));
            }
            Ok(json!(
                base64::engine::general_purpose::STANDARD.encode(frame)
            ))
        }
        "model_status" => Ok(
            json!({"models":crate::models::list_models(),"voices":ai::list_tts_voices(),"stems":ai::stem_engine_status(),"scene":crate::scene::scene_status()}),
        ),
        "subtitle_generate" => {
            let model: Option<String> = arg!("model");
            if model
                .as_ref()
                .is_some_and(|m| !matches!(m.as_str(), "ggml-base.bin" | "ggml-small.bin"))
            {
                return Err("不支持的模型".into());
            }
            let mix = args["mixdown"] == true;
            let replace = args["replace"] == true;
            let report = tauri::async_runtime::block_on(subtitles::transcribe_timeline_native(
                model,
                arg!("language"),
                replace,
                Some(rev.clone()),
                Some(mix),
                None,
                s.clone(),
            ))?;
            let d = &s.inner.lock().unwrap().doc;
            let end = d.clips.iter().map(|c| c.end()).max().unwrap_or(0);
            let tick = |t: f64| ((d.timebase.fps() * t).round() as i64).clamp(0, end);
            let cues = report
                .segments
                .iter()
                .map(|seg| veditor_core::SubtitleCue {
                    start: tick(seg.start_secs),
                    end: tick(seg.end_secs),
                    text: seg.text.clone(),
                })
                .collect::<Vec<_>>();
            Ok(json!({"recognition":report,"cues":cues}))
        }
        "subtitle_replace" => {
            subtitles::apply_story_captions(
                rev,
                arg!("replace"),
                arg!("mixdown"),
                arg!("cues"),
                s,
            )?;
            Ok(json!(true))
        }
        "subtitle_style" => edit!(subtitles::set_subtitle_style, "style"),
        "subtitle_import" => {
            let p = paths::input(root, &args["path"], &["srt", "ass"])?;
            if !s.inner.lock().unwrap().doc.subtitles.cues.is_empty() && args["replace"] != true {
                return Err("替换现有字幕需要 replace=true".into());
            }
            let path = p.to_string_lossy().into_owned();
            let count = if paths::allowed(&p, &["ass"]) {
                subtitles::import_ass(path, s)?
            } else {
                subtitles::import_srt(path, s)?
            };
            if count == 0 {
                return Err("没有有效字幕".into());
            }
            Ok(json!(count))
        }
        "subtitle_export" => {
            let p = paths::output(root, &args["path"], &["srt", "ass"])?;
            let d = &s.inner.lock().unwrap().doc;
            let text = if paths::allowed(&p, &["ass"]) {
                veditor_core::to_ass(
                    &d.subtitles.cues,
                    &d.subtitles.style,
                    d.timebase.fps(),
                    (d.width, d.height),
                )
            } else {
                veditor_core::to_srt(&d.subtitles.cues, d.timebase.fps())
            };
            paths::write_new(&p, text.as_bytes())?;
            Ok(json!(p))
        }
        "subtitle_edit" => command!(subtitles::edit_subtitle_cues, "expected", "next"),
        "transcript_cut" => {
            let cues = s.inner.lock().unwrap().doc.subtitles.cues.clone();
            transcript::cut_transcript(s, rev, cues, arg!("lines"), arg!("gaps"), false)?;
            Ok(json!(true))
        }
        "voice_generate" => dub(s, rev, args),
        "audio_mix" => {
            dubbing::voice_mix(s, rev, arg!("enable"), false)?;
            Ok(json!(true))
        }
        "export_presets" => Ok(json!(crate::export::list_export_presets())),
        "encoders" => Ok(json!(crate::export::detect_encoders())),
        _ => Err(format!("未知操作 {tool}")),
    }
}

fn project_frame(doc: veditor_core::Document, tick: i64) -> Result<Vec<u8>, String> {
    if tick < 0 || !doc.clips.iter().any(|c| tick < c.end()) {
        return Err("请指定时间轴范围内的帧".into());
    }
    crate::project::cover_bytes(doc, tick)
}
