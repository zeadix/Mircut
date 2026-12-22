import { it, expect } from "vitest";
import type { Clip } from "./types";
import { review, cutPlan, suggestAnchor, highlight } from "./roughCut";

it("暗帧和重复镜头标记跳过，单帧相同、取帧失败、低细节不误删", () => {
  const a = { light: 90, detail: 32, colors: [120, 90, 60] };
  const b = { ...a, colors: [60, 80, 10] };
  const advice = review([
    [a, b],
    [a, a],
    [a, b],
    [{ ...b, light: 2 }],
    [],
    [{ ...a, detail: 3 }],
  ]);
  expect(advice.map((a) => a.skip)).toEqual([
    false,
    false,
    true,
    true,
    false,
    false,
  ]);
  expect(advice[2].reason).toContain("第 1 镜");
});
const clips = [1, 2, 3].map((i) => ({ id: String(i), duration: 120 }) as Clip);
it("向最近节拍移动，固定总时长和完整保留镜头", () => {
  const result = cutPlan(clips, 300, new Set(["3"]), [2.8, 3.1, 6.1], 30);
  expect(result.order).toEqual([
    ["1", 93],
    ["2", 87],
    ["3", 120],
  ]);
  expect(result.hits.size).toBe(1);
  expect(result.total).toBe(300);
  expect(cutPlan(clips, 120, new Set(["1"]), [], 30).overflow).toBe(true);
});
it("目标大于源时长时不拉伸或超出片段边界", () => {
  const result = cutPlan(clips, 600, new Set(), [4.2, 7.8], 30);
  expect(result.total).toBe(360);
  expect(result.hits.size).toBe(0);
});

it("横转竖时优先保留右侧纹理，空白画面保持居中", () => {
  const colors = Array.from({ length: 16 * 9 * 3 }, (_, i) =>
    Math.floor(i / 3) % 16 > 12 && Math.floor(i / 48) % 2 ? 255 : 0,
  );
  expect(
    suggestAnchor([{ colors, light: 50, detail: 50 }], true, 0.3),
  ).toBeGreaterThan(0.9);
  expect(suggestAnchor([], true, 0.3)).toBe(0.5);
});

it("联合规划可移动两个切点，同时避开中间镜头的长度上限", () => {
  const chain = [120, 90, 120].map(
    (duration, i) => ({ duration, id: String(i) }) as Clip,
  );
  const result = cutPlan(chain, 270, new Set(), [2.96, 3.2, 6.16], 30);
  expect(result.hits.size).toBe(2);
  expect(result.order).toEqual([
    ["0", 96],
    ["1", 89],
    ["2", 85],
  ]);
});
it("强拍可扩大对齐范围，不能移动锁定镜头或缩短总片长", () => {
  const strong = cutPlan(clips, 270, new Set(), [2.5, 6.5], 30, 0.65);
  expect(strong.total).toBe(270);
  expect(strong.hits.size).toBe(2);
  expect(cutPlan(clips, 270, new Set(), [2.5, 6.5], 30).hits.size).toBe(0);
  expect(
    cutPlan(clips, 270, new Set(["2"]), [2.5, 6.5], 30, 0.65).order[1][1],
  ).toBe(120);
});

it("精彩片段跳过黑场，保留无明显差异的入点，并适配不同长度", () => {
  const clear = { colors: [100], detail: 35, light: 110 };
  const frames = Array.from({ length: 12 }, (_, i) =>
    i < 6 ? { ...clear, light: 4 } : clear,
  );
  expect(highlight(frames, 120, 60)).toBe(60);
  expect(highlight(frames, 120, 90)).toBe(30);
  expect(highlight(frames, 120, 120)).toBe(0);
  expect(highlight(Array(12).fill(clear), 120, 60)).toBe(0);
  expect(
    highlight(
      [clear, clear, { ...clear, scene: "海边" }, { ...clear, scene: "海边" }],
      120,
      60,
    ),
  ).toBe(60);
});
