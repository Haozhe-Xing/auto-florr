// ego-game-daemon / kb.mjs —— 知识体系命令行：看经验、看攻略、加攻略。
//
//   kb.sh florr.io              总览（战绩摘要 + 提炼出的结论 + 避坑记忆 + 攻略清单）
//   kb.sh florr.io lessons      只看"提炼成了哪些可执行结论"
//   kb.sh florr.io mistakes     只看"踩过哪些坑、提炼出哪些别再犯"
//   kb.sh florr.io block        打印**实际会注入提示词**的那段文本（排障用）
//   kb.sh florr.io guides       列出已收集的攻略
//   kb.sh florr.io add-guide <标题> <文件路径|-> [来源]    从文件/stdin 加一份攻略
//   kb.sh florr.io note <文本>  手动记一条经验（人工纠正模型的错误结论）

import fs from "node:fs/promises";
import { summarize, deriveLessons, loadRecords, listGuides, buildKnowledgeBlock, recordNote, addGuide, expPath, guideDir, loadMistakes, summarizeMistakes, deriveAvoidHints, mistakePath, gameDir } from "./knowledge.mjs";

const argv = process.argv.slice(2);
const game = argv[0];
const action = argv[1] || "overview";

const mmss = (ms) => {
  if (!Number.isFinite(ms)) return "?";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} 秒` : `${s / 60 >= 1 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`}`;
};

const bar = (n, max, w = 16) => "█".repeat(Math.max(1, Math.round((n / Math.max(1, max)) * w))).padEnd(w, "·");

