import { useEffect, useRef, useState } from "react";
import { Modal } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { Model } from "flexlayout-react";
import {
  activeLayoutName,
  loadLayoutPresets,
  saveLayoutPresets,
  setActiveLayoutName,
  LAYOUT_FILE_EXT,
  type LayoutPreset,
} from "./layouts";

interface Props {
  open: boolean;
  onClose: () => void;
  model: Model | null;
  onSwitch: () => void;
  onApply: (preset: LayoutPreset) => boolean;
}

export default function LayoutsModal({ open, onClose, model, onSwitch, onApply }: Props) {
  const [presets, setPresets] = useState<Record<string, LayoutPreset>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const [saveName, setSaveName] = useState("");
  const [msg, setMsg] = useState("");

  const [removing, setRemoving] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setPresets(loadLayoutPresets());
    setMsg("");
    setSaveName("");
    setRemoving(null);
  }, [open]);

  const name = saveName.trim();
  const exists = Object.prototype.hasOwnProperty.call(presets, name);
  const saveAs = () => {
    if (!name || !model) return;
    const next = { ...presets, [name]: { name, savedAt: new Date().toISOString().slice(0, 10), json: model.toJson() } };
    saveLayoutPresets(next);
    setPresets(next);
    inputRef.current?.focus();
    setSaveName("");
    setMsg("已保存「" + name + "」");
  };

  const del = (n: string) => {
    const next = { ...presets };
    delete next[n];
    saveLayoutPresets(next);
    if (activeLayoutName() === n) setActiveLayoutName("");
    setPresets(next);
    setRemoving(null);
    setMsg("已删除「" + n + "」，当前工作区保持不变");
  };

  const exportOne = async (n: string) => {
    const preset = loadLayoutPresets()[n];
    if (!preset) return;
    try {
      const path = await saveDialog({
        defaultPath: `${n}.${LAYOUT_FILE_EXT}`,
        filters: [{ name: "MirCut Layout", extensions: ["json", "velayout"] }],
      });
      if (!path) return;
      await invoke("write_text_file", {
        path,
        content: JSON.stringify({ app: "MirCut", type: "layout", version: 1, name: n, savedAt: preset.savedAt, layout: preset.json }, null, 2),
      });
      setMsg(`已导出:${path}`);
    } catch (e) {
      setMsg(`导出失败:${String(e).slice(0, 120)}`);
    }
  };

  const names = Object.keys(presets).sort((a, b) => a.localeCompare(b, "zh"));

  return (
    <Modal open={open} title="布局方案" footer={null} onCancel={onClose} width={520}>
      <div className="layout-manager" onKeyDown={event => {
        // 从菜单连续切换方案时，焦点所在的面板先处理 Escape。
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        event.preventDefault();
        if (removing) setRemoving(null);
        else onClose();
      }}>
        {model ? (
          <form onSubmit={e => { e.preventDefault(); saveAs(); }}>
            <input ref={inputRef} className="ti" aria-label="方案名称" placeholder="为当前自由停靠布局命名" maxLength={40}
              value={saveName} onChange={e => setSaveName(e.target.value)} />
            <button className="btn primary" disabled={!name}>{exists ? "覆盖同名方案" : "保存当前布局"}</button>
          </form>
        ) : (
          <div className="layout-hint">
            <span>标准布局会自动记住面板尺寸。要保存不同的面板组合，请先切换到自由停靠布局。</span>
            <button className="btn" onClick={onSwitch}>切换到自由停靠布局</button>
          </div>
        )}
        <h3>自由停靠布局</h3>
        {!names.length && <span>暂无已保存方案</span>}
        {names.map(n => (
          <div key={n} className="preset-row">
            <div><strong>{n}</strong><span>{presets[n].savedAt}</span></div>
            {removing === n ? <>
              <button className="btn" onClick={() => setRemoving(null)}>取消</button>
              <button className="btn danger" onClick={() => del(n)}>确认删除</button>
            </> : <>
              <button className="btn" onClick={() => { if (!onApply(presets[n])) setMsg("无法应用此方案，原布局已保留"); }}>应用</button>
              <button className="btn" onClick={() => exportOne(n)}>导出</button>
              <button className="btn danger" onClick={() => setRemoving(n)}>删除</button>
            </>}
          </div>
        ))}
        <span role="status">{msg}</span>
      </div>
    </Modal>
  );
}
