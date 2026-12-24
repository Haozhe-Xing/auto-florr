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

// 按攻略接入 mineflayer-pathfinder：A* 寻路 + 高液体代价 + 禁跑酷 + 安全下落。
// 不装/装不上时降级为传统按键控制，绝不拖垮主链路。
let pf = null;
let pfGoals = null;
let pfMovements = null;
let currentGoal = null;      // [x, y, z]
let pathResets = 0;
let pathfinderEnabled = false;
try {
  const mod = require('mineflayer-pathfinder');
  pf = mod;
  pfGoals = mod.goals || {};
  bot.loadPlugin(mod.pathfinder);
} catch (e) {
  pf = null;
  warn('pathfinder-unavailable', e);
}
bot.on('path_reset', () => { pathResets += 1; });
bot.on('goal_reached', () => { currentGoal = null; });

// Mineflayer 4.x 的 blockAt() 不直接提供 solid/liquid，需查 minecraft-data 注册表。
// bot.registry / bot.version 要等 login 后才有，必须运行时取，不能在模块加载时缓存。
function getMcData() {
  if (bot.registry && bot.registry.blocksByName) return bot.registry;
  try { return require('minecraft-data')(bot.version); } catch (e) { return null; }
}
function blockSolid(b) {
  if (!b) return false;
  if (typeof b.solid === 'boolean') return b.solid;
  // 26.1 registry 用 boundingBox / shapes 描述碰撞体，没有 solid 布尔字段
  const info = getMcData()?.blocksByName?.[b.name];
  return !!(info && (info.boundingBox === 'block' || (info.shapes && info.shapes.length)));
}
function blockLiquid(b) {
  if (!b) return false;
  if (typeof b.liquid === 'boolean') return b.liquid;
  return /(^|_)(water|lava|bubble_column)($|_)/i.test(b.name || '');
}

