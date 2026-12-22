import { it, expect } from "vitest";
import { tracker, followAnchor, type Point } from "./faceTracking";

it("按素材秒数插值，边缘不露黑，横竖画布使用不同轴", () => {
  const path: Point[] = [
    [4, 0.1, 0.9],
    [6, 0.9, 0.1],
  ];
  expect(followAnchor(path, 3, 2, 1)).toBe(0);
  expect(followAnchor(path, 5, 2, 1)).toBeCloseTo(0.5);
  expect(followAnchor(path, 7, 2, 1)).toBe(1);
  expect(followAnchor(path, 4, 1, 2)).toBe(1);
  expect(followAnchor(path, 6, 1, 2)).toBe(0);
});
it("多人交错时停止，不能跳到另一个人", () => {
  const t = tracker([0.4, 0.4, 0.2, 0.2], 0);
  t.add(0.25, [[0.42, 0.4, 0.2, 0.2]]);
  t.add(0.5, [[0.44, 0.4, 0.2, 0.2]]);
  t.add(0.75, [
    [0.45, 0.4, 0.2, 0.2],
    [0.46, 0.4, 0.2, 0.2],
  ]);
  t.add(1, [[0.5, 0.4, 0.2, 0.2]]);
  expect(t.finish()).toMatchObject({ lost: true, until: 0.5 });
});
it("长时间丢失后不重接，不足三次检测不生成轨迹", () => {
  const t = tracker([0.4, 0.4, 0.2, 0.2], 0);
  t.add(0.25, []);
  t.add(1.25, [[0.4, 0.4, 0.2, 0.2]]);
  expect(t.finish()).toMatchObject({ path: [], lost: true });
});
it("长镜头轨迹保持首尾且最多48个点", () => {
  const t = tracker([0.4, 0.4, 0.2, 0.2], 0);
  for (let i = 1; i <= 600; i++)
    t.add(i / 4, [[0.4 + 0.1 * Math.sin(i / 3), 0.4, 0.2, 0.2]]);
  const { path } = t.finish();
  expect(path.length).toBeLessThanOrEqual(48);
  expect(path[0][0]).toBe(0);
  expect(path.at(-1)?.[0]).toBe(150);
});
