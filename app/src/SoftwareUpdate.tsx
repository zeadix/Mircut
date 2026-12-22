import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import * as api from "./api";
import { APP_VERSION } from "./version";

type Options = {
  english: boolean;
  exporting: boolean;
  unsaved: boolean;
  save: () => Promise<boolean>;
  stop: () => void;
  close: () => void;
};

function usePreference(name: string, fallback: boolean) {
  const key = "mircut.update." + name;
  const [value, setValue] = useState(() => (localStorage.getItem(key) ?? String(fallback)) === "true");
  return [value, (next: boolean) => {
    localStorage.setItem(key, String(next));
    setValue(next);
  }] as const;
}

export function useSoftwareUpdate(options: Options) {
  const tr = (zh: string, en: string) => options.english ? en : zh;
  const [startup, setStartup] = usePreference("check", true);
  const [background, setBackground] = usePreference("download", false);
  const [info, setInfo] = useState<api.UpdateResult>();
  const [phase, setPhase] = useState<"idle" | "checking" | "downloading" | "ready" | "installing">("idle");
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const started = useRef(false);
  const restartAfterDownload = useRef(false);
  const [upgrading, setUpgrading] = useState(false);
  function defer() {
    restartAfterDownload.current = false;
    setUpgrading(false);
  }
  const ready = phase === "ready";

  async function run(action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setError("");
    try {
      await action();
    } catch (e) {
      setError(String(e).slice(0, 240));
      setPhase(previous => previous === "installing" || previous === "ready" ? "ready" : "idle");
    } finally {
      busy.current = false;
    }
  }

  async function download(version: string) {
    setPhase("downloading");
    setPercent(0);
    const off = await listen<{percent: number}>("update-download-progress",
      event => setPercent(event.payload.percent)).catch(() => undefined);
    try {
      await api.downloadUpdate(version);
      setPhase("ready");
    } finally {
      off?.();
    }
  }

  function check() {
    if (ready) return;
    return run(async () => {
      setPhase("checking");
      setInfo(undefined);
      const result = await api.checkUpdate();
      setInfo(result);
      if (result.updateAvailable && result.canInstall && localStorage.getItem("mircut.update.download") === "true") {
        await download(result.latest);
      } else setPhase("idle");
    });
  }

  useEffect(() => {
    if (!started.current && startup) void check();
    started.current = true;
  }, []);

  // Closing the release dialog converts an explicit upgrade to download-only.
  async function install() {
    if (!info?.canInstall || !info.updateAvailable || options.exporting) return;
    restartAfterDownload.current = !ready;
    setUpgrading(!ready);
    try {
      options.stop();
      if (options.unsaved && !await options.save()) {
        throw new Error(tr("工程未保存，已取消安装。", "Project not saved. Installation canceled."));
      }
      // Bind installation to the saved revision before downloading. Rust checks it again.
      const revision = await invoke<string>("short_revision");
      if (!ready) {
        await download(info.latest);
        if (!restartAfterDownload.current) return;
      }
      setPhase("installing");
      await api.installUpdate(info.latest, revision);
    } finally {
      defer();
    }
  }

  const available = !!info?.updateAvailable;
  const checkLabel = tr("检查更新", "Check for updates");
  const label = ready ? tr("安装更新", "Install update") : available
    ? tr("新版本", "Update") + " " + info.latest : checkLabel;
  const badge = phase === "downloading" ? (percent ? percent + "%" : tr("下载中", "Downloading"))
    : phase === "checking" ? tr("检查中", "Checking")
    : ready ? tr("安装更新", "Install")
    : available ? tr("有更新", "Update") : tr("检查更新", "Updates");
  const notes = (zh: string[], en?: string[]) =>
    (options.english && en?.length ? en : zh).map((line, i) => <li key={i}>{line}</li>);

  const content = (dialog: boolean) => <section className="software-update">
    <div className="update-product">
      <img src="/mircut.svg" width="44" height="44" alt="" />
      <div><strong>MirCut</strong><div>{tr("当前版本", "Current version")} v{APP_VERSION}</div></div>
    </div>
    <div role="status">
      {phase === "checking" ? tr("正在检查…", "Checking…") :
        available ? <strong>{tr("新版本", "New version")} {info.latest}　{info.date}</strong> :
        info && tr("已是最新版本", "Up to date")}
      {phase === "downloading" && <div>
        {upgrading ? tr("下载验证后将自动安装并重启。关闭弹窗可改为稍后安装。", "MirCut will install and restart. Close this window to install later.")
          : tr("正在下载并验证，可继续剪辑", "Downloading and verifying. You can keep editing.")}
        <progress max={100} value={percent || undefined} /> {percent || ""}{percent ? "%" : ""}
      </div>}
      {ready && <p>{tr("安装包已验证。安装将重启应用，退出应用后需重新下载。", "Verified. Installing restarts MirCut. Quitting discards the download.")}</p>}
      {available && options.exporting && tr("请先结束导出。", "Finish exporting first.")}
      {phase === "installing" && tr("正在准备安装…", "Preparing installation…")}
      {available && !info.canInstall && <p>{tr("当前安装方式需要从官网下载新版。", "Download this update from the website.")}</p>}
    </div>
    {info && <div className="update-notes">
      <strong>{tr("更新内容", "Release notes")}</strong>
      {info.changes.length || info.changesEn.length ? <ul>{notes(info.changes, info.changesEn)}</ul>
        : <p>{tr("此版本暂无更新说明。", "No release notes provided.")}</p>}
    </div>}
    {error && <div role="alert">{error}</div>}
    <div className="update-actions">
      {phase === "idle" && <>
        {dialog && available && info.canInstall && <button className="btn primary" disabled={options.exporting}
          onClick={() => void run(install)}>
          {options.unsaved ? tr("保存、更新并重启", "Save, update and restart") : tr("更新并重启", "Update and restart")}
        </button>}
        {available && info.canInstall && <button className={dialog ? "btn" : "btn primary"} onClick={() => void run(() => download(info.latest))}>{tr("下载更新", "Download update")}</button>}
        {(!dialog || !available || error) && <button className="btn" onClick={() => void check()}>{checkLabel}</button>}
      </>}
      {ready && <>
        <button className="btn primary" disabled={options.exporting} onClick={() => void run(install)}>
          {options.unsaved ? tr("保存、安装并重启", "Save, install and restart") : tr("安装并重启", "Install and restart")}
        </button>
        <button className="btn" onClick={options.close}>{tr("稍后安装", "Later")}</button>
      </>}
      {(error || (available && !info.canInstall)) && <button className="btn" onClick={() => void api.openBrowser(
        "https://mircut.zeadix.com/" + tr("zh", "en") + "/download/"
      ).catch(e => setError(String(e)))}>{tr("官网下载", "Download from website")}</button>}
    </div>
    <label><input type="checkbox" checked={startup} onChange={e => setStartup(e.target.checked)} />{tr("启动时自动检查更新", "Check on startup")}</label>
    <label><input type="checkbox" checked={background} onChange={e => setBackground(e.target.checked)} />{tr("发现新版本时后台下载，安装前询问", "Download automatically and ask before installing")}</label>
    {info?.history.filter(item => item.version !== info.latest).map(item =>
      <details key={item.version}><summary>{item.version} · {item.date}</summary><ul>{notes(item.changes, item.changes_en)}</ul></details>)}
  </section>;
  return { panel: content(false), dialog: content(true), available, label, badge, check, defer };
}
