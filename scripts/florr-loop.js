#!/usr/bin/env node
/**
 * florr-loop.js —— 常驻闭环：让本地 VLM 真的去玩一个网页游戏（florr.io）
 *
 * 与「一次性 headless 会话」的根本区别：
 *   循环节奏由**本脚本**控制，模型只负责单步决策。
 *   之前两次尝试（36min / 18min 零产出）就是因为让模型在一次会话里自由循环而挂死。
 *
 * 关键能力：
 *   - Playwright keyboard.down/up  → 真正「按住」方向键（dsh-tool-computer 只能 tap）
 *   - 可见 Chrome + 持久化 profile → 过 Cloudflare 机器人校验（headless 必被拦）
 *   - 单一浏览器实例 + 硬性步数/时间上限 + SIGINT 急停
 *
 * 用法：
 *   node scripts/florr-loop.js --probe-only        # 只加载页面并报告状态（不烧 VLM）
 *   node scripts/florr-loop.js --steps 20          # 跑 20 步决策
 *   node scripts/florr-loop.js --model qwen2.5vl:3b --steps 30
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

// ---------------------------------------------------------------- 参数
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const flag = (name) => process.argv.includes('--' + name);

const BASE = process.env.LOCAL_API_BASE || 'http://openmac-studio.taila46635.ts.net:3000/v1';
const KEY = process.env.LOCAL_API_KEY || '';
const MODEL = arg('model', 'qwen3.5-122b');
const URL_ = arg('url', 'https://florr.io');
const NICK = arg('nickname', 'DSH');
const STEPS = parseInt(arg('steps', '20'), 10);
const HOLD_MS = parseInt(arg('hold-ms', '900'), 10);
const CF_WAIT_MS = parseInt(arg('cf-wait', '45000'), 10);
const MAX_WALL_MS = parseInt(arg('max-ms', '300000'), 10);
const PROBE_ONLY = flag('probe-only');
const HEADLESS = flag('headless'); // 默认可见（过 Cloudflare）
const OUT = arg('out', path.join(__dirname, '..', 'florr-runs', String(Date.now())));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 依赖解析
// playwright-core 装在 dsh 的 web profile 依赖树里；本机没下载 Playwright 自带 Chromium，
// 但 provider 用 channel:'chrome' 直接拉起系统 Google Chrome，所以无需下载。
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    path.join(os.homedir(), '.dsh/profiles/web/node_modules/playwright-core'),
    'playwright-core'
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (_) { /* try next */ }
  }
  throw new Error('找不到 playwright-core。请设 PLAYWRIGHT_PATH 指向它');
}

// ---------------------------------------------------------------- VLM
async function askVision(pngBase64, prompt, maxTokens = 220) {
  const body = {
    model: MODEL,
    max_tokens: maxTokens,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + pngBase64 } }
      ]
    }]
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    const txt = json?.choices?.[0]?.message?.content ?? '';
    return String(txt).trim();
  } finally { clearTimeout(timer); }
}

const SCHEMA = `Reply with ONLY one JSON object, no prose, no markdown:
{"state":"cloudflare|menu|loading|playing|dead|unknown",
 "character":{"x":<int 0-1280>,"y":<int 0-800>},
 "action":"move|click|attack|none",
 "dir":"" or one of w,a,s,d,wa,wd,sa,sd",
 "target":{"x":<int>,"y":<int>},
 "hold_ms":<int 100-4000>,
 "note":"<=12 words"}`;

