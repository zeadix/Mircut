import { useEffect, useRef } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { perfMarkShown } from "./perfStats";

interface PlaybackProps {
  layer: { path: string; secs: number; stretch: boolean; fillAnchor?: number };
  poster?: string;
  fail: () => void;
}

// 只负责画面。声音由 AudioBus 根据同一个时间轴时钟播放。
export default function PlaybackVideo({ layer, poster, fail }: PlaybackProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const target = useRef(layer.secs);
  target.current = layer.secs;

  useEffect(() => {
    const video = ref.current!;
    let live = true;
    const start = () => {
      video.currentTime = target.current;
      void video.play().catch(() => { if (live) fail(); });
    };
    if (video.readyState >= 1) start();
    else video.addEventListener("loadedmetadata", start, { once: true });

    let handle: number | undefined;
    const shown = () => {
      if (!live) return;
      perfMarkShown();
      handle = video.requestVideoFrameCallback(shown);
    };
    if (typeof video.requestVideoFrameCallback === "function") {
      handle = video.requestVideoFrameCallback(shown);
    }
    const timeout = setTimeout(() => {
      if (live && video.readyState < 2) fail();
    }, 1800);
    return () => {
      live = false;
      clearTimeout(timeout);
      video.removeEventListener("loadedmetadata", start);
      if (handle !== undefined) video.cancelVideoFrameCallback(handle);
      video.pause();
    };
  }, [layer.path]);

  useEffect(() => {
    const video = ref.current;
    if (video && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - layer.secs) > 0.09) {
      video.currentTime = layer.secs;
    }
  }, [layer.secs]);

  const anchor = layer.fillAnchor;
  return (
    <video ref={ref} className="continuous-preview" muted playsInline poster={poster}
      src={convertFileSrc(layer.path)} onError={fail}
      style={{
        objectFit: layer.stretch ? "fill" : anchor != null ? "cover" : "contain",
        objectPosition: anchor != null ? `${100 * anchor}% ${100 * anchor}%` : undefined,
      }}
    />
  );
}
