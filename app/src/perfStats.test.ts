import { describe, expect, it, beforeEach } from "vitest";
import {
  perf,
  perfMarkCacheHit,
  perfMarkDropped,
  perfMarkFetch,
  perfMarkLatency,
  perfMarkShown,
  perfSummary,
  fmtBytes,
} from "./perfStats";

describe("perfStats 埋点与摘要", () => {
  beforeEach(() => {
    perf.shown = 0;
    perf.dropped = 0;
    perf.fetches = 0;
    perf.cacheHits = 0;
    perf.seekMs = [];
  });

  it("计数器单调累加", () => {
    perfMarkShown();
    perfMarkShown();
    perfMarkDropped();
    perfMarkCacheHit();
    perfMarkFetch();
    perfMarkFetch();
    perfMarkFetch();
    expect(perf.shown).toBe(2);
    expect(perf.dropped).toBe(1);
    expect(perf.cacheHits).toBe(1);
    expect(perf.fetches).toBe(3);
  });

  it("延迟环形缓冲保持最近 30 次", () => {
    for (let i = 1; i <= 35; i++) perfMarkLatency(i);
    expect(perf.seekMs.length).toBe(30);
    expect(perf.seekMs[0]).toBe(6); // 1..35 → 最早的 5 个被挤出
    expect(perf.seekMs[29]).toBe(35);
  });

  it("perfSummary:末次/均值/峰值", () => {
    expect(perfSummary()).toEqual({ last: 0, avg: 0, max: 0 });
    perfMarkLatency(40);
    perfMarkLatency(60);
    perfMarkLatency(20);
    expect(perfSummary()).toEqual({ last: 20, avg: 40, max: 60 });
  });

  it("fmtBytes 分级", () => {
    expect(fmtBytes(512)).toBe("512B");
    expect(fmtBytes(2048)).toBe("2KB");
    expect(fmtBytes(3 * 1024 * 1024)).toBe("3MB");
    expect(fmtBytes(1.5 * 1024 * 1024 * 1024)).toBe("1.5GB");
  });
});