function parseAction(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (_) {
    try { return JSON.parse(m[0].replace(/,\s*}/g, '}').replace(/'/g, '"')); } catch (_2) { return null; }
  }
}

// ---------------------------------------------------------------- 输入
const KEYMAP = { w: 'w', a: 'a', s: 's', d: 'd' };

async function holdKeys(page, dir, ms) {
  const keys = String(dir || '').split('').map((c) => KEYMAP[c]).filter(Boolean);
  if (!keys.length) { await sleep(Math.min(ms, 500)); return []; }
  for (const k of keys) await page.keyboard.down(k);
  await sleep(ms);
  for (const k of keys.slice().reverse()) await page.keyboard.up(k);
  return keys;
}

// ---------------------------------------------------------------- 主流程
async function main() {
  if (!KEY) { console.error('[FATAL] LOCAL_API_KEY 未设置'); process.exit(2); }
  const { chromium } = loadPlaywright();
  fs.mkdirSync(OUT, { recursive: true });

  // 独立的持久化 profile：既能保留 Cloudflare cookie，又完全不碰用户自己的 Chrome 资料
  const profileDir = path.join(os.homedir(), '.dsh', 'florr-chrome-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  console.log(`[cfg] model=${MODEL} url=${URL_} steps=${STEPS} headless=${HEADLESS} out=${OUT}`);

  const ctx = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: HEADLESS,
    viewport: { width: 1280, height: 800 },
    args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check']
  });

  const page = ctx.pages()[0] || (await ctx.newPage());
  const started = Date.now();
  let stopped = false;
  const log = [];
  let step = 0;

  const onSig = () => { console.log('\n[E-STOP] 收到中断，正在收尾…'); stopped = true; };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const shot = async (tag) => {
    const p = path.join(OUT, `${String(step).padStart(3, '0')}-${tag}.png`);
    await page.screenshot({ path: p });
    return p;
  };

  try {
    console.log('[nav] 打开 ' + URL_);
    await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('[warn] goto: ' + e.message));

    // ---- 阶段 1：等 Cloudflare / 加载
    let state = 'unknown';
    const cfDeadline = Date.now() + CF_WAIT_MS;
    while (Date.now() < cfDeadline && !stopped) {
      const title = await page.title().catch(() => '');
      const hasCanvas = await page.evaluate(() => !!document.querySelector('canvas')).catch(() => false);
      await shot('wait');
      if (title && !/just a moment|attention required|checking/i.test(title) && (hasCanvas || true)) {
        if (!/just a moment/i.test(title)) { state = hasCanvas ? 'menu-or-playing' : 'menu'; break; }
      }
      console.log(`  …等待 CF/加载 (title="${title}" canvas=${hasCanvas})`);
      await sleep(2500);
    }
    console.log('[nav] 阶段1 完成, 初步状态=' + state);

    if (PROBE_ONLY) {
      const png = await shot('probe');
      const desc = await askVision(
        fs.readFileSync(png).toString('base64'),
        'Describe this page in <=25 words: is it a Cloudflare challenge, a game menu, or live gameplay? Name visible buttons/text.'
      );
      console.log('[probe] VLM: ' + desc);
      console.log('[probe] 截图: ' + png);
      return;
    }

    // ---- 阶段 2：决策循环（节奏由脚本控制）
    while (step < STEPS && !stopped && Date.now() - started < MAX_WALL_MS) {
      step++;
      const t0 = Date.now();
      const png = await shot('step');
      const b64 = fs.readFileSync(png).toString('base64');

      let raw = '';
      try { raw = await askVision(b64, `You are playing the browser game florr.io.\n${SCHEMA}`); }
      catch (e) { console.log(`[step ${step}] VLM 失败: ${e.message}`); await sleep(1000); continue; }

      const act = parseAction(raw);
      const dt = Date.now() - t0;
      if (!act) {
        console.log(`[step ${step}] 解析失败 (${dt}ms): ${raw.slice(0, 120)}`);
        log.push({ step, ms: dt, parse: 'fail', raw: raw.slice(0, 300) });
        await sleep(600);
        continue;
      }

      let applied = 'none';
      if (act.action === 'move' && act.dir) {
        const keys = await holdKeys(page, act.dir, Math.min(Math.max(act.hold_ms || HOLD_MS, 100), 4000));
        applied = 'hold:' + keys.join('');
      } else if (act.action === 'click' && act.target) {
        await page.mouse.click(act.target.x, act.target.y);
        applied = `click(${act.target.x},${act.target.y})`;
      } else if (act.action === 'attack') {
        await page.mouse.down(); await sleep(150); await page.mouse.up();
        applied = 'attack';
      } else {
        await sleep(400);
      }

      console.log(`[step ${step}] ${dt}ms state=${act.state} act=${act.action}${act.dir ? '/' + act.dir : ''} ${applied} | ${act.note || ''}`);
      log.push({ step, ms: dt, state: act.state, action: act.action, dir: act.dir, applied, note: act.note, shot: png });
    }
  } finally {
    const summary = {
      model: MODEL, url: URL_, steps: step, wall_ms: Date.now() - started,
      stopped_by: stopped ? 'signal' : (step >= STEPS ? 'step-limit' : 'time-limit'),
      log
    };
    fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log('\n[done] 步数=' + step + ' 用时=' + ((Date.now() - started) / 1000).toFixed(1) + 's 结果目录=' + OUT);
    await ctx.close().catch(() => {});
  }
}

main().catch((e) => { console.error('[FATAL] ' + (e && e.stack || e)); process.exit(1); });
