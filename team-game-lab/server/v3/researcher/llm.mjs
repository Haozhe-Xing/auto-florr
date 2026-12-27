// LLM 研究者：一个终端、一个 ar、若干回合。
// 每回合只做一件事：给一条 shell 命令，或写一个可编辑文件，或宣布结束。
//
// 两处照抄 GAB 的设计：
//   1) 回合开始时把账本实况塞给它（它自己 ar budget 也能看到，但不塞它就会忘）；
//   2) 一段会话聊完、额度还有、活没干完 → 开一段新会话，让它在同一个箱子里从 NOTES.md 接着干。
//      （这是 GAB 的 --restarts：研究者停下了不等于会话结束了。）
import fs from "node:fs";
import path from "node:path";
import { chat, parseJSON } from "../lib/gw.mjs";
import { sh, clip } from "../lib/sh.mjs";
import { EDITABLE, checkEditable } from "../lib/box.mjs";

const PROTOCOL = `
## 交互协议

你一次只能发一个动作。每次回复必须是一个 JSON 对象，不要有别的话：

{"cmd": "一条 shell 命令"}
{"write": {"path": "training/policy.mjs", "content": "……完整文件内容……"}}
{"done": true, "why": "一句话"}

- \`cmd\` 用于查看与跑实验。多条命令用 \`&&\` 连起来：\`ar run X --seconds 8 && ar wait X\` 一次发完。
- \`write\` 改文件，**整文件覆盖**，路径只能是 ${EDITABLE.join(" / ")}。
- 输出会被截到约 10KB。别一次打印太多，用 \`sed -n '1,60p'\` / \`grep -n\` 分段看。
- **不要自己写评测脚本。** \`ar check\` 末尾就有一局冒烟（只证明代码活着）；
  真实分数只能来自 \`ar eval NAME\`（公开练习）和会话结束后的私有种子评分。
  上一版研究者在这里卡了十个回合，一分没跑。
- **不要空转。** 想验证改动，就 \`ar run\` + \`ar wait\`，那是唯一能产出分数的动作。
- **eval 之后先反思再动手（Reflexion 纪律）**：拿到均分后，下一个动作必须是 (a) 把「分数→假设→改哪」写进
  NOTES.md，或 (b) 直接 write 改代码。没有假设、没有改动就重跑同一个实验，是行为克隆不是研究。
- **失败先修再跑（AI-Scientist-v2 纪律）**：命令失败后不许原样重跑——先修复或先诊断；同一方向连败 3 次
  就换方案。宿主会在你失败时强制注入纠错要求，别和它对抗。
- **你的现场已经铺在上下文里**：policy.mjs、train.mjs、configs/train.json、NOTES.md 全文都在上面。
  重复 \`cat\` 它们是在浪费回合；只有当你怀疑上面的内容过期时才 cat。仿真器源码也只在
  你确实要照它的实现写算法时再看（需要前向推演的游戏，光看规则文字往往不够）。
- **前 3 个动作之内必须出现一次 ar run。** 一直读文件是最贵的失败模式，上一版就栽在这。
- 第一段会话请按这个顺序：\`ar check\` → \`ar run smoke1 --seconds 8 --config configs/smoke.json && ar wait smoke1\` →
  \`ar eval smoke1\` → 再改代码、再上主实验。先把链路打通，再谈研究。
- 额度快没了、或已经做到最好，就 {"done": true}。
`;

function ledgerLine(st) {
  if (!st) return "";
  const runs = st.runs?.length ? st.runs.map((r) => `${r.name}(${r.state},${r.seconds}s)`).join(" ") : "无";
  const warn = st.edited === false
    ? "\n【警告】你还没改过 training/ 或 configs/ 里任何一行：现在跑的实验量的是起点，不是你的研究。下一步就该 write 一份你自己的策略。"
    : "";
  return `【账本实况】已花 ${st.spent.toFixed(0)}s / ${st.total}s，剩余 ${st.remaining.toFixed(0)}s；runs：${runs}；提交：${st.submission || "无"}${warn}`;
}

/** AI-Scientist-v2（arXiv:2504.08066 §3.2.1）四阶段门的轻量推断：
 *  宿主只看实况（有没有 eval 分数、额度剩多少），不做大模型判断。
 *  Stage1 初步验证 → Stage2/3 稳定调参与议程执行 → Stage4 收尾。 */
