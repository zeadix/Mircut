import { it, expect } from "vitest";
import {
  mainShots,
  insertion,
  shorten,
  requiresPrecision,
  storyItems,
  shotAt,
} from "./story";
import type { Clip, Document } from "./types";
const clip = (id: string, start: number, duration: number) =>
  ({ id, start, duration, lane: "Video", track_id: "main" }) as Clip;
it("短片按原顺序分配整数帧，不超过素材时长", () => {
  const clips = [clip("a", 0, 120), clip("b", 120, 5), clip("c", 125, 110)];
  expect(shorten(clips, 100)).toEqual([
    ["a", 48],
    ["b", 5],
    ["c", 47],
  ]);
  expect(shorten(clips, 300)).toEqual([
    ["a", 120],
    ["b", 5],
    ["c", 110],
  ]);
  expect(shorten([], 100)).toEqual([]);
});
it("只显示主轨画面，字幕、间隙及叠加轨在精剪中调整", () => {
  const a = clip("a", 0, 30),
    b = clip("b", 30, 50);
  const doc = {
    tracks: [
      { id: "upper", kind: "File" },
      { id: "main", kind: "File" },
    ],
    clips: [b, a, { ...a, lane: "Audio" }],
  } as Document;
  expect(requiresPrecision(doc, mainShots(doc))).toBe(false);
  b.start = 31;
  expect(requiresPrecision(doc, mainShots(doc))).toBe(true);
  b.start = 30;
  doc.clips.push({ ...a, track_id: "upper" });
  expect(mainShots(doc)).toEqual([a, b]);
  expect(requiresPrecision(doc, mainShots(doc))).toBe(true);
  doc.clips.pop();
  doc.subtitles = {
    cues: [{ start: 0, end: 15, text: "你好" }],
  } as Document["subtitles"];
  expect(requiresPrecision(doc, mainShots(doc))).toBe(true);
});

it("文字轨不取代主画面，配对原声不重复列出，空隙和裁切点按时间轴定位", () => {
  const a = {
    ...clip("a", 10, 20),
    asset: { asset_id: "m", source_in: 0, source_out: 1 },
  };
  const b = { ...a, id: "b", start: 30 };
  const doc = {
    tracks: [
      { id: "main", kind: "File" },
      { id: "title", kind: "File" },
    ],
    assets: [],
    clips: [
      a,
      b,
      { ...a, id: "sound", lane: "Audio" },
      { ...a, id: "t", track_id: "title", text: { content: "开头" } },
    ],
  } as Document;
  const shots = mainShots(doc);
  expect(shots).toEqual([a, b]);
  expect(storyItems(doc, shots, 50).map((item) => item.label)).toEqual([
    "主轨空隙",
    "文字 · 开头",
  ]);
  expect([0, 29, 30, 50].map((t) => shotAt(shots, t, 50))).toEqual([
    -1, 0, 1, 1,
  ]);
});


it("插入预演显示原顺序编号，配对原声与松手提交的剪点一致", () => {
  const asset = { asset_id: "trip", source_in: 0, source_out: 1 };
  const a = { ...clip("a", 0, 30), asset };
  const b = { ...clip("b", 30, 60), asset };
  const c = { ...clip("c", 90, 40), asset };
  const doc = {
    tracks: [{ id: "main", kind: "File" }],
    clips: [a, b, c, { ...a, id: "voice", lane: "Audio" }],
  } as Document;
  const proposal = insertion(doc, "voice", 125)!;
  expect(proposal.blocks.map(b => [b.original,b.start])).toEqual([[2,0],[3,60],[1,100]]);
  expect(proposal.total).toBe(130);
  expect(proposal.moves.filter(m => m.newStart === 100).map(m => m.clipId)).toEqual(["a", "voice"]);
  expect(a.start).toBe(0);
  doc.clips.push({...a,id:"extra",lane:"Audio"});
  expect(insertion(doc, "a", 125)).toBeUndefined();
});
