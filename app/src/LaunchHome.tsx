import { useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowRight, ClosedCaptioning, FilmSlate, FolderOpen, FolderSimple, GearSix, House,
  Keyboard, MagnifyingGlass, Microphone, MusicNotes, PlayCircle, Plus, Rows,
  Sparkle, SquaresFour, Star, WarningCircle,
} from "@phosphor-icons/react";
import { projectSummary, type ProjectSummary } from "./api";
import { frameUrl } from "./frameUrl";
import examples from "./examples.json";

type Area = "home" | "all" | "stars" | "examples";
const navigation = [
  ["home","主页", House], ["all","全部工程", FolderSimple],
  ["stars","我的收藏", Star], ["examples","示例工程",FilmSlate],
] as const;
const tools = [
  ["ai","AI 成片",Sparkle], ["captions","自动字幕",ClosedCaptioning],
  ["beat","音乐卡点",MusicNotes], ["dub","字幕配音",Microphone],
] as const;
export type QuickTool = typeof tools[number][0];
export type Example = typeof examples[number];
type Props = {
  logo: ReactNode;
  updateControl: ReactNode;
  recent: string[];
  current: string | null;
  resume: () => void;
  create: () => Promise<void>;
  open: () => Promise<void>;
  openPath: (path: string) => Promise<void>;
  example: (item: Example) => Promise<void>;
  quick: (tool: QuickTool) => Promise<void>;
  settings: (shortcuts: boolean) => void;
  busy: boolean;
  status: string;
};
const key = "mircut-starred-projects";
function readStars(): string[] {
  try {
    const paths = JSON.parse(localStorage.getItem(key) || "[]");
    if (Array.isArray(paths)) return paths.filter(p=>typeof p==="string");
  } catch { /* 损坏的偏好不影响打开工程 */ }
  return [];
}
const duration = (seconds:number) => [Math.floor(seconds/60), Math.floor(seconds%60)]
  .map(v=>v.toString().padStart(2,"0")).join(":");
export const projectName = (path:string) => path.split(/[\\/]/).pop()?.replace(/\.json$/i,"") || path;

function Collage() {
  return <div className="launch-art" aria-hidden="true">
    {[1,3,0].map(n=><span className="launch-print" key={n}><i className={"coast-frame coast-"+n}/></span>)}
    <svg viewBox="0 0 535 270" fill="none" stroke="currentColor" strokeLinecap="round">
      <path d="M109 36 94 17M125 26l-1-17M93 47l-24-5" strokeWidth="4.5"/>
      <path d="M474 209q22 14 40 4t8-16q-8-4-9 9 0 14 24 21" strokeWidth="3"/>
      <g transform="translate(116 210) rotate(-3)">
        {[0,1,2].map((n)=>{
          const x=[0,98,302][n], width=[95,201,51][n];
          return <g key={n}>
            <rect x={x} y={0} width={width} height={39} rx={4} fill={n===1?"#c7ebe2":"#ffb292"} stroke="none"/>
            <path stroke={n===1?"#277364":"#a33a20"} strokeWidth={1.8} d={Array.from({length:Math.floor((width-6)/3)},(_,i)=>{
              const a=2+13*Math.abs(Math.sin((i+7)*.22)*Math.cos(2.32*i+.5));
              return "M"+(x+4+i*3)+" "+(19-a)+"v"+a*2;
            }).join(" ")}/>
          </g>;
        })}
        <path d="M156 -30h14v10l-7 6-7-6Z" fill="currentColor"/><path d="M163 -14v64" strokeWidth={2}/>
      </g>
    </svg>
  </div>;
}

function SavedProject({path,starred,onStar,onOpen}:{path:string;starred:boolean;onStar:()=>void;onOpen:()=>void}) {
  const [info,setInfo] = useState<ProjectSummary | null>();
  const [src,setSrc] = useState("");
  const name = projectName(path);
  useEffect(()=>{
    let live = true;
    void projectSummary(path).then(async summary=>{
      if (!live) return;
      setInfo(summary);
      if (summary.cover) {
        const [file,secs] = summary.cover;
        const frame = await invoke<{jpeg_path:string|null}>("preview_asset_frame",{path:file,secs}).catch(()=>null);
        if (live && frame?.jpeg_path) setSrc(frameUrl(frame.jpeg_path));
      }
    }).catch(()=>{ if (live) setInfo(null); });
    return ()=>{live=false};
  },[path]);
  const title = (starred?"取消收藏":"收藏")+name;
  return <article className="launch-card">
    <button className="btn launch-cover-btn" onClick={onOpen} title={path}>
      <span className="launch-cover">
        {src?<img src={src} alt="" onError={()=>setSrc("")}/>:info===null?<WarningCircle/>:<FilmSlate/>}
        {info && <span className="launch-time">{duration(info.seconds)}</span>}
      </span>
      <span className="launch-desc">
        <strong>{name}</strong>
        <span>{info===null?"无法读取，请检查工程路径":info?
          [info.modified?new Date(info.modified*1000).toLocaleDateString("zh-CN"):null,info.width+" × "+info.height].filter(Boolean).join("　·　"):"读取中…"}</span>
      </span>
    </button>
    <button className="btn icon launch-star" aria-pressed={starred} aria-label={title} title={title} onClick={onStar}>
      <Star weight={starred?"fill":"regular"}/>
    </button>
  </article>;
}

