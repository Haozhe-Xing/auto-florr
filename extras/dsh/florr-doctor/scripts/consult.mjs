// florr-doctor / consult.mjs —— 拿证据去问 dsh 自己的大模型，换回一张"药方"。
//
// 走 auto-model 而不是自己连模型：那层已经解决了"并发打爆 / 单模型限流 / 失败冷却换下一个 /
// 空回复算失败"这一堆事，我们不该再写一遍（也不该绕过它直连单点）。
//
// 分工（这是本文件最该被理解的一点）：
//   模型负责 —— 看画面和日志，判断**出了什么事**、**该用哪味药**、为什么。
//   我们负责 —— 阈值之类的**数字**（measure.mjs 算）、**能不能做**（catalog.review 审）、
//                做了之后**有没有好**（doctor.mjs 验）。
// 让模型顺手给出 tol=12 这种数字是这套设计里最大的诱惑，必须顶住。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { renderCatalog, renderForbidden, review, ACTION_IDS } from "./catalog.mjs";

const execFileP = promisify(execFile);
const CALL_SH = `${process.env.HOME}/.dsh/skills/auto-model/scripts/call.sh`;

/** 从模型的一坨输出里抠出 JSON。
 *  模型爱加 ```json 围栏、爱在前后寒暄，所以：先找围栏，再找第一个 { 到最后一个 }。 */
export function extractJson(text) {
  const s = String(text || "");
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const cand = fenced ? fenced[1] : s;
  const i = cand.indexOf("{");
  const j = cand.lastIndexOf("}");
  if (i < 0 || j <= i) return null;
  try {
    return JSON.parse(cand.slice(i, j + 1));
  } catch {
    // 常见毛病：尾部多了逗号、或者用了中文引号
    try {
      // 中英文逗号都要处理：模型两种都会写。踩过只处理了「，」，
      // 结果 "params":{},} 这种最常见的尾部逗号照样解析失败。
      return JSON.parse(cand.slice(i, j + 1).replace(/[,，]\s*([}\]])/g, "$1").replace(/[“”]/g, '"'));
    } catch {
      return null;
    }
  }
}

export function buildPrompt(ctx) {
  const { symptoms, stats, recent, knobs, history } = ctx;
  const sym = symptoms.length
    ? symptoms.map((s) => `  · [${s.id}｜严重度 ${s.severity}｜置信 ${s.confidence}] ${s.evidence}`).join("\n")
    : "  （检测器没有报出症状）";

  return `你是 florr.io 挂机脚本的**值班医生**。这一轮跑下来是这样：

## 检测到的症状
${sym}

## 本轮统计
事件数 ${stats.events}，决策 ${stats.decisions} 次，其中在局内 ${(stats.ingameRatio * 100).toFixed(0)}%。
画面分布：${JSON.stringify(stats.screens)}
点「开始」${stats.menuClicks} 次，进入对局 ${stats.lifeStarts} 次，重开 ${stats.reloads} 次，
点了没反应 ${stats.clickIneffective} 次，跳过点击 ${stats.clickSkipped} 次，
模型失败 ${stats.vlmFail} 次，步骤异常 ${stats.stepError} 次。

## 最近几条事件
${(recent || []).slice(-12).map((e) => "  " + JSON.stringify(e).slice(0, 200)).join("\n")}

## 当前关键旋钮
${JSON.stringify(knobs, null, 1)}

## 以前试过的药（**别再重复开**）
${(history || []).length ? history.map((h) => `  · ${h.action} ${JSON.stringify(h.params || {})} → ${h.result}`).join("\n") : "  （还没试过）"}

## 你能开的药（**只能从这里选**）
${renderCatalog()}

## 绝对禁止（想都别想，只能升级给人）
${renderForbidden()}

## 输出要求
只输出一个 JSON，不要任何解释文字：
{"diagnosis":"一句话说清出了什么事","action":"<药典里的 id>","params":{...},"confidence":0到1,"rationale":"为什么选这味药、预期看到什么变化"}

## 几条硬规矩
1. action 必须是这几个之一：${ACTION_IDS.join(", ")}。
2. **不要编数字**。阈值/容差这类值不要自己给 —— 需要标定就选 recalibrate_panel_tol，数值由程序用真实帧算。
3. 证据不足就选 noop_observe。宁可不动，也不要为了显得有用而乱动。
4. 看到「步骤抛异常」这类代码缺陷，选 escalate —— 运行时调参修不了代码 bug。
5. 症状被标了 lowValue（比如老是速死）通常不值得下药，选 noop_observe。
6. 以前试过没成的药**不要再来一次**。`;
}

/**
 * 会诊一次。
 * @param ctx  { symptoms, stats, recent, knobs, history, images?: [path] }
 * @param opts { dryRun, timeoutMs }
 * @returns { ok, prescription, raw, why }
 */
export async function consult(ctx, opts = {}) {
  const prompt = buildPrompt(ctx);
  const args = ["--prompt", prompt, "--json"];
  for (const img of (ctx.images || []).slice(0, 3)) args.push("--image", img);

  // 干跑也要返回**同形状**的处方（占位成 noop_observe）。
  // 踩过：早期干跑只回 {dryRun:true}，下游 `rx.action` 直接炸在 undefined 上 ——
  // 一条"只是想看看提示词长什么样"的调试路径不该因为没有处方就崩掉。
  if (opts.dryRun) {
    return {
      ok: true, dryRun: true, prompt, args,
      prescription: { action: "noop_observe", params: { rounds: 2 }, diagnosis: "干跑：只生成提示词，不下药", rationale: "", confidence: 0 },
    };
  }

  let stdout = "";
  try {
    const r = await execFileP("bash", [CALL_SH, ...args], {
      maxBuffer: 8 << 20,
      timeout: opts.timeoutMs || 180000,
      env: { ...process.env },
    });
    stdout = r.stdout || "";
  } catch (e) {
    // call.sh 非 0 退出时 stdout 里通常还是有内容的，尽量用上
    stdout = String(e?.stdout || "");
    if (!stdout) return { ok: false, why: `调模型失败：${String(e?.message || e).slice(0, 200)}` };
  }

  // call.sh --json 输出的是它自己的信封，正文在 result 里
  let payload = null;
  try {
    const env = JSON.parse(stdout);
    payload = env.result ?? env.text ?? env.output ?? stdout;
  } catch {
    payload = stdout;
  }

  const parsed = extractJson(typeof payload === "string" ? payload : JSON.stringify(payload));
  if (!parsed) {
    return { ok: false, why: "模型没给出能解析的 JSON —— 当作「不知道」处理，这一轮不动。", raw: String(payload).slice(0, 400) };
  }

  const prescription = {
    action: String(parsed.action || "").trim(),
    params: parsed.params && typeof parsed.params === "object" ? parsed.params : {},
    diagnosis: String(parsed.diagnosis || "").slice(0, 500),
    rationale: String(parsed.rationale || "").slice(0, 500),
    confidence: Number(parsed.confidence) || 0,
  };

  const v = review(prescription);
  if (!v.ok) {
    // 模型开了不该开的药 → 不执行，但把它的诊断留下来（诊断可能是对的）
    return { ok: false, rejected: v.why, prescription, diagnosis: prescription.diagnosis, raw: null };
  }

  return { ok: true, prescription, raw: null };
}

/** 拿不到模型时的兜底：宁可不动，也不猜。 */
export function fallbackPrescription(why) {
  return { ok: true, prescription: { action: "noop_observe", params: { rounds: 2 }, diagnosis: why, rationale: "模型不可用，不做无根据的改动", confidence: 0 } };
}
