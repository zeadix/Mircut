import { useState, useEffect, useRef } from "react";
import { canvases, parseIntent, propose, type Aspect } from "./vlog";
import { downloadModel } from "./api";
import { invoke } from "@tauri-apps/api/core";
import { Modal } from "antd";
import { usePanel } from "./PanelContext";
import type { Document, Asset } from "./types";
import Preview from "./Preview";
import AudioBus from "./AudioBus";
import { mainShots, plan, type Shot } from "./story";
import {
  highlight,
  review,
  cutPlan,
  type Sample,
  type Advice,
} from "./roughCut";

type Rhythm = { beats: number[]; accents: number[]; bpm: number | null };
type Mode = "beat" | "accent" | "plain";
type Cut = { tick: number; aligned: boolean };
const label = (asset?: Asset) =>
  asset?.name || asset?.path.split(/[\\/]/).pop() || "素材缺失";
type Props = {
  initialMusicId?: string;
  targetSeconds: number;
  initialPrompt: string;
  error: string;
  busy: boolean;
  close: () => void;
  apply: (
    order: Shot[],
    revision: string,
    musicId?: string,
    canvas?: readonly [number, number],
    offsets?: Record<string, number>,
  ) => void;
};
export default function ShortCutDialog({
  initialMusicId = "",
  targetSeconds,
  initialPrompt,
  error,
  busy,
  close,
  apply,
}: Props) {
  const ctx = usePanel();
  const doc: Document = ctx.doc;
  const initial = useRef(doc);
  const shots = mainShots(initial.current);
  const fps = ctx.tps;
  const assets = new Map(initial.current.assets.map((a) => [a.id, a]));
  const music = initial.current.assets.filter(
    (a) => a.has_audio && !a.has_video && a.duration_secs > 0,
  );
  const [draft, setDraft] = useState<Document | null>(null);
  // 在原画布范围展示草稿。窄窗口、关闭画布、浮动窗口时保留可滚动对话框。
  const [stage,setStage]=useState<DOMRect|null>(null);
  useEffect(()=>{
    if(!draft){setStage(null);return}
    const el=document.querySelector(".precision-view-tools")?.parentElement;
    if(!el)return;
    const update=()=>{
      const box=el.getBoundingClientRect();
      setStage(box.width>=490&&box.height>=320?box:null);
    };
    update();
    const observer=new ResizeObserver(update);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[draft]);
  const [loading, setLoading] = useState(false);
  const [version, setVersion] = useState("");
  const [prompt, setPrompt] = useState(initialPrompt);
  const [generated, setGenerated] = useState("");
  const pending = prompt.trim() !== "" && prompt.trim() !== generated;
  const [analyzedWith, setAnalyzedWith] = useState("");
  const [aspect, setAspect] = useState<Aspect | "">("");
  const canvas = aspect ? canvases[aspect] : undefined;
  const [model, setModel] = useState("checking");
  const [scenes, setScenes] = useState<(string | undefined)[]>([]);
  const [explanation, setExplanation] = useState(new Map<string, string>());
  const [notice, setNotice] = useState("");
  const [seconds, setSeconds] = useState(targetSeconds);
  const [previousSeconds, setPreviousSeconds] = useState<number>();
  const [chosen, setChosen] = useState(() => new Set(shots.map((c) => c.id)));
  const [whole, setWhole] = useState(new Set<string>());
  const [advice, setAdvice] = useState<Advice[]>([]);
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState("");
  const [musicId, setMusicId] = useState(initialMusicId);
  const [rhythm, setRhythm] = useState<Rhythm | null>(null);
  const [mode, setMode] = useState<Mode>("beat");
  const [reading, setReading] = useState(!!initialMusicId);
  const [beatError, setBeatError] = useState(false);
  const job = useRef(0);
  const changed =
    initial.current !== doc &&
    JSON.stringify(initial.current) !== JSON.stringify(doc);
  const working = progress !== null;
  const preparing = model === "checking" || model === "installing";
  useEffect(() => {
    let active = true;
    invoke<string>("scene_status")
      .then((value) => {
        if (active) setModel(value);
      })
      .catch(() => {
        if (active) setModel("noEngine");
      });
    return () => {
      active = false;
    };
  }, []);
  async function install() {
    setModel("installing");
    setProblem("");
    try {
      await downloadModel("mobilenetv2-12.onnx");
      setModel(await invoke<string>("scene_status"));
    } catch (e) {
      setModel("missing");
      setProblem(String(e));
    }
  }
  function selectMusic(id: string) {
    if (id === musicId) return;
    setMusicId(id);
    setReading(!!id);
    setRhythm(null);
    setBeatError(false);
  }
  const selected = shots.filter((c) => chosen.has(c.id));
  const beats =
    mode === "plain" || !rhythm
      ? []
      : mode === "accent"
        ? rhythm.accents
        : rhythm.beats;
  const { order, total, hits, overflow } = cutPlan(
    selected,
    Math.floor(seconds * fps),
    whole,
    beats,
    fps,
    mode === "accent" ? 0.65 : 0.35,
  );
  // 只建议已验证能卡点的相近整秒时长，确认前保持原方案。
  function shorterOption() {
    if (hits.size || overflow || !beats.length || selected.length < 2) return;
    const start = Math.ceil(total / fps) - 1;
    const min = Math.max(1, start - 4, Math.floor((total / fps) * 0.75));
    for (let sec = start; sec >= min; sec--) {
      const alternative = cutPlan(
        selected,
        Math.floor(sec * fps),
        whole,
        beats,
        fps,
        mode === "accent" ? 0.65 : 0.35,
      );
      if (
        !alternative.overflow &&
        alternative.hits.size &&
        alternative.order.every(
          ([, n], i) =>
            n >= Math.min(selected[i].duration, Math.round(fps * 0.5)),
        )
      )
        return sec;
    }
  }
  const suggestedSeconds = shorterOption();
  function rhythmStatus() {
    if (!cuts.length) return "只有一个镜头，无需卡点";
    if (mode === "plain") return "保留原切点";
    if (reading) return "正在分析音乐节拍…";
    if (beatError) return "节拍分析失败，保留原切点";
    if (!beats.some((t) => t < total / fps))
      return "当前配乐段没有明显节拍，保留原切点";
    if (hits.size) return `已对齐 ${hits.size} / ${cuts.length} 个切点`;
    return suggestedSeconds
      ? "当前时长无法卡点"
      : "没有可对齐的切点，保留原切点";
  }
  let boundary = 0;
  const cuts = order.slice(0, -1).map(([id, frames]) => ({
    tick: (boundary += frames),
    aligned: hits.has(id),
  }));
  const lengths = new Map(order);
  const [samples, setSamples] = useState(new Map<string, Sample[]>());
  const [original, setOriginal] = useState(new Set<string>());
  const [scanning, setScanning] = useState("");
  const eligible = selected.filter(
    (c) => c.speed > 0 && lengths.get(c.id)! < c.duration,
  );
  const offsets: Record<string, number> = {};
  for (const c of eligible) {
    const frames = samples.get(c.id);
    if (!frames || original.has(c.id)) continue;
    const t = highlight(frames, c.duration, lengths.get(c.id)!);
    if (t > 0) offsets[c.id] = t;
  }
  async function extract() {
    const id = ++job.current;
    setProgress(0);
    setProblem("");
    setNotice("");
    const next = new Map(samples);
    let failures = 0,
      fallback = false;
    for (const [i, c] of eligible.entries()) {
      setScanning(`正在提取精彩片段 ${i + 1} / ${eligible.length}`);
      if (!next.has(c.id)) {
        const result = await invoke<Sample[]>("highlight_samples", {
          clipId: c.id,
          revision: version,
          classify: model === "ready",
        }).catch(() => []);
        if (id !== job.current) return;
        if (result.length) next.set(c.id, result);
        else failures++;
      }
      if (next.get(c.id)?.some((f) => f.scene_error)) fallback = true;
    }
    setSamples(next);
    setOriginal(new Set());
    setScanning("");
    setProgress(null);
    setNotice(
      [
        fallback || model !== "ready"
          ? "未识别场景的镜头按画面质量选段"
          : "已结合场景、曝光和画面变化选段",
        failures ? `${failures} 个镜头无法分析，保留原入点` : "",
        "相近时保留原入点",
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }
  const duration = (ticks: number) => (ticks / fps).toFixed(1) + " 秒";
  const song = assets.get(musicId);
  useEffect(() => {
    let active = true;
    invoke<string>("short_revision")
      .then((v) => {
        if (active) setVersion(v);
      })
      .catch((e) => {
        if (active) setProblem(String(e));
      });
    return () => {
      active = false;
      job.current++;
    };
  }, []);
  useEffect(() => {
    if (!song) return;
    let active = true;
    invoke<Rhythm>("rhythm_map", { path: song.path })
      .then((data) => {
        if (active) {
          const audible = (t: number) => t < song.duration_secs;
          setRhythm({
            ...data,
            beats: data.beats.filter(audible),
            accents: data.accents.filter(audible),
          });
        }
      })
      .catch(() => {
        if (active) setBeatError(true);
      })
      .finally(() => {
        if (active) setReading(false);
      });
    return () => {
      active = false;
    };
  }, [song]);
  function stop() {
    setScanning("");
    job.current++;
    setProgress(null);
  }
  async function analyze() {
    setNotice("");
    setProblem("");
    setExplanation(new Map());
    const id = ++job.current;
    const samples: Sample[][] = [];
    setProgress(0);
    for (const c of shots) {
      const frames = await invoke<Sample[]>("sample_shot", {
        clipId: c.id,
        classify: model === "ready",
      }).catch(() => []);
      if (job.current !== id) return;
      samples.push(frames);
      setProgress(samples.length);
    }
    const notes = review(samples);
    const tags = samples.map(
      (group) => group.find((f) => f.scene)?.scene ?? undefined,
    );
    if (samples.some((group) => group.some((f) => f.scene_error)))
      setNotice("部分场景识别失败，已保留画质检查结果");
    setAnalyzedWith(model);
    setAdvice(notes);
    setScenes(tags);
    setProgress(null);
    return { notes, tags };
  }
  async function generate(value: string) {
    if (working || preparing || busy || changed || loading) return;
    setProblem("");
    setNotice("");
    try {
      const intent = parseIntent(value, shots.length);
      const goal = intent.seconds ?? seconds;
      const inspect =
        intent.clean ||
        intent.rules.some((rule) => typeof rule.subject === "string");
      const report =
        inspect && (!advice.length || analyzedWith !== model)
          ? await analyze()
          : { notes: advice, tags: scenes };
      if (!report) return;
      const result = propose(
        intent,
        shots.map((c, i) => {
          const a = assets.get(c.asset.asset_id);
          return {
            id: c.id,
            metadata: [
              a?.name,
              a?.path.split(/[\\/]/).pop(),
              ...(a?.tags ?? []),
            ].join(" "),
            scene: report.tags[i],
            advice: report.notes[i],
            seconds: c.duration / fps,
          };
        }),
        chosen,
        whole,
        goal,
      );
      const hints = ["方案已生成，镜头按原顺序排列"];
      if (intent.music && intent.music !== "off") setMode(intent.music);
      if (intent.music && intent.music !== "off" && !musicId) {
        if (music.length === 1) selectMusic(music[0].id);
        else
          hints.push(
            music.length
              ? "请在下方选择配乐"
              : "暂无配乐。关闭方案后，在 AI 剪辑中导入音频。",
          );
      } else if (intent.music === "off") selectMusic("");
      setGenerated(prompt.trim());
      setSeconds(goal);
      if (intent.aspect) setAspect(intent.aspect);
      setChosen(result.selected);
      setWhole(result.pins);
      setExplanation(result.reasons);
      setNotice((prev) => [prev, ...hints].filter(Boolean).join(" · "));
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  }
  const submitted = useRef(false);
  useEffect(() => {
    if (
      submitted.current ||
      !initialPrompt ||
      preparing ||
      !version ||
      prompt !== initialPrompt
    )
      return;
    submitted.current = true;
    void generate(initialPrompt);
  }, [initialPrompt, version, preparing, prompt]);
  function toggle(id: string, checked: boolean) {
    const next = new Set(chosen);
    if (checked) next.add(id);
    else next.delete(id);
    setChosen(next);
  }
  function pin(id: string) {
    const next = new Set(whole);
    if (next.has(id)) next.delete(id);
    else {
      next.add(id);
      toggle(id, true);
    }
    setWhole(next);
  }
  const blocked =
    busy ||
    pending ||
    loading ||
    changed ||
    !version ||
    working ||
    (reading && mode !== "plain") ||
    !order.length ||
    overflow;
  async function preview() {
    setLoading(true);
    setProblem("");
    try {
      const doc = await invoke<Document>("arrange_shots", {
        expected: plan(shots),
        order,
        revision: version,
        musicId: musicId || undefined,
        canvas,
        offsets,
        preview: true,
      });
      setDraft(doc);
    } catch (e) {
      setProblem(String(e));
    } finally {
      setLoading(false);
    }
  }
  const suggested = shots.filter(
    (c, i) => advice[i]?.skip && !whole.has(c.id) && chosen.has(c.id),
  );
  return (
    <Modal
      title={draft ? "试看中 · 短版草稿" : "制作短版"}
      wrapClassName={draft && stage ? "stage-preview" : ctx.studio && !draft ? "cut-review" : undefined}
      style={draft&&stage?{position:"absolute",margin:0,top:stage.top,left:stage.left,height:stage.height}:undefined}
      open
      width={draft && stage ? stage.width : ctx.studio && !draft ? 470 : 590}
      onCancel={() => {
        if (draft) setDraft(null);
        else if (!busy) close();
      }}
      footer={null}
    >
      <div className="cut-dialog">
        {draft ? (
          <DraftPlayer
            doc={draft}
            total={total}
            fps={fps}
            cuts={song ? cuts : undefined}
          />
        ) : (
          <fieldset className="cut-fields" disabled={loading || busy}>
            <div className="story-row vlog-entry">
              <input
                className="ti"
                aria-label="一句话剪辑"
                value={prompt}
                maxLength={120}
                placeholder="剪成 30 秒竖屏旅行 Vlog，保留海边"
                disabled={working}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void generate(prompt.trim() || "旅行Vlog");
                  }
                }}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  setProblem("");
                  setNotice("");
                }}
              />
              <button
                className="btn"
                disabled={
                  working ||
                  changed ||
                  model === "checking" ||
                  model === "installing"
                }
                onClick={() => generate(prompt.trim() || "旅行Vlog")}
              >
                {prompt.trim() ? "生成方案" : "一键旅行短片"}
              </button>
            </div>
            <div className="story-row vlog-model">
              <span>
                {model === "ready"
                  ? "本地场景识别已启用"
                  : model === "checking"
                    ? "正在检查场景模型"
                    : model === "noEngine"
                      ? "当前按素材名称和标签匹配。画面识别需要 Python 3、OpenCV 和 NumPy。"
                      : model === "installing"
                        ? "正在下载本地场景模型…"
                        : model === "invalid"
                          ? "模型校验失败，请重新下载"
                          : "当前按素材名称和标签匹配"}
              </span>
              {(model === "missing" || model === "invalid") && (
                <button className="btn sm" disabled={working} onClick={install}>
                  下载场景模型 · 14 MB
                </button>
              )}
            </div>
            {pending && !working && !problem ? (
              <p role="status">按回车生成方案，清空输入可继续手动调整。</p>
            ) : (
              notice && <p role="status">{notice}</p>
            )}
            <div className="story-row">
              <strong>目标时长</strong>
              {Array.from(
                new Set([15, 20, 30, 60, previousSeconds ?? seconds, seconds]),
              ).map((n) => (
                <button
                  key={n}
                  className="btn"
                  aria-pressed={seconds === n}
                  disabled={working}
                  onClick={() => setSeconds(n)}
                >
                  {n} 秒
                </button>
              ))}
              <select
                aria-label="短版画幅"
                className="ti"
                value={aspect}
                disabled={working}
                onChange={(e) => setAspect(e.target.value as Aspect | "")}
              >
                <option value="">原画幅</option>
                <option>9:16</option>
                <option>16:9</option>
                <option>1:1</option>
              </select>
              <span />
              <button
                className="btn"
                disabled={busy || changed || preparing}
                onClick={working ? stop : analyze}
              >
                {working ? "停止分析" : advice.length ? "重新分析" : "智能筛选"}
              </button>
            </div>
            {!!eligible.length && !working && (
              <div className="story-row">
                <span>
                  {samples.size
                    ? `已调整 ${Object.keys(offsets).length} 个入点`
                    : "可从长镜头中选出画面更清晰的片段"}
                </span>
                {!!samples.size && (
                  <button
                    className="btn sm"
                    onClick={() => {
                      setSamples(new Map());
                      setNotice("");
                    }}
                  >
                    全部从头截取
                  </button>
                )}
                {(!samples.size ||
                  eligible.some(
                    (c) => !samples.has(c.id) || original.has(c.id),
                  )) && (
                  <button
                    className="btn sm"
                    disabled={blocked || preparing}
                    onClick={extract}
                  >
                    提取精彩片段
                  </button>
                )}
              </div>
            )}
            {(working || !advice.length) && (
              <p aria-live="polite">
                {working
                  ? scanning ||
                    `正在本地分析 ${progress} / ${shots.length}，停止后保留当前选择`
                  : advice.length
                    ? null
                    : "本地检查重复、过暗、过亮和模糊画面。分析不会改动工程。"}
              </p>
            )}
            {advice.length > 0 &&
              (suggested.length > 0 ||
                chosen.size < shots.length ||
                whole.size > 0) && (
                <div className="story-row">
                  <span>
                    {suggested.length
                      ? `建议跳过 ${suggested.length} 个已选镜头`
                      : "可逐个勾选要保留的镜头"}
                  </span>
                  <button
                    className="btn sm"
                    disabled={
                      !suggested.length ||
                      suggested.length === selected.length ||
                      working
                    }
                    onClick={() =>
                      setChosen(
                        new Set(
                          shots
                            .filter(
                              (c, i) =>
                                chosen.has(c.id) &&
                                (!advice[i]?.skip || whole.has(c.id)),
                            )
                            .map((c) => c.id),
                        ),
                      )
                    }
                  >
                    跳过建议项
                  </button>
                  <button
                    className="btn sm"
                    disabled={working}
                    onClick={() => setChosen(new Set(shots.map((c) => c.id)))}
                  >
                    全部保留
                  </button>
                </div>
              )}
            <h3 className="cut-summary">保留 {selected.length} 个镜头 <span>{duration(shots.reduce((n,c)=>n+c.duration,0))} → {duration(total)}</span></h3>
            <div className="story-options">
              {shots.map((c, i) => (
                <div key={c.id} className="cut-item">
                  <label>
                    <input
                      type="checkbox"
                      checked={chosen.has(c.id)}
                      disabled={working || whole.has(c.id)}
                      onChange={(e) => toggle(c.id, e.target.checked)}
                    />
                    {ctx.thumbs[c.asset.asset_id] && (
                      <img src={ctx.thumbs[c.asset.asset_id]} alt="" />
                    )}
                    <div>
                      <strong>
                        {i + 1}. {label(assets.get(c.asset.asset_id))}
                      </strong>
                      <small className={advice[i]?.skip ? "cut-flag" : ""}>
                        {explanation.get(c.id) ??
                          ([scenes[i], advice[i]?.reason]
                            .filter(Boolean)
                            .join(" · ") ||
                            duration(c.duration))}
                        {hits.has(c.id) ? " · 切点对齐节拍" : ""}
                      </small>
                    </div>
                  </label>
                  {offsets[c.id] > 0 && (
                    <button
                      className="btn sm"
                      disabled={working}
                      title="恢复原入点"
                      aria-label={`第 ${i + 1} 镜恢复原入点`}
                      onClick={() => setOriginal(new Set(original).add(c.id))}
                    >
                      +{(offsets[c.id] / fps).toFixed(2)} 秒 ↶
                    </button>
                  )}
                  <span>
                    {lengths.has(c.id) ? duration(lengths.get(c.id)!) : "跳过"}
                  </span>
                  <button
                    className="btn sm"
                    disabled={working}
                    aria-pressed={whole.has(c.id)}
                    onClick={() => pin(c.id)}
                  >
                    完整保留
                  </button>
                </div>
              ))}
            </div>
            <label className="story-row">
              配乐
              <select
                className="ti"
                aria-label="短版配乐"
                disabled={working}
                value={musicId}
                onChange={(e) => {
                  selectMusic(e.target.value);
                }}
              >
                <option value="">仅保留原声</option>
                {music.map((a) => (
                  <option key={a.id} value={a.id}>
                    {label(a)} · {a.duration_secs.toFixed(1)} 秒
                  </option>
                ))}
              </select>
            </label>
            {song && cuts.length > 0 && (
              <div className="story-row" role="group" aria-label="剪辑节奏">
                {(
                  [
                    ["beat", "自然卡点"],
                    ["accent", "强拍优先"],
                    ["plain", "仅配乐"],
                  ] as const
                ).map(([key, name]) => (
                  <button
                    key={key}
                    className="btn"
                    aria-pressed={mode === key}
                    disabled={working}
                    onClick={() => setMode(key)}
                  >
                    {name}
                  </button>
                ))}
                <span />
                {mode !== "plain" && rhythm?.bpm && (
                  <small>约 {rhythm.bpm} BPM</small>
                )}
              </div>
            )}
            <p aria-live="polite">
              {song ? (
                <>
                  {rhythmStatus()}
                  {suggestedSeconds && (
                    <button
                      className="btn sm rhythm-suggestion"
                      disabled={working}
                      onClick={() => {
                        setPreviousSeconds(seconds);
                        setSeconds(suggestedSeconds);
                      }}
                    >
                      试试 {suggestedSeconds} 秒
                    </button>
                  )}
                  {" · 配乐音量 25%"}
                  {song.duration_secs < total / fps
                    ? " · 音乐结束后仅保留原声"
                    : ""}
                </>
              ) : (
                "原声随画面裁剪。如需卡点，请先在 AI 剪辑中导入配乐。"
              )}
            </p>
          </fieldset>
        )}
        {(problem || error || changed || overflow) && (
          <p role="alert">
            {changed
              ? "工程已变更，请关闭后重新制作短版"
              : problem ||
                error ||
                "目标时长不足，请减少完整保留的镜头或延长时长"}
          </p>
        )}
        <div className="story-row cut-actions">
          <span>
            保留 {selected.length} 段，跳过 {shots.length-selected.length} 段
            {aspect && ` · ${aspect}`}
          </span>
          <button
            className="btn"
            disabled={busy}
            onClick={() => (draft ? setDraft(null) : close())}
          >
            {draft ? "返回调整" : "取消"}
          </button>
          {!draft && (
            <button className="btn" disabled={blocked} onClick={preview}>
              {loading ? "准备中…" : "试看"}
            </button>
          )}
          <button
            className="btn primary"
            disabled={blocked}
            onClick={() =>
              apply(order, version, musicId || undefined, canvas, offsets)
            }
          >
            应用短版
          </button>
        </div>
      </div>
    </Modal>
  );
}

