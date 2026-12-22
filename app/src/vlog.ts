import type { Advice } from "./roughCut";

export const canvases = {
  "9:16": [1080, 1920],
  "16:9": [1920, 1080],
  "1:1": [1080, 1080],
} as const;
export type Aspect = keyof typeof canvases;
const topics: Record<string, RegExp> = {
  海边: /海边|海滩|沙滩|海岸|海景|大海|海洋|beach|coast|ocean/i,
  山景: /山景|山峰|山谷|爬山|雪山|山脉|山顶|登山|mountain/i,
  湖泊: /湖泊|湖边|湖景|湖面|lake/i,
  建筑: /建筑|古城|城堡|寺庙|教堂|宫殿|大桥|城镇|castle|temple/i,
  美食: /美食|吃饭|餐厅|甜点|咖啡|食物|小吃|晚餐|food|coffee/i,
  交通: /交通|火车|飞机|高铁|列车|train|flight/i,
  船只: /船只|游船|轮船|帆船|渡轮|boat/i,
  花草: /花草|花海|花朵|鲜花|flower/i,
};
const digits = "零一二三四五六七八九";
const numberPattern = "[0-9零一二三四五六七八九十百两]+";
function parseNumber(raw: string) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const text = raw.replace("两", "二");
  if (text === "一百") return 100;
  if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(text))
    return text.length === 1 ? digits.indexOf(text) : NaN;
  const [a, b] = text.split("十");
  return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0);
}
export type Intent = {
  seconds?: number;
  aspect?: Aspect;
  travel: boolean;
  clean: boolean;
  music?: "off" | "beat" | "accent" | "plain";
  rules: { kind: "pin" | "keep" | "only" | "skip"; subject: string | number }[];
};
export function parseIntent(input: string, count: number): Intent {
  const text = input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/半分钟/g, "30秒");
  if (!text) throw Error("请写下希望怎么剪");
  if (
    /\d+\.\d+秒|[不别](要|用)?(剪成|做成|竖屏|横屏|方形|保留|去重|去掉|删除|跳过|删)|不要原声|静音|倒放|倍速/.test(
      text,
    )
  )
    throw Error("这条指令暂时无法准确执行，请改用正向描述和整数秒数");
  if (
    /(加速|慢放|快放|调色|字幕|配音|转场|特效|倒序|倒叙|静音|降噪|镜头跟踪|背景虚化|加文字|裁满|拉伸|静止|删原声|去掉原声|去掉声音|删掉声音)/.test(
      text,
    )
  )
    throw Error("这项操作暂未支持，请在时间轴中调整");
  const rules: Intent["rules"] = [];
  const travel = /旅行|旅游|游记|vlog|自动成片/.test(text);
  const clean = travel || /去重|去掉重复|删除重复|跳过重复|智能筛选/.test(text);
  const intent: Intent = { rules, travel, clean };
  const times = [
    ...text.matchAll(new RegExp("(" + numberPattern + ")(分钟|秒|s\\b)", "g")),
  ];
  if (times.length > 1) throw Error("请只指定一个目标时长");
  if (times.length) {
    intent.seconds =
      parseNumber(times[0][1]) * (times[0][2] === "分钟" ? 60 : 1);
    if (
      !Number.isInteger(intent.seconds) ||
      intent.seconds < 1 ||
      intent.seconds > 120
    )
      throw Error("目标时长支持 1 至 120 秒");
  }
  const ratios = (["9:16", "16:9", "1:1"] as const).filter(
    (r, i) =>
      text.includes(r) || [/竖屏|竖版/, /横屏|横版/, /方形|方版/][i].test(text),
  );
  if (ratios.length > 1) throw Error("请只指定一种画幅");
  intent.aspect = ratios[0];
  const off =
    /不用配乐|不要配乐|不要音乐|无配乐|仅原声|只保留原声|不加音乐|不加配乐/.test(
      text,
    );
  if (off) intent.music = "off";
  else if (/不(要|用)?卡点|仅配乐/.test(text)) intent.music = "plain";
  else if (/强拍|重拍/.test(text)) intent.music = "accent";
  else if (/卡点|配乐|加音乐/.test(text)) intent.music = "beat";
  for (const clause of text.split(/[,。;、!]/)) {
    const action = clause.match(
      /完整保留|全部保留|只保留|只要|保留|必留|优先|跳过|去掉|删除|不要|删掉/,
    );
    const kind =
      action && /跳过|去掉|删除|不要|删掉/.test(action[0])
        ? "skip"
        : action && /只保留|只要/.test(action[0])
          ? "only"
          : action && /完整保留|必留/.test(action[0])
            ? "pin"
            : "keep";
    if (
      (clause.match(
        /完整保留|只保留|只要|保留|必留|优先|跳过|去掉|删除|不要|删掉/g,
      )?.length ?? 0) > 1
    )
      throw Error("不同的镜头要求请用逗号隔开");
    if (/第.+[到至~-].*[段镜个]/.test(clause))
      throw Error("请分开指定镜头编号");
    const before = rules.length;
    if (
      /第.+[镜段个]/.test(clause) &&
      !new RegExp("第(" + numberPattern + ")(?:个|段|镜)").test(clause)
    )
      throw Error("请检查镜头编号");
    for (const match of clause.matchAll(
      new RegExp("第(" + numberPattern + ")(?:个|段|镜)", "g"),
    )) {
      const n = parseNumber(match[1]);
      if (!Number.isInteger(n) || n < 1 || n > count)
        throw Error(`当前共有 ${count} 个镜头，请检查编号`);
      rules.push({ kind, subject: n });
    }
    if (/最后一[段个镜]/.test(clause)) rules.push({ kind, subject: count });
    for (const [subject, pattern] of Object.entries(topics))
      if (pattern.test(clause)) rules.push({ kind, subject });
    if (
      action &&
      before === rules.length &&
      !/重复|音乐|配乐|原声|卡点|强拍|重拍/.test(clause)
    )
      throw Error("未识别到指定内容，请用镜头编号或海边、美食、山景等场景词");
  }
  if (
    !intent.seconds &&
    !intent.aspect &&
    !intent.music &&
    !clean &&
    !rules.length
  )
    throw Error("暂未识别指令，可指定时长、画幅、场景或镜头编号");
  return intent;
}