export default function LaunchHome(props:Props) {
  const [area,setArea]=useState<Area>("home");
  const [stars,setStars]=useState(readStars);
  const [error,setError]=useState("");
  const [query,setQuery]=useState("");
  const [list,setList]=useState(false);
  const home=area==="home";
  const paths=useMemo(()=>{
    const all = area==="stars"?stars:area==="all"?[...new Set([...props.recent,...stars])]:props.recent;
    const filtered=all.filter(p=>projectName(p).toLowerCase().includes(query.trim().toLowerCase()));
    return home&&!query?filtered.slice(0,3):filtered;
  },[area,stars,props.recent,query,home]);
  function navigate(to:Area) {
    setArea(to);setQuery("");setError("");
    document.querySelector(".launch-main")?.scrollTo(0,0);
  }
  function toggle(path:string) {
    const next=stars.includes(path)?stars.filter(p=>p!==path):[path,...stars];
    try {
      localStorage.setItem(key,JSON.stringify(next));
      setStars(next); setError("");
    } catch {setError("无法保存收藏，请检查本地存储空间。");}
  }
  const showSaved=area!=="examples"&&(!home||props.recent.length>0);
  return <fieldset className="launch" disabled={props.busy} aria-label="MirCut 启动页" aria-busy={props.busy}>
    <nav className="launch-nav" aria-label="工作区">
      <strong className="editor-brand">{props.logo}MirCut</strong>
      {navigation.map(([id,label,Icon])=>
        <button key={id} className="btn" aria-current={area===id?"page":undefined} onClick={()=>navigate(id)}>
          <Icon/>{label}
        </button>)}
      <div className="launch-spacer"/>
      {props.updateControl}
      <button className="btn" onClick={()=>props.settings(true)}><Keyboard/>快捷键</button>
      <button className="btn" onClick={()=>props.settings(false)}><GearSix/>偏好设置</button>
    </nav>
    <main className="launch-main">
      <div className="launch-content">
        {home && <>
          <section className="launch-intro">
            <div>
              <h1>开始创作</h1>
              <p>新建工程，或先用下面的示例试剪一段。</p>
              <div className="launch-actions">
                <button className="btn primary" onClick={props.create}><Plus/>新建工程</button>
                <button className="btn" onClick={props.open}><FolderOpen/>打开工程</button>
              </div>
            </div>
            <Collage/>
          </section>
          <section className="launch-quick" aria-label="智能工具">
            {tools.map(([id,label,Icon])=><button key={id} className="btn" onClick={()=>props.quick(id)}
              title={(props.current?"在当前工程中":"选择素材后")+label}><Icon weight="duotone"/>{label}</button>)}
          </section>
        </>}
        {props.current&&<button className="btn launch-resume" onClick={props.resume}>
          <PlayCircle/><strong>继续剪辑</strong><span>{props.current}</span><ArrowRight/>
        </button>}
        {(error||props.status)&&<div className="launch-notice" role="status">{error||props.status}</div>}
        {showSaved&&<section className="launch-section" aria-label="本地工程">
          <div className="launch-heading">
            <h2>{home?"最近工程":area==="all"?"全部工程":"我的收藏"}</h2>
            <div className="launch-spacer"/>
            {area==="all"&&<button className="btn" onClick={props.open}><FolderOpen/>打开工程</button>}
            <label className="launch-query"><MagnifyingGlass/>
              <input type="search" className="ti" aria-label="搜索工程" placeholder="搜索工程" value={query} onChange={e=>setQuery(e.target.value)}/>
            </label>
            <button className="btn icon" aria-label="网格视图" title="网格视图" aria-pressed={!list} onClick={()=>setList(false)}><SquaresFour/></button>
            <button className="btn icon" aria-label="列表视图" title="列表视图" aria-pressed={list} onClick={()=>setList(true)}><Rows/></button>
          </div>
          <div className={"launch-grid"+(list?" as-list":"")}>
            {paths.map(path=><SavedProject key={path} path={path} starred={stars.includes(path)} onStar={()=>toggle(path)} onOpen={()=>props.openPath(path)}/>)}
          </div>
          {!paths.length&&<p className="launch-empty">{query?"没有匹配的工程":area==="stars"?"点工程旁的星标，就能在这里找到它。":"还没有工程。可以打开本机工程，或从示例开始。"}</p>}
        </section>}
        {(home||area==="examples")&&<section className="launch-section" aria-label="示例工程">
          <div className="launch-heading">
            <h2>示例工程</h2><span>打开独立副本，随时可以重新练习</span>
          </div>
          <div className="launch-grid">
            {examples.map(item=><article className="launch-card" key={item.id}>
              <button className="btn launch-cover-btn" onClick={()=>props.example(item)} aria-label={"打开示例 · "+item.name}>
                <span className="launch-cover">
                  <i className={"coast-frame coast-"+item.shots[0]}/>
                  <span className="launch-time">{duration(item.shots.length*item.seconds)}</span>
                </span>
                <span className="launch-desc">
                  <strong>{item.name}</strong>
                  <span>{item.shots.length} 个镜头　·　{item.lesson}</span>
                </span>
                <ArrowRight className="launch-go"/>
              </button>
            </article>)}
          </div>
        </section>}
      </div>
    </main>
  </fieldset>;
}
