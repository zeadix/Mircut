//! Output profiles are shared with the desktop selector and MCP tools.
use std::sync::LazyLock;

#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct OutputFormat<'a> {
    pub ext: &'a str,
    pub label: &'a str,
    pub muxer: &'a str,
    pub audio: &'a str,
    pub codecs: Vec<&'a str>,
}

pub static FORMATS: LazyLock<Vec<OutputFormat<'static>>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("formats.json")).expect("invalid export profiles")
});

pub fn output_format(ext: &str) -> Option<&'static OutputFormat<'static>> {
    FORMATS.iter().find(|f| f.ext.eq_ignore_ascii_case(ext))
}

impl OutputFormat<'_> {
    pub fn audio_only(&self) -> bool {
        self.codecs.is_empty()
    }

    pub fn default_encoder(&self) -> &str {
        match self.codecs.first().copied() {
            Some("h264") => "libx264",
            Some("vp9") => "libvpx-vp9",
            Some(other) => other,
            None => "libx264", // Unused for audio-only jobs.
        }
    }
}

pub fn validate_format(vcodec: &str, format: &str) -> Result<(), String> {
    let f = output_format(format).ok_or_else(|| format!("未知容器格式 · {format}"))?;
    if f.audio_only() || f.ext == "gif" {
        return Ok(());
    }
    // Hardware backend names are not codecs. In particular av1_nvenc is AV1.
    let codec = match vcodec {
        "libx264" => "h264",
        "libx265" => "hevc",
        "libvpx-vp9" => "vp9",
        "libsvtav1" | "libaom-av1" => "av1",
        _ => match vcodec.split_once('_') {
            Some((codec, "nvenc" | "qsv" | "vaapi" | "amf")) => codec,
            _ => vcodec,
        },
    };
    if f.codecs.contains(&codec) {
        Ok(())
    } else {
        Err(format!(
            "{} 不支持 {vcodec}，可改用 {}",
            f.label,
            f.default_encoder()
        ))
    }
}

#[test]
fn profiles_have_compatible_defaults() {
    for f in FORMATS.iter() {
        assert!(
            validate_format(f.default_encoder(), f.ext).is_ok(),
            "{}",
            f.ext
        );
        assert_eq!(output_format(&f.ext.to_uppercase()).unwrap().ext, f.ext);
    }
    assert!(validate_format("av1_nvenc", "webm").is_ok());
    assert!(validate_format("hevc_nvenc", "flv").is_err());
    assert!(validate_format("libx264", "unknown").is_err());
}
