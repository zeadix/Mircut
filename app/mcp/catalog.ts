import { z } from "zod";
import formats from "../../crates/export/src/formats.json";

const id = z.string().trim().min(1).max(512);
const path = z
  .string()
  .min(1)
  .max(4096)
  .describe("授权目录内的相对路径或绝对路径，写入需用新文件名");
const int = z.int().min(0).max(2_147_483_647);
const tick = int.describe(
  "时间轴整数 tick，秒数乘以 timebase.num / timebase.den 后四舍五入",
);
const seconds = z.number().positive().max(86400);
const unit = z.number().min(0).max(1);
const size = z.int().min(16).max(8192);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const yn = z.boolean().optional();
const clip = { clip_id: id };
const track = { track_id: id };
const rev = { revision: id.describe("timeline_get 返回的当前正式工程版本") };
const ctx = {
  revision: rev.revision.optional(),
  draft_id: id
    .optional()
    .describe("继续或查看草稿时传最新标识，省略时使用正式工程"),
};
const lane = z.enum(["Video", "Audio"]).optional();
const move = { ...clip, new_start: tick, new_track_id: id, lane };
const cue = z.strictObject({
  start: tick,
  end: tick,
  text: z.string().trim().min(1).max(16000),
});
const cues = z.array(cue).max(10000);
const prop = z.enum([
  "opacity",
  "scale",
  "rotate",
  "x_offset",
  "y_offset",
  "volume",
  "speed",
]);
const shot = z.tuple([id, int.positive()]);
const title = {
  font_size: z.number().positive().max(2048).optional(),
  color: color.optional(),
  outline: color.nullish(),
  outline2: color.nullish(),
  bold: yn,
  shadow: yn,
  bg_color: color.nullish(),
};
const text = z.strictObject({
  content: z.string().min(1).max(16000),
  ...title,
  font: z.string().max(256).optional(),
  italic: yn,
  karaoke_color: color.nullish(),
  align_h: z.enum(["left", "center", "right"]).optional(),
  align_v: z.enum(["top", "middle", "bottom"]).optional(),
});
const anim = z
  .strictObject({
    kind: z.enum([
      "Fade",
      "SlideLeft",
      "SlideRight",
      "SlideUp",
      "SlideDown",
      "ZoomIn",
      "ZoomOut",
    ]),
    dur_secs: seconds,
  })
  .nullish();
const rect = {
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  h: z.number().positive(),
};
const eq = z.number().min(-15).max(15).optional();
const patch = z.strictObject({
  grade: z
    .strictObject({
      brightness: z.number().min(-1).max(1),
      contrast: z.number().min(0).max(3),
      saturation: z.number().min(0).max(3),
      temperature: z.number().min(-1).max(1),
    })
    .partial()
    .optional(),
  audio_fx: z
    .strictObject({
      fade_in: z.number().min(0).max(86400),
      fade_out: z.number().min(0).max(86400),
      denoise: unit,
      pitch_semitones: z.number().min(-24).max(24),
      eq_low: eq,
      eq_mid: eq,
      eq_high: eq,
      stem: z.enum(["None", "Vocals", "Instrumental"]),
    })
    .partial()
    .optional(),
  lut: z.strictObject({ path: z.string(), strength: unit }).optional(),
  audio_offset_secs: z.number().optional(),
  rect: z.strictObject({ ...rect, stretch: yn }).nullish(),
  mask: z
    .strictObject({
      ...rect,
      kind: z.enum(["Rect", "Linear"]),
      feather: unit,
      invert: z.boolean(),
    })
    .nullish(),
  blend_mode: z
    .enum([
      "Normal",
      "Multiply",
      "Screen",
      "Overlay",
      "Darken",
      "Lighten",
      "Difference",
      "Addition",
    ])
    .nullish(),
  enter: anim,
  exit: anim,
});
const overlay = { id, start: tick, end: tick, x: z.number(), y: z.number() };
const imageOverlay = z.strictObject({
  ...overlay,
  path,
  rotate: z.number(),
  opacity: unit,
  scale: z.number().positive(),
});
const textOverlay = z.strictObject({
  ...overlay,
  ...title,
  text: id,
  bold: z.boolean(),
  font_size: z.int().positive(),
  color,
  animation: z.enum(["None", "FadeIn", "SlideUp", "Zoom"]).optional(),
});
const mix = {
  mixdown: yn.describe("true 使用全时间轴混音，默认只识别主画面原声"),
  replace: yn.describe("确认替换已有字幕"),
};
type Kind = "read" | "edit" | "control" | "write";
export const tools = new Map<
  string,
  { description: string; kind: Kind; input: z.ZodObject }
