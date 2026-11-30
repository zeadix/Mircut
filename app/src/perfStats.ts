/// 性能面板(M0-B0)前端统计:模块级单例,画布与播放器两个 Preview 实例共享。
/// 埋点在预览帧泵热路径上,纯计数无 IO,开销可忽略;仅 VEDITOR_PERF=1 时
/// 由 PerfOverlay 轮询 perf_snapshot(后端)并一并展示。

export interface PerfStats {
  /// 统计起点(performance.now 基准,诊断快照用)
  t0: number;
  /// 预览画面提交次数(setLayerUrls)= 画面更新率分子
  shown: number;
  /// 丢帧:播放头已进入新桶但在途取帧未跟上(泵 tick 跳过)
  dropped: number;
  /// 缓存未命中发出的取帧数(含播放预取)
  fetches: number;
  /// 秒桶缓存命中次数
  cacheHits: number;
  /// 取帧首延迟环形缓冲(最近 30 次,ms)
  seekMs: number[];
}

export const perf: PerfStats = {
  t0: performance.now(),
  shown: 0,
  dropped: 0,
  fetches: 0,
  cacheHits: 0,
  seekMs: [],
};

export function perfMarkShown(): void {
  perf.shown++;
}

export function perfMarkDropped(): void {
  perf.dropped++;
}

export function perfMarkCacheHit(): void {
  perf.cacheHits++;
}

export function perfMarkFetch(): void {
  perf.fetches++;
}

export function perfMarkLatency(ms: number): void {
  perf.seekMs.push(Math.round(ms));
  if (perf.seekMs.length > 30) perf.seekMs.shift();
}

/// 延迟摘要(末次/均值/峰值)。
export function perfSummary(): { last: number; avg: number; max: number } {
  const a = perf.seekMs;
  if (a.length === 0) return { last: 0, avg: 0, max: 0 };
  const sum = a.reduce((x, y) => x + y, 0);
  return {
    last: a[a.length - 1],
    avg: Math.round(sum / a.length),
    max: Math.max(...a),
  };
}

/// 字节人性化(诊断展示用)。
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(0)}MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`;
}
