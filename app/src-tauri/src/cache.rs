//! 临时缓存治理:按字节预算对缓存目录做 LRU 淘汰。
//!
//! 覆盖:预览帧(render-cache)、实时引擎帧(render-cache-rt)、媒体缓存(thumbs/代理)。
//! 不碰用户资产(模型/音色/素材包/工程)——它们再下载代价高,不属"缓存"。
//! 触发:应用启动后台线程 + 预览帧每 300 次生成(见 media.rs)。

/// 单目录预算:预览帧 + 实时帧(每帧 PNG 可达数 MB,刮擦一遍就上 GB)
pub(crate) const FRAMES_BUDGET: u64 = 512 * 1024 * 1024;
/// 媒体缓存预算:缩略图(小)+ 代理(每个 ~百 MB 级,重新生成代价高,LRU 兜底)
pub(crate) const MEDIA_BUDGET: u64 = 1024 * 1024 * 1024;

/// 纯函数:按 mtime 从旧到新淘汰,直到总大小 ≤ budget。返回待删除路径(含被淘汰的)。
fn evict_to_budget(
    mut entries: Vec<(std::path::PathBuf, u64, i64)>,
    budget: u64,
) -> Vec<std::path::PathBuf> {
    // 旧 → 新
    entries.sort_by_key(|(_, _, m)| *m);
    let total: u64 = entries.iter().map(|(_, s, _)| *s).sum();
    if total <= budget {
        return Vec::new();
    }
    let mut over = total - budget;
    let mut out = Vec::new();
    for (p, size, _) in entries {
        if over == 0 {
            break;
        }
        out.push(p);
        over = over.saturating_sub(size);
    }
    out
}

/// 单目录递归收集文件 (路径, 大小, mtime 秒)。
fn collect(dir: &std::path::Path) -> Vec<(std::path::PathBuf, u64, i64)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for e in rd.flatten() {
        if e.file_type().is_ok_and(|t| t.is_symlink()) {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            out.extend(collect(&p));
        } else if let Ok(md) = e.metadata() {
            let mtime = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            out.push((p, md.len(), mtime));
        }
    }
    out
}

/// 对单个缓存目录执行预算淘汰;返回删除的文件数与释放的字节。
pub(crate) fn sweep_dir(dir: &std::path::Path, budget: u64) -> (usize, u64) {
    if !dir.exists() {
        return (0, 0);
    }
    let entries = collect(dir);
    let victims = evict_to_budget(entries, budget);
    let mut freed = 0u64;
    let mut n = 0usize;
    for p in victims {
        let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(&p).is_ok() {
            freed += size;
            n += 1;
        }
    }
    // 顺带清空空子目录(帧缓存含 asset/ 子层)
    remove_empty_subdirs(dir);
    (n, freed)
}

fn remove_empty_subdirs(dir: &std::path::Path) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        if e.file_type().is_ok_and(|t| t.is_symlink()) {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            remove_empty_subdirs(&p);
            if std::fs::read_dir(&p)
                .map(|mut d| d.next().is_none())
                .unwrap_or(false)
            {
                let _ = std::fs::remove_dir(&p);
            }
        }
    }
}

/// 全量清扫(启动后台线程调用):三处缓存目录各按预算。
pub(crate) fn sweep_caches() {
    let root = std::env::temp_dir();
    let frames = root.join("veditor-render-cache");
    let rt = root.join("veditor-render-cache-rt");
    let media = root.join("veditor-media-cache");
    let (_, f1) = sweep_dir(&frames, FRAMES_BUDGET);
    let (_, f2) = sweep_dir(&rt, FRAMES_BUDGET);
    let (_, f3) = sweep_dir(&media, MEDIA_BUDGET);
    let total = f1 + f2 + f3;
    if total > 0 {
        crate::diag::log_cmd(
            "cache-sweep",
            &format!("freed {} bytes (frames+rt+media)", total),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evict_respects_budget_and_keeps_newest() {
        let entries = vec![
            (std::path::PathBuf::from("/a"), 600, 100),
            (std::path::PathBuf::from("/b"), 300, 200),
            (std::path::PathBuf::from("/c"), 300, 300), // 最新
        ];
        let victims = evict_to_budget(entries, 500);
        // 总量 1200,预算 500 → 淘汰最旧的 /a(600)后剩 600 仍超 → 再淘汰 /b(300)→ 剩 300
        assert_eq!(
            victims,
            vec![
                std::path::PathBuf::from("/a"),
                std::path::PathBuf::from("/b")
            ]
        );
    }

    #[test]
    fn evict_noop_when_within_budget() {
        let entries = vec![
            (std::path::PathBuf::from("/a"), 300, 100),
            (std::path::PathBuf::from("/b"), 300, 200),
        ];
        assert!(evict_to_budget(entries, 1024).is_empty());
    }

    #[test]
    fn sweep_dir_enforces_budget() {
        let dir = std::env::temp_dir().join(format!("veditor-cache-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 3 × 100B 文件,预算 250B → 最旧的 1 个被淘汰(留 200B)
        for i in 0..3 {
            std::fs::write(dir.join(format!("f{i}.bin")), vec![0u8; 100]).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        let (n, freed) = sweep_dir(&dir, 250);
        assert!(n >= 1, "至少淘汰 1 个");
        assert!(freed >= 100);
        let total: u64 = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.metadata().unwrap().len())
            .sum();
        assert!(total <= 250, "清扫后应 ≤ 预算: {total}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