>();
function tool(
  name: string,
  kind: Kind,
  description: string,
  shape: z.ZodRawShape,
) {
  const extended =
    kind === "edit" || kind === "read" ? { ...ctx, ...shape } : shape;
  tools.set(name, {
    kind,
    input: z.strictObject(extended),
    description:
      description +
      (kind === "edit"
        ? "。创建或更新草稿，首次传 revision，继续传最新 draft_id。"
        : ""),
  });
}
function read(name: string, description: string, shape: z.ZodRawShape = {}) {
  tool(name, "read", description, shape);
}
function edit(name: string, description: string, shape: z.ZodRawShape = {}) {
  tool(name, "edit", description, shape);
}

read(
  "timeline_get",
  "读取工程、轨道、素材和剪点。返回 revision、草稿标识与摘要。首次调用可用 summary_only 减少返回内容",
  { summary_only: yn },
);
tool(
  "project_create",
  "control",
  "新建空工程。当前工程有未保存修改或草稿时拒绝切换",
  rev,
);
tool(
  "project_open",
  "control",
  "打开本地 MirCut 工程 JSON。所有源文件都要在授权目录内",
  { ...rev, path },
);
tool("project_save", "write", "保存正式工程到新 JSON 文件，不覆盖现有文件", {
  ...rev,
  path,
});
tool(
  "undo",
  "control",
  "撤销最后一次正式编辑，一份已确认的草稿只需撤销一次",
  rev,
);
tool("redo", "control", "重做上次撤销的正式编辑", rev);
tool(
  "draft_apply",
  "control",
  "用户已同意应用时，按最新草稿标识原子提交到当前工程。版本变化会拒绝",
  { draft_id: id, confirm: z.literal(true) },
);
tool(
  "draft_discard",
  "control",
  "放弃整份待确认草稿及本次生成的临时媒体，不会删除原件",
  { draft_id: id },
);
read(
  "preview_frame",
  "按成片合成链渲染一帧 PNG 并返回给调用客户端，传 draft_id 试看。仅在用户允许向该客户端提供画面时调用",
  { tick },
);
tool("cover_export", "write", "导出正式工程或草稿的一帧到新的 PNG 文件", {
  ...ctx,
  path,
  tick,
});
read(
  "media_scan",
  "递归列出授权目录中的视频、图片、音频和字幕，最多 500 个，跳过符号链接",
  { directory: z.string().default(".") },
);
read("media_probe", "读取文件时长、画幅与流信息", { path });
edit(
  "media_import",
  "批量导入本地素材。append=true 时按顺序把视频和图片追加到主轨，音频只入库",
  { paths: z.array(path).min(1).max(500), append: yn },
);
edit("media_meta", "修改素材显示名或标签", {
  asset_id: id,
  name: id.optional(),
  tags: z.array(id).optional(),
});
edit("media_remove", "从工程移除素材及引用，保留磁盘原件", { asset_id: id });
read("media_waveform", "获取音频波形峰值", { path });
edit("shots_append", "按指定顺序追加已入库画面和配对原声", {
  asset_ids: z.array(id).min(1).max(500),
});
edit(
  "shots_arrange",
  "手动排列主轨。expected 和 order 使用 [片段 ID,时长 tick]，offsets 按 ID 指定片内偏移 tick",
  {
    expected: z.array(shot),
    order: z.array(shot).min(1),
    music_id: id.optional(),
    canvas: z.tuple([size, size]).optional(),
    offsets: z.record(id, int).optional(),
  },
);
read("beat_detect", "本地分析前 120 秒的节拍、重音和 BPM，时间单位为秒", {
  path,
});
read(
  "highlight_extract",
  "根据曝光、细节和运动推荐片内入点 tick，可选场景模型辅助",
  { ...clip, length: int.positive(), classify: yn },
);
read("shot_review", "检查主画面的重复、过暗、过亮、低细节镜头和场景标签", {
  classify: yn,
});
edit(
  "rough_cut",
  "使用桌面端的中文规则、去重、选段和卡点算法生成短版。复杂多轨工程拒绝整体重排",
  {
    prompt: z.string().max(1000).optional(),
    seconds: z.int().min(1).max(120).optional(),
    music_id: id.optional(),
    mode: z.enum(["off", "beat", "accent", "plain"]).optional(),
    classify: yn,
    highlights: yn,
  },
);
edit("crop", "静态裁满时 anchor 为 0 到 1，省略则完整显示", {
  ...clip,
  anchor: unit.optional(),
});
edit(
  "face_follow",
  "用本地 OpenCV 跟随第一个有人脸的取样帧中从左至右第 person 张脸，从 0 开始",
  { ...clip, person: int.default(0) },
);
edit("track_create", "创建图层、视频轨或音频轨", {
  kind: z.enum(["file", "video", "audio"]),
  name: id.default("新轨道"),
});
edit("track_remove", "移除轨道和该轨剪辑", track);
edit("track_rename", "重命名轨道", { ...track, name: id });
edit("track_reorder", "按从 0 开始的序号调整轨道层级", {
  from_idx: int,
  to_idx: int,
});
edit("track_flags", "设置轨道锁定、可见性和静音", {
  ...track,
  locked: yn,
  hidden: yn,
  muted: yn,
});
edit("track_media", "设置各类型的合成开关", {
  ...track,
  video_on: yn,
  audio_on: yn,
  image_on: yn,
  text_on: yn,
});
edit("clip_add", "把素材放到指定轨道与时间，省略 track_id 时建层", {
  asset_id: id,
  track_id: id.optional(),
  start: tick,
  lane,
});
edit("clip_duplicate", "在指定位置复制片段", {
  ...clip,
  ...track,
  start: tick,
});
edit("clip_split", "在绝对时间轴 tick 分割片段及配对原声", {
  ...clip,
  pos: tick,
});
edit("clip_scenes", "按画面切换自动拆分镜头", clip);
edit("clip_move", "把片段移动到新的起点和轨道", move);
edit("clips_move", "同步移动多个片段", {
  entries: z.array(z.strictObject(move)).nonempty(),
});
edit(
  "clip_trim",
  "指定修剪边、修剪后时间轴起点与时长，ripple 控制后续自动前移",
  {
    ...clip,
    edge: z.enum(["left", "right"]),
    new_start: tick,
    new_duration: int.positive(),
    ripple: z.boolean(),
  },
);
edit("clip_range", "按秒设置时间轴起点、时长与素材入点", {
  ...clip,
  timeline_start_secs: z.number().nonnegative(),
  duration_secs: seconds,
  source_in_secs: z.number().nonnegative(),
});
edit("clip_roll", "滚动相邻片段的共同剪点，delta 为有符号 tick", {
  left_id: id,
  right_id: id,
  delta: z.int(),
});
edit("clips_remove", "删除指定片段，ripple 控制是否补位", {
  clip_ids: z.array(id).nonempty(),
  ripple: yn,
});
edit("clip_speed", "改变配对片段速度倍率", {
  ...clip,
  speed: z.number().min(0.1).max(16),
});
edit("clip_freeze", "在绝对时间轴位置插入定格", {
  ...clip,
  pos: tick,
  freeze_secs: seconds,
});
edit("clip_audio", "音量倍率与静音", {
  ...clip,
  volume: z.number().min(0).max(4).optional(),
  muted: yn,
});
edit("audio_detach", "分离片段原声", clip);
edit("audio_separate", "使用本地 Demucs 或 UVR 生成独立人声和伴奏", clip);
edit("marker_add", "添加标记", { t: tick, label: id });
edit("marker_set", "修改标记", {
  t: tick,
  label: id.optional(),
  color: color.optional(),
});
edit("marker_remove", "移除标记", { t: tick });
edit("canvas_set", "调整合成画布像素尺寸", { width: size, height: size });
edit(
  "clip_fx",
  "局部修改调色、滤镜、音频效果、蒙版、画中画、混合及入出场动画，保留其他属性",
  { ...clip, patch },
);
const key = { ...clip, prop, t: tick.describe("相对片段起点的 tick") };
edit("keyframe_set", "设置或更新片段关键帧", {
  ...key,
  value: z.number(),
  interp: z.enum(["linear", "smooth", "hold", "bezier"]).default("linear"),
  bezier: z
    .strictObject({ c1x: unit, c1y: z.number(), c2x: unit, c2y: z.number() })
    .optional(),
});
edit("keyframe_remove", "删除单个关键帧", key);
edit("transition_add", "为两个相邻片段添加转场", {
  left_clip_id: id,
  right_clip_id: id,
  kind: z.enum([
    "fade",
    "dissolve",
    "slideleft",
    "slideright",
    "zoom",
    "wipeleft",
    "wiperight",
    "wipeup",
    "wipedown",
    "circleopen",
    "circleclose",
    "fadeblack",
    "fadewhite",
    "radial",
    "pixelize",
  ]),
  duration_secs: seconds,
});
edit("transition_remove", "按左侧片段移除转场", { left_clip_id: id });
edit("chroma_key", "设置色度抠像", {
  ...clip,
  similarity: unit,
  color,
  blend: unit,
});
edit("auto_chroma_key", "自动识别背景颜色并抠像", clip);
edit("matting", "使用本地 RVM 生成人像透明序列", {
  ...clip,
  smooth_frames: z.int().min(1).max(9),
  refine: z.number().min(0).max(2).optional(),
});
edit("matting_clear", "取消人像抠像", clip);
edit("text_add", "在时间轴新建文字片段", { start: tick, text });
edit("text_set", "替换文字片段的内容和样式，先读取原文字属性", {
  ...clip,
  text,
});
edit("article_to_video", "按句将文案做成文字片段", {
  text: z.string().min(1).max(32000),
});
for (const [prefix, title, overlay] of [
  ["image", "贴纸", imageOverlay],
  ["text", "文字叠层", textOverlay],
] as const) {
  edit(prefix + "_overlay_add", "添加" + title, { overlay });
  edit(prefix + "_overlay_set", "修改" + title, { index: int, overlay });
  edit(prefix + "_overlay_remove", "移除" + title, { index: int });
}
read("scopes", "分析指定时间的画面示波器数据", { t: tick });
read("model_status", "检查本机模型、音色、场景识别和分离引擎，不会下载或安装");
read(
  "subtitle_generate",
  "本地 Whisper 识别，返回候选 cues，校对后用 subtitle_replace 写入草稿",
  {
    ...mix,
    model: z.enum(["ggml-base.bin", "ggml-small.bin"]).optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,4}$/)
      .optional(),
  },
);
edit("subtitle_replace", "提交校对过的非空字幕，已有字幕需 replace=true", {
  ...mix,
  cues: cues.nonempty(),
});
edit(
  "subtitle_edit",
  "一次修改、拆分、合并或删除字幕，expected 提供原始字幕列表",
  { expected: cues, next: cues },
);
edit("subtitle_style", "设置字幕样式", {
  style: z.strictObject({
    font_size: z.int().positive(),
    color,
    outline: color.nullish(),
    bold: z.boolean(),
    pos_y: z.number().min(0).max(100).optional(),
  }),
});
edit("subtitle_import", "导入 SRT 或 ASS，有原字幕时需明确替换", {
  path,
  replace: yn,
});
tool("subtitle_export", "write", "将当前或草稿字幕写入新的 ASS 或 SRT 文件", {
  ...ctx,
  path,
});
edit("transcript_cut", "按从 0 开始的字幕句序号及间隔序号同步剪切轨道", {
  lines: z.array(int),
  gaps: z.array(int),
});
edit(
  "voice_generate",
  "用已安装的 Piper 音色按字幕配音，indexes 从 0 开始，省略则全部生成",
  { voice: id, indexes: z.array(int).nonempty().optional() },
);
edit("audio_mix", "开启或关闭旁白优先混音", { enable: z.boolean() });
read("export_presets", "列出导出预设");
read("encoders", "检测本机实际可用的编码器");
tool(
  "export_start",
  "write",
  "导出已确认的工程，返回 job_id。省略 vcodec 自动选编码器，音频后缀只导出混音。支持 " +
    formats.map(f => f.ext).join("、"),
  {
    ...rev,
    path,
    width: size.optional(),
    height: size.optional(),
    fps: z.int().min(1).max(240).optional(),
    quality: z.int().min(1).max(100).optional(),
    vcodec: z
      .string()
      .regex(/^[a-z0-9_-]+$/)
      .optional(),
    normalize: yn,
  },
);
tool("export_status", "read", "查询当前任务进度、完成路径或失败原因", {
  job_id: id,
});
tool("export_cancel", "control", "请求取消当前导出，随后查询最终状态", {
  job_id: id,
});