function stageLine(st, lastScore) {
  if (!st) return "";
  const left = st.remaining / Math.max(st.total, 1);
  if (!lastScore) {
    return "\n【阶段 1｜初步验证】目标只有一个：让一次 ar run 跑通、ar eval 拿到均分。本阶段不要做花哨改动——先有基线，再谈研究。";
  }
  if (left > 0.2) {
    return "\n【阶段 2-3｜调参 → 议程执行】已有基线。每轮只动一个变量，用更大的 --seconds 验证，并把「分数→假设→改哪」记进 NOTES.md；同一方向连续无效就换方向，不要在死路上堆回合。";
  }
  return "\n【阶段 4｜收尾】额度所剩无几：不再开新方向，eval 确认最好的 run，然后 ar submit + ar finalize。";
}

/** 一个回合的意图解析。优先 JSON；解析不了就退回"文件围栏"和"裸命令"两种自然写法。
 *  原因很实在：让模型把整段 JS 塞进 JSON 字符串里，转义和截断两头都会炸。 */
export function parseAction(text) {
  const j = parseJSON(text);
  if (j && (j.cmd || j.write || j.done)) return j;

  const s = String(text ?? "");
  // FILE: path  +  ```lang ... ```
  const m = s.match(/FILE:\s*([\w./-]+)\s*\n+```[a-zA-Z]*\n([\s\S]*?)```/);
  if (m) return { write: { path: m[1], content: m[2] } };
  // 只有围栏、前面提到过某个可编辑路径
  const f = s.match(/```[a-zA-Z]*\n([\s\S]*?)```/);
  if (f) {
    const guess = EDITABLE.find((p) => s.includes(p));
    if (guess) return { write: { path: guess, content: f[1] } };
  }
  // 裸命令：以 ar / node / ls / cat / sed / grep / head / wc 开头的一行
  const line = s.split("\n").map((x) => x.trim()).find((x) => /^(ar|node|ls|cat|sed|grep|head|tail|wc|python3|mkdir|cp|mv|rm)\b/.test(x));
  if (line) return { cmd: line };
  return null;
}

