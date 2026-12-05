// probe-identify-quality.mjs —— 用**真 VLM** 跑一遍真帧，量"认卡"这一步到底卡在哪。
//
// 为什么不能靠猜：提示词的产出只有三个字段(empty/name/rarity)，而代码对它们的用法各不相同 ——
//   name   → 决定 role（保命/防御/功能/输出），进而决定"该不该换"
//   rarity → **底色优先**，模型那份只在底色读不出时当兜底
//   empty  → allowFill=false 时一律当成"认不出 → 不动"
// 所以"提示词改哪里有用"取决于这四个数：认出率、稀有度来源分布(color/vlm/无)、
// 兜底命中的比例。**量出来再改**，别凭感觉。
//
// 用法（需要 LOCAL_API_KEY）：node probe-identify-quality.mjs [截图1 截图2 ...]
// 不给参数就取最近 3 张 *loadout-verify*.png
const HOME = process.env.HOME || "~";
const { SKILLS_DIR, RUNS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const fsp = await import("node:fs/promises");
const P = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const LO = await import(`${S}/ego-game-daemon/scripts/loadout.mjs`);
const vlm = await import(`${S}/ego-vlm-decide/scripts/vlm.mjs`).catch(() => null);
const decide = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const key = process.env.LOCAL_API_KEY;
if (!key) { console.log("需要 LOCAL_API_KEY"); process.exit(1); }
const provider = {
  api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
  model: process.env.VLM_MODEL || "qwen3.5-122b",
  maxTokens: 220, key,
};

const reg = await registry();
const { def } = resolveGame(reg, "florr.io");
const SLOTS = def.ui.loadoutSlots;
const boxSize = def.loadout?.boxSize ?? 64;
const rules = LO.loadoutRules({}, def);
const colorOpts = { rarityColors: rules.rarityColors, uiSurface: rules.uiSurface };

const dir = `${RUNS_DIR}/florr.io`;
const all = await fsp.readdir(dir);
let shots = process.argv.slice(2);
if (!shots.length) {
  shots = all.filter((f) => /loadout-verify.*\.png$/.test(f))
    .sort()
    .slice(-3)
    .map((f) => `${dir}/${f}`);
}
console.log(`用 ${shots.length} 张真帧，每张认 ${SLOTS.length} 个槽位`);
console.log(`prompt 覆写: ${process.env.IDENTIFY_PROMPT ? "有（自定义）" : "无（用默认提示词）"}\n`);

const tally = { n: 0, named: 0, byColor: 0, byVlm: 0, noRarity: 0, empty: 0 };
const roles = {};
for (const shot of shots) {
  const img = P.decodePng(await fsp.readFile(shot));
  const boxes = LO.slotsToBoxes(SLOTS, img, boxSize);
  const res = await LO.identifyPetals(decide, provider, img, boxes, {
    scale: 4, rules,
    identifyPrompt: process.env.IDENTIFY_PROMPT || undefined,
  });
  console.log(`── ${shot.split("/").pop()}`);
  res.forEach((r, i) => {
    tally.n++;
    if (r?.name) tally.named++;
    if (r?.raritySrc === "color") tally.byColor++;
    else if (r?.raritySrc === "vlm") tally.byVlm++;
    else tally.noRarity++;
    if (r?.empty) tally.empty++;
    const role = r?.role || "-";
    roles[role] = (roles[role] || 0) + 1;
    console.log(`   槽#${String(i).padEnd(2)} name=${String(r?.name ?? "null").padEnd(9)} `
      + `rarity=${String(r?.rarity ?? "null").padEnd(9)} src=${String(r?.raritySrc ?? "-").padEnd(5)} role=${role}`);
  });
}
console.log(`\n═══ 汇总（${tally.n} 格）═══`);
console.log(`  认出名字        ${tally.named}/${tally.n}  (${(tally.named / tally.n * 100).toFixed(0)}%)`);
console.log(`  稀有度来自底色  ${tally.byColor}  ← 可信`);
console.log(`  稀有度来自模型  ${tally.byVlm}  ← ⚠️ 实测模型一律回 common，这是"把好卡判成普通卡"的通道`);
console.log(`  稀有度读不出    ${tally.noRarity}`);
console.log(`  判为空位        ${tally.empty}`);
console.log(`  role 分布       ${JSON.stringify(roles)}`);
