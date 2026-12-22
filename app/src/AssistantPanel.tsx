import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  CheckCircle,
  Export,
  Sparkle,
  MusicNotes,
  Crop,
  ArrowLeft,
  ArrowRight,
  FilmStrip,
  Plus,
  Subtitles,
} from "@phosphor-icons/react";
import StoryCaptions from "./StoryCaptions";
import DubbingDialog from "./DubbingDialog";
import {Modal} from "antd";
import ShortCutDialog, {DraftPlayer} from "./ShortCutDialog";
import { useEditor } from "./store";
import { usePanel } from "./PanelContext";
import { setCompSize } from "./api";
import { frameUrl } from "./frameUrl";
import {
  mainShots,
  shotAt, storyItems,
  plan,
  requiresPrecision,
  type Shot,
} from "./story";
import type { Document, Asset } from "./types";

const name = (a?: Asset) =>
  a?.name || a?.path.split(/[\\/]/).pop() || "素材缺失";
// 只为可见的非零入点镜头取帧。解码失败时保留素材封面。
function ShotCover({
  asset,
  seconds,
  fallback,
}: {
  asset: Asset;
  seconds: number;
  fallback?: string;
}) {
  const ref = useRef<HTMLImageElement>(null);
  const [cover, setCover] = useState("");
  useEffect(() => {
    setCover("");
    if (!ref.current || seconds <= 0) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || !active) return;
      observer.disconnect();
      void invoke<{ jpeg_path: string | null }>("preview_asset_frame", {
        path: asset.path,
        assetId: asset.id,
        secs: seconds,
      })
        .then(({ jpeg_path }) => {
          if (active && jpeg_path) setCover(frameUrl(jpeg_path));
        })
        .catch(() => {});
    });
    observer.observe(ref.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [asset.id, asset.path, seconds]);
  return (
    <img
      ref={ref}
      src={cover || fallback || undefined}
      alt=""
      onError={() => setCover("")}
    />
  );
}

