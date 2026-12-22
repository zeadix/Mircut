import {useEditor} from "./store";
import { useEffect, useState, useRef } from "react";
import { Modal } from "antd";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listTtsVoices } from "./api";
import ModelCenter from "./ModelCenter";
import type { SubtitleCue } from "./types";

type Take = { id: string; path: string; duration: number; speed: number };
function discard(ids: string[]) {
  if (ids.length) void invoke("discard_dub", { ids }).catch(() => {});
}
export default function DubbingDialog({
  cues,
  fps,
  close,
  done,
}: {
  cues: SubtitleCue[];
  fps: number;
  close: () => void;
  done: (n: number) => void;
}) {
  const [lines] = useState(() =>
    cues.map((c, index) => ({ ...c, index })).filter((c) => c.text.trim()),
  );
  const doc=useEditor(s=>s.doc);
  const changed=lines.filter(c=>doc?.clips.some(clip=>{
    if(clip.start!==c.start||clip.lane!=="Audio")return false;
    const tags=doc.assets.find(a=>a.id===clip.asset.asset_id)?.tags;
    return tags?.includes("字幕配音")&&!tags.includes("字幕原文:"+c.text);
  })).map(c=>c.index);
  const [selected, setSelected] = useState(
    () => new Set(lines.map((c) => c.index)),
  );
  const [voices, setVoices] = useState<{ id: string; name: string }[]>([]);
  const [voice, setVoice] = useState("");
  const [revision, setRevision] = useState("");
  const [takes, setTakes] = useState<Record<number, Take>>({});
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [playing, setPlaying] = useState<number | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const job = useRef(0);
  const files = useRef(new Set<string>());
  function stop() {
    audio.current?.pause();
    audio.current = null;
    setPlaying(null);
  }
  function reset() {
    stop();
    discard([...files.current]);
    files.current.clear();
    setTakes({});
    setErrors({});
    setMessage("");
  }
  async function load() {
    const v = await listTtsVoices();
    setVoices(v);
    if (!v.some((item) => item.id === voice)) {
      reset();
      setVoice(v[0]?.id ?? "");
    }
  }
  useEffect(() => {
    let alive = true;
    Promise.all([invoke<string>("short_revision"), load()])
      .then(([ver]) => {
        if (alive) setRevision(ver);
      })
      .catch((e) => setMessage(String(e)));
    return () => {
      alive = false;
      job.current++;
      audio.current?.pause();
      discard([...files.current]);
      files.current.clear();
    };
  }, []);
  function play(i: number, t: Take) {
    stop();
    const el = new Audio(convertFileSrc(t.path));
    audio.current = el;
    setPlaying(i);
    el.onended = () => {
      if (audio.current === el) stop();
    };
    el.play().catch(() => {
      if (audio.current === el) {
        stop();
        setMessage("无法播放试听文件，请检查音频输出。");
      }
    });
  }
  async function generate(indices: number[], listen = false) {
    stop();
    setMessage("");
    const current = ++job.current;
    for (const [k, index] of indices.entries()) {
      setBusy("正在生成 " + (k + 1) + " / " + indices.length);
      try {
        let t = takes[index];
        if (!t) {
          const { start, end, text } = lines.find(
            (line) => line.index === index,
          )!;
          t = await invoke<Take>("dub_line", {
            revision,
            index,
            voice,
            expected: { start, end, text },
          });
          if (job.current !== current) {
            discard([t.id]);
            return;
          }
          files.current.add(t.id);
          setTakes((prev) => ({ ...prev, [index]: t }));
          setErrors((prev) => ({ ...prev, [index]: "" }));
        }
        if (listen) play(index, t);
      } catch (e) {
        if (job.current !== current) return;
        setErrors((prev) => ({ ...prev, [index]: String(e) }));
        if (String(e).includes("工程已更改")) {
          setMessage(String(e));
          break;
        }
      }
    }
    if (job.current === current) setBusy("");
  }
  const chosen = lines.filter((c) => selected.has(c.index));
  const pending = chosen.filter((c) => !takes[c.index]).map((c) => c.index);
  async function save() {
    stop();
    setSaving(true);
    const ids = chosen.map((c) => takes[c.index].id);
    try {
      await invoke("apply_dub", { revision, ids });
      ids.forEach((id) => files.current.delete(id));
      done(ids.length);
    } catch (e) {
      setMessage(String(e));
      setSaving(false);
    }
  }
  return (
    <Modal
      open
      title="字幕配音"
      width={590}
      footer={null}
      onCancel={() => !saving && close()}
      closable={!saving}
    >
      <div className="cut-dialog">
        <div className="story-row">
          <label htmlFor="dub-voice">本地音色</label>
          <select
            id="dub-voice"
            className="ti"
            value={voice}
            disabled={!voice || !!busy || saving}
            onChange={(e) => {
              reset();
              setVoice(e.target.value);
            }}
          >
            {!voice && <option value="">暂无可用音色</option>}
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.id.includes("huayan") ? "华燕 · 普通话" : v.name}
              </option>
            ))}
          </select>
          {!busy && !saving && (
            <ModelCenter
              refresh={() => {
                void load().catch((e) => setMessage(String(e)));
              }}
            />
          )}
        </div>
        <p>
          {voice
            ? "按字幕起点对齐，最多加速至 1.35 倍。过长的句子可取消勾选，原声保持不变。"
            : "在 AI 能力中心下载中文音色，并确保已安装 Piper。"}
        </p>
        <div className="dub-lines">
          {!!changed.length&&<button className="btn" disabled={!!busy||saving} onClick={()=>{reset();setSelected(new Set(changed));}}>仅重配已修改的 {changed.length} 句</button>}
          {lines.map(({ index: i, text, start, end }) => (
            <div key={i} className="dub-line">
              <label>
                <input
                  type="checkbox"
                  disabled={!!busy || saving}
                  checked={selected.has(i)}
                  onChange={() => {
                    const next = new Set(selected);
                    if (!next.delete(i)) next.add(i);
                    setSelected(next);
                  }}
                />
                <div>
                  <small>
                    {(start / fps).toFixed(2)} – {(end / fps).toFixed(2)} 秒{" "}
                    {takes[i] &&
                      " · 已生成 " +
                        takes[i].duration.toFixed(2) +
                        " 秒" +
                        (takes[i].speed > 1
                          ? " · " + takes[i].speed.toFixed(2) + "×"
                          : "")}
                  </small>
                  <div>{text}{changed.includes(i)&&<small> · 待重配</small>}</div>
                  {errors[i] && (
                    <small className="dub-error">{errors[i]}</small>
                  )}
                </div>
              </label>
              <button
                className="btn sm"
                disabled={!revision || !voice || !!busy || saving}
                onClick={() => (playing === i ? stop() : generate([i], true))}
              >
                {playing === i ? "停止试听" : "试听"}
              </button>
            </div>
          ))}
        </div>
        {message && <p role="alert">{message}</p>}
        <div className="story-row">
          <span role="status">
            {busy ||
              `已生成 ${chosen.length - pending.length} / ${chosen.length} 句`}
          </span>
          <button className="btn" disabled={saving} onClick={close}>
            取消
          </button>
          {busy ? (
            <button
              className="btn"
              onClick={() => {
                job.current++;
                setBusy("");
              }}
            >
              停止生成
            </button>
          ) : pending.length || !chosen.length ? (
            <button
              className="btn primary"
              disabled={!revision || !voice || !chosen.length}
              onClick={() => generate(pending)}
            >
              生成配音
            </button>
          ) : (
            <button className="btn primary" disabled={saving} onClick={save}>
              加入配音轨
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
