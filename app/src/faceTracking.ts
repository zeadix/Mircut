export type Point = [number, number, number];
type Box = [number, number, number, number];
export type Batch = {
  start: number;
  frames: Box[][];
  thumbs: string[];
  more: boolean;
};

export function followAnchor(
  path: Point[],
  t: number,
  ratio: number,
  target: number,
) {
  const i = path.findIndex((p) => p[0] >= t);
  const b = path[i < 0 ? path.length - 1 : i],
    a = i > 0 ? path[i - 1] : b;
  const axis = ratio > target ? 1 : 2;
  const center =
    a === b
      ? a[axis]
      : a[axis] + ((b[axis] - a[axis]) * (t - a[0])) / (b[0] - a[0]);
  const visible = Math.min(ratio / target, target / ratio);
  return visible >= 1
    ? 0.5
    : Math.max(0, Math.min(1, (center - visible / 2) / (1 - visible)));
}

// Prefer a stationary crop over switching subjects. Never reacquire after a long gap.
export function tracker(first: Box, time: number) {
  let last = first,
    vx = 0,
    vy = 0,
    stopped = false,
    end = time;
  const points: Point[] = [[time, first[0], first[1]]];
  return {
    add(t: number, boxes: Box[]) {
      if (stopped || t <= time) return;
      end = t;
      const dt = t - time;
      if (dt > 1) {
        stopped = true;
        return;
      }
      const candidates = boxes
        .filter((b) => b[2] / last[2] > 0.6 && b[2] / last[2] < 1.6)
        .map((b) => ({
          b,
          d: Math.hypot(b[0] - last[0] - vx * dt, b[1] - last[1] - vy * dt),
        }))
        .filter((c) => c.d < Math.min(0.18, last[2] * 0.65 + 0.045))
        .sort((a, b) => a.d - b.d);
      if (!candidates.length) return;
      if (candidates[1] && candidates[1].d - candidates[0].d < 0.035) {
        stopped = true;
        return;
      }
      const { b } = candidates[0];
      vx = 0.5 * vx + (0.5 * (b[0] - last[0])) / dt;
      vy = 0.5 * vy + (0.5 * (b[1] - last[1])) / dt;
      points.push([t, b[0], b[1]]);
      last = b;
      time = t;
    },
    get stopped() {
      return stopped;
    },
    finish() {
      const smooth = points.map(([t, x, y], i): Point => {
        if (!i || i === points.length - 1) return [t, x, y];
        return [
          t,
          (points[i - 1][1] + 2 * x + points[i + 1][1]) / 4,
          (points[i - 1][2] + 2 * y + points[i + 1][2]) / 4,
        ];
      });
      return {
        path: smooth.length < 3 ? [] : simplify(smooth),
        lost: stopped || end - time >= 0.5,
        until: time,
      };
    },
  };
}

// Preserve turns with the largest interpolation error within the export budget.
function simplify(points: Point[]) {
  const keep = [0, points.length - 1];
  while (keep.length < 48) {
    let error = 0.006,
      index = -1,
      slot = 0;
    for (let i = 1; i < keep.length; i++) {
      const a = points[keep[i - 1]],
        b = points[keep[i]];
      for (let j = keep[i - 1] + 1; j < keep[i]; j++) {
        const [t, x, y] = points[j],
          f = (t - a[0]) / (b[0] - a[0]);
        const d = Math.hypot(
          x - a[1] - f * (b[1] - a[1]),
          y - a[2] - f * (b[2] - a[2]),
        );
        if (d > error) {
          error = d;
          index = j;
          slot = i;
        }
      }
    }
    if (index < 0) break;
    keep.splice(slot, 0, index);
  }
  return keep.map((i) => points[i]);
}
