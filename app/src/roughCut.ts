import type { Clip } from "./types";
import { shorten, type Shot } from "./story";

export type Sample = {
  scene?: string | null;
  scene_error?: boolean;
  colors: number[];
  light: number;
  detail: number;
};
export type Advice = { reason: string; skip: boolean };

function similar(a: Sample[], b: Sample[]) {
  return (
    a.length === b.length &&
    a.every((frame, i) => {
      const colors = b[i].colors;
      if (!colors.length || colors.length !== frame.colors.length) return false;
      let diff = 0;
      for (let j = 0; j < colors.length; j++) {
        diff += Math.abs(colors[j] - frame.colors[j]);
        if (diff > colors.length * 6) return false;
      }
      return true;
    })
  );
}

// 对没有把握的情况只提示，例如虚焦、雾景、纯色背景不容易区分。
export function review(samples: Sample[][]): Advice[] {
  const kept: number[] = [];
  return samples.map((frames, i) => {
    if (!frames.length) return { reason: "取帧失败，保留待检查", skip: false };
    if (frames.every((f) => f.light < 12))
      return { reason: "取样画面接近全黑", skip: true };
    if (frames.every((f) => f.light > 246))
      return { reason: "取样画面接近全白", skip: true };
    const duplicate = kept.find((j) => similar(frames, samples[j]));
    if (duplicate !== undefined)
      return { reason: `与第 ${duplicate + 1} 镜取样相似`, skip: true };
    kept.push(i);
    if (frames.every((f) => f.detail < 7))
      return { reason: "细节较少，检查是否虚焦", skip: false };
    return { reason: "建议保留", skip: false };
  });
}

// 在候选节拍和原切点之间做动态规划。先最大化对齐数，再最小化总移动帧数。
export function cutPlan(
  clips: Clip[],
  budget: number,
  whole: Set<string>,
  beats: number[],
  fps: number,
  tolerance = 0.35,
) {
  const fixed = clips.reduce(
    (n, c) => n + (whole.has(c.id) ? c.duration : 0),
    0,
  );
  const limits = new Map(
    shorten(
      clips.filter((c) => !whole.has(c.id)),
      Math.max(0, budget - fixed),
    ),
  );
  const order: Shot[] = clips.map((c) => [
    c.id,
    limits.get(c.id) ?? c.duration,
  ]);
  const min = Math.max(1, Math.round(fps * 0.5));
  const hits = new Set<string>();
  type Node = { tick: number; count: number; distance: number; prev?: Node };
  const ticks = new Set(
    beats
      .filter((t) => Number.isFinite(t) && t > 0)
      .map((t) => Math.round(t * fps)),
  );
  let layer: Node[] = [{ tick: 0, count: 0, distance: 0 }];
  let cut = 0;
  for (const [i, [id, length]] of order.entries()) {
    cut += length;
    const movable =
      i + 1 < order.length && !whole.has(id) && !whole.has(order[i + 1][0]);
    const options = new Set([cut]);
    if (movable)
      for (const t of ticks)
        if (Math.abs(t - cut) <= fps * tolerance) options.add(t);
    const next: Node[] = [];
    for (const tick of options) {
      let best: Node | undefined;
      for (const prev of layer) {
        const span = tick - prev.tick;
        if (span < Math.min(min, length) || span > clips[i].duration) continue;
        const count = prev.count + Number(movable && ticks.has(tick));
        const distance = prev.distance + Math.abs(tick - cut);
        if (
          !best ||
          count > best.count ||
          (count === best.count && distance < best.distance)
        )
          best = { tick, count, distance, prev };
      }
      if (best) next.push(best);
    }
    layer = next;
  }
  let node = layer[0];
  for (let i = order.length - 1; i >= 0; i--) {
    const prev = node.prev!;
    order[i][1] = node.tick - prev.tick;
    if (node.count > prev.count) hits.add(order[i][0]);
    node = prev;
  }
  const total = order.reduce((n, [, length]) => n + length, 0);
  return {
    order,
    total,
    hits,
    overflow: total > budget || order.some(([, length]) => length <= 0),
  };
}

// 根据 16×9 色块相邻差值，寻找沿裁切轴保留最多纹理的窗口。
// 静态构图，低信息量时回到居中位置。
export function suggestAnchor(
  samples: Sample[],
  horizontal: boolean,
  visible: number,
) {
  const n = horizontal ? 16 : 9;
  const energy = Array<number>(n).fill(0);
  for (const { colors } of samples) {
    if (colors.length !== 16 * 9 * 3) continue;
    for (let y = 0; y < 9; y++)
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 3;
        for (let ch = 0; ch < 3; ch++) {
          const v = colors[i + ch];
          energy[horizontal ? x : y] +=
            (x ? Math.abs(v - colors[i + ch - 3]) : 0) +
            (y ? Math.abs(v - colors[i + ch - 48]) : 0);
        }
      }
  }
  const sum = energy.reduce((a, b) => a + b, 0);
  if (!sum || visible >= 1) return 0.5;
  const span = n * visible;
  let best = 0.5,
    score = -Infinity;
  for (let i = 0; i <= 100; i++) {
    const left = ((n - span) * i) / 100;
    const total = energy.reduce(
      (s, e, k) =>
        s + e * Math.max(0, Math.min(k + 1, left + span) - Math.max(k, left)),
      0,
    );
    const rank = total / sum - 0.04 * Math.abs(i / 100 - 0.5);
    if (rank > score) {
      score = rank;
      best = i / 100;
    }
  }
  return best;
}

// 将每帧取样视作一个等宽时间区间，按与目标窗口的重叠比例评分。
// 低曝光、空白与突变扣分。差异很小时保留用户现有的入点。
export function highlight(frames: Sample[], duration: number, length: number) {
  if (!frames.length || length <= 0 || length >= duration) return 0;
  const scores = frames.map((f, i) => {
    if (f.light < 14 || f.light > 244) return -45;
    const prev = frames[i - 1];
    const change =
      prev && f.colors.length
        ? f.colors.reduce((s, c, k) => s + Math.abs(c - prev.colors[k]), 0) /
          f.colors.length
        : 0;
    const exposure = Math.min(1, (f.light - 14) / 40, (244 - f.light) / 40);
    const activity = change > 65 ? -12 : Math.min(change, 12);
    return (
      20 * exposure + Math.min(f.detail, 42) + activity + (f.scene ? 18 : 0)
    );
  });
  const width = duration / frames.length;
  function score(start: number) {
    let total = 0;
    scores.forEach((s, i) => {
      const overlap =
        Math.min(start + length, (i + 1) * width) - Math.max(start, i * width);
      total += Math.max(0, overlap) * s;
    });
    return total / length;
  }
  const base = score(0);
  let best = base + 4,
    start = 0;
  for (let i = 0; i <= frames.length; i++) {
    for (const at of [
      i * width,
      i * width - length,
      (i + 0.5) * width - length / 2,
    ]) {
      const t = Math.max(0, Math.min(duration - length, Math.round(at)));
      const value = score(t);
      if (value > best + 1e-6) {
        best = value;
        start = t;
      }
    }
  }
  return start;
}