export async function llmResearcher({ box, sim, turns = 10, restarts = 2, wallMs = 60 * 60 * 1000, stats, onTurn, isClosed }) {
  const instructions = fs.readFileSync(path.join(box, "instructions.md"), "utf8");
  const brief = fs.readFileSync(path.join(box, "game_brief.md"), "utf8");

  // 工作现场直接铺在上下文里：三个可编辑文件 + 笔记。
  // 上一版实测：不预载，122B 会把整整一段会话（12 个回合）全花在 cat 同一批文件上。
  const site = () => {
    const rd = (p, cap = 6000) => {
      const f = path.join(box, p);
      return fs.existsSync(f) ? clip(fs.readFileSync(f, "utf8"), cap) : "(不存在)";
    };
    return [
      "## 你现在的现场（已为你读出，不用再 cat 这几个文件）",
      "### training/policy.mjs", "```js", rd("training/policy.mjs"), "```",
      "### training/train.mjs", "```js", rd("training/train.mjs", 5000), "```",
      "### configs/train.json", "```json", rd("configs/train.json", 1200), "```",
      "### NOTES.md", "```md", rd("NOTES.md", 2500), "```",
    ].join("\n");
  };

  const sysPrompt = () => [{ role: "system", content: instructions + "\n\n" + brief + "\n" + PROTOCOL + "\n" + site() }];
  const t0 = Date.now();
  let totalTurns = 0;

  for (let round = 0; round <= restarts; round++) {
    // 已经 finalize 过就别再起一段：broker 已关闭，后面每个动作都只会拿到 done-refused，
    // 白烧回合。实测 sort 会话第 3 段整段都是这个。
    if (round > 0 && isClosed?.()) break;
    if (Date.now() - t0 > wallMs) break;
    const st0 = stats?.();
    if (round > 0 && st0 && st0.remaining < 5) break; // 额度没了就不再开新会话

    const system = sysPrompt(); // 每段会话重建：上一段改过的文件要反映出来
    const history = [];
    let dry = 0;
    let lastCmd = null;
    let lastScore = null;
    // Reflexion（arXiv:2303.11366）：eval 出分后，宿主在下一个回合注入"反思要求"，
    // 直到它做出一次 write（记笔记或改代码）才解除。宿主兜底，不指望模型自觉。
    let reflect = null;
    // AI-Scientist-v2（arXiv:2504.08066）借来的纠错优先：debug_prob=1.0（失败先修，不许头铁重跑）、
    // max_debug_depth=3（连败 3 次强制放弃该方向，换新方案）。
    let failStreak = 0;
    let lastFailedCmd = null;

    // 新一段会话的开场：同一个箱子，接 NOTES.md 继续
    if (round > 0) {
      const notes = fs.readFileSync(path.join(box, "NOTES.md"), "utf8");
      history.push({
        cmd: "(宿主：上一段会话已结束，这是新的一段)",
        out: `${ledgerLine(st0)}\n\nNOTES.md 现状：\n${clip(notes, 3000)}`,
      });
    }

    for (let k = 1; k <= turns; k++) {
      if (Date.now() - t0 > wallMs) break;
      const st = stats?.();
      const recent = history.slice(-4).map((h, i) => {
        const label = `— 动作 ${history.length - 4 + i + 1} —`;
        return `${label}\n$ ${h.cmd || h.write || "(none)"}\n${clip(h.out, 2400)}`;
      }).join("\n\n");
      const older = history.slice(0, -4).map((h) => `· ${(h.cmd || h.write || "").split("\n")[0].slice(0, 110)} → ${h.out.split("\n")[0].slice(0, 90)}`).join("\n");

      const pressure = (() => {
        if (!st) return "";
        const left = turns - k + 1;
        const idle = st.remaining > 0.45 * st.total && left <= 6;
        if (idle) return `\n【催】你只剩 ${left} 个回合、还有 ${st.remaining.toFixed(0)}s 没花。下一步必须是 \`ar run <名字> --seconds ${Math.floor(st.remaining * 0.8)}\` + \`ar wait\`；不要再用一个 10 秒的小 run 敷衍过去。`;
        if (lastCmd && st.remaining < 0.2 * st.total) return `\n【收尾】额度快见底（剩 ${st.remaining.toFixed(0)}s）：\`ar eval\` 你最好的那个 run，确认分数，然后 \`ar submit\` + \`ar finalize\`。`;
        return "";
      })();

      const reflectNote = (() => {
        if (!reflect) return "";
        const acted = history.slice(reflect.at).some((h) => String(h.cmd || "").startsWith("write "));
        if (acted) { reflect = null; return ""; } // 已经写过了（记笔记或改代码），反思义务解除
        return `\n【反思】刚才那次 eval 拿到均分 ${reflect.score}。下一个动作二选一：(a) write NOTES.md 记一条「分数→假设→改哪」；(b) 直接 write 改 training/ 或 configs/。没有假设、没有改动就不要再跑 eval 或重复 run。`;
      })();

      // AI-Scientist-v2 纠错优先：失败必须先修或先诊断，连败到上限就强制换方向
      const debugNote = (() => {
        if (!failStreak || !lastFailedCmd) return "";
        if (failStreak >= 3) {
          return `\n【放弃该方向】连续 ${failStreak} 次命令失败（最后一次：${lastFailedCmd.slice(0, 80)}）。下一个动作必须是 write：要么回退到上一个能跑通的版本，要么换一个全新方案（新 run 名）。不允许第 ${failStreak + 1} 次同类重试。`;
        }
        return `\n【纠错】上一条命令失败了（连败 ${failStreak}）。下一个动作二选一：(a) write 修复引发错误的代码；(b) 一条针对错误的诊断命令（看完整报错、ar check）。禁止直接重跑同一条命令。`;
      })();

      const user = [
        ledgerLine(st) + stageLine(st, lastScore) + pressure + reflectNote + debugNote,
        older ? `\n更早的动作（摘要）：\n${older}` : "",
        recent ? `\n最近的动作与输出：\n${recent}` : "\n（还没有动作。第一条就 ar check。）",
        `\n第 ${round + 1} 段会话 / 第 ${k} 个回合（本段上限 ${turns}，总累计 ${totalTurns}）。输出下一个动作的 JSON。`,
      ].filter(Boolean).join("\n");

      let res;
      try {
        res = await chat({ messages: [...system, { role: "user", content: user }], max_tokens: 4200, temperature: 0.2 });
      } catch (e) {
        history.push({ cmd: "(网关错误)", out: String(e.message || e).slice(0, 300) });
        continue;
      }
      totalTurns++;

      let act = parseAction(res.text);
      if (!act) {
        dry++;
        history.push({ cmd: "(输出无法解析成动作)", out: clip(res.text, 400) });
        if (dry >= 3) break;
        continue;
      }
      dry = 0;
      // 漏掉的回合：模型有时会一口气写两段，取第一个动作即可
      if (Array.isArray(act)) act = act[0]; // eslint-disable-line

      if (act.done) {
        if (st && st.remaining > 5) {
          // 还有额度就想收工：不许。这正是"会话必须留有可用额度就继续"的那条规则。
          history.push({ cmd: "(拒绝 done)", out: `还有 ${st.remaining.toFixed(0)}s 没花：不能在这里收工。把额度花在一次有意义的实验上（ar run ... --seconds ...）。` });
          onTurn?.({ k, ms: res.ms, act: "done-refused" });
          continue;
        }
        onTurn?.({ k, ms: res.ms, act: "done" });
        return { turns: totalTurns, rounds: round + 1 };
      }

      if (act.write && act.write.path) {
        const p = act.write.path;
        if (!EDITABLE.includes(p)) {
          history.push({ cmd: `write ${p}`, out: `拒绝：${p} 不在可编辑列表（${EDITABLE.join(", ")}）` });
          continue;
        }
        fs.mkdirSync(path.dirname(path.join(box, p)), { recursive: true });
        fs.writeFileSync(path.join(box, p), String(act.write.content ?? ""));
        // 写完立刻校验（免费的），把结论直接回给它——别让它再花两个回合 cat 自己刚写的文件
        const chk = await checkEditable(box, sim);
        const verdict = chk.ok
          ? `写入 ${String(act.write.content).length} 字节，校验通过：参数量 ${chk.nParams}，冒烟一局得分 ${chk.smoke?.score ?? "?"}（${chk.smoke?.steps ?? "?"} 步）。下一步该 ar run 了。`
          : `写入 ${String(act.write.content).length} 字节，但校验失败：\n  ${chk.problems.join("\n  ")}`;
        history.push({ cmd: `write ${p}`, out: verdict.slice(0, 800) });
        onTurn?.({ k, ms: res.ms, act: "write", path: p, out: verdict.split("\n")[0].slice(0, 120) });
        continue;
      }

      if (act.cmd) {
        const cmdStr = String(act.cmd);
        const repeats = history.slice(-3).filter((h) => h.cmd === cmdStr).length;
        if (repeats >= 2) {
          history.push({ cmd: cmdStr, out: `拒绝执行：这条命令你刚连发过 ${repeats + 1} 次、结果一样。换一件事做——要么改代码（write），要么用更大的 --seconds 跑一次主实验，要么 submit 收尾。` });
          onTurn?.({ k, ms: res.ms, act: "repeat-refused" });
          continue;
        }
        const r = await sh(box, cmdStr, { timeout: 320000 });
        const out = clip([r.stdout, r.stderr].filter(Boolean).join("\n") || `(退出码 ${r.code}，无输出)`, 9000);
        lastCmd = cmdStr;
        history.push({ cmd: cmdStr, out });
        // 失败判定走保守口径：非零码且输出像报错才算（grep 无匹配退出码 1、无输出不算失败）
        const failed = r.code !== 0 && /traceback|error|exception|not found|不存在|失败|拒绝|panic|fatal/i.test(out);
        if (failed) { failStreak++; lastFailedCmd = cmdStr; }
        else if (r.code === 0) { failStreak = 0; }
        // Reflexion 触发点：eval 出分 → 下一回合注入反思要求
        const sm = String(r.stdout || "").match(/均分\s*(-?[\d.]+)/);
        if (cmdStr.includes("eval") && sm) {
          reflect = { score: sm[1], at: history.length };
          lastScore = { score: sm[1], cmd: cmdStr };
        }
        onTurn?.({ k, ms: res.ms, act: "cmd", cmd: String(act.cmd).slice(0, 70), code: r.code, out: String(r.stdout || "").split("\n").filter(Boolean).slice(0, 2).join(" / ").slice(0, 150) });
        continue;
      }

      history.push({ cmd: "(无法识别的动作)", out: clip(res.text, 400) });
    }

    // 段末交接：宿主把"这一段实际干了什么"写进 NOTES.md。
    // 模型常常整段都没写笔记，只靠它自己的 NOTES.md 交接会失忆——所以这里由宿主兜底。
    const st1 = stats?.();
    if (st1 && round < restarts) {
      const digest = history.filter((h) => h.cmd && !h.cmd.startsWith("(宿主")).slice(-8)
        .map((h) => `  - \`${h.cmd.replace(/\n/g, " ").slice(0, 90)}\` → ${h.out.split("\n")[0].slice(0, 80)}`)
        .join("\n");
      const runs = st1.runs?.length ? st1.runs.map((r) => `${r.name}=${r.state}/${r.seconds}s`).join(", ") : "无";
      const scoreLine = lastScore ? `\n- 本段最后一次实测：\`${lastScore.cmd.slice(0, 90)}\` → 均分 ${lastScore.score}。下一段开局先对着这个分数写假设，再动手。\n` : "";
      fs.appendFileSync(
        path.join(box, "NOTES.md"),
        `\n\n## 【宿主】第 ${round + 1} 段会话结束\n- ${ledgerLine(st1)}\n- runs：${runs}${scoreLine}\n- 上一段实际发过的命令：\n${digest}\n- **next**: policy.mjs / train.mjs / NOTES.md 的当前内容会直接出现在下一段会话的上下文里，不要再 cat 它们；第一件事就是 ar check 或 ar run。\n`
      );
      onTurn?.({ k: 0, ms: 0, act: `restart→${round + 2}` });
    }
  }
  return { turns: totalTurns, rounds: restarts + 1 };
}
