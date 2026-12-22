import { describe, expect, it } from "vitest";
import { audioFormats, videoFormats, encoderAllowed, fileWithFormat, pickEncoder } from "./exportFormats";
import input from "./mediaExtensions.json";

describe("导出格式的输入兼容与编码器联动", () => {
  it("每个输出都可重新导入，后缀不重复", () => {
    const inputs = new Set(Object.values(input).flat());
    const outputs = [...videoFormats, ...audioFormats].map(f => f.ext);
    expect(new Set(outputs).size).toBe(outputs.length);
    for (const ext of outputs) expect(inputs.has(ext)).toBe(true);
    for (const f of videoFormats) {
      const encoder = pickEncoder(f.ext, "libx264", null);
      expect(encoder && encoderAllowed(encoder, f.ext)).toBe(true);
    }
  });

  it("识别硬件编码类型，跳过本机缺少的编码器和封装器", () => {
    const machine = {software: ["libx264"], hardware: ["av1_nvenc", "h264_qsv"], unavailable: [], unavailable_formats: ["flv"]};
    expect(pickEncoder("webm", "libx264", machine)).toBe("av1_nvenc");
    expect(pickEncoder("ts", "h264_qsv", machine)).toBe("h264_qsv");
    expect(pickEncoder("avi", "libx264", machine)).toBeUndefined();
    expect(pickEncoder("flv", "libx264", machine)).toBeUndefined();
    expect(encoderAllowed("av1_qsv", "ts")).toBe(false);
  });

  it("文件夹名中的点不改变保存位置", () => {
    expect(fileWithFormat("/旅行.1/day.one.mp4", "avi")).toBe("/旅行.1/day.one.avi");
    expect(fileWithFormat("D:\\raw.1\\旅行", "ts")).toBe("D:\\raw.1\\旅行.ts");
  });
});