async function main() {
  if (!game) {
    console.error("用法: kb.sh <game> [lessons|mistakes|block|guides|add-guide <标题> <文件|-> [来源]|note <文本>]");
    process.exit(2);
  }

  // 🔴 2026-10-04：这条是**防读错 store** 的。knowledge.mjs 的口径是
  //   `EGO_RUNS_DIR || ~/.ego-game/runs` —— daemon 进程带 EGO_RUNS_DIR（在跑的挂机路是
  //   florr-runs-rsi），而人在 shell 里跑 kb.sh **默认不带** ⇒ 读的是 ~/.ego-game/runs 那份
  //   **旧得多**的档案。实测同一时刻：默认那份 3000 条、最后写在 10-02；真在跑的那份 511 条。
  //   默认路径会把旧档当权威打印出来，排障的人照着它的结论去改代码（真样本根本不在里面）。
  if (!process.env.EGO_RUNS_DIR) {
    console.log(`  ⚠️ 未设 EGO_RUNS_DIR —— 读的是默认目录 ${gameDir(game)}`);
    console.log("     在跑的挂机路用的可能是别的 RUNS（如 /Users/claw/.dsh/florr-runs-rsi）；");
    console.log("     要看真那份：EGO_RUNS_DIR=/Users/claw/.dsh/florr-runs-rsi kb.sh florr.io mistakes");
  }

  if (action === "add-guide") {
    const title = argv[2];
    const src = argv[3];
    const source = argv[4] || "manual";
    if (!title || !src) { console.error("用法: kb.sh <game> add-guide <标题> <文件路径|-> [来源]"); process.exit(2); }
    const text = src === "-" ? await readStdin() : await fs.readFile(src, "utf8");
    if (!text.trim()) { console.error("攻略内容是空的，没有写入"); process.exit(1); }
    const file = await addGuide(game, { title, source, text });
    console.log(`已加入攻略：${file}`);
    console.log(`  ${title}（${source}）${text.length} 字`);
    return;
  }

  if (action === "note") {
    const text = argv.slice(2).join(" ");
    if (!text) { console.error("用法: kb.sh <game> note <要记住的一句话>"); process.exit(2); }
    await recordNote(game, text, "manual");
    console.log("已记入人工经验；下次决策会带上它。");
    return;
  }

  if (action === "block") {
    const block = await buildKnowledgeBlock(game, {});
    console.log(block || "(空 —— 没有经验也没有攻略)");
    return;
  }

  if (action === "guides") {
    const gs = await listGuides(game);
    if (!gs.length) { console.log("还没有攻略。用 add-guide 加一份。"); return; }
    for (const g of gs) console.log(`  · ${g.title}  ${g.source ? `[${g.source}]` : ""}  ${g.body.length} 字  (${g.file})`);
    console.log(`\n目录：${guideDir(game)}`);
    return;
  }

  const records = await loadRecords(game);
  const s = summarize(records);
  const lessons = deriveLessons(s);

  if (action === "lessons") {
    for (const l of lessons) console.log(`  [${l.confidence}] ${l.text}`);
    return;
  }

  if (action === "mistakes") {
    const rows = await loadMistakes(game);
    if (!rows.length) {
      console.log("  还没有避坑记录。跑一轮会自动积累：点不动的界面位置 / 误判重开 / 原地不动。");
      return;
    }
    const sm = summarizeMistakes(rows);
    console.log(`  坑记录 ${rows.length} 条 —— 死点 ${sm.deadSpots.length} 簇 / 误判重开 ${sm.restarts} 次 / 原地不动 ${sm.stall} 次`);
    console.log(`  文件    ${mistakePath(game)}`);
    const hints = deriveAvoidHints(sm);
    console.log("");
    console.log("  ── 提炼出的“别再犯”（会注入每步决策）──");
    if (!hints.length) console.log("  （样本还不足以上结论）");
    for (const h of hints) console.log(`  [${h.confidence}] ${h.text}`);
    return;
  }

  // ---- 总览 ----
  console.log("=".repeat(58));
  console.log(`  ${game} —— 知识体系`);
  console.log("=".repeat(58));
  console.log(`  经验库  ${expPath(game)}`);
  console.log(`  记录    ${records.length} 条（命 ${s.lives} / 升级 ${records.filter((r) => r.kind === "levelup").length}）`);
  console.log("");

  if (!s.lives) {
    console.log("  ── 还没有实战经验 ──");
    console.log("  跑一轮挂机就会自动积累：每死一条命写一条，含等级、存活时长、死因。");
  } else {
    console.log("  ── 生存 ──");
    console.log(`  死亡 / 存活    ${s.deaths} / ${s.survived}`);
    console.log(`  死前通常撑     ${mmss(s.medianDiedMs)}   （只算死掉的命，中位数）`);
    console.log(`  含苟活到收尾   ${mmss(s.medianLivedMs)}   （全部命，中位数；偏大会被截断影响）`);
    console.log(`  每条命净升级   ${s.avgLevelGain ?? "?"} 级`);

    const causes = Object.entries(s.causeCount).sort((a, b) => b[1] - a[1]);
    if (causes.length) {
      console.log("");
      console.log("  ── 死于谁 ──");
      const mx = causes[0][1];
      for (const [c, n] of causes) console.log(`  ${c.padEnd(8)} ${String(n).padStart(3)} 次  ${bar(n, mx)} ${Math.round((n / s.deaths) * 100)}%`);
    }

    const bands = Object.entries(s.byLevel);
    if (bands.length) {
      console.log("");
      console.log("  ── 按等级段看死因（策略真正要用的那一维）──");
      for (const [band, cs] of bands) {
        const row = Object.entries(cs).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c}×${n}`).join("  ");
        console.log(`  ${band.padEnd(8)} ${row}`);
      }
    }

    const sp = Object.entries(s.levelSpeed).sort((a, b) => Number(a[0]) - Number(b[0]));
    if (sp.length) {
      console.log("");
      console.log("  ── 升级速度 ──");
      for (const [to, v] of sp) console.log(`  升到 ${to} 级    ${mmss(v.medianMs).padEnd(10)} (${v.n} 次样本)`);
    }
  }

  console.log("");
  console.log("  ── 提炼出的结论（这些会被注入每步决策）──");
  for (const l of lessons) console.log(`  [${l.confidence}] ${l.text}`);

  const mrows = await loadMistakes(game);
  if (mrows.length) {
    const sm = summarizeMistakes(mrows);
    console.log("");
    console.log("  ── 避坑记忆（避免重复试错）──");
    console.log(`  坑记录 ${mrows.length} 条 —— 死点 ${sm.deadSpots.length} 簇 / 误判重开 ${sm.restarts} 次 / 原地不动 ${sm.stall} 次`);
    const hints = deriveAvoidHints(sm);
    if (!hints.length) console.log("  （样本还不足以上结论）");
    for (const h of hints) console.log(`  [${h.confidence}] ${h.text}`);
  }

  const gs = await listGuides(game);
  console.log("");
  console.log(`  ── 攻略 ${gs.length} 份 ──`);
  for (const g of gs) console.log(`  · ${g.title}  ${g.source ? `[${g.source}]` : ""}`);
  if (!gs.length) console.log("  （还没有。dsh 自己打出来的经验优先，攻略只是补充）");
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
