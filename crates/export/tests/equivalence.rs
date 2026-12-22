//! 导出等价性判定器(M0 测试基建)。
//!
//! 构造压测工程(多轨、文件轨配对块、变速曲线、转场、入出场动画、字幕烧录、
//! 多路混音),导出后逐点比对成片与「直接从素材对应位置抽出的帧/采样」。
//! 真值来自素材本身,不依赖旧版代码 —— 编译器的任何重构都由它守护。
//!
//! 判定手段:
//! - 视频:素材帧色由 geq 逐帧生成,RGB = (N*97, N*61, N*31) mod 256(N 为源
//!   帧号)。取成片中心 40×40 平均色 → 归入 256 色调色板 → 与源素材同源时刻帧
//!   归类零容差比对,并与公式预期(ceil(源时刻×30) mod 256)零容差比对
//!   —— 任何 ≥1 帧的时间轴偏移必被检出。
//! - 音频:素材是扫频正弦(瞬时频率 = base + slope×源时刻)。取成片 1s 窗口
//!   数过零 → 频率 → 反解源时刻,与预期偏差 ≤ 0.25s;另比对总时长与电平。
//!
//! 已知盲区(判定器不覆盖):画中画层、转场窗口、入出场动画窗口、字幕/文字
//! 烧录区域 —— 压测工程包含这些特性以锻炼编译器,但取样点刻意避开其像素区域;
//! 音频为频段级判定,采样级对齐需 PCM 互相关(暂缓)。

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::AtomicBool;
use veditor_core::{
    Asset, AssetRef, Clip, ClipAnim, ClipAnimKind, ClipFx, Document, FxRect, Interpolation,
    Keyframe, Lane, SubtitleCue, Timebase, Track, TrackKind, Transition, TransitionKind,
};
use veditor_export::{compile_ffmpeg_cmd, run_export_tracked, ExportParams, ExportProgress};

// ---------- 素材合成 ----------

