//! Only release metadata signed by the pinned desktop key may authorize an install.
use crate::{
    rough_cut,
    state::{AppState, Inner},
    verify_signature_with, MANIFEST_SIGNING_PUBKEY,
};
use semver::Version;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Read, sync::Mutex, time::Duration};
use tauri::{utils::config::BundleType, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

const URL: &str = "https://mircut.download.zeadix.com/latest.json";

#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Vec<u8>)>>);

fn read(url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    ureq::get(url)
        .set("Cache-Control", "no-cache")
        .timeout(Duration::from_secs(12))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(404, _) => "更新清单或签名尚未发布，请稍后再试。".to_owned(),
            _ => format!("暂时无法读取更新信息，请稍后重试。{e}"),
        })?
        .into_reader()
        .take(limit + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    if data.len() as u64 > limit {
        return Err("更新信息过大".into());
    }
    Ok(data)
}

async fn signed_manifest() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let data = read(URL, 4 * 1024 * 1024)?;
        let sig = read(&format!("{URL}.sig"), 4096)?;
        verify_signature_with(
            &data,
            &String::from_utf8(sig).map_err(|e| e.to_string())?,
            &MANIFEST_SIGNING_PUBKEY,
        )?;
        serde_json::from_slice(&data).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn newer(m: &Value) -> Result<bool, String> {
    let v = Version::parse(m["version"].as_str().unwrap_or_default()).map_err(|e| e.to_string())?;
    Ok(v.pre.is_empty() && v > Version::parse(env!("CARGO_PKG_VERSION")).unwrap())
}

fn platform(bundle: Option<BundleType>, arch: &str) -> Option<&'static str> {
    match (bundle?, arch) {
        (BundleType::AppImage, "x86_64") => Some("linux-x86_64-appimage"),
        (BundleType::Deb, "x86_64") => Some("linux-x86_64-deb"),
        (BundleType::Msi, "x86_64") => Some("windows-x86_64-msi"),
        (BundleType::Nsis, "x86_64") => Some("windows-x86_64-nsis"),
        (BundleType::App, "aarch64") => Some("darwin-aarch64-app"),
        _ => None,
    }
}
fn target() -> Option<&'static str> {
    platform(
        tauri::utils::platform::bundle_type(),
        std::env::consts::ARCH,
    )
}

fn supported(m: &Value, key: &str) -> bool {
    let p = &m["platforms"][key];
    m["updater_pubkey"].as_str().is_some_and(|s| !s.is_empty())
        && p["signature"].as_str().is_some_and(|s| !s.is_empty())
        && p["url"]
            .as_str()
            .is_some_and(|s| s.starts_with("https://mircut.download.zeadix.com/"))
        && p["sha256"]
            .as_str()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}

#[tauri::command]
pub async fn check_update() -> Result<Value, String> {
    let m = signed_manifest().await?;
    Ok(json!({
        "current": env!("CARGO_PKG_VERSION"),
        "latest": m["version"],
        "date": m["date"],
        "updateAvailable": newer(&m)?,
        "canInstall": target().is_some_and(|k| supported(&m, k)),
        "changes": m["changes"].as_array().cloned().unwrap_or_default(),
        "changesEn": m["changes_en"].as_array().cloned().unwrap_or_default(),
        "history": m["history"].as_array().cloned().unwrap_or_default()
    }))
}

