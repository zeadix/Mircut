import { useEffect, useState, memo } from "react";
import TranscriptDialog from "./TranscriptDialog";
import ModelCenter from "./ModelCenter";
import DubbingDialog from "./DubbingDialog";
import StoryCaptions from "./StoryCaptions";
import type {Clip} from "./types";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import * as api from "./api";
import {usePanel} from "./PanelContext";
import type { SubtitleTrack,SubtitleCue } from "./types";

interface Props {
  projectTrack?: SubtitleTrack;
  hasClips: boolean;
  onRefresh: () => Promise<void>;
  fps: number;
}

/// 字幕面板:ASR 识别 / SRT 导入导出 / 逐条编辑。
function SubtitlePanelInner({ projectTrack, hasClips, onRefresh, fps }: Props) {
  const [track, setTrack] = useState<SubtitleTrack | null>(null);
  const [status, setStatus] = useState("");
  /// 识别设置:模型(已下载列表;空 = 缺省 small→base)+ 语言。
  const [selModel, setSelModel] = useState("");
  const [lang, setLang] = useState("auto");
  const [transcribing, setTranscribing] = useState(false);

  // 模型列表就绪后自动选中第一个已下载模型(用户可改选)
  // AI 识别进度:后端 whisper 推理经 transcribe-progress 事件推送 0-100
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<{ percent: number }>("transcribe-progress", (e) => {
      setStatus(`识别中… ${e.payload.percent}%`);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);
  /// AI 模型管理。
  const [models, setModels] = useState<api.ModelInfo[]>([]);

  // 模型列表就绪后自动选中第一个已下载模型(用户可改选)
  useEffect(() => {
    if (!models.some(m=>m.id===selModel && m.downloaded)) {
      const dl = models.find((m) => m.downloaded);
      setSelModel(dl?.id ?? "");
    }
  }, [models, selModel]);
  /// whisper-cli 引擎是否可用(任意模型缺引擎时显示设置入口)。
  const [engineMissing, setEngineMissing] = useState(false);
  const [settingEngine, setSettingEngine] = useState(false);
  /// 全局字幕样式(字号/颜色/描边/粗体/垂直位置)。
  const [style, setStyle] = useState({
    font_size: 32,
    color: "#ffffff",
    outline: "#000000" as string | null,
    bold: false,
    pos_y: 90,
  });
  const [installing, setInstalling] = useState(false);
  const [installStage, setInstallStage] = useState("");
  const [cutting,setCutting]=useState(false);
  const [scope,setScope]=useState<"mix"|"main"|null>(null);
  const [dubbing,setDubbing]=useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const ctx=usePanel();
  const [search,find]=useState(""),[replacement,replace]=useState("");
  const [range,setRange]=useState([0,0]);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (!projectTrack) {setTrack(null);setEditing(null);}
    if (projectTrack) {
      setTrack(projectTrack);
      if (projectTrack.style) setStyle(s => ({...s, ...projectTrack.style}));
    }
  }, [projectTrack]);

  async function load() {
    setTrack(await invoke("get_subtitles"));
    try {
      const d = await invoke<{ subtitles?: { style?: typeof style } }>("get_document");
      if (d.subtitles?.style) setStyle({ ...style, ...d.subtitles.style });
    } catch {
      /* 忽略 */
    }
  }

  useEffect(() => {
    load();
    api.listModels().then((all) => {
      // 字幕面板只管语音识别:过滤出 ASR 模型(抠像 RVM/配音音色 Piper 属各自功能面板)
      const ms = all.filter((m) => m.id.startsWith("ggml-"));
      setModels(ms);
      setEngineMissing(ms.some((m) => m.id.startsWith("ggml-") && m.downloaded && !m.engineAvailable));
    }).catch(() => {});
    const un = listen<{ id: string; percent: number; done?: boolean }>(
      "model-download-progress",
      (e) => {
        // 下载完成事件:刷新清单;若引擎未就绪自动补装(一次性)
        if (!e.payload.done) return;
        api.listModels().then(async (ms) => {
          setModels(ms.filter(m=>m.id.startsWith("ggml-")));
          const missing = ms.some((m) => m.id.startsWith("ggml-") && m.downloaded && !m.engineAvailable);
          if (missing && !installing) {
            await installEngineInner();
          } else {
            setEngineMissing(missing);
          }
        }).catch(() => {});
      }
    );
    const unEngine = listen<{ stage: string }>("engine-install-progress", (e) => {
      setInstallStage(e.payload.stage);
      if (e.payload.stage === "done") {
        api.listModels().then((ms) => {
          setModels(ms.filter(m=>m.id.startsWith("ggml-")));
          setEngineMissing(ms.some((m) => m.id.startsWith("ggml-") && m.downloaded && !m.engineAvailable));
        }).catch(() => {});
      }
    });
    return () => {
      un.then((f) => f());
      unEngine.then((f) => f());
    };
  }, []);

  /// 安装识别引擎(自动下载预编译 whisper-cli;macOS 走 Homebrew)。
  /// 返回是否就绪;进度/结果写入状态栏。
  async function installEngineInner(): Promise<boolean> {
    setInstalling(true);
    setInstallStage("准备安装…");
    try {
      await api.installWhisperEngine();
      const ms = await api.listModels();
      setModels(ms.filter(m=>m.id.startsWith("ggml-")));
      const missing = ms.some((m) => m.id.startsWith("ggml-") && m.downloaded && !m.engineAvailable);
      setStatus(missing ? "引擎仍不可用:请检查所选 whisper-cli" : "识别引擎已就绪");
      setEngineMissing(missing);
      return !missing;
    } catch (e) {
      setStatus(`引擎安装失败: ${String(e).slice(0, 160)}`);
      return false;
    } finally {
      setInstalling(false);
      setInstallStage("");
    }
  }

  async function onInstallEngine() {
    await installEngineInner();
  }

  /// 选择 whisper-cli 可执行文件并保存(修复「缺引擎」)。
  async function onPickEngine() {
    const picked = await openDialog({ multiple: false });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    setSettingEngine(true);
    try {
      await api.setWhisperCliPath(path);
      const ms = await api.listModels();
      setModels(ms.filter(m=>m.id.startsWith("ggml-")));
      setEngineMissing(ms.some((m) => m.id.startsWith("ggml-") && m.downloaded && !m.engineAvailable));
      setStatus(
        ms.some((m) => m.id.startsWith("ggml-") && m.downloaded && !m.engineAvailable)
          ? "引擎仍不可用:请确认选择的是 whisper-cli 可执行文件"
          : "whisper-cli 引擎设置成功,现在可以 AI 识别字幕了"
      );
    } catch (e) {
      setStatus(`设置失败: ${String(e).slice(0, 160)}`);
    } finally {
      setSettingEngine(false);
    }
  }

  useEffect(()=>{
    function update(){api.listModels().then(all=>setModels(all.filter(m=>m.id.startsWith("ggml-")))).catch(e=>setStatus(String(e)))}
    window.addEventListener("local-models-changed",update)
    return ()=>window.removeEventListener("local-models-changed",update)
  },[])

  async function onAsr() {
    if (!hasClips) {
      setStatus("请先把含音频的素材加入时间轴");
      return;
    }
    // 缺引擎:自动下载安装(一次性),完成后继续真实识别
    if (engineMissing) {
      setStatus("首次使用需下载识别引擎(约 20MB),正在自动安装…");
      const ok = await installEngineInner();
      if (!ok) return; // 安装失败:状态栏已提示
    }
    if (!selModel) { setStatus("请先下载语音识别模型"); return; }
    const replace = !!track?.cues.length;
    if(replace){ctx.setPlaying(false);setScope("mix");return;}
    setTranscribing(true);
    setStatus("识别中… 0%");
    try {
      const r = await invoke<{ segments: { start_secs: number; end_secs: number; text: string }[]; engine: string; cancelled?: boolean }>(
        "transcribe_timeline",
        { replace, modelId: selModel || undefined, language: lang }
      );
      if (r.cancelled) {
        setStatus("已中断等待(后台推理可能仍在进行)");
        return;
      }
      await load();
      await onRefresh();
      setStatus(`完成(${r.engine}):${r.segments.length} 段`);
    } catch (e) {
      setStatus(`失败: ${e}`);
    } finally {
      setTranscribing(false);
    }
  }

  /// 取消识别:放弃等待(whisper-rs 无中断 API,后台推理跑完丢弃)。
  async function onCancelAsr() {
    try {
      await invoke("transcribe_cancel");
    } catch {
      /* 忽略 */
    }
  }

  async function onImportSrt() {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "SRT 字幕", extensions: ["srt"] }],
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    try {
      const n = await invoke<number>("import_srt", { path });
      await load();
      await onRefresh();
      setStatus(`导入 ${n} 条`);
    } catch (e) {
      setStatus(`导入失败: ${e}`);
    }
  }

  async function onExportSrt() {
    const picked = await saveDialog({
      defaultPath: "subtitles.srt",
      filters: [{ name: "SRT 字幕", extensions: ["srt"] }],
    });
    if (!picked) return;
    try {
      await invoke("export_srt", { path: picked });
      setStatus("已导出");
    } catch (e) {
      setStatus(`导出失败: ${e}`);
    }
  }

  async function onImportAss() {
    const picked = await openDialog({
      multiple: false,
      filters: [{ name: "ASS 字幕", extensions: ["ass", "ssa"] }],
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    try {
      const n = await invoke<number>("import_ass", { path });
      await load();
      await onRefresh();
      setStatus(`导入 ${n} 条(ASS 样式仅保留文本/时间)`);
    } catch (e) {
      setStatus(`导入失败: ${e}`);
    }
  }

  async function onExportAss() {
    const picked = await saveDialog({
      defaultPath: "subtitles.ass",
      filters: [{ name: "ASS 字幕", extensions: ["ass"] }],
    });
    if (!picked) return;
    try {
      await invoke("export_ass", { path: picked });
      setStatus("已导出 ASS(含样式头)");
    } catch (e) {
      setStatus(`导出失败: ${e}`);
    }
  }

  /// 更新样式(即时写入工程,预览/导出实时生效)。
  async function applyStyle(patch: Partial<typeof style>) {
    const next = { ...style, ...patch };
    setStyle(next);
    await api.setSubtitleStyle({
      font_size: Math.round(next.font_size),
      color: next.color,
      outline: next.outline,
      bold: next.bold,
      pos_y: next.pos_y,
    });
    await onRefresh();
  }

  async function change(next:SubtitleCue[]){
    if(!track)return;
    try{
      await invoke("edit_subtitle_cues",{expected:track.cues,next});
      setEditing(null);setStatus("字幕已更新，可一次撤销");
      await load();await onRefresh();
    }catch(e){setStatus(String(e));}
  }
  function patch(index:number,count:number,...items:SubtitleCue[]){
    if(!track)return;
    const next=[...track.cues];
    next.splice(index,count,...items);
    return change(next);
  }
  function saveCue(i:number){return patch(i,1,{text:draft.trim(),start:range[0],end:range[1]});}
  function split(i:number,cursor:number){
    const [start,end]=range;
    const mid=Math.round(start+(end-start)*cursor/draft.length);
    if(!(mid>start&&mid<end&&draft.slice(0,cursor).trim()&&draft.slice(cursor).trim())){setStatus("请把光标放在要拆开的两个字之间，并留出至少两帧");return;}
    return patch(i,1,{text:draft.slice(0,cursor).trim(),start,end:mid},{text:draft.slice(cursor).trim(),start:mid,end});
  }
  const matches=track?.cues.filter(c=>search&&c.text.includes(search)).length??0;

  return (
    <div className="tool-page subtitle-tools">
      {scope&&<StoryCaptions fps={fps} end={Math.max(0,...ctx.doc.clips.map((c:Clip)=>c.start+c.duration))} mixdown={scope==="mix"} language={lang} initialModel={selModel} existing={track?.cues.length}
        close={()=>setScope(null)} done={async dub=>{setScope(null);await load();await onRefresh();if(dub)setDubbing(true)}}/>}
      {cutting&&track&&<TranscriptDialog doc={ctx.doc} cues={track.cues} fps={fps} close={()=>setCutting(false)}
        done={()=>{setCutting(false);setStatus("已同步剪辑全部轨道，可一次撤销");void onRefresh().then(load).catch(e=>setStatus(String(e)))}}/>}
      {dubbing&&track&&<DubbingDialog cues={track.cues} fps={fps} close={()=>setDubbing(false)}
        done={n=>{setDubbing(false);setStatus(`已添加 ${n} 句配音，可一次撤销`);void onRefresh().catch(e=>setStatus(String(e)))}}/>}
      <div className="tool-section"><h3>自动字幕</h3><ModelCenter/></div>
      <div className="caption-models">
        <span style={{ color: "var(--text-dim)" }}>模型</span>
        <select className="ti" aria-label="识别模型" value={selModel} onChange={(e) => setSelModel(e.target.value)} title="识别用模型(仅已下载的模型)">
          {models.filter((m) => m.downloaded).map((m) => (
            <option key={m.id} value={m.id}>{m.name}</option>
          ))}
          {models.every((m) => !m.downloaded) && <option value="">(未下载任何模型)</option>}
        </select>
        <span style={{ color: "var(--text-dim)" }}>语言</span>
        <select className="ti" aria-label="识别语言" value={lang} onChange={(e) => setLang(e.target.value)} title="识别语言(auto = 自动检测)">
          {[["auto", "自动检测"], ["zh", "中文"], ["en", "英语"], ["ja", "日语"], ["ko", "韩语"], ["fr", "法语"], ["de", "德语"], ["es", "西班牙语"], ["ru", "俄语"]].map(([v, n]) => (
            <option key={v} value={v}>{n}</option>
          ))}
        </select>
      </div>
      <div className="tool-buttons caption-detect">
        <button className="btn" disabled={transcribing||!hasClips} onClick={()=>{ctx.setPlaying(false);setScope("main")}}>识别主画面原声</button>
        <button
          className="btn tool-action"
          title="使用已下载模型识别语音,生成字幕"
          onClick={onAsr}
          disabled={transcribing}
        >
          AI 识别字幕 · 整条时间轴
        </button>
        {transcribing && (
          <button className="btn" title="放弃等待(后台推理可能仍在进行)" onClick={onCancelAsr}>
            取消
          </button>
        )}
      </div>
      <div className="tool-section"><h3>字幕编辑 · {track?.cues.length || 0} 句</h3></div>
      <div className="story-row" style={{flexWrap:"wrap"}}>
        <button className="btn" disabled={transcribing||!track?.cues.length||editing!==null||!hasClips} onClick={()=>setCutting(true)}>按字幕剪辑</button>
        <button className="btn" disabled={transcribing||!track?.cues.some(c=>c.text.trim())||editing!==null}
          title="按每句字幕的起点生成独立音频片段" onClick={()=>setDubbing(true)}>字幕配音</button>
      </div>
      <fieldset>
        <legend>字幕样式</legend>
        <div className="story-row">
          <button className="btn sm" onClick={()=>{try{localStorage.setItem("mircut-caption-style",JSON.stringify(style));setStatus("已保存到本机")}catch{setStatus("保存样式失败")}}}>保存我的样式</button>
          <button className="btn sm" onClick={async()=>{try{const saved=localStorage.getItem("mircut-caption-style");if(saved)await applyStyle(JSON.parse(saved));else setStatus("请先保存样式")}catch{setStatus("无法读取样式")}}}>套用样式</button>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            字号
            <input type="number" className="ti sm" style={{ width: 56 }} min={12} max={200}
              value={style.font_size}
              onChange={(e) => void applyStyle({ font_size: Number(e.target.value) || 32 })} />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            颜色
            <input type="color" style={{ width: 26, height: 22, padding: 0, border: "none", background: "none" }}
              value={style.color} onChange={(e) => void applyStyle({ color: e.target.value })} />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            描边
            <input type="color" style={{ width: 26, height: 22, padding: 0, border: "none", background: "none" }}
              value={style.outline ?? "#000000"} onChange={(e) => void applyStyle({ outline: e.target.value })} />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            <input type="checkbox" checked={style.bold}
              onChange={(e) => void applyStyle({ bold: e.target.checked })} /> 粗体
          </label>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
          垂直位置
          <input type="range" min={5} max={95} value={style.pos_y ?? 90}
            onChange={(e) => void applyStyle({ pos_y: Number(e.target.value) })} style={{ flex: 1, minWidth: 0 }}
            title="字幕底边在画面中的垂直位置" />
          <span style={{ color: "var(--text-dim)", width: 34 }}>{Math.round(style.pos_y ?? 90)}%</span>
        </label>
      </fieldset>

      <div className="tool-buttons file-formats">
        <button className="btn" onClick={onImportSrt}>导入 SRT</button>
        <button className="btn" onClick={onExportSrt}>导出 SRT</button>
        <button className="btn" onClick={onImportAss}>导入 ASS</button>
        <button className="btn" onClick={onExportAss}>导出 ASS</button>
      </div>
      <div role="status" className="caption-feedback">{status}</div>
      {!!track?.cues.length&&<details>
        <summary>查找与替换</summary>
        <div className="caption-tools">
          <input className="ti" aria-label="查找字幕" placeholder="查找" value={search} onChange={e=>find(e.target.value)}/>
          <input className="ti" aria-label="替换为" placeholder="替换为" value={replacement} onChange={e=>replace(e.target.value)}/>
          <button className="btn" disabled={!matches||editing!==null} onClick={()=>change(track.cues.map(c=>({...c,text:c.text.split(search).join(replacement)})))}>替换 {matches} 句</button>
        </div>
      </details>}
      <div className="caption-lines">
        {track?.cues.map((c,i)=>(
          <div key={i} className="caption-line">
            <button className="caption-time" title="定位这句字幕" onClick={()=>{ctx.setPlaying(false);ctx.setPlayhead(c.start)}}>{(c.start/fps).toFixed(2)} – {(c.end/fps).toFixed(2)} 秒</button>
            {editing===i?<div className="caption-tools">
              {range.map((n,j)=><label key={j}>{j?"结束帧":"开始帧"}<input type="number" min={0} className="ti" value={n} onChange={e=>setRange(range.map((v,k)=>j===k?Math.round(+e.target.value):v))}/></label>)}
              <input id="caption-draft" autoFocus className="ti" aria-label="字幕内容" value={draft} onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)saveCue(i);if(e.key==="Escape")setEditing(null)}}/>
              <button className="btn primary" onClick={()=>saveCue(i)}>保存</button>
              <button className="btn" onClick={()=>split(i,(document.getElementById("caption-draft") as HTMLInputElement).selectionStart??0)}>光标处拆分</button>
              <button className="btn" disabled={!track.cues[i+1]} onClick={()=>patch(i,2,{start:range[0],end:track.cues[i+1].end,text:draft+" "+track.cues[i+1].text})}>合并下一句</button>
              <button className="btn" onClick={()=>setEditing(null)}>取消</button>
              <button className="btn" onClick={()=>patch(i,1)}>删除</button>
            </div>:<button className="caption-text" disabled={editing!==null} onClick={()=>{setEditing(i);setDraft(c.text);setRange([c.start,c.end])}}>{c.text||"空字幕"}</button>}
          </div>
        ))}
        {track && track.cues.length === 0 && (
          <div style={{ color: "var(--text-dim)" }}>暂无字幕</div>
        )}
      </div>
    </div>
  );
}

const SubtitlePanel = memo(SubtitlePanelInner);
export default SubtitlePanel;
