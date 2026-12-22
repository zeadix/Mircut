import { useEffect, useRef, memo } from "react";
import { useAppSettings } from "./settings";

/// 音频卡片迷你波形。
function MiniWaveformInner({ peaks }: { peaks: number[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useAppSettings(state => state.theme);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const observer = new ResizeObserver(() => {
      if (!c.clientWidth || !c.clientHeight) return;
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth || 196;
      const h = c.clientHeight || 44;
      c.width = w * dpr;
      c.height = h * dpr;
      const ctx = c.getContext("2d")!;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = getComputedStyle(c).getPropertyValue("--clip-wave").trim();
      if (peaks.length === 0) {
        ctx.fillRect(0, h / 2 - 1, w, 2);
        return;
      }
      for (let x = 0; x < w; x += 2) {
        const p = peaks[Math.floor((x / w) * peaks.length)] ?? 0;
        const ph = Math.max(1.5, p * h * 0.9);
        ctx.fillRect(x, (h - ph) / 2, 1.5, ph);
      }
    });
    observer.observe(c);
    return () => observer.disconnect();
  }, [peaks, theme]);
  return <canvas ref={ref} className="mini-waveform" />;
}

const MiniWaveform = memo(MiniWaveformInner);
export default MiniWaveform;
