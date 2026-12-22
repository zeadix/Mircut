import { mainShots, plan, requiresPrecision } from "../src/story";
import { cutPlan, highlight, review, type Sample } from "../src/roughCut";
import { canvases, parseIntent, propose, type Intent } from "../src/vlog";
import { tracker, type Batch } from "../src/faceTracking";
import type { Document } from "../src/types";

export type Args = Record<string, unknown>;
export type Reply = {
  revision: string;
  draft_id?: string | null;
  result?: unknown;
  document?: Document;
  [key: string]: unknown;
};
export type Call = (name: string, args: Args) => Promise<Reply>;

export async function planEdit(
  tool: string,
  args: Args,
  call: Call,
): Promise<Reply> {
  const base = await call("timeline_get", {
    draft_id: args.draft_id,
    revision: args.revision,
  });
  const doc = base.document!;
  const context = { revision: base.revision, draft_id: base.draft_id };
  const invoke = async <T>(name: string, input: Args) =>
    (await call(name, { ...context, ...input })).result as T;
  const shots = mainShots(doc);
  const classify = args.classify === true;
  if (tool === "face_follow") {
    let follow: ReturnType<typeof tracker> | undefined;
    for (let chunk = 0; ; chunk++) {
      const batch = await invoke<Batch>("face_samples", {
        clip_id: args.clip_id,
        chunk,
      });
      for (const [i, faces] of batch.frames.entries()) {
        const t = batch.start + i / 4;
        if (!follow && faces.length) {
          const face = faces[Number(args.person)];
          if (!face) throw Error("首个检测帧中找不到指定人物");
          follow = tracker(face, t);
        } else follow?.add(t, faces);
        if (follow?.stopped) break;
      }
      if (!batch.more || follow?.stopped) break;
    }
    const trace = follow?.finish();
    if (!trace?.path.length) throw Error("未获取可靠的人物轨迹，构图未改变");
    return {
      ...(await call("crop", {
        ...context,
        clip_id: args.clip_id,
        anchor: 0.5,
        follow_path: trace.path,
      })),
      lost: trace.lost,
      until: trace.until,
    };
  }
  if (!shots.length) throw Error("主画面没有素材");
  async function best(clip_id: string, length: number) {
    const c = shots.find((c) => c.id === clip_id);
    if (!c || length > c.duration || c.speed <= 0)
      throw Error("请选择有足够时长的主画面恒速视频");
    const frames = await invoke<Sample[]>("highlight_samples", {
      clip_id,
      classify,
    });
    return {
      clip_id,
      length,
      offset: highlight(frames, c.duration, length),
      samples: frames.length,
      scene_error: frames.some((f) => f.scene_error),
    };
  }
  if (tool === "highlight_extract")
    return {
      ...context,
      result: await best(String(args.clip_id), Number(args.length)),
    };
  if (tool === "rough_cut" && requiresPrecision(doc, shots))
    throw Error("整片换序会影响多轨同步或锁定内容，请逐段修剪或按字幕剪辑");
  const intent: Intent = args.prompt
    ? parseIntent(String(args.prompt), shots.length)
    : { travel: false, clean: false, rules: [] };
  const frames: Sample[][] = [];
  if (
    tool === "shot_review" ||
    classify ||
    intent.clean ||
    intent.rules.some((r) => typeof r.subject === "string")
  ) {
    for (const c of shots)
      frames.push(
        await invoke<Sample[]>("shot_sample", { clip_id: c.id, classify }),
      );
  }
  const advice = review(frames);
  const fps = doc.timebase.num / doc.timebase.den;
  const candidates = shots.map((c, i) => {
    const a = doc.assets.find((a) => a.id === c.asset.asset_id);
    return {
      id: c.id,
      seconds: c.duration / fps,
      advice: advice[i],
      metadata: [
        a?.name,
        a?.path.split(/[\\/]/).pop(),
        ...(a?.tags ?? []),
      ].join(" "),
      scene: frames[i]?.find((f) => f.scene)?.scene ?? undefined,
      scene_error: frames[i]?.some((f) => f.scene_error),
    };
  });
  if (tool === "shot_review") return { ...context, result: candidates };
  const seconds = Number(args.seconds ?? intent.seconds ?? 15);
  const selection = propose(
    intent,
    candidates,
    new Set(shots.map((c) => c.id)),
    new Set(),
    seconds,
  );
  const chosen = shots.filter((c) => selection.selected.has(c.id));
  const mode = args.mode ?? intent.music ?? (args.music_id ? "plain" : "off");
  const songs = doc.assets.filter((a) => a.has_audio && !a.has_video);
  const song =
    mode === "off"
      ? undefined
      : args.music_id
        ? songs.find((a) => a.id === args.music_id)
        : songs.length === 1
          ? songs[0]
          : undefined;
  if (mode !== "off" && !song) throw Error("请先导入并指定一首配乐的 music_id");
  const rhythm =
    song && mode !== "plain"
      ? await invoke<{ beats: number[]; accents: number[] }>("beat_detect", {
          path: song.path,
        })
      : undefined;
  const beats = mode === "accent" ? rhythm?.accents : rhythm?.beats;
  const { order, total, hits, overflow } = cutPlan(
    chosen,
    Math.floor(seconds * fps),
    selection.pins,
    beats ?? [],
    fps,
    mode === "accent" ? 0.65 : 0.35,
  );
  if (overflow) throw Error("完整保留的镜头超过预算或时长过短，请调整选择");
  const offsets: Record<string, number> = {};
  if (args.highlights)
    for (const [i, [id, length]] of order.entries()) {
      if (chosen[i].speed > 0 && length < chosen[i].duration)
        offsets[id] = (await best(id, length)).offset;
    }
  const arrangement = {
    expected: plan(shots),
    order,
    offsets,
    music_id: song?.id,
    canvas: intent.aspect ? canvases[intent.aspect] : undefined,
  };
  const response = await call("shots_arrange", { ...context, ...arrangement });
  return {
    ...response,
    plan: {
      ...arrangement,
      total_ticks: total,
      beats_aligned: hits.size,
      selection: candidates.map((c) => ({
        id: c.id,
        selected: selection.selected.has(c.id),
        reason:
          selection.reasons.get(c.id) ?? c.advice?.reason ?? "按原顺序分配时长",
        scene_error: c.scene_error,
      })),
    },
  };
}
