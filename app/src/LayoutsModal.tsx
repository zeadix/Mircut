import { useEffect, useState } from "react";
import { Modal, Input, Button } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog, open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Model } from "flexlayout-react";
import {
  applyLayoutPresetByName,
  loadLayoutPresets,
  saveLayoutPresets,
  setActiveLayoutName,
  LAYOUT_FILE_EXT,
  type LayoutPreset,
} from "./layouts";

interface Props {
  open: boolean;
  onClose: () => void;
  /** 当前 flexlayout 布局树(「保存当前布局」时序列化)。 */
  model: Model | null;
}

interface Preset {
  name: string;
  savedAt: string;
  json: unknown;
}

export default function LayoutsModal({ open, onClose, model }: Props) {
  const [presets, setPresets] = useState<Record<string, LayoutPreset>>({});
  const [saveName, setSaveName] = useState("");
  const [msg, setMsg] = useState("");

  // 每次打开时刷新已保存方案列表
  useEffect(() => {
    if (open) setPresets(loadLayoutPresets());
  }, [open]);

  const saveAs = () => {
    const n = saveName.trim();
    if (!n || !model) return;
    const p = loadLayoutPresets();
    p[n] = { name: n, savedAt: new Date().toISOString().slice(0, 10), json: model.toJson() };
    saveLayoutPresets(p);
    setPresets({ ...p });
    setMsg(`已保存:${n}`);
  };

  const apply = (n: string) => {
    const preset = loadLayoutPresets()[n];
    if (!preset) return;
    localStorage.setItem("veditor-dock-layout", JSON.stringify(preset.json));
    setActiveLayoutName(n);
    window.location.reload();
  };

  const del = (n: string) => {
    const p = loadLayoutPresets();
    delete p[n];
    saveLayoutPresets(p);
    setPresets({ ...p });
  };

  const exportOne = async (n: string) => {
    const preset = loadLayoutPresets()[n];
    if (!preset) return;
    try {
      const path = await saveDialog({
        defaultPath: `${n}.${LAYOUT_FILE_EXT}`,
        filters: [{ name: "MirCut Layout", extensions: ["velayout"] }],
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

  const importOne = async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "MirCut Layout", extensions: ["velayout"] }],
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      const content = await invoke<string>("read_text_file", { path });
      const obj = JSON.parse(content) as { name?: string; savedAt?: string; layout?: unknown };
      if (!obj?.name || !obj?.layout) {
        setMsg("文件格式无效(缺少 name/layout)");
        return;
      }
      const p = loadLayoutPresets();
      p[obj.name] = { name: obj.name, savedAt: obj.savedAt ?? new Date().toISOString().slice(0, 10), json: obj.layout };
      saveLayoutPresets(p);
      setPresets({ ...p });
      setMsg(`已导入:${obj.name}`);
    } catch (e) {
      setMsg(`导入失败:${String(e).slice(0, 120)}`);
    }
  };

  const names = Object.keys(presets).sort((a, b) => a.localeCompare(b, "zh"));

  return (
    <Modal open={open} title="布局方案" footer={null} onCancel={onClose} width={520}>
      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <Input
          placeholder="输入新方案名称(保存当前布局)…"
          value={saveName}
          onChange={(e) => setSaveName(e.target.value)}
          onPressEnter={saveAs}
        />
        <Button type="primary" onClick={saveAs}>保存当前布局</Button>
      </div>
      {names.length === 0 && <div style={{ color: "var(--text-dim)", fontSize: 12 }}>暂无已保存方案</div>}
      {names.map((n) => (
        <div key={n} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 0", borderBottom: "1px solid var(--border)" }}>
          <span style={{ flex: 1, fontSize: 12.5 }}>{n}</span>
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{presets[n].savedAt}</span>
          <Button size="small" onClick={() => apply(n)}>应用</Button>
          <Button size="small" onClick={() => exportOne(n)}>导出</Button>
          <Button size="small" danger onClick={() => del(n)}>删除</Button>
        </div>
      ))}
    </Modal>
  );
}
