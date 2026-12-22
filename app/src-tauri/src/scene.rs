//! 本地可选场景分类。只传入取样像素，脚本不读取工程或素材路径。
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};
pub(crate) const MODEL: &str = "mobilenetv2-12.onnx";
const HASH: &str = "c0c3f76d93fa3fd6580652a45618618a220fced18babf65774ed169de0432ad5";
fn engine() -> Command {
    let mut cmd = Command::new(if cfg!(windows) { "python" } else { "python3" });
    cmd.args(["-I", "-c", include_str!("scene.py")]);
    cmd
}
pub(crate) fn verified(path: &Path) -> bool {
    std::fs::read(path).is_ok_and(|bytes| format!("{:x}", Sha256::digest(bytes)) == HASH)
}
#[tauri::command(async)]
pub(crate) fn scene_status() -> &'static str {
    if !engine().output().is_ok_and(|o| o.status.success()) {
        return "noEngine";
    }
    let file = crate::models::models_dir().join(MODEL);
    if !file.exists() {
        return "missing";
    }
    if !verified(&file) {
        return "invalid";
    }
    "ready"
}
pub(crate) fn classify(model: &Path, pixels: &[u8]) -> Result<Option<String>, String> {
    Ok(classify_batch(model, pixels)?.into_iter().next().flatten())
}
pub(crate) fn classify_batch(model: &Path, pixels: &[u8]) -> Result<Vec<Option<String>>, String> {
    if !verified(model) {
        return Err("场景模型缺失或校验失败".into());
    }
    let mut child = engine()
        .arg(model)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let write = child.stdin.take().ok_or("无法传入画面")?.write_all(pixels);
    let result = child.wait_with_output().map_err(|e| e.to_string())?;
    if !result.status.success() || write.is_err() {
        return Err("识别失败，请检查 Python 3、OpenCV 和 NumPy".into());
    }
    serde_json::from_slice(&result.stdout).map_err(|e| e.to_string())
}
#[test]
#[ignore = "需要本机 OpenCV、MobileNet 与海岸样片"]
fn coast_inference() {
    let file = std::env::var("MIRCUT_TEST_IMAGE").unwrap();
    let model = std::env::var("MIRCUT_TEST_MODEL").unwrap();
    let pixels = crate::rough_cut::pixels(&file, 0., 224, 224).unwrap();
    assert_eq!(
        classify(Path::new(&model), &pixels).unwrap().as_deref(),
        Some("海边")
    );
}
