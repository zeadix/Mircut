use crate::project;
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use veditor_core::Document;

pub static MEDIA: std::sync::LazyLock<Vec<&'static str>> = std::sync::LazyLock::new(|| {
    let mut extensions = crate::media::MEDIA_EXTS.clone();
    extensions.extend(["txt", "lrc"]);
    extensions
});
pub fn nonce() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!(
        "{}-{t}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}
pub fn resolve(root: &Path, raw: &str) -> Result<PathBuf, String> {
    let p = root
        .join(raw)
        .canonicalize()
        .map_err(|_| "找不到指定的本地文件或目录")?;
    if !p.starts_with(root) {
        return Err("路径超出 MCP 工作目录".into());
    }
    Ok(p)
}
pub fn allowed(p: &Path, ext: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ext.iter().any(|v| e.eq_ignore_ascii_case(v)))
}
pub fn input(root: &Path, raw: &Value, ext: &[&str]) -> Result<PathBuf, String> {
    let path = resolve(root, raw.as_str().ok_or("缺少路径")?)?;
    if !path.is_file() || !allowed(&path, ext) {
        return Err("文件类型不支持".into());
    }
    Ok(path)
}
pub fn output(root: &Path, raw: &Value, ext: &[&str]) -> Result<PathBuf, String> {
    let p = root.join(raw.as_str().ok_or("缺少输出路径")?);
    let dir = p
        .parent()
        .ok_or("无效的输出目录")?
        .canonicalize()
        .map_err(|_| "请先创建输出目录")?;
    let path = dir.join(p.file_name().ok_or("缺少文件名")?);
    if !dir.starts_with(root) || !allowed(&path, ext) || path.symlink_metadata().is_ok() {
        return Err("请使用工作目录内的新文件名并检查扩展名".into());
    }
    Ok(path)
}
pub fn write_new(p: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(p)
        .map_err(|e| e.to_string())?;
    if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(p);
        return Err(e.to_string());
    }
    Ok(())
}

pub fn validate(root: &Path, d: &mut Document) -> Result<(), String> {
    if d.assets
        .iter()
        .any(|a| a.path.contains("://") && !a.path.starts_with("text://"))
    {
        return Err("工程包含非本地资源".into());
    }
    project::map_sources(d, |raw, folder, _| {
        let p = resolve(root, raw)?;
        if folder {
            if !p.is_dir() {
                return Err("抠像目录不可用".into());
            }
        } else if !p.is_file() || !(allowed(&p, &MEDIA) || allowed(&p, &["cube", "3dl"])) {
            return Err("工程引用的素材类型不受支持".into());
        }
        Ok(p.to_string_lossy().into_owned())
    })?;
    for c in &d.clips {
        if c.start < 0
            || c.duration <= 0
            || c.start.checked_add(c.duration).is_none()
            || d.track(&c.track_id).is_none()
            || d.asset(&c.asset.asset_id).is_none()
        {
            return Err("工程中有无效的剪辑范围、轨道或素材引用".into());
        }
    }
    Ok(())
}

// Snapshot generated entries when a task finishes. Releasing a draft later must
// never recursively delete files subsequently saved by the user in the same folder.
#[derive(Default)]
pub struct Generated {
    roots: Vec<PathBuf>,
    entries: Vec<PathBuf>,
}
impl Generated {
    pub fn directory(&mut self, root: &Path) -> Result<PathBuf, String> {
        let p = root.join(format!("mircut-generated-{}", nonce()));
        fs::create_dir(&p).map_err(|e| e.to_string())?;
        self.roots.push(p.clone());
        Ok(p)
    }
    pub fn record(&mut self) {
        fn visit(dir: &Path, entries: &mut Vec<PathBuf>) {
            if let Ok(files) = fs::read_dir(dir) {
                for file in files.flatten() {
                    if file.file_type().is_ok_and(|t| t.is_dir()) {
                        visit(&file.path(), entries);
                    }
                    entries.push(file.path());
                }
            }
        }
        for dir in self.roots.drain(..) {
            if dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                visit(&dir, &mut self.entries);
            }
            self.entries.push(dir);
        }
    }
    pub fn append(&mut self, other: &mut Self) {
        self.entries.append(&mut other.entries);
    }
    pub fn keep(&mut self) {
        self.entries.clear();
    }
}
impl Drop for Generated {
    fn drop(&mut self) {
        self.record();
        for path in &self.entries {
            // Do not follow replaced parent directories out of the workspace.
            if path.canonicalize().as_deref().ok() != Some(path.as_path()) {
                continue;
            }
            if path.is_dir() {
                let _ = fs::remove_dir(path);
            } else {
                let _ = fs::remove_file(path);
            }
        }
    }
}

#[test]
fn draft_cleanup_keeps_files_added_later() {
    let mut files = Generated::default();
    let dir = files
        .directory(&std::env::temp_dir().canonicalize().unwrap())
        .unwrap();
    fs::write(dir.join("voice.wav"), b"generated").unwrap();
    files.record();
    fs::write(dir.join("mine.json"), b"user content").unwrap();
    drop(files);
    assert!(!dir.join("voice.wav").exists());
    assert!(dir.join("mine.json").is_file());
    fs::remove_file(dir.join("mine.json")).unwrap();
    fs::remove_dir(dir).unwrap();
}
