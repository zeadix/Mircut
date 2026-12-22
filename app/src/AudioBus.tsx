import { useEffect, useRef, useMemo } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { Animatable, Document } from "./types";
import { sourceSecsAt, speedAt, valueAt } from "./anim";

interface Props {
  doc: Document | null;
  playing:boolean; playSpeed?:number;
  /// 播放头真值(rAF 直写),本组件逐帧读取。
  playheadRef: React.MutableRefObject<number>;
}

interface BusClip {
  id: string;
  path: string;
  start: number;
  durSecs: number;
  sourceIn: number;
  speed: number;
  duck:boolean;
  volume: number;
  muted: boolean;
  fxVolume?: Animatable;
  fxSpeed?: Animatable;
  fade: { in: number; out: number };
  /// 音频时差(秒;来自配对视频块 fx.audio_offset_secs)。正=延后,负=提前。
  offset: number;
}

/// 与导出混音语义对齐的激活音频片段:Audio lane / Audio 轨(与 clips_on_lane 一致)。
function audioClipsAt(doc: Document, t: number): BusClip[] {
  const tps = doc.timebase.num / doc.timebase.den;
  const out: BusClip[] = [];
  for (const tr of doc.tracks) {
    if (tr.kind !== "Audio" && tr.kind !== "File") continue;
    // File 轨音频合成开关:audio_on=false 时该轨音频不监听(与导出一致)
    if (tr.audio_on === false) continue;
    for (const c of doc.clips) {
      if (c.track_id !== tr.id) continue;
      // lane 语义与 core clips_on_lane 相同:File 轨缺省视为视频块
      const isAudio = c.lane === "Audio" || (c.lane == null && tr.kind === "Audio");
      if (!isAudio) continue;
      // 音频时差:配对视频块 fx.audio_offset_secs(同轨同素材同几何);
      // 激活窗口与素材 seek 均按偏移平移(与导出 adelay/裁头语义一致)
      const pairOffset = tr.kind === "File"
        ? (doc.clips.find(
            (v) =>
              v.track_id === c.track_id &&
              v.lane === "Video" &&
              v.asset.asset_id === c.asset.asset_id &&
              v.start === c.start &&
              v.duration === c.duration
          )?.fx?.audio_offset_secs ?? 0)
        : 0;
      const aStart = c.start + Math.round(pairOffset * tps);
      if (!(aStart <= t && t < aStart + c.duration)) continue;
      const asset = doc.assets.find((a) => a.id === c.asset.asset_id);
      if (!asset?.has_audio) continue;
      out.push({
        id: c.id,
        path: asset.path,
        start: aStart,
        durSecs: c.duration / tps,
        sourceIn: c.asset.source_in,
        speed: c.speed || 1,
        duck:!!c.fx?.duck_voice,
        volume: c.volume,
        muted: c.muted || tr.muted,
        fxVolume: c.fx?.volume,
        fxSpeed: c.fx?.speed,
        fade: { in: c.fx?.audio_fx?.fade_in ?? 0, out: c.fx?.audio_fx?.fade_out ?? 0 },
        offset: pairOffset,
      });
    }
  }
  return out;
}

