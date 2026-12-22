import { expect, it } from "vitest";
import { parseIntent, propose } from "./vlog";
const shots = [
  { id: "a", metadata: "day1", scene: "海边", seconds: 8 },
  { id: "b", metadata: "coffee", seconds: 5 },
  {
    id: "c",
    metadata: "lake",
    seconds: 8,
    advice: { skip: true, reason: "重复" },
  },
];
const run = (text: string, pins: string[] = []) =>
  propose(
    parseIntent(text, 3),
    shots,
    new Set(["a", "b", "c"]),
    new Set(pins),
    12,
  );
it("自然语言生成短版，画幅与中文数字正确识别", () => {
  expect(
    parseIntent("剪成三十秒竖屏旅行 Vlog，配乐卡点，完整保留第2段", 3),
  ).toMatchObject({
    travel: true,
    music: "beat",
    seconds: 30,
    aspect: "9:16",
    rules: [{ kind: "pin", subject: 2 }],
  });
  expect(parseIntent("1分钟横版，只保留原声", 3)).toMatchObject({
    seconds: 60,
    music: "off",
    aspect: "16:9",
  });
  expect(parseIntent("半分钟 1:1", 3).seconds).toBe(30);
});
it("场景来自画面或文件名，明确指令优先于去重", () => {
  expect([...run("只要海边").selected]).toEqual(["a"]);
  expect([...run("只保留美食").selected]).toEqual(["b"]);
  expect([...run("做旅行短片，完整保留湖景").pins]).toEqual(["c"]);
  expect([...run("旅行 Vlog，跳过第二段").selected]).toEqual(["a"]);
  expect([...run("去重", ["c"]).selected]).toEqual(["a", "b", "c"]);
});
it("缺少匹配、冲突和不支持的动作不应产生草稿", () => {
  for (const cmd of [
    "保留山景",
    "跳过第4段",
    "剪成0秒",
    "不要保留美食",
    "横屏竖屏",
    "去掉海边，保留第一段",
    "给我变速",
    "去掉第1到3段",
    "15秒或30秒",
    "删掉人物",
  ])
    expect(() => run(cmd)).toThrow();
  expect(() => run("跳过第一段", ["a"])).toThrow();
});
it("多镜头旅行成片兼顾首尾和时长，保持时间顺序", () => {
  const clips = Array.from({ length: 25 }, (_, i) => ({
    id: String(i),
    metadata: "",
    seconds: 6,
  }));
  const p = propose(
    parseIntent("15秒旅行短片", 25),
    clips,
    new Set(clips.map((c) => c.id)),
    new Set(),
    15,
  );
  expect([...p.selected]).toEqual(["0", "6", "12", "18", "24"]);
});

it("区分只加音乐、强拍、关闭音乐", () => {
  expect(parseIntent("配乐但不要卡点", 3).music).toBe("plain");
  expect(parseIntent("强拍优先", 3).music).toBe("accent");
  expect(parseIntent("不要配乐", 3).music).toBe("off");
});