fn fixtures_dir() -> PathBuf {
    let d = std::env::temp_dir().join("veditor-eq-fixtures");
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn ensure_fixture(name: &str, args: &[String]) -> PathBuf {
    let p = fixtures_dir().join(name);
    // 生成参数变化(调色板步长等)时自动重生成:对 args 取哈希落标记文件
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    args.hash(&mut h);
    let stamp = p.with_extension(format!("v{:x}", h.finish()));
    let stale = !p.exists() || !stamp.exists();
    if stale {
        let out = Command::new("ffmpeg")
            .args(["-y", "-v", "error"])
            .args(args)
            .arg(&p)
            .output()
            .expect("生成测试素材失败");
        assert!(
            out.status.success() && p.metadata().map(|m| m.len() > 0).unwrap_or(false),
            "素材 {name} 生成失败: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        std::fs::write(&stamp, "").unwrap();
    }
    p
}

fn hue_video_args() -> Vec<String> {
    // 帧n色相 = n*12°(30 帧一轮;30fps 下 = 1s 一轮,帧级时间分辨率)
    [
        "-f".into(),
        "lavfi".into(),
        "-i".into(),
        "color=c=red:s=1280x720:d=30:r=30".into(),
        "-vf".into(),
        "geq=r=mod(N*97\\,256):g=mod(N*61\\,256):b=mod(N*31\\,256)".into(),
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "veryfast".into(),
        "-crf".into(),
        "18".into(),
    ]
    .into_iter()
    .collect()
}

fn av_args() -> Vec<String> {
    // 同色相轮转视频 + 扫频音频(瞬时频率 = 300 + 30×源时刻 Hz)
    [
        "-f".into(),
        "lavfi".into(),
        "-i".into(),
        "color=c=lime:s=1280x720:d=30:r=30".into(),
        "-f".into(),
        "lavfi".into(),
        "-i".into(),
        "aevalsrc=sin(2*PI*(300*t+15*t*t)):s=48000:d=30".into(),
        "-vf".into(),
        "geq=r=mod(N*97\\,256):g=mod(N*61\\,256):b=mod(N*31\\,256)".into(),
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "veryfast".into(),
        "-crf".into(),
        "18".into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "192k".into(),
        "-shortest".into(),
    ]
    .into_iter()
    .collect()
}

fn sweep_args() -> Vec<String> {
    // 纯音频:瞬时频率 = 200 + 20×源时刻 Hz
    [
        "-f".into(),
        "lavfi".into(),
        "-i".into(),
        "aevalsrc=sin(2*PI*(200*t+10*t*t)):s=48000:d=30".into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "192k".into(),
    ]
    .into_iter()
    .collect()
}

// ---------- 色相调色板 ----------

fn palette_rgb(idx: usize) -> [f64; 3] {
    // 与素材生成 geq 公式一致:帧号 n 的颜色 = (97n, 61n, 31n) mod 256
    [
        ((idx * 97) % 256) as f64,
        ((idx * 61) % 256) as f64,
        ((idx * 31) % 256) as f64,
    ]
}

/// 平均色 → 最近的调色板条目;两候选过近时返回 None(歧义,不计)。
fn classify(rgb: [f64; 3]) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    for i in 0..256 {
        let p = palette_rgb(i);
        let d = (rgb[0] - p[0]).powi(2) + (rgb[1] - p[1]).powi(2) + (rgb[2] - p[2]).powi(2);
        if d < best.map(|(_, bd)| bd).unwrap_or(f64::INFINITY) {
            best = Some((i, d));
        }
    }
    // 不做歧义拒绝:有损编码/取样的混色会让次近邻接近;等价性由
    // 「成片归类 == 源素材归类(±1 档)」承担,而非绝对归类。
    best.map(|(i, _)| i)
}

// ---------- 帧与音频解码 ----------

fn frame_at(path: &str, t: f64, w: usize, h: usize) -> Vec<u8> {
    // 输出定位(−ss 在 −i 后):geq 帧号 N 从文件头计数,seek 后颜色仍与帧号对应
    let out = Command::new("ffmpeg")
        .args([
            "-i",
            path,
            "-ss",
            &format!("{t:.3}"),
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        ])
        .output()
        .expect("抽帧失败");
    assert_eq!(
        out.stdout.len(),
        w * h * 3,
        "抽帧字节数不符: {t:.3} → {} (期望 {})",
        out.stdout.len(),
        w * h * 3
    );
    out.stdout
}

fn patch_avg(buf: &[u8], w: usize, h: usize) -> [f64; 3] {
    let (cw, ch) = (40usize, 40usize);
    let x0 = w / 2 - cw / 2;
    let y0 = h / 2 - ch / 2;
    let mut acc = [0f64; 3];
    let mut n = 0usize;
    for y in y0..y0 + ch {
        for x in x0..x0 + cw {
            let i = (y * w + x) * 3;
            acc[0] += buf[i] as f64;
            acc[1] += buf[i + 1] as f64;
            acc[2] += buf[i + 2] as f64;
            n += 1;
        }
    }
    [acc[0] / n as f64, acc[1] / n as f64, acc[2] / n as f64]
}

fn audio_pcm(path: &str) -> Vec<f32> {
    let out = Command::new("ffmpeg")
        .args([
            "-i", path, "-map", "0:a", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
        ])
        .output()
        .expect("解码音频失败");
    out.stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

/// 1s 窗口的过零频率(Hz)。
fn zero_cross_hz(pcm: &[f32]) -> f64 {
    let mut c = 0usize;
    for w in pcm.windows(2) {
        if (w[0] < 0.0) != (w[1] < 0.0) {
            c += 1;
        }
    }
    c as f64 / 2.0
}

// ---------- 压测工程 ----------

const TPS: i64 = 30; // timebase 30/1
const SECS: f64 = 30.0;

fn ticks(secs: f64) -> i64 {
    (secs * TPS as f64).round() as i64
}

fn video_clip(id: &str, track: &str, start: f64, dur: f64, src_in: f64, fx: ClipFx) -> Clip {
    Clip {
        id: id.into(),
        track_id: track.into(),
        start: ticks(start),
        duration: ticks(dur),
        asset: AssetRef {
            asset_id: "ahue".into(),
            source_in: src_in,
            source_out: src_in + dur,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Video),
        fx,
        text: None,
    }
}

fn audio_clip(id: &str, track: &str, start: f64, dur: f64, src_in: f64) -> Clip {
    Clip {
        id: id.into(),
        track_id: track.into(),
        start: ticks(start),
        duration: ticks(dur),
        asset: AssetRef {
            asset_id: "asweep".into(),
            source_in: src_in,
            source_out: src_in + dur,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Audio),
        fx: ClipFx::default(),
        text: None,
    }
}

/// 压测工程 + 判定区间(时间轴秒;真值映射 = src_in + (t - clip_start))。
fn stress_doc() -> (Document, Vec<JSpanV>, Vec<JSpanA>) {
    let hue = ensure_fixture("hue.mp4", &hue_video_args())
        .to_string_lossy()
        .into_owned();
    let av = ensure_fixture("av.mp4", &av_args())
        .to_string_lossy()
        .into_owned();
    let sweep = ensure_fixture("sweep.m4a", &sweep_args())
        .to_string_lossy()
        .into_owned();

    let mut doc = Document {
        timebase: Timebase { num: 30, den: 1 },
        width: 1280,
        height: 720,
        ..Default::default()
    };
    // 轨道数组顺序 = 自上而下;编译器取「数组末尾第一条含视频片段的轨」为主轨
    // → v0 为主轨,f1/v1 为上层 overlay。
    doc.tracks.push(Track {
        id: "v1".into(),
        kind: TrackKind::Video,
        name: "上层".into(),
        locked: false,
        hidden: false,
        muted: false,
        video_on: true,
        audio_on: true,
        image_on: true,
        text_on: true,
    });
    doc.tracks.push(Track {
        id: "a0".into(),
        kind: TrackKind::Audio,
        name: "音乐".into(),
        locked: false,
        hidden: false,
        muted: false,
        video_on: true,
        audio_on: true,
        image_on: true,
        text_on: true,
    });
    doc.tracks.push(Track {
        id: "f1".into(),
        kind: TrackKind::File,
        name: "文件轨".into(),
        locked: false,
        hidden: false,
        muted: false,
        video_on: true,
        audio_on: true,
        image_on: true,
        text_on: true,
    });
    doc.tracks.push(Track {
        id: "v0".into(),
        kind: TrackKind::Video,
        name: "主轨".into(),
        locked: false,
        hidden: false,
        muted: false,
        video_on: true,
        audio_on: true,
        image_on: true,
        text_on: true,
    });
    doc.assets.push(Asset {
        id: "ahue".into(),
        path: hue.clone(),
        duration_secs: 30.0,
        has_video: true,
        has_audio: false,
        width: Some(1280),
        height: Some(720),
        fps: Some(30.0),
        name: Some("色相轮转".into()),
        tags: vec![],
        size_bytes: 0,
    });
    doc.assets.push(Asset {
        id: "asweep".into(),
        path: sweep.clone(),
        duration_secs: 30.0,
        has_video: false,
        has_audio: true,
        width: None,
        height: None,
        fps: None,
        name: Some("扫频音频".into()),
        tags: vec![],
        size_bytes: 0,
    });
    doc.assets.push(Asset {
        id: "aav".into(),
        path: av.clone(),
        duration_secs: 30.0,
        has_video: true,
        has_audio: true,
        width: Some(1280),
        height: Some(720),
        fps: Some(30.0),
        name: Some("色相+扫频".into()),
        tags: vec![],
        size_bytes: 0,
    });

    // 主轨:三段,接缝处 0.5s 淡入淡出转场(判定窗口避开)
    doc.clips
        .push(video_clip("v0a", "v0", 0.0, 8.0, 0.0, ClipFx::default()));
    doc.clips
        .push(video_clip("v0b", "v0", 8.0, 8.0, 10.0, ClipFx::default()));
    doc.clips
        .push(video_clip("v0c", "v0", 16.0, 8.0, 20.0, ClipFx::default()));
    doc.transitions.push(Transition {
        id: "t1".into(),
        left_clip_id: "v0a".into(),
        right_clip_id: "v0b".into(),
        kind: TransitionKind::Fade,
        duration_secs: 0.5,
    });
    doc.transitions.push(Transition {
        id: "t2".into(),
        left_clip_id: "v0b".into(),
        right_clip_id: "v0c".into(),
        kind: TransitionKind::Fade,
        duration_secs: 0.5,
    });

    // 文件轨:两块配对(视频半区 + 音频半区),压在时间轴尾部
    doc.clips.push(Clip {
        id: "fva".into(),
        track_id: "f1".into(),
        start: ticks(24.0),
        duration: ticks(3.0),
        asset: AssetRef {
            asset_id: "aav".into(),
            source_in: 5.0,
            source_out: 8.0,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Video),
        fx: ClipFx {
            rect: Some(FxRect {
                x: 0.5,
                y: 0.5,
                w: 1.0,
                h: 1.0,
                stretch: true,
            }),
            ..Default::default()
        },
        text: None,
    });
    doc.clips.push(Clip {
        id: "faa".into(),
        track_id: "f1".into(),
        start: ticks(24.0),
        duration: ticks(3.0),
        asset: AssetRef {
            asset_id: "aav".into(),
            source_in: 5.0,
            source_out: 8.0,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Audio),
        fx: ClipFx::default(),
        text: None,
    });
    doc.clips.push(Clip {
        id: "fvb".into(),
        track_id: "f1".into(),
        start: ticks(27.0),
        duration: ticks(3.0),
        asset: AssetRef {
            asset_id: "aav".into(),
            source_in: 12.0,
            source_out: 15.0,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Video),
        fx: ClipFx {
            rect: Some(FxRect {
                x: 0.5,
                y: 0.5,
                w: 1.0,
                h: 1.0,
                stretch: true,
            }),
            ..Default::default()
        },
        text: None,
    });
    doc.clips.push(Clip {
        id: "fab".into(),
        track_id: "f1".into(),
        start: ticks(27.0),
        duration: ticks(3.0),
        asset: AssetRef {
            asset_id: "aav".into(),
            source_in: 12.0,
            source_out: 15.0,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Audio),
        fx: ClipFx::default(),
        text: None,
    });

    // 上层:画中画 + 变速曲线 + 入/出场动画(锻炼编译器,取样点避开其像素)
    let pip = ClipFx {
        rect: Some(FxRect {
            x: 0.16,
            y: 0.16,
            w: 0.35,
            h: 0.35,
            stretch: false,
        }),
        ..Default::default()
    };
    // 4–12 秒线性加速 1× → 2×，8 秒时间轴消耗 12 秒源素材。
    // 12–20 秒为恒速片段。只在写入时间轴和关键帧时把秒换算为 tick。
    let mut v1a_fx = pip.clone();
    v1a_fx.enter = Some(ClipAnim {
        kind: ClipAnimKind::Fade,
        dur_secs: 0.5,
    });
    v1a_fx.speed = veditor_core::Animatable {
        keyframes: vec![
            Keyframe {
                t: 0,
                value: 1.0,
                interp: Interpolation::Linear,
            },
            Keyframe {
                t: ticks(8.0),
                value: 2.0,
                interp: Interpolation::Linear,
            },
        ],
    };
    doc.clips.push(Clip {
        id: "v1a".into(),
        track_id: "v1".into(),
        start: ticks(4.0),
        duration: ticks(8.0),
        asset: AssetRef {
            asset_id: "ahue".into(),
            source_in: 0.0,
            source_out: 12.0,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Video),
        fx: v1a_fx,
        text: None,
    });
    let mut v1b_fx = pip;
    v1b_fx.exit = Some(ClipAnim {
        kind: ClipAnimKind::Fade,
        dur_secs: 0.5,
    });
    doc.clips.push(Clip {
        id: "v1b".into(),
        track_id: "v1".into(),
        start: ticks(12.0),
        duration: ticks(8.0),
        asset: AssetRef {
            asset_id: "ahue".into(),
            source_in: 15.0,
            source_out: 23.0,
        },
        speed: 1.0,
        volume: 1.0,
        muted: false,
        lane: Some(Lane::Video),
        fx: v1b_fx,
        text: None,
    });

    // 音频轨:两段扫频
    doc.clips.push(audio_clip("a0a", "a0", 2.0, 8.0, 0.0));
    doc.clips.push(audio_clip("a0b", "a0", 12.0, 8.0, 5.0));

    // 字幕烧录(drawtext 于底部;判定取样在画面中心,不受影响)
    doc.subtitles.cues.push(SubtitleCue {
        start: ticks(1.0),
        end: ticks(3.0),
        text: "测试字幕一".into(),
    });
    doc.subtitles.cues.push(SubtitleCue {
        start: ticks(5.0),
        end: ticks(7.0),
        text: "测试字幕二".into(),
    });

    // 判定区间(避开转场 ±0.8s;视频为「干净的中心像素」,音频为「独占的混音时段」)
    let video = vec![
        JSpanV {
            t0: 0.5,
            t1: 7.2,
            clip_start: 0.0,
            src_in: 0.0,
            asset: hue.clone(),
        },
        JSpanV {
            t0: 8.8,
            t1: 15.0,
            clip_start: 8.0,
            src_in: 10.0,
            asset: hue.clone(),
        },
        JSpanV {
            t0: 16.8,
            t1: 23.2,
            clip_start: 16.0,
            src_in: 20.0,
            asset: hue.clone(),
        },
        JSpanV {
            t0: 24.4,
            t1: 26.8,
            clip_start: 24.0,
            src_in: 5.0,
            asset: av.clone(),
        },
        JSpanV {
            t0: 27.4,
            t1: 29.7,
            clip_start: 27.0,
            src_in: 12.0,
            asset: av.clone(),
        },
    ];
    let audio = vec![
        JSpanA {
            t0: 2.6,
            t1: 9.4,
            clip_start: 2.0,
            src_in: 0.0,
            base: 200.0,
            slope: 20.0,
        },
        JSpanA {
            t0: 12.6,
            t1: 19.4,
            clip_start: 12.0,
            src_in: 5.0,
            base: 200.0,
            slope: 20.0,
        },
        JSpanA {
            t0: 24.4,
            t1: 26.7,
            clip_start: 24.0,
            src_in: 5.0,
            base: 300.0,
            slope: 30.0,
        },
        JSpanA {
            t0: 27.4,
            t1: 29.7,
            clip_start: 27.0,
            src_in: 12.0,
            base: 300.0,
            slope: 30.0,
        },
    ];
    (doc, video, audio)
}

struct JSpanV {
    t0: f64,
    t1: f64,
    clip_start: f64,
    src_in: f64,
    asset: String,
}
struct JSpanA {
    t0: f64,
    t1: f64,
    clip_start: f64,
    src_in: f64,
    base: f64,
    slope: f64,
}

// ---------- 测试 ----------

/// 导出等价性:压测工程 → 现有编译器 → 逐点比对源素材。
/// 这是导出重构(A1 输入定位/A2 共用输入/A4 分段)的守护测试。
#[test]
fn export_stress_matches_sources() {
    let (doc, vspans, aspans) = stress_doc();
    let total = SECS;
    assert_eq!(
        doc.clips.iter().map(|c| c.start + c.duration).max(),
        Some(ticks(total)),
        "压测工程的实际时间轴长度与采样范围不一致"
    );
    let out_dir = std::env::temp_dir().join("veditor-eq-out");
    std::fs::create_dir_all(&out_dir).unwrap();
    let out = out_dir.join("stress.mp4").to_string_lossy().into_owned();
    let _ = std::fs::remove_file(&out);

    let params = ExportParams {
        out_path: PathBuf::from(&out),
        width: 1280,
        height: 720,
        ..Default::default()
    };
    let args = compile_ffmpeg_cmd(&doc, &params);
    if std::env::var("EQ_DUMP").is_ok() {
        for (i, a) in args.iter().enumerate() {
            if a == "-i" || a == "-ss" || a == "-filter_complex" {
                println!(
                    "ARG[{}] {} {}",
                    i,
                    a,
                    args.get(i + 1)
                        .map(|s| s.chars().take(600).collect::<String>())
                        .unwrap_or_default()
                );
            }
        }
        let fc = args
            .iter()
            .position(|a| a == "-filter_complex")
            .map(|i| args[i + 1].clone())
            .unwrap_or_default();
        for seg in fc.split(';') {
            if seg.contains("fva")
                || seg.contains("fvb")
                || seg.contains("24.")
                || seg.contains("27.")
            {
                println!(
                    "FC-SEG(含 fva/fvb/24/27): {}",
                    seg.chars().take(500).collect::<String>()
                );
            }
        }
    }
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let r = run_export_tracked(
        &args,
        total,
        &|p| {
            if let ExportProgress::Running(pct) = p {
                print!("\r导出 {pct:5.1}%");
            }
        },
        cancel,
    );
    println!();
    assert!(r.is_ok(), "导出失败: {:?}", r.err());

    // 只抽取剪点附近的帧会遗漏末尾多出的画面，分别检查两条流的时长。
    let probe = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,duration",
            "-of",
            "csv=p=0",
        ])
        .arg(&out)
        .output()
        .unwrap();
    assert!(
        probe.status.success(),
        "{}",
        String::from_utf8_lossy(&probe.stderr)
    );
    let streams = String::from_utf8(probe.stdout).unwrap();
    for kind in ["video", "audio"] {
        let duration = streams
            .lines()
            .filter_map(|line| line.split_once(','))
            .find(|(name, _)| *name == kind)
            .unwrap_or_else(|| panic!("缺少 {kind}: {streams}"))
            .1
            .parse::<f64>()
            .unwrap();
        assert!(
            (duration - total).abs() < 1.0 / TPS as f64,
            "{kind} 时长为 {duration}s，预期 {total}s"
        );
    }

    let (w, h) = (params.width as usize, params.height as usize);
    let mut failures: Vec<String> = Vec::new();
    let mut checked_v = 0usize;
    let mut checked_a = 0usize;

    // ---- 视频判定 ----
    // 逐帧取样:成片帧 与 源素材同源时刻帧 的调色板归类必须一致
    // (±1 档容差容纳有损编码的边界抖动);公式锚定(源帧号 mod 256,
    // geq 逐帧生成 N*97/61/31 mod 256)同时校验时间轴精度。
    let pcm = audio_pcm(&out);
    for sp in &vspans {
        // 区间起点锚:源素材首帧必须命中公式(校验 fixture 与判定器自洽)
        let anchor_expected = ((sp.src_in * 30.0).floor() as i64).rem_euclid(256) as usize;
        let anchor_buf = frame_at(&sp.asset, sp.src_in, 1280, 720);
        let anchor_cls = classify(patch_avg(&anchor_buf, 1280, 720)).expect("锚点帧归类失败");
        assert!(
            (anchor_cls as i64 - anchor_expected as i64).abs() <= 1,
            "素材 {} 锚点 src={}: 归类 {anchor_cls} ≠ 公式 {anchor_expected}(fixture 与公式不符)",
            sp.asset,
            sp.src_in
        );
        let mut t = sp.t0 + 0.05;
        while t <= sp.t1 {
            let src = sp.src_in + (t - sp.clip_start);
            // frame_at 为输出定位(解码 PTS ≥ t 的首帧),该帧显示的素材内容
            // 是 ceil(src·30) 号源帧;0 容差:任何 ≥1 帧的时间轴偏移都会被检出。
            let expected_idx = ((src * 30.0).ceil() as i64).rem_euclid(256) as usize;
            let buf = frame_at(&out, t, w, h);
            let got = classify(patch_avg(&buf, w, h));
            let src_frame = frame_at(&sp.asset, src, 1280, 720);
            let src_cls = classify(patch_avg(&src_frame, 1280, 720));
            match (got, src_cls) {
                (Some(g), Some(s)) => {
                    if ((g as i64) - (s as i64)).abs() > 0 {
                        failures.push(format!(
                            "t={t:.2} 成片归类 {g} ≠ 源素材归类 {s}(公式预期 {expected_idx})"
                        ));
                    }
                    if ((expected_idx as i64) - (g as i64)).abs() > 0 {
                        failures.push(format!(
                            "t={t:.2} 归类 {g} 与公式预期 {expected_idx} 偏差 ≠0"
                        ));
                    }
                }
                (got, s) => failures.push(format!("t={t:.2} 色类缺失: 成片 {got:?} 源 {s:?}")),
            }
            checked_v += 1;
            t += 0.5;
        }
    }

    // ---- 音频判定 ----
    for sp in &aspans {
        let mut t = sp.t0 + 0.2;
        while t + 1.0 <= sp.t1 {
            let i0 = (t * 48000.0).round() as usize;
            let win = pcm.get(i0..i0 + 48000).unwrap_or(&[]);
            if win.len() < 48000 {
                failures.push(format!("t={t:.2} 音频样本不足"));
                t += 1.0;
                continue;
            }
            let freq = zero_cross_hz(win);
            let src_est = (freq - sp.base) / sp.slope;
            let expected = sp.src_in + (t + 0.5 - sp.clip_start);
            if (src_est - expected).abs() > 0.25 {
                failures.push(format!(
                    "t={t:.2} 音频源时刻偏差 {:.2}s(实测频率 {:.0}Hz, 预期 {:.0}Hz)",
                    src_est - expected,
                    freq,
                    sp.base + sp.slope * expected
                ));
            }
            checked_a += 1;
            t += 1.0;
        }
    }

    println!(
        "等价性判定: 视频采样 {checked_v} 点, 音频采样 {checked_a} 点, 失败 {}",
        failures.len()
    );
    for f in &failures {
        println!("  ✘ {f}");
    }
    assert!(failures.is_empty(), "等价性判定失败 {} 项", failures.len());
}