// 独立的播放器和时钟，返回调整时不移动原工程播放头。
export function DraftPlayer({
  doc,
  total,
  fps,
  framing = false,
  transcript = false,
  cuts = [],
}: {
  doc: Document;
  total: number;
  fps: number;
  framing?: boolean;
  transcript?: boolean;
  cuts?: Cut[];
}) {
  const [focus, setFocus] = useState(transcript ? 0 : -1);
  const [restart, setRestart] = useState(0);
  function audition(index: number) {
    setFocus(index);
    seek(cuts[index].tick - fps * 0.8);
    setRestart((v) => v + 1);
    setPlaying(true);
  }
  const initialTick = transcript
    ? Math.min(total - 1, Math.max(0, Math.round(cuts[0].tick - fps * 0.8)))
    : 0;
  const ref = useRef(initialTick);
  const [tick, setTick] = useState(initialTick);
  const [playing, setPlaying] = useState(!framing);
  function seek(t: number) {
    ref.current = Math.min(total - 1, Math.max(0, Math.round(t)));
    setTick(ref.current);
  }
  useEffect(() => {
    if (!playing) return;
    const start = performance.now();
    const from = ref.current;
    let request = 0;
    function step(now: number) {
      const frame = from + Math.floor(((now - start) * fps) / 1000);
      seek(frame);
      if (frame >= total) {
        setPlaying(false);
        return;
      }
      request = requestAnimationFrame(step);
    }
    request = requestAnimationFrame(step);
    return () => cancelAnimationFrame(request);
  }, [playing, total, fps, restart]);
  return (
    <>
      <div className="framing-player">
        <Preview
          variant="player"
          doc={doc}
          playing={playing}
          playheadRef={ref}
          playheadTicks={tick}
          fps={fps}
          selectedClipIds={[]}
          renderMode="proxy"
          assetPreview={null}
        />
      </div>
      <AudioBus doc={doc} playing={playing} playheadRef={ref} />
      {cuts.length > 0 && (
        <>
          <div className="cut-ruler" aria-hidden="true">
            {cuts.map(({ tick: t, aligned }, i) => (
              <i
                key={i}
                className={aligned ? "aligned" : ""}
                style={{ left: (t / total) * 100 + "%" }}
              />
            ))}
            <b style={{ left: (tick / total) * 100 + "%" }} />
          </div>
          <div className="story-row">
            <span aria-live="polite">
              {focus < 0
                ? "从切点前 0.8 秒开始试听"
                : `切点 ${focus + 1} / ${cuts.length} · ${(cuts[focus].tick / fps).toFixed(2)} 秒 · ${transcript ? "字幕剪辑" : cuts[focus].aligned ? "已卡点" : "原切点"}`}
            </span>
            {focus >= 0 && (
              <button
                className="btn sm"
                disabled={!focus}
                onClick={() => audition(focus - 1)}
              >
                上一处
              </button>
            )}
            {focus >= 0 && (
              <button className="btn sm" onClick={() => audition(focus)}>
                再听一次
              </button>
            )}
            <button
              className="btn sm"
              disabled={focus === cuts.length - 1}
              onClick={() => audition(focus + 1)}
            >
              {focus < 0 ? "试听切点" : "下一处"}
            </button>
          </div>
        </>
      )}
      <div className="story-row">
        <button
          className="btn"
          onClick={() => {
            if (!playing && tick >= total - 1) seek(0);
            setPlaying(!playing);
          }}
        >
          {playing ? "暂停" : tick >= total - 1 ? "重播" : "播放"}
        </button>
        <input
          aria-label={
            transcript
              ? "剪辑播放位置"
              : framing
                ? "跟随播放位置"
                : "短版播放位置"
          }
          type="range"
          min={0}
          max={total - 1}
          value={tick}
          onChange={(e) => {
            setPlaying(false);
            seek(+e.target.value);
          }}
        />
        <time>
          {(tick / fps).toFixed(1)} / {(total / fps).toFixed(1)} 秒
        </time>
      </div>
    </>
  );
}
