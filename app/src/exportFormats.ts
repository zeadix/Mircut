import formats from "../../crates/export/src/formats.json";
import type { DetectedEncoders } from "./api";

export const videoFormats = formats.filter(f => f.codecs.length > 0);
export const audioFormats = formats.filter(f => !f.codecs.length);
export const fixedEncoders: Record<string, string> = {
  mpeg4: "MPEG-4 Part 2", mpeg2video: "MPEG-2", wmv2: "WMV 8", gif: "GIF",
};
const software = ["libx264", "libx265", "libvpx-vp9", "libsvtav1", "libaom-av1", ...Object.keys(fixedEncoders)];
const families: Record<string, string> = {
  libx264: "h264", libx265: "hevc", "libvpx-vp9": "vp9", libsvtav1: "av1", "libaom-av1": "av1",
};

export function encoderAllowed(encoder: string, format: string) {
  const family = families[encoder] ?? encoder.split("_")[0];
  return videoFormats.find(f => f.ext === format)?.codecs.includes(family) ?? false;
}

// Preserve the user's encoder when possible, otherwise prefer compatible software.
export function pickEncoder(format: string, current: string, detected: DetectedEncoders | null) {
  if (detected?.unavailable_formats?.includes(format)) return undefined;
  if (format === "gif") return "gif";
  const available = detected ? [...detected.software, ...detected.hardware] : software;
  return [current, ...software, ...available].find(id =>
    available.includes(id) && encoderAllowed(id, format)
  );
}

export function fileBase(path: string) {
  const dot = path.lastIndexOf(".");
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return dot > slash + 1 ? path.slice(0, dot) : path;
}

export function fileWithFormat(path: string, ext: string) {
  return fileBase(path) + "." + ext;
}
