#!/usr/bin/env node
// auto-model / auto-call.mjs —— 命令行直接问模型，走调度器（限并发 + 看压力 + 失败切换）。
//
// 用法：
//   auto-call.mjs --image shot.png --prompt "这是什么界面？"
//   auto-call.mjs --prompt "1+1=?" --json          # 纯文本（不带图）
//   auto-call.mjs --image a.png --image b.png --prompt "比较这两张" --json
//
// 说明：key 从环境变量 LOCAL_API_KEY 取（不落盘、不写进配置）。

import fs from "node:fs/promises";
import path from "node:path";
import { createRouter } from "./router.mjs";

const argv = process.argv.slice(2);
const get = (flag, multi = false) => {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) out.push(argv[i + 1]);
  }
  if (multi) return out.filter(Boolean);
  return out.length ? out[out.length - 1] : undefined;
};
const has = (flag) => argv.includes(flag);

const SELF_DIR = path.dirname(new URL(import.meta.url).pathname);
const SKILL_DIR = path.dirname(SELF_DIR);

const images = get("--image", true);
const prompt = get("--prompt") ?? "";
const providersPath = get("--providers") || path.join(SKILL_DIR, "providers.json");
const concurrency = Number(get("--concurrency") || 0) || undefined;

if (!prompt && images.length === 0) {
  console.error("用法: auto-call.mjs --image <png> --prompt <文本> [--json]");
  process.exit(2);
}

const cfg = JSON.parse(await fs.readFile(providersPath, "utf8"));
const key = process.env.LOCAL_API_KEY || cfg.key;

async function callOnce(entry) {
  const content = [];
  for (const img of images) {
    const b64 = (await fs.readFile(img)).toString("base64");
    content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } });
  }
  content.push({ type: "text", text: prompt });

  const res = await fetch(`${entry.api}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: entry.model,
      messages: [{ role: "user", content }],
      max_tokens: entry.maxTokens || cfg.maxTokens || 200,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  // 空回复也算失败 —— 不然调度器会以为这个模型是好的，一直用它
  if (!text || !String(text).trim()) throw new Error("空回复");
  return String(text);
}

const router = createRouter(cfg, concurrency ? { maxConcurrency: concurrency } : {});
try {
  const { result, entry, attempts } = await router.run(callOnce);
  if (has("--json")) {
    console.log(JSON.stringify({ text: result, model: entry.model, key: entry.key, attempts, stats: router.stats() }, null, 2));
  } else {
    process.stderr.write(`[auto-model] 使用 ${entry.key}（第 ${attempts} 次尝试）\n`);
    console.log(result);
  }
} catch (err) {
  console.error("[auto-model] 全部模型都失败：", err.message);
  process.exit(1);
}