/// 预览音频监听:为播放头下的音频片段维护隐藏 <video> 元素做混音播放。
/// 有关键帧时使用包络，否则使用片段音量。淡入淡出和旁白降音独立相乘。
/// 近似项(与导出的差异):EQ/降噪/变声不作用于预览;音量 >1 被钳到 1。
export default function AudioBus({ doc, playing, playheadRef,playSpeed=1 }: Props) {
  const elsRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const spans=useMemo(()=>narration(doc),[doc]);
  const spansRef=useRef(spans);
  spansRef.current=spans;
  const docRef = useRef(doc);
  docRef.current = doc;

  // 暂停/卸载:停掉全部元素(元素常驻复用,避免反复建连)
  useEffect(() => {
    if (!playing||playSpeed<=0) {
      for (const el of elsRef.current.values()) el.pause();
    }
  }, [playing,playSpeed]);

  useEffect(() => {
    return () => {
      for (const el of elsRef.current.values()) {
        el.pause();
        el.remove();
      }
      elsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!playing || !doc || playSpeed<=0) return;
    let raf = 0;
    let alive = true;
    const tick = () => {
      if (!alive) return;
      raf = requestAnimationFrame(tick);
      const d = docRef.current;
      if (!d) return;
      const tps = d.timebase.num / d.timebase.den;
      const t = playheadRef.current;
      const active = audioClipsAt(d, t);
      const seen = new Set<string>();
      for (const c of active) {
        seen.add(c.id);
        let el = elsRef.current.get(c.id);
        if(el && el.dataset.source!==c.path){el.pause();el.remove();elsRef.current.delete(c.id);el=undefined;}
        if (!el) {
          el = document.createElement("video");
          el.dataset.source=c.path;
          el.src = convertFileSrc(c.path);
          el.preload = "auto";
          el.style.display = "none";
          document.body.appendChild(el);
          elsRef.current.set(c.id, el);
        }
        const localTicks = t - c.start;
        const local = localTicks / tps;
        // 提前(负偏移)时素材窗口右移:本地时间 + |提前量| 对应素材位置
        const expected =
          c.sourceIn +
          sourceSecsAt(c.speed, c.fxSpeed?.keyframes, tps, 1, localTicks);
        const kfV = valueAt(c.fxVolume?.keyframes, localTicks) ?? 1;
        let fade = 1;
        if (c.fade.in > 0 && local < c.fade.in) fade *= local / c.fade.in;
        if (c.fade.out > 0 && local > c.durSecs - c.fade.out) {
          fade *= Math.max(0, (c.durSecs - local) / c.fade.out);
        }
        const duck=c.duck?voiceGain(spansRef.current,t/tps):1;
        el.volume = Math.min(1, Math.max(0, c.muted ? 0 : (c.fxVolume?.keyframes.length?kfV:c.volume) * fade * duck));
        // 变速曲线:实时取当前速度(线性变速时播放速率逐段跟随)
        el.playbackRate = Math.min(4, Math.max(0.25, speedAt(c.speed, c.fxSpeed?.keyframes, localTicks)*Math.abs(playSpeed)));
        // 漂移超阈值才重定位(频繁 currentTime 赋值会打断连续播放)
        if (Math.abs(el.currentTime - expected) > 0.15) {
          el.currentTime = Math.max(0, expected);
        }
        if (el.paused) void el.play().catch(() => {});
      }
      for (const [id, el] of elsRef.current) {
        if (!seen.has(id) && !el.paused) el.pause();
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      for (const el of elsRef.current.values()) el.pause();
    };
  }, [playing, doc, playheadRef,playSpeed]);

  return null;
}

export function narration(doc:Document|null) {
  const spans:{start:number;end:number}[]=[];
  if(!doc)return spans;
  const fps=doc.timebase.num/doc.timebase.den;
  const ids=new Set(doc.assets.filter(a=>a.tags?.includes("字幕配音")).map(a=>a.id));
  const audible=new Set(doc.tracks.filter(t=>!t.muted&&t.audio_on!==false).map(t=>t.id));
  const lines=doc.clips.filter(c=>ids.has(c.asset.asset_id)&&c.lane==="Audio"&&!c.muted&&c.volume>0&&audible.has(c.track_id)).sort((a,b)=>a.start-b.start);
  for(const line of lines){
    const last=spans[spans.length-1],start=line.start/fps,end=(line.start+line.duration)/fps;
    if(last&&start<=last.end+.4)last.end=Math.max(last.end,end);
    else spans.push({start,end});
  }
  return spans;
}
export function voiceGain(spans:ReturnType<typeof narration>,seconds:number){
  for(const {start,end} of spans){
    if(seconds<start-.15)break;
    if(seconds<=end+.25)return .25+.75*Math.max(0,(start-seconds)/.15,(seconds-end)/.25);
  }
  return 1;
}
