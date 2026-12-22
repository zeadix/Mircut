//! 分镜短版最多 120 秒。仅解码可用区间，10 ms 一帧。
use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Default)]
pub(crate) struct Rhythm {
    pub(crate) beats: Vec<f64>,
    accents: Vec<f64>,
    bpm: Option<u32>,
}

#[tauri::command(async)]
pub(crate) fn rhythm_map(path: String) -> Result<Rhythm, String> {
    let out = Command::new("ffmpeg")
        .args([
            "-nostdin", "-v", "error", "-i", &path, "-vn", "-t", "120", "-ac", "1", "-ar", "8000",
            "-f", "s16le", "pipe:1",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err("无法读取配乐".into());
    }
    Ok(analyze(&out.stdout))
}

fn analyze(pcm: &[u8]) -> Rhythm {
    let mut low = 0.0_f64;
    let mut previous = [0.; 3];
    let mut flux = Vec::new();
    for window in pcm.as_chunks::<160>().0 {
        let mut energy = [0.; 3];
        for pair in window.as_chunks::<2>().0 {
            let x = i16::from_le_bytes([pair[0], pair[1]]) as f64 / 32768.;
            low += 0.14 * (x - low);
            for (sum, v) in energy.iter_mut().zip([low, x, x - low]) {
                *sum += v * v;
            }
        }
        let mut onset = 0.;
        for i in 0..3 {
            let level = (1. + 100. * (energy[i] / 80.).sqrt()).ln();
            onset += (level - previous[i]).max(0.);
            previous[i] = level;
        }
        flux.push(onset);
    }
    let n = flux.len();
    if n < 3 {
        return Rhythm::default();
    }
    // 合并连续起音，局部阈值随音乐响度变化。以峰值为中心抑制同一鼓点的回声。
    let strength: Vec<_> = (0..n)
        .map(|i| flux[i] + 0.6 * flux.get(i + 1).copied().unwrap_or(0.))
        .collect();
    let mut peaks = Vec::new();
    for i in 1..n - 1 {
        let local = &strength[i.saturating_sub(30)..(i + 31).min(n)];
        let v = strength[i];
        if v < 0.45
            || v < local.iter().sum::<f64>() * 2.5 / local.len() as f64
            || v <= strength[i - 1]
            || v < strength[i + 1]
        {
            continue;
        }
        if let Some(&last) = peaks.last() {
            if i - last < 20 {
                if strength[last] < v {
                    peaks.pop();
                } else {
                    continue;
                }
            }
        }
        peaks.push(i);
    }
    let mut result = Rhythm::default();
    // 用实际起音间隔投票。缺少重复节奏时不推测 BPM，也不填造剪点。
    if peaks.len() >= 5 {
        let mut votes = [0usize; 87];
        for p in peaks.windows(2) {
            let gap = p[1] - p[0];
            if (30..=86).contains(&gap) {
                votes[gap] += 1;
            }
        }
        let score = |lag: usize| {
            votes[lag] * 3
                + votes[lag - 1] * 2
                + votes[lag + 1] * 2
                + votes[lag - 2]
                + votes[lag + 2]
        };
        let lag = (32..=84).max_by_key(|&i| score(i)).unwrap();
        if votes[lag - 2..=lag + 2].iter().sum::<usize>() * 2 >= peaks.len() - 1 {
            result.bpm = Some((6000. / lag as f64).round() as u32);
        }
    }
    for &i in &peaks {
        let time = i as f64 / 100.;
        result.beats.push(time);
        let loudest = strength[i.saturating_sub(100)..(i + 101).min(n)]
            .iter()
            .copied()
            .fold(0., f64::max);
        if strength[i] >= 0.8 * loudest {
            result.accents.push(time);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn silence_and_sustained_tone_have_no_cuts() {
        assert!(analyze(&[0; 32000]).beats.is_empty());
        let data: Vec<_> = (0..16000)
            .flat_map(|i| ((i as f64 * 0.345575).sin().mul_add(12000., 0.) as i16).to_le_bytes())
            .collect();
        assert!(analyze(&data).beats.is_empty());
    }
    #[test]
    fn real_ffmpeg_alternating_accents() {
        let path = std::env::temp_dir().join(format!("rhythm-{}.wav", std::process::id()));
        let Ok(status)=Command::new("ffmpeg").args(["-v","error","-y","-f","lavfi","-i","aevalsrc=sin(2*PI*120*t)*lt(mod(t+0.25\\,0.5)\\,0.06)*if(lt(mod(t\\,1)\\,0.5)\\,0.8\\,0.05):s=8000:d=6"]).arg(&path).status() else {return};
        assert!(status.success());
        let result = rhythm_map(path.to_string_lossy().into_owned());
        std::fs::remove_file(path).unwrap();
        let r = result.unwrap();
        assert_eq!(r.bpm, Some(120));
        assert_eq!(r.beats.len(), 12);
        assert_eq!(r.accents.len(), 6);
        assert!((r.accents[0] - 0.25).abs() <= 0.011);
    }
}
