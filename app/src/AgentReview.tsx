import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Modal } from "antd";
import type { Document } from "./types";
import { normalizeDoc, useEditor } from "./store";
import { DraftPlayer } from "./ShortCutDialog";

export type AgentView = {
  path: string | null;
  connected: boolean;
  saved: boolean;
  draft: {
    id: string;
    doc: Document;
    actions: string[];
    stale: boolean;
  } | null;
};

const labels: Record<string, string> = {
  media_import: "导入素材",
  shots_append: "追加镜头",
  shots_arrange: "调整镜头和节奏",
  canvas_set: "调整画幅",
  crop: "重新构图",
  clip_split: "分割片段",
  clip_trim: "修剪片段",
  clips_remove: "移除片段",
  clip_move: "移动片段",
  clip_fx: "调整效果",
  clip_speed: "变速",
  subtitle_replace: "更新字幕",
  subtitle_edit: "校对字幕",
  subtitle_import: "导入字幕",
  transcript_cut: "按文字剪辑",
  voice_generate: "生成配音",
  audio_mix: "调整混音",
  text_add: "添加文字",
  marker_add: "添加标记",
  track_create: "添加轨道",
  media_meta: "编辑素材信息",
  media_remove: "移除素材",
  track_rename: "重命名轨道",
  track_reorder: "调整图层顺序",
  track_remove: "移除轨道",
  track_flags: "切换轨道状态",
  track_media: "调整轨道合成",
  clip_add: "添加片段",
  clip_duplicate: "复制片段",
  clip_scenes: "按场景分割",
  clips_move: "批量移动片段",
  clip_range: "调整入点和时长",
  clip_roll: "滚动剪辑",
  clip_freeze: "插入定格",
  clip_audio: "调整片段音量",
  audio_detach: "分离原声",
  audio_separate: "分离人声和伴奏",
  keyframe_set: "设置关键帧",
  keyframe_remove: "移除关键帧",
  transition_add: "添加转场",
  transition_remove: "移除转场",
  chroma_key: "色度抠像",
  auto_chroma_key: "识别背景色",
  matting: "人像抠像",
  matting_clear: "取消人像抠像",
  marker_set: "编辑标记",
  marker_remove: "移除标记",
  text_set: "编辑文字",
  article_to_video: "文案转视频",
  image_overlay_add: "添加贴纸",
  image_overlay_set: "调整贴纸",
  image_overlay_remove: "移除贴纸",
  text_overlay_add: "添加文字叠层",
  text_overlay_set: "调整文字叠层",
  text_overlay_remove: "移除文字叠层",
  subtitle_style: "调整字幕样式",
};
export default function AgentReview({ view }: { view: AgentView }) {
  const live = useEditor((s) => s.doc);
  const [review, setReview] = useState<AgentView["draft"]>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const draft = view.draft;
  useEffect(() => {
    if (!draft) setReview(null);
  }, [draft]);

  async function open() {
    try {
      const latest = await invoke<AgentView>("agent_view");
      useEditor.getState().setPlaying(false);
      setError("");
      if (latest.draft) normalizeDoc(latest.draft.doc);
      setReview(latest.draft);
    } catch (e) {
      useEditor.getState().setStatus(String(e));
    }
  }
  async function resolve(apply: boolean) {
    if (!review || working) return;
    setWorking(true);
    try {
      await invoke("agent_resolve", { id: review.id, apply });
      setReview(null);
      useEditor
        .getState()
        .setStatus(
          apply ? "已应用 Agent 草稿，可一次撤销" : "已放弃 Agent 草稿",
        );
    } catch (e) {
      setError(String(e));
    } finally {
      setWorking(false);
    }
  }
  if (!draft || !live)
    return (
      <span className="agent-status">
        {view.connected ? "MCP 已连接" : "MCP 已断开"}
      </span>
    );
  const doc = review?.doc;
  const fps = doc ? doc.timebase.num / doc.timebase.den : 1;
  const total =
    doc?.clips.reduce((n, c) => Math.max(n, c.start + c.duration), 0) ?? 0;
  const updated = review?.id !== draft.id;
  return (
    <>
      <button type="button" className="agent-status agent-open" onClick={open}>
        查看 Agent 草稿 · {draft.actions.length} 步
      </button>
      {doc && review && (
        <Modal
          open
          title="复核 Agent 草稿"
          width={720}
          footer={null}
          onCancel={() => !working && setReview(null)}
          closable={!working}
          maskClosable={false}
        >
          <div className="cut-dialog">
            <div className="story-row">
              <strong>
                {(total / fps).toFixed(1)} 秒 · {doc.width} × {doc.height}
              </strong>
              <span>
                片段 {live.clips.length} → {doc.clips.length}
              </span>
              <span>
                字幕 {live.subtitles?.cues.length ?? 0} →{" "}
                {doc.subtitles?.cues.length ?? 0}
              </span>
            </div>
            {total > 0 && (
              <DraftPlayer
                key={review.id}
                doc={doc}
                total={total}
                fps={fps}
                framing
              />
            )}
            <div className="agent-steps">
              {review.actions.map((a) => labels[a] ?? a).join(" · ")}
            </div>
            {updated || error || review.stale ? (
              <p role="alert">
                {updated
                  ? "Agent 已更新草稿，请重新查看。"
                  : error || "正式工程已修改，旧草稿无法应用。"}
              </p>
            ) : (
              <span>应用后可一次撤销。关闭窗口可保留草稿。</span>
            )}
            <div className="story-row cut-actions">
              <button
                className="btn"
                disabled={working || updated}
                onClick={() => resolve(false)}
              >
                放弃草稿
              </button>
              <button
                className="btn"
                disabled={working}
                onClick={() => setReview(null)}
              >
                稍后处理
              </button>
              {updated || error ? (
                <button
                  className="btn primary"
                  disabled={working}
                  onClick={open}
                >
                  重新查看
                </button>
              ) : (
                <button
                  className="btn primary"
                  disabled={working || review.stale}
                  onClick={() => resolve(true)}
                >
                  应用到时间轴
                </button>
              )}
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