export default function AssistantPanel({ subtitles,exportStory }: { subtitles:()=>void;exportStory:()=>void }) {
  const ctx = usePanel();
  const doc: Document = ctx.doc;
  const tick = useEditor((s) => s.playhead);
  const shots = useMemo(() => mainShots(doc), [doc]);
  const precision = requiresPrecision(doc, shots);
  const end = Math.max(0, ...doc.clips.map((c) => c.start + c.duration));
  const related=useMemo(()=>storyItems(doc,shots,end),[doc,shots,end]);
  const idx = shotAt(shots, tick, end);
  const main=doc.tracks.find(t=>t.id===shots[0]?.track_id);
  const current = shots[idx];
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const available = doc.assets.filter(
    (a) =>
      a.has_video &&
      !a.path.startsWith("text://") &&
      !/\.(txt|srt|ass|md|lrc)$/i.test(a.path),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [editing, setEditing] = useState(!!ctx.beatMusic);
  const [finished, setFinished] = useState("");
  const [step, setStep] = useState<"captions" | "dub" | null>(null);
  const cues = doc.subtitles?.cues ?? [];
  const dubTracks = new Set(
    doc.clips
      .filter(
        (c) =>
          c.lane === "Audio" &&
          assets.get(c.asset.asset_id)?.tags?.includes("字幕配音"),
      )
      .map((c) => c.track_id),
  );
  const [mix,setMix]=useState<{doc:Document;revision:string;enabled:boolean}|null>(null);
  async function listenMix(enabled:boolean,revision?:string){
    const version=revision??await invoke<string>("short_revision");
    const draft=await invoke<Document>("voice_mix",{enable:enabled,revision:version,preview:true});
    setMix({doc:draft,revision:version,enabled});
  }
  const dubbed = dubTracks.size > 0;
  const ready =
    finished ===
    JSON.stringify([
      plan(shots),
      doc.width,
      doc.height,
      doc.tracks.length - dubTracks.size,
    ]);
  const showFinish = ready || !!cues.length || dubbed;
  const [prompt, setPrompt] = useState("");
  const [targetSeconds, setTargetSeconds] = useState(15);
  const music = doc.assets.filter(
    (a) => a.has_audio && !a.has_video && a.duration_secs > 0,
  );
  function startCut() {
    if (busy || precision || !shots.length) return;
    setError("");
    ctx.setPlaying(false);
    setEditing(true);
  }
  const fps = ctx.tps;
  const duration = (n: number) => Number((n / fps).toFixed(2)) + " 秒";
  const time = (n: number) => ctx.fmtTimecode(n / fps);
  const seek = (pos: number, id?: string) => {
    ctx.setPlaying(false);
    ctx.setPlayhead(pos);
    const clip =
      id || shots.find((c) => pos >= c.start && pos < c.start + c.duration)?.id;
    ctx.selectMany(clip ? [clip] : []);
  };
  useEffect(() => {
    if(!end){setFinished("");setPrompt("");}
  },[end]);
  const activeId=current?.id;
  useEffect(() => {
    if (activeId && document.querySelector(".assistant-panel")?.getBoundingClientRect().width) {
      const list = document.querySelector(".assistant-panel .story-list");
      const el=list?.querySelector<HTMLElement>("[aria-current=true]");
      if(list && el) list.scrollTop=el.offsetTop;
    }
  },[activeId]);
  async function run(task:()=>Promise<void>){
    if(busy)return;
    setBusy(true);setError("");ctx.setPlaying(false);
    try{await task();await ctx.refresh();}
    catch(err){setError(String(err));ctx.setStatus(String(err));}
    finally{setBusy(false)}
  }
  function arrange(order:Shot[],active?:string,revision?:string,musicId?:string,canvas?:readonly[number,number],offsets?:Record<string,number>){
    void run(async()=>{
      await invoke("arrange_shots",{expected:plan(shots),order,revision,musicId,canvas,offsets});
      const index=active?order.findIndex(([id])=>id===active):0;
      seek(order.slice(0,index).reduce((t,[,n])=>t+n,0),active||order[0]?.[0]);
      if(revision){
        setFinished(JSON.stringify([order,canvas?.[0]??doc.width,canvas?.[1]??doc.height,doc.tracks.length-dubTracks.size+(musicId?1:0)]));
        setPrompt("");
      }else setFinished("");
      setEditing(false);
      ctx.setBeatMusic("");
      ctx.setStatus("已调整主画面，可一次撤销");
    });
  }
  function move(from:number,to:number){
    if(precision||!shots[from]||!shots[to]||from===to)return;
    const next=plan(shots);
    next.splice(to,0,...next.splice(from,1));arrange(next,shots[from].id);
  }
  const add=<button className="btn" disabled={busy} onClick={()=>run(ctx.importShots)}><Plus/>添加镜头</button>;
  if (!shots.length) return <section className="story-side assistant-panel"><h2>先选几个镜头</h2><p>先添加视频或照片，再选择精彩片段和音乐。</p>{add}<button className="btn" onClick={subtitles}>字幕与配音</button>{error && <p role="alert">{error}</p>}</section>;
  return (
      <section className="story-side assistant-panel" aria-label="AI 剪辑工具">
        <div className="story-assist">
          {showFinish ? (
            <>
              <h2 role="status">
                <CheckCircle weight="fill" />
                {dubbed
                  ? "配音已加入"
                  : cues.length
                    ? "字幕已应用"
                    : "短版已应用"}
              </h2>
              <p>
                {dubbed
                  ? "试听旁白和原声，选择是否在说话时降低背景音量。"
                  : cues.length
                    ? `已有 ${cues.length} 句字幕，可继续制作旁白。`
                    : precision
                      ? "为保护轨道同步，请在时间轴中调整顺序。"
                      : "有对白？识别原声并校对字幕，也可以直接导出。"}
                {!!cues.length && precision && "整片重排可能影响这 "+cues.length+" 句字幕，请按字幕剪辑或逐段修剪。"}
                {ready && "按 Ctrl+Z 可逐步撤销。"}
              </p>
              {dubbed && <button className="btn" disabled={busy} onClick={()=>run(()=>listenMix(true))}>试听智能混音</button>}
              {!dubbed && (
                <button
                  className="btn"
                  disabled={busy || (!shots.length && !cues.length)}
                  onClick={() => {
                    ctx.setPlaying(false);
                    setStep(cues.length ? "dub" : "captions");
                  }}
                >
                  <Subtitles />
                  {cues.length ? "制作字幕配音" : "生成自动字幕"}
                </button>
              )}
              <button
                className="btn primary"
                disabled={busy}
                onClick={exportStory}
              >
                <Export />
                导出成片
              </button>
              {!precision && (
                <button className="btn" onClick={() => setFinished("")}>
                  继续剪辑
                </button>
              )}
            </>
          ) : !precision ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                startCut();
              }}
            >
              <label htmlFor="story-intent">想剪成什么样？</label>
              <textarea
                id="story-intent"
                className="ti"
                rows={2}
                maxLength={120}
                value={prompt}
                placeholder="例如，剪成 15 秒竖屏旅行短片，保留海边"
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    startCut();
                  }
                }}
              />
              {!prompt.trim() && <div className="ai-target" role="group" aria-label="目标时长">
                <span>目标时长</span>
                {[15, 20, 30].map(n => (
                  <button type="button" key={n} className="btn" aria-pressed={targetSeconds === n}
                    onClick={() => setTargetSeconds(n)}>{n} 秒</button>
                ))}
              </div>}
              <button type="submit" className="btn primary" disabled={busy}>
                <Sparkle />{prompt.trim() ? "生成剪辑方案" : "制作短版"}
              </button>
              <p>本地规则解析，先试看再应用。</p>
            </form>
          ) : (
            <>
              <h2>多轨工程</h2>
              <p>{main?.locked?"主画面已锁定，请先解锁。":related.length?"重排可能改变下方 "+related.length+" 项内容的时间。可逐段修剪或识别原声。":"转场或标记会受影响，请在时间轴逐段修剪。"}</p>
              <button className="btn" disabled={busy} onClick={()=>{ctx.setPlaying(false);setStep("captions")}}>生成自动字幕</button>
            </>
          )}
        </div>
        <div className="story-row shot-actions">
          <h3>主画面 · {shots.length} 段</h3>
          {!precision && <>
            <button className="btn icon sm" title="镜头前移" aria-label="镜头前移" disabled={busy||idx<=0} onClick={()=>move(idx,idx-1)}><ArrowLeft/></button>
            <button className="btn icon sm" title="镜头后移" aria-label="镜头后移" disabled={busy||!shots[idx+1]||idx<0} onClick={()=>move(idx,idx+1)}><ArrowRight/></button>
          </>}
        </div>
        <div className="story-list">
          {shots.map((c, i) => (
            <button
              className="story-shot"
              key={c.id}
              data-clip-id={c.id}
              aria-current={current === c}
              onClick={() => seek(c.start, c.id)}
              onKeyDown={(e) => {
                if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
                e.preventDefault();
                e.stopPropagation();
                const to = i + (e.key === "ArrowLeft" ? -1 : 1);
                if (!shots[to] || busy) return;
                if (e.altKey) {
                  move(i, to);
                  return;
                }
                seek(shots[to].start, shots[to].id);
                e.currentTarget.parentElement
                  ?.querySelectorAll("button")
                  [to].focus();
              }}
              title={`${time(c.start)} – ${time(c.start + c.duration)} · 素材入点 ${ctx.fmtTimecode(c.asset.source_in)} · ${precision ? "方向键切换镜头" : "方向键切换，Alt + 方向键排序"}`}
              draggable={!busy && !precision}
              onDragStart={(e) =>
                e.dataTransfer.setData("application/x-mircut-shot", c.id)
              }
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                move(
                  shots.findIndex(
                    (x) =>
                      x.id ===
                      e.dataTransfer.getData("application/x-mircut-shot"),
                  ),
                  i,
                );
              }}
            >
              {assets.has(c.asset.asset_id) ? (
                <ShotCover
                  asset={assets.get(c.asset.asset_id)!}
                  seconds={c.asset.source_in}
                  fallback={ctx.thumbs[c.asset.asset_id]}
                />
              ) : (
                <FilmStrip size={32} />
              )}
              <b>
                {i + 1} · {time(c.start)}
                {(c.speed === 0 ? main?.image_on : main?.video_on) === false &&
                  " · 已隐藏"}
              </b>
              <time>{duration(c.duration)}</time>
              <span>{name(assets.get(c.asset.asset_id))}</span>
            </button>
          ))}
        </div>
      {related.length>0 && <div className="story-related"><h3>其他轨道与空隙</h3>
      {related.map((item,i)=><button key={i} className="btn" aria-pressed={item.start<=tick&&tick<item.end} onClick={()=>seek(item.start,item.clipId)}><time>{time(item.start)}</time><span>{item.label}</span></button>)}</div>}
        <div className="assistant-format">
        <h3>画面比例</h3>
        <div className="story-row">
          {(
            [
              [1920, 1080, "16:9"],
              [1080, 1920, "9:16"],
              [1080, 1080, "1:1"],
            ] as const
          ).map(([w, h, label]) => (
            <button
              className="btn"
              key={label}
              aria-pressed={doc.width === w && doc.height === h}
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await setCompSize(w, h);
                })
              }
            >
              {label}
            </button>
          ))}
        </div>
        <p>
          {doc.width} × {doc.height} · 保持素材比例
        </p>
        </div>
        <div className="story-tools">
          {!precision && !ready && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => run(ctx.importMusic)}
            >
              <MusicNotes />
              导入配乐
              {music.length > 0 && <small>已有 {music.length} 首</small>}
            </button>
          )}
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              ctx.setPlaying(false);
              subtitles();
            }}
          >
            <Subtitles />
            AI 字幕与校对
          </button>
          {current && <button className="btn" onClick={()=>ctx.frameShot(current.id)}><Crop/>调整当前镜头构图</button>}
        </div>
        <h3 className="story-row">
          素材库 <small>{available.length}</small>
        </h3>
        <div className="story-assets">
          {available.map((a) => (
            <button
              key={a.id}
              className="btn"
              title={"追加 " + name(a)}
              disabled={busy}
              onClick={() => run(() => ctx.appendShots([a.id]))}
            >
              {ctx.thumbs[a.id] && <img src={ctx.thumbs[a.id]} alt="" />}
              <span>{name(a)}</span>
              <Plus />
            </button>
          ))}
        </div>
        {error && !editing && <p role="alert">{error}</p>}
      {mix&&<Modal open title="智能混音 · 旁白优先" footer={null} onCancel={()=>setMix(null)}>
        <div className="cut-dialog">
          <p>按配音区间自动降至 25%，句间平滑恢复。保留关键帧，跳过锁定轨道。</p>
          <DraftPlayer doc={mix.doc} total={end} fps={fps}/>
          <div className="story-row">
          {[false,true].map(enabled=><button className="btn" key={String(enabled)} disabled={busy} aria-pressed={mix.enabled===enabled} onClick={()=>run(()=>listenMix(enabled,mix.revision))}>{enabled?"旁白优先":"原始混音"}</button>)}
          <button className="btn primary" disabled={busy} onClick={()=>run(async()=>{await invoke("voice_mix",{revision:mix.revision,enable:mix.enabled,preview:false});setMix(null);ctx.setStatus("混音已更新，可撤销")})}>应用混音</button>
          </div>{error&&<p role="alert">{error}</p>}
        </div>
      </Modal>}
      {step === "captions" && (
        <StoryCaptions
          fps={fps}
          end={Math.max(0, ...shots.map((s) => s.start + s.duration))}
          close={() => setStep(null)}
          done={(dub) => {
            setStep(dub ? "dub" : null);
            seek(0);
            void ctx.refresh().catch((e: unknown) => setError(String(e)));
          }}
        />
      )}
      {step === "dub" && cues.length > 0 && (
        <DubbingDialog
          cues={cues}
          fps={fps}
          close={() => setStep(null)}
          done={(n) => {
            setStep(null);
            seek(0);
            ctx.setStatus(`已添加 ${n} 句配音，可一次撤销`);
            void ctx.refresh().catch((e: unknown) => setError(String(e)));
          }}
        />
      )}
      {editing && (
        <ShortCutDialog
          initialMusicId={ctx.beatMusic}
          targetSeconds={prompt.trim() ? 15 : targetSeconds}
          initialPrompt={prompt.trim()}
          busy={busy}
          error={error}
          close={() => {setEditing(false); ctx.setBeatMusic("");}}
          apply={(order, revision, musicId, canvas, offsets) =>
            arrange(order, undefined, revision, musicId, canvas, offsets)
          }
        />
      )}
    </section>
  );
}