#[tauri::command]
pub async fn download_update(app: tauri::AppHandle, version: String) -> Result<(), String> {
    let key = target().ok_or("当前安装方式需要从官网下载")?;
    let m = signed_manifest().await?;
    if !newer(&m)? || m["version"] != version || !supported(&m, key) {
        return Err("版本已变化或不支持，请重新检查".into());
    }
    // The ephemeral package verification key is covered by the detached Ed25519 signature.
    let updater = app
        .updater_builder()
        .target(key)
        .pubkey(m["updater_pubkey"].as_str().unwrap())
        .endpoints(vec![URL.parse().unwrap()])
        .map_err(|e| e.to_string())?
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let mut update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("暂无可用更新")?;
    if update.raw_json != m
        || update.version != version
        || update.download_url.as_str() != m["platforms"][key]["url"].as_str().unwrap()
    {
        return Err("清单已变化，请重新检查".into());
    }
    update.timeout = Some(Duration::from_secs(1800));
    let mut received = 0u64;
    let mut last = 0;
    let bytes = update
        .download(
            |len, total| {
                received += len as u64;
                if let Some(size) = total.filter(|s| *s > 0) {
                    let percent = (received * 100 / size).min(99);
                    if percent > last {
                        last = percent;
                        let _ = app.emit(
                            "update-download-progress",
                            json!({"percent":percent,"received":received,"total":size}),
                        );
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    if m["platforms"][key]["sha256"] != format!("{:x}", Sha256::digest(&bytes)) {
        return Err("安装包校验失败".into());
    }
    *app.state::<Pending>().0.lock().unwrap() = Some((update, bytes));
    Ok(())
}

fn guard(inner: &Inner, revision: &str) -> Result<(), String> {
    rough_cut::check_revision(inner, revision).map_err(|_| "工程已变化，请重新保存")?;
    let d = &inner.doc;
    if inner.saved_revision.as_deref() != Some(revision)
        && (inner.saved_revision.is_some()
            || inner.project_path.is_some()
            || !d.assets.is_empty()
            || !d.clips.is_empty()
            || !d.subtitles.cues.is_empty())
    {
        return Err("请先保存工程再安装更新".into());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn install_update(
    app: tauri::AppHandle,
    version: String,
    revision: String,
) -> Result<(), String> {
    let pending = app.state::<Pending>();
    let mut ready = pending.0.lock().unwrap();
    let (update, bytes) = ready
        .as_ref()
        .filter(|(u, _)| u.version == version)
        .ok_or("请先下载并验证更新")?;
    let state = app.state::<AppState>();
    let inner = state.inner.lock().unwrap();
    guard(&inner, &revision)?;
    let export = crate::export::state_export_cancel().lock().unwrap();
    if export
        .as_ref()
        .is_some_and(|token| std::sync::Arc::strong_count(token) > 1)
    {
        return Err("请等待导出结束".into());
    }
    update.install(bytes).map_err(|e| e.to_string())?;
    ready.take();
    drop(export);
    drop(inner);
    drop(ready);
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updater_config_loads_before_signed_manifest_is_available() {
        let app: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let config: tauri_plugin_updater::Config =
            serde_json::from_value(app["plugins"]["updater"].clone()).unwrap();
        // download_update supplies both values only after verifying the signed manifest.
        assert!(config.endpoints.is_empty());
        assert!(config.pubkey.is_empty());
    }

    #[test]
    fn update_targets_and_versions() {
        assert_eq!(
            platform(Some(BundleType::Deb), "x86_64"),
            Some("linux-x86_64-deb")
        );
        assert_eq!(
            platform(Some(BundleType::AppImage), "x86_64"),
            Some("linux-x86_64-appimage")
        );
        assert_eq!(platform(None, "x86_64"), None);
        assert!(!newer(&json!({"version":env!("CARGO_PKG_VERSION")})).unwrap());
        assert!(!newer(&json!({"version":"99.0.0-beta.1"})).unwrap());
        assert!(newer(&json!({"version":"99.0.0"})).unwrap());
        assert!(newer(&json!({"version":"xxx"})).is_err());
        assert!(!supported(&json!({}), "linux-x86_64-deb"));
    }
    #[test]
    fn manifest_matches_tauri_targets() {
        let manifest: Value =
            serde_json::from_str(include_str!("../../../docs/latest.manifest.example.json"))
                .unwrap();
        let release: tauri_plugin_updater::RemoteRelease =
            serde_json::from_value(manifest.clone()).unwrap();
        for (bundle, arch) in [
            (BundleType::Deb, "x86_64"),
            (BundleType::AppImage, "x86_64"),
            (BundleType::Msi, "x86_64"),
            (BundleType::Nsis, "x86_64"),
            (BundleType::App, "aarch64"),
        ] {
            let key = platform(Some(bundle), arch).unwrap();
            assert_eq!(
                release.download_url(key).unwrap().as_str(),
                manifest["platforms"][key]["url"]
            );
            assert_eq!(release.signature(key).unwrap(), "EXAMPLE_SIGNATURE");
        }
    }

    #[test]
    fn unsaved_or_changed_project_blocks_install() {
        let mut inner = Inner::default();
        let rev = rough_cut::revision(&inner).unwrap();
        assert!(guard(&inner, &rev).is_ok());
        inner.project_path = Some("test.json".into());
        assert!(guard(&inner, &rev).is_err());
        let rev = rough_cut::revision(&inner).unwrap();
        assert!(guard(&inner, &rev).is_err());
        inner.saved_revision = Some(rev.clone());
        assert!(guard(&inner, &rev).is_ok());
    }
}
