import {it,expect} from "vitest";
import {narration,voiceGain} from "./AudioBus";
import type {Document} from "./types";

it("相邻旁白合并，静音和句尾恢复正确",()=>{
  const d={timebase:{num:30,den:1},tracks:[{id:"t"}],assets:[{id:"a",tags:["字幕配音"]}],clips:[30,45,50,120].map(start=>({start,duration:12,muted:start===120,track_id:"t",lane:"Audio",asset:{asset_id:"a"},volume:1}))} as Document;
  const spans=narration(d);
  expect(spans).toEqual([{start:1,end:62/30}]);
  expect(voiceGain(spans,0)).toBe(1);
  expect(voiceGain(spans,.925)).toBeCloseTo(.625);
  expect(voiceGain(spans,1.45)).toBe(.25);
  expect(voiceGain(spans,62/30+.125)).toBeCloseTo(.625);
  expect(voiceGain(spans,4)).toBe(1);
});
