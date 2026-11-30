import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, X } from "@phosphor-icons/react";
import { perf, perfSummary, fmtBytes } from "./perfStats";

interface CacheDirStat {
  files: number;
  bytes: number;
}

interface PerfSnapshot {
  perf_enabled: boolean;
  render_mode: string;
  proxy_ready: number;
  proxy_total: number;
  frame_cache: CacheDirStat;
  rt_cache: CacheDirStat;
  media_cache: CacheDirStat;
}

const HIDE_KEY = "veditor-perf-hide";

/// 性能覆盖层(M0-B0):VEDITOR_PERF=1(或 mock ?perf=1)时显示在预览左下角。
/// 2s 轮询 perf_snapshot(后端:渲染模式/代理就绪度/磁盘缓存占用);
/// 帧率/丢帧/取帧延迟来自帧泵内埋点(perfStats 模块级单例,双实例共享)。
export function PerfOverlay() {
  const [snap, setSnap] = useState<PerfSnapshot | null>(null);
  const [hidden, setHidden] = useState(
    () => localStorage.getItem(HIDE_KEY) === "1"
  );
  const [rate, setRate] = useState(0);
  const prev = useRef({ t: performance.now(), shown: perf.shown });

  useEffect(() => {
    if (hidden) return;
    let dead = false;
    const poll = async () => {
      try {
        const s = await invoke<PerfSnapshot>("perf_snapshot");
        if (dead) return;
        if (!s.perf_enabled) {
          setSnap(null);
          return;
        }
        setSnap(s);
        const now = performance.now();
        const dt = (now - prev.current.t) / 1000;
        if (dt >= 1) {
          setRate((perf.shown - prev.current.shown) / dt);
          prev.current = { t: now, shown: perf.shown };
        }
      } catch {
        // 后端未注册(mock 缺 case)时静默,覆盖层不出现
      }
    };
    void poll();
    const iv = setInterval(poll, 2000);
    return () => {
      dead = true;
      clearInterval(iv);
    };
  }, [hidden]);

  if (!snap || hidden) return null;
  const sum = perfSummary();
  const hitPct =
    perf.fetches + perf.cacheHits > 0
      ? Math.round((perf.cacheHits * 100) / (perf.fetches + perf.cacheHits))
      : 100;
  const copyDiag = () => {
    const diag = {
      ts: new Date().toISOString(),
      uptime_ms: Math.round(performance.now() - perf.t0),
      frontend: {
        preview_fps_2s: Math.round(rate * 10) / 10,
        shown: perf.shown,
        dropped: perf.dropped,
        fetches: perf.fetches,
        cache_hits: perf.cacheHits,
        latency_ms: perfSummary(),
      },
      backend: snap,
      ua: navigator.userAgent,
    };
    void navigator.clipboard?.writeText(JSON.stringify(diag, null, 2));
  };
  return (
    <div className="perf-overlay" data-perf-overlay>
      <div>
        模式 {snap.render_mode} · 画面 {rate.toFixed(1)} 帧/s · 丢帧{" "}
        {perf.dropped}
      </div>
      <div>
        取帧 {sum.last}ms(均 {sum.avg} 峰 {sum.max})· 缓存命中 {hitPct}%
      </div>
      <div>
        代理 {snap.proxy_ready}/{snap.proxy_total} · 帧缓存{" "}
        {fmtBytes(snap.frame_cache.bytes)} · 实时{" "}
        {fmtBytes(snap.rt_cache.bytes)} · 媒体{" "}
        {fmtBytes(snap.media_cache.bytes)}
      </div>
      <div className="perf-overlay-actions">
        <button onClick={copyDiag} title="复制性能诊断 JSON">
          <Copy size={11} /> 复制诊断
        </button>
        <button
          onClick={() => {
            localStorage.setItem(HIDE_KEY, "1");
            setHidden(true);
          }}
          title="本次会话隐藏(清除:localStorage.removeItem('veditor-perf-hide'))"
        >
          <X size={11} />
        </button>
      </div>
    </div>
  );
}
