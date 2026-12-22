import type { Document, Clip } from "./types";
export function mainTrack(doc: Document) {
  const tracks = new Set(
    doc.clips
      .filter((c) => c.lane !== "Audio" && !c.text)
      .map((c) => c.track_id),
  );
  return [...doc.tracks]
    .reverse()
    .find((t) => !t.hidden && t.kind !== "Audio" && tracks.has(t.id));
}

export function mainShots(doc: Document) {
  const main = mainTrack(doc);
  return doc.clips
    .filter((c) => c.track_id === main?.id && c.lane !== "Audio" && !c.text)
    .sort((a, b) => a.start - b.start);
}
export type Shot = [string, number];
export const plan = (clips: Clip[]): Shot[] =>
  clips.map((c) => [c.id, c.duration]);

// 在目标时长之内均分预算，短镜头剩余时长分给其他镜头。
export function shorten(clips: Clip[], budget: number): Shot[] {
  const limits = new Map<string, number>();
  const sorted = [...clips].sort((a, b) => a.duration - b.duration);
  sorted.forEach((c, i) => {
    const frames = Math.min(
      c.duration,
      Math.floor(budget / (sorted.length - i)),
    );
    limits.set(c.id, frames);
    budget -= frames;
  });
  return clips.map((c) => [c.id, limits.get(c.id)!]);
}

export function requiresPrecision(doc: Document, shots: Clip[]) {
  const track = doc.tracks.find((t) => t.id === shots[0]?.track_id);
  return !!(
    doc.clips.length &&
    (!track ||
      track.locked ||
      track.kind !== "File" ||
      doc.transitions?.length ||
      doc.subtitles?.cues.length ||
      doc.markers?.length ||
      doc.image_overlays?.length ||
      doc.text_overlays?.length ||
      doc.clips.some((c) => c.track_id !== track.id || c.text) ||
      shots.some(
        (c, i) =>
          c.start !==
          (i === 0 ? 0 : shots[i - 1].start + shots[i - 1].duration),
      ))
  );
}

export function shotAt(shots: Clip[], tick: number, end: number) {
  const frame = tick === end && end > 0 ? tick - 1 : tick;
  return shots.findIndex(
    (c) => frame >= c.start && frame < c.start + c.duration,
  );
}

interface StoryItem {
  start: number;
  end: number;
  label: string;
  clipId?: string;
}

// 其余轨道只提供定位，不参与主轨重排。配对原声随画面显示一次。
export function storyItems(doc: Document, shots: Clip[], end: number) {
  const items: StoryItem[] = [];
  const main = new Set(shots.map((c) => c.id));
  const tracks = new Map(doc.tracks.map((t) => [t.id, t]));
  const assets = new Map(doc.assets.map((a) => [a.id, a]));
  const pairKey = (c: Clip) =>
    JSON.stringify([c.track_id, c.asset.asset_id, c.start, c.duration]);
  const paired = new Set(
    doc.clips
      .filter(
        (c) =>
          !c.text &&
          c.lane !== "Audio" &&
          tracks.get(c.track_id)?.kind === "File",
      )
      .map(pairKey),
  );
  for (const c of doc.clips) {
    const t = tracks.get(c.track_id);
    const a = assets.get(c.asset.asset_id);
    const audio = c.lane === "Audio" || t?.kind === "Audio";
    if (main.has(c.id) || (audio && paired.has(pairKey(c)))) continue;
    const kind = audio ? "音频" : c.text ? "文字" : "叠加画面";
    const hidden =
      t?.hidden ||
      (c.text
        ? t?.text_on === false
        : c.speed === 0
          ? t?.image_on === false
          : t?.video_on === false);
    const state = audio
      ? t?.muted || c.muted || t?.audio_on === false
        ? "静音"
        : ""
      : hidden
        ? "隐藏"
        : "";
    const name =
      c.text?.content || a?.name || a?.path.split(/[\\/]/).pop() || c.id;
    items.push({
      start: c.start,
      end: c.start + c.duration,
      clipId: c.id,
      label: [kind, t?.name, state, name].filter(Boolean).join(" · "),
    });
  }
  for (const cue of doc.subtitles?.cues ?? [])
    items.push({ start: cue.start, end: cue.end, label: "字幕 · " + cue.text });
  for (const text of doc.text_overlays ?? [])
    items.push({
      start: text.start,
      end: text.end,
      label: "文字 · " + text.text,
    });
  for (const image of doc.image_overlays ?? [])
    items.push({
      start: image.start,
      end: image.end,
      label: "贴纸 · " + image.path.split(/[\\/]/).pop(),
    });
  let cursor = 0;
  for (const shot of shots) {
    if (shot.start > cursor)
      items.push({ start: cursor, end: shot.start, label: "主轨空隙" });
    cursor = Math.max(cursor, shot.start + shot.duration);
  }
  if (cursor && cursor < end)
    items.push({ start: cursor, end, label: "主轨空隙" });
  return items.sort((a, b) => a.start - b.start);
}

// 连续主轨按指针所处的前/后半段插入。空白、跨轨、独立音频保留自由移动。
export function insertion(doc: Document, id: string, tick: number) {
  const shots = mainShots(doc);
  if (shots.length < 2 || requiresPrecision(doc, shots)) return;
  const dragged = doc.clips.find(c => c.id === id);
  const last = shots[shots.length - 1];
  if (!dragged || tick > last.start + last.duration) return;

  // 连续主轨的起点唯一。每次指针移动只索引一次，并拒绝不明确的原声配对。
  const byStart = new Map(shots.map((shot, index) => [shot.start, { shot, index }]));
  const voices = new Map<number, Clip>();
  for (const clip of doc.clips) {
    if (clip.lane !== "Audio") continue;
    const shot = byStart.get(clip.start)?.shot;
    if (!shot || voices.has(clip.start) || shot.duration !== clip.duration ||
        shot.asset.asset_id !== clip.asset.asset_id || shot.track_id !== clip.track_id) return;
    voices.set(clip.start, clip);
  }
  const from = byStart.get(dragged.start)?.index;
  if (from === undefined || byStart.size !== shots.length) return;
  const order = [...shots];
  const [item] = order.splice(from, 1);
  const slot = order.filter(c => tick >= c.start + c.duration / 2).length;
  order.splice(slot, 0, item);
  const moves = [];
  const blocks = [];
  let start = 0, position = 0;
  for (const shot of order) {
    if (shot === item) position = start;
    blocks.push({ id: shot.id, original: byStart.get(shot.start)!.index + 1, start, duration: shot.duration });
    for (const clip of [shot, voices.get(shot.start)]) {
      if (clip) moves.push({ clipId: clip.id, newStart: start, newTrackId: shot.track_id, lane: clip.lane ?? null });
    }
    start += shot.duration;
  }
  return { position, moves, blocks, slot, total: start, changed: slot !== from };
}