export type Candidate = {
  id: string;
  metadata: string;
  scene?: string;
  advice?: Advice;
  seconds: number;
};
export function propose(
  intent: Intent,
  clips: Candidate[],
  chosen: Set<string>,
  whole: Set<string>,
  seconds: number,
) {
  const keep = new Set(whole),
    pins = new Set(whole),
    drop = new Set<string>();
  const reasons = new Map<string, string>();
  const exclusive = intent.rules.some((r) => r.kind === "only");
  for (const { kind, subject } of intent.rules) {
    const found = clips.filter((c, i) =>
      typeof subject === "number"
        ? i + 1 === subject
        : c.scene === subject || topics[subject].test(c.metadata),
    );
    if (!found.length)
      throw Error(`未找到「${subject}」镜头，请检查素材标签或改用镜头编号`);
    for (const c of found) {
      if (kind === "skip") drop.add(c.id);
      else keep.add(c.id);
      if (kind === "pin") pins.add(c.id);
      reasons.set(
        c.id,
        typeof subject === "number"
          ? "按编号指定"
          : c.scene === subject
            ? `画面识别 · ${subject}`
            : `素材信息 · ${subject}`,
      );
    }
  }
  for (const id of keep)
    if (drop.has(id))
      throw Error("同一镜头被要求保留和跳过，请检查指令或解除完整保留");
  let candidates = clips.filter(
    (c) =>
      !drop.has(c.id) &&
      (keep.has(c.id) ||
        (!exclusive && chosen.has(c.id) && (!intent.clean || !c.advice?.skip))),
  );
  if (intent.travel) {
    const selected = new Set(keep);
    const seen = new Set<string>();
    const target = Math.max(2, Math.ceil(seconds / 3));
    let length = 0;
    function add(c: Candidate) {
      if (!selected.has(c.id)) {
        selected.add(c.id);
        reasons.set(c.id, "旅行精选");
      }
      if (c.scene) seen.add(c.scene);
      length += c.seconds;
    }
    for (const c of candidates) if (keep.has(c.id)) add(c);
    const pool = candidates.filter((c) => !selected.has(c.id));
    // 先覆盖不同场景，再按原时间顺序均匀取样，保留旅行的起止顺序。
    for (const c of pool)
      if (c.scene && !seen.has(c.scene) && selected.size < target) add(c);
    const rest = pool.filter((c) => !selected.has(c.id));
    const slots = Math.min(rest.length, Math.max(0, target - selected.size));
    for (let i = 0; i < slots; i++)
      add(rest[Math.round((i * (rest.length - 1)) / Math.max(1, slots - 1))]);
    for (const c of rest) if (length < seconds && !selected.has(c.id)) add(c);
    candidates = candidates.filter((c) => selected.has(c.id));
  }
  if (!candidates.length) throw Error("没有合适的镜头，已保留当前选择");
  return { selected: new Set(candidates.map((c) => c.id)), pins, reasons };
}
