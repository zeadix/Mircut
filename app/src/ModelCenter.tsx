import { useEffect, useState } from "react";
import { Modal } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { listModels, downloadModel, deleteModel, type ModelInfo } from "./api";

const voice = "piper-zh_CN-huayan-medium.onnx";
const names: Record<string, string> = {
  "ggml-base.bin": "自动字幕 · 标准",
  "ggml-small.bin": "自动字幕 · 高精度",
  [voice]: "中文配音 · 华燕",
  "mobilenetv2-12.onnx": "旅行场景识别",
  "rvm_mobilenetv3.onnx": "人像抠像",
};
export default function ModelCenter({ refresh }: { refresh?: () => void }) {
  const [dialogs, dialogHost] = Modal.useModal();
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [scene, setScene] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  async function read() {
    const [items, status] = await Promise.all([
      listModels(),
      invoke<string>("scene_status"),
    ]);
    setModels(items);
    setScene(status);
  }
  useEffect(() => {
    if (open) read().catch((e) => setNotice(String(e)));
  }, [open]);
  async function change(model: ModelInfo, remove: boolean) {
    const ids = model.id === voice ? [voice, voice + ".json"] : [model.id];
    setBusy(model.id);
    setNotice("");
    try {
      for (const id of ids) await (remove ? deleteModel : downloadModel)(id);
      setNotice(names[model.id] + (remove ? "已移除" : "已下载"));
    } catch (e) {
      setNotice(String(e));
    } finally {
      await read().catch((e) => setNotice(String(e)));
      window.dispatchEvent(new Event("local-models-changed"));
      refresh?.();
      setBusy("");
    }
  }
  return (
    <>
      {dialogHost}
      <button
        className="btn"
        onClick={() => {
          setNotice("");
          setOpen(true);
        }}
      >
        AI 能力中心
      </button>
      {open && (
        <Modal
          open
          title="AI 能力中心"
          width={550}
          footer={null}
          onCancel={() => !busy && setOpen(false)}
          closable={!busy}
        >
          <div className="cut-dialog">
            <p>首次下载需要联网。模型在本机运行，无需 API Key。</p>
            <div>
              {models
                .filter((m) => !m.id.endsWith(".json"))
                .map((m) => {
                  const piper = m.id === voice;
                  const visual = m.id === "mobilenetv2-12.onnx";
                  const installed = visual
                    ? scene === "ready" ||
                      (scene === "noEngine" && m.downloaded)
                    : m.downloaded &&
                      (!piper ||
                        models.some(
                          (x) => x.id === voice + ".json" && x.downloaded,
                        ));
                  const missing = visual
                    ? scene === "noEngine"
                    : !m.engineAvailable;
                  const info = missing
                    ? piper
                      ? "需安装 piper-tts"
                      : visual
                        ? "需 Python 3、OpenCV 和 NumPy"
                        : m.id.startsWith("rvm")
                          ? "需安装 rvm-cli"
                          : "需安装识别引擎"
                    : installed
                      ? "已就绪"
                      : scene === "invalid" && visual
                        ? "需要修复"
                        : "未下载";
                  return (
                    <div key={m.id} className="local-model">
                      <div>
                        <strong>{names[m.id] ?? m.name}</strong>
                        <small>
                          {m.name} · {Math.round(m.size / 1e6)} MB
                        </small>
                      </div>
                      <span>{info}</span>
                      <button
                        className="btn sm"
                        disabled={!!busy}
                        onClick={() => {
                          if (!installed) void change(m, false);
                          else
                            dialogs.confirm({
                              title: "移除" + names[m.id] + "？",
                              content:
                                "已有字幕和配音文件会保留。再次使用时需要重新下载。",
                              okText: "移除",
                              cancelText: "取消",
                              onOk: () => change(m, true),
                            });
                        }}
                      >
                        {busy === m.id
                          ? "处理中…"
                          : installed
                            ? "移除"
                            : "下载"}
                      </button>
                    </div>
                  );
                })}
            </div>
            <p role="status">
              {busy
                ? "正在处理模型，请等待完成。"
                : notice || "中文配音会同时下载音色和配置文件。"}
            </p>
            <div className="story-row">
              <span />
              <button
                className="btn"
                disabled={!!busy}
                onClick={() => setOpen(false)}
              >
                完成
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