// 攻略三类出口：dry（干燥落脚点，最优先）> breath（可呼吸空间，中间目标）>
// passage（可通行水道，兜底脱离局部死路）。均避开 9 格内敌对生物。
function chooseExploreGoal(prefer) {
  if (!pf || !bot.entity || !getMcData()) return null;
  const Vec3 = bot.vec3 ? bot.vec3 : require('vec3');
  const p = bot.entity.position;
  const base = Math.floor(p.y);
  const hostile = /(zombie|skeleton|creeper|spider|enderman|witch|drowned)/i;
  const mobs = Object.values(bot.entities || {}).filter((e) =>
    e && e.position && e !== bot.entity && hostile.test(e.name || e.type || ''));
  const diag = { sampled: 0, nullBlock: 0, mob: 0, dry: 0, breath: 0, passage: 0 };
  const candidates = [];
  for (let dz = -20; dz <= 20; dz += 2) {
    for (let dx = -20; dx <= 20; dx += 2) {
      const dist = Math.hypot(dx, dz);
      if (dist < 4 || dist > 20) continue;
      const x = Math.floor(p.x) + dx;
      const z = Math.floor(p.z) + dz;
      let foot, head, ground;
      try {
        foot = bot.blockAt(new Vec3(x, base, z));
        head = bot.blockAt(new Vec3(x, base + 1, z));
        ground = bot.blockAt(new Vec3(x, base - 1, z));
      } catch (e) { diag.nullBlock += 1; continue; }
      diag.sampled += 1;
      if (!foot || !head || !ground || !foot.name || !head.name || !ground.name) {
        diag.nullBlock += 1; continue;
      }
      if (blockLiquid(head) || blockSolid(head)) continue;   // 头位必须可呼吸
      if (mobs.some((m) => Math.hypot(m.position.x - (p.x + dx),
                                      m.position.z - (p.z + dz)) < 9)) { diag.mob += 1; continue; }
      const dry = !blockLiquid(foot) && !blockSolid(foot) && !blockLiquid(ground) && blockSolid(ground);
      const breath = dry || (!blockSolid(foot) && !blockLiquid(foot) && blockSolid(ground));
      const passage = breath || !blockSolid(foot);
      if (!passage) continue;
      if (dry) diag.dry += 1;
      else if (breath) diag.breath += 1;
      else diag.passage += 1;
      let score = (dry ? 60 : breath ? 25 : 5) - Math.abs(dist - 12) * 0.8;
      if (prefer && (prefer[0] || prefer[1])) {
        const n = Math.hypot(prefer[0], prefer[1]) || 1;
        score += 14 * (dx * prefer[0] + dz * prefer[1]) / (n * dist);
      }
      candidates.push({ x, y: base, z, score, tier: dry ? 'dry' : breath ? 'breath' : 'passage' });
    }
  }
  if (!candidates.length) {
    warn('chooseExploreGoal', JSON.stringify(diag));
    return null;
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[Math.min(2, candidates.length - 1)];
}

// Movements 依赖 bot.registry 与已加载区块，必须在 spawn + waitForChunksToLoad 之后构造。
let chunksReady = false;
async function ensureChunks() {
  if (chunksReady) return true;
  try {
    if (typeof bot.waitForChunksToLoad === 'function') {
      await Promise.race([
        bot.waitForChunksToLoad(),
        new Promise((resolve) => setTimeout(resolve, 8000)),
      ]);
    }
    chunksReady = true;
  } catch (e) { warn('waitForChunksToLoad', e); }
  return chunksReady;
}

function initPathfinder() {
  if (!pf || !bot.pathfinder || pathfinderEnabled) return;
  try {
    pfMovements = new pf.Movements(bot);
    pfMovements.canDig = true;           // 攻略：允许挖穿软方块/树叶，走出密林与口袋地形
    pfMovements.allowParkour = false;    // 不跑酷跳崖
    pfMovements.maxDropDown = 3;         // 限制安全下落高度
    pfMovements.liquidCost = 4;          // 攻略数值：提高液体代价，优先干燥落脚点
    pfMovements.allowSprinting = true;
    bot.pathfinder.setMovements(pfMovements);
    bot.pathfinder.thinkTimeout = 8000;
    pathfinderEnabled = true;
  } catch (e) {
    pf = null;
    pathfinderEnabled = false;
    warn('pathfinder-movements', e);
  }
}

function checkGoalReached() {
  if (!currentGoal || !bot.entity) return;
  const p = bot.entity.position;
  if (Math.hypot(p.x - currentGoal[0], p.z - currentGoal[2]) < 2.5) {
    try { bot.pathfinder.stop(); } catch (e) { warn('goal.stop', e); }
    currentGoal = null;
  }
}

function setExploreGoal(prefer, force) {
  if (!pf || !pfGoals.GoalNear || !pathfinderEnabled) return null;
  checkGoalReached();
  if (currentGoal && !force) return currentGoal;
  const g = chooseExploreGoal(prefer);
  if (!g) return null;
  try {
    bot.pathfinder.setGoal(new pfGoals.GoalNear(g.x, g.y, g.z, 2), true);
    currentGoal = [g.x, g.y, g.z];
  } catch (e) {
    warn('setExploreGoal', e);
    return null;
  }
  return currentGoal;
}

let readySent = false;
let viewerPort = 38000 + (process.pid % 5000);
let viewerStarted = false;
let botDead = false;   // bot 断开后 fail-fast：后续命令一律立即返回 error，不再等超时

function markBotDead(tag, e) {
  if (botDead) return;
  botDead = true;
  warn(tag, e);
  send({ type: 'error', message: 'Mineflayer bot 已断开' + (e ? '：' + errText(e) : '') });
}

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
bot.once('spawn', () => {
  markReady();
  // 攻略：导航前确保目标区域区块已加载，避免选不到干燥落脚点。
  ensureChunks().then(initPathfinder);
});
bot.on('end', () => markBotDead('bot-end'));
bot.on('error', (e) => markBotDead('bot-error', e));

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

let renderDisabled = null;   // 环境性失败：永久缓存原因，避免每步重复等待 Chrome 超时
let renderFailures = 0;      // 暂时性失败：允许重试，累计到阈值才永久禁用
const RENDER_MAX_FAILURES = 3;
// 环境性：本机缺少依赖/组件，重试无意义；暂时性：服务抖动/截图超时/内容为空，可恢复。
const RENDER_ENV_MARKERS = ['Chrome', 'canvas', 'prismarine-viewer', '未找到'];
const RENDER_TRANSIENT_MARKERS = ['服务未就绪', '超时', '内容为空'];

function isEnvRenderFailure(reason) {
  const s = String(reason || '');
  return RENDER_ENV_MARKERS.some((k) => s.includes(k));
}

function noteRenderFailure(reason) {
  if (isEnvRenderFailure(reason)) {
    renderDisabled = reason;
    return;
  }
  // 暂时性（含未列出的未知原因）先重试，不立即永久禁用。
  renderFailures += 1;
  if (renderFailures >= RENDER_MAX_FAILURES) renderDisabled = reason;
}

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
  checkGoalReached();
  const p = bot.entity ? bot.entity.position : { x: 0, y: 0, z: 0 };
  const base = Math.floor(p.y);
  const Vec3 = bot.vec3 ? bot.vec3 : require('vec3');
  const blocks = [];
  for (let dz = -4; dz <= 4; dz++) {
    for (let dx = -4; dx <= 4; dx++) {
      // y=+1 是齐头障碍（一格高的墙/树干），必须采样，否则示意图看起来像可通行空气。
      for (const dy of [-1, 0, 1]) {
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
    pathfinder: {
      enabled: pathfinderEnabled,
      navigating: !!currentGoal,
      goal: currentGoal,
      resets: pathResets,
    },
  };
}

function clampPitch(v) { return Math.max(-1.55, Math.min(1.55, v)); }

async function handle(msg) {
  const id = msg.id;
  // bot 已断开：control/look/jump/chat/state/render 立即回 error，不再空等到超时。
  // stop 仍允许，保证退出时能正常回收进程。
  if (botDead && msg.type !== 'stop') {
    send({ type: 'error', id, message: 'Mineflayer bot 已断开，无法执行命令' });
    return;
  }
  switch (msg.type) {
    case 'explore': {
      // 攻略：由 A* 寻路器主导移动，模型只给方向偏好；避免持续按 W 顶墙。
      await ensureChunks();
      initPathfinder();
      const prefer = Array.isArray(msg.prefer) ? msg.prefer : null;
      const force = !!msg.force;
      const g = pathfinderEnabled ? setExploreGoal(prefer, force) : null;
      send({ type: 'exploreResult', id, ok: !!g,
             goal: g, enabled: pathfinderEnabled, resets: pathResets });
      break;
    }
    case 'repath': {
      // 攻略脱困阶梯第 1 级：先真停旧路径，再重新规划，而不是立刻盲跳。
      await ensureChunks();
      initPathfinder();
      if (pathfinderEnabled) {
        try { bot.pathfinder.stop(); } catch (e) { warn('repath.stop', e); }
        currentGoal = null;
      }
      const prefer = Array.isArray(msg.prefer) ? msg.prefer : null;
      const g = pathfinderEnabled ? setExploreGoal(prefer, true) : null;
      send({ type: 'repathResult', id, ok: !!g, goal: g, enabled: pathfinderEnabled });
      break;
    }
    case 'control': {
      const state = msg.state && typeof msg.state === 'object' ? msg.state : {};
      // A* 导航期间不把模型的 WASD 长按直接覆盖到物理控制位，避免顶墙打断寻路；
      // jump/sneak/sprint 仍保留给脱困阶梯与模型微调。
      const keys = pathfinderEnabled && currentGoal
        ? ['jump', 'sneak', 'sprint']
        : ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
      for (const key of keys) {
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
        renderFailures = 0;        // 成功一次即清零，暂时性失败确实可恢复
        send({ type: 'renderResult', id, ok: true, path: String(msg.path) });
      } catch (e) {
        const reason = errText(e);
        warn('render', e);
        noteRenderFailure(reason); // 环境性永久禁用；暂时性最多重试 3 次
        fail(id, reason);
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
  catch (e) { warnSend('bad-json', e); return; }   // warnSend 已发一条 error，不再重复
  Promise.resolve(handle(msg)).catch((e) => warnSend('handle', e));
});
rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
