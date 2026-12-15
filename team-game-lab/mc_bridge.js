'use strict';
/*
 * Mineflayer bridge：stdin JSON 行命令 → bot API；stdout 只输出 JSON 行。
 *
 * 视觉输入：prismarine-viewer 在 localhost 起一个无界面渲染服务，
 * 再用本机 Chrome 的 --headless=new 离屏截图 bot 第一人称视角到 PNG。
 * 不打开可见浏览器窗口、不启动 Minecraft 客户端、不占用用户键鼠/桌面。
 * 渲染不可用时返回 ok:false，由 Python 侧用结构化世界状态合成示意图。
 */
const mineflayer = require('mineflayer');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const host = arg('host', '127.0.0.1');
const port = parseInt(arg('port', '25565'), 10);
const username = arg('username', 'AutoPlayBot');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function fail(id, reason) {
  send({ type: id === undefined ? 'error' : 'renderResult', id, ok: false,
         reason: String(reason && reason.message ? reason.message : reason).slice(0, 300) });
}
function errText(e) { return String(e && e.message ? e.message : e).slice(0, 300); }
// 统一错误出口：只写 stderr，绝不污染 stdout 的 JSON 行协议
function warn(tag, e) {
  console.error('[bridge] ' + tag + ': ' + errText(e));
}
// 需要让 Python 侧知晓的失败才用它发 error JSON 行
function warnSend(tag, e) {
  warn(tag, e);
  send({ type: 'error', where: tag, message: errText(e) });
}

let viewerFactory = null;
try { viewerFactory = require('prismarine-viewer').mineflayer; }
catch (e) { viewerFactory = null; warn('viewer-require', e); }

const bot = mineflayer.createBot({ host, port, username });
let readySent = false;
let viewerPort = 38000 + (process.pid % 5000);
let viewerStarted = false;

function markReady() {
  if (readySent) return;
  readySent = true;
  if (viewerFactory) {
    try {
      viewerFactory(bot, { port: viewerPort, firstPerson: true, viewDistance: 2 });
      viewerStarted = true;
    } catch (e) {
      warn('viewer-start', e);
      send({ type: 'warn', message: 'viewer 启动失败: ' + errText(e) });
    }
  }
  send({ type: 'ready' });
}
bot.once('login', markReady);
bot.once('spawn', markReady);
bot.on('error', (e) => send({ type: 'error', message: String(e && e.message || e) }));

function httpAlive(url) {
  return new Promise((resolve) => {
    try {
      const http = require('http');
      const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.setTimeout(1500, () => { req.destroy(); resolve(false); });
      req.on('error', (e) => { warn('httpAlive.request', e); resolve(false); });
    } catch (e) { warn('httpAlive', e); resolve(false); }
  });
}

let renderDisabled = null;   // 渲染在本机不可用时缓存原因，避免每步重复等待 Chrome 超时

async function renderHeadless(outPath) {
  if (renderDisabled) throw new Error(renderDisabled);
  if (!viewerFactory || !viewerStarted) throw new Error('prismarine-viewer 不可用');
  if (!fs.existsSync(CHROME)) throw new Error('未找到 Chrome headless');
  const url = `http://127.0.0.1:${viewerPort}/`;
  if (!await httpAlive(url)) throw new Error('离屏渲染服务未就绪');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mcview-'));
  const args = [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', '--hide-scrollbars',
    '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
    `--user-data-dir=${profile}`, '--window-size=1280,720',
    '--virtual-time-budget=1800', `--screenshot=${outPath}`, url,
  ];
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(CHROME, args, { stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('headless 截图超时')); }, 12000);
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
    const st = fs.statSync(outPath);
    if (st.size < 2048) throw new Error('离屏截图内容为空');
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); }
    catch (e) { warn('render-cleanup-profile', e); }
  }
}

function worldState() {
  const p = bot.entity ? bot.entity.position : { x: 0, y: 0, z: 0 };
  const base = Math.floor(p.y);
  const Vec3 = bot.vec3 ? bot.vec3 : require('vec3');
  const blocks = [];
  for (let dz = -4; dz <= 4; dz++) {
    for (let dx = -4; dx <= 4; dx++) {
      for (const dy of [-1, 0]) {
        try {
          const b = bot.blockAt(new Vec3(Math.floor(p.x) + dx, base + dy, Math.floor(p.z) + dz));
          if (b && b.name) blocks.push({ x: dx, y: dy, z: dz, name: b.name });
        } catch (e) { warn('worldState.blockAt', e); }
      }
    }
  }
  const entities = [];
  for (const e of Object.values(bot.entities || {})) {
    if (!e.position || (e === bot.entity)) continue;
    const dx = e.position.x - p.x, dz = e.position.z - p.z;
    if (Math.abs(dx) > 10 || Math.abs(dz) > 10) continue;
    entities.push({ name: e.name || e.displayName || e.type || 'entity',
                    x: Math.round(dx), y: Math.round(e.position.y - base), z: Math.round(dz) });
  }
  return {
    pos: { x: p.x, y: p.y, z: p.z },
    health: bot.health === undefined ? 0 : bot.health,
    food: bot.food === undefined ? 0 : bot.food,
    yaw: bot.entity ? bot.entity.yaw : 0,
    pitch: bot.entity ? bot.entity.pitch : 0,
    blocks, entities,
  };
}

function clampPitch(v) { return Math.max(-1.55, Math.min(1.55, v)); }

async function handle(msg) {
  const id = msg.id;
  switch (msg.type) {
    case 'control': {
      const state = msg.state && typeof msg.state === 'object' ? msg.state : {};
      for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']) {
        try { bot.setControlState(key, !!state[key]); }
        catch (e) { warn('control.' + key, e); }
      }
      break;
    }
    case 'look': {
      // Python 的 pitch 采用屏幕符号（下移为负）；MC 协议 pitch 向下为正，这里取反。
      const yaw = Number(msg.yaw) || 0;
      const pitch = Number(msg.pitch) || 0;
      if (bot.entity) {
        try {
          bot.look(bot.entity.yaw + yaw, clampPitch(bot.entity.pitch - pitch), true);
        } catch (e) { warn('look', e); }
      }
      break;
    }
    case 'jump': {
      try {
        bot.setControlState('jump', true);
        setTimeout(() => {
          try { bot.setControlState('jump', false); }
          catch (e) { warn('jump.reset', e); }
        }, 60);
      } catch (e) { warn('jump', e); }
      break;
    }
    case 'chat':
      if (msg.text) {
        try { bot.chat(String(msg.text).slice(0, 200)); }
        catch (e) { warn('chat', e); }
      }
      break;
    case 'render': {
      try {
        await renderHeadless(String(msg.path));
        send({ type: 'renderResult', id, ok: true, path: String(msg.path) });
      } catch (e) {
        const reason = errText(e);
        warn('render', e);
        renderDisabled = reason;   // 环境性失败（如 Chrome 崩溃）不再每步重试
        send({ type: 'renderResult', id, ok: false, reason });
      }
      break;
    }
    case 'state':
      send({ type: 'stateResult', id, ok: true, data: worldState() });
      break;
    case 'stop':
      shutdown();
      break;
    default:
      break;
  }
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (bot.viewer && typeof bot.viewer.close === 'function') bot.viewer.close();
    bot.end();
  } catch (e) { warn('shutdown', e); }
  setTimeout(() => process.exit(0), 300);
}

const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); }
  catch (e) { warnSend('bad-json', e); send({ type: 'error', message: 'bad JSON line' }); return; }
  Promise.resolve(handle(msg)).catch((e) => warnSend('handle', e));
});
rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
