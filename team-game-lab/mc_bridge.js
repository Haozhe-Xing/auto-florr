'use strict';
/*
 * Mineflayer bridge：stdin JSON 行命令 → bot API；stdout 只输出 JSON 行。
 *
 * 视觉输入：prismarine-viewer 在 localhost 起一个无界面渲染服务，
 * 再用本机 Chrome 的 --headless=new 离屏截图 bot 第一人称视角到 PNG。
 * 不打开可见浏览器窗口、不启动 Minecraft 客户端、不占用用户键鼠/桌面。
 * 渲染不可用时采用体素视图，仍失败才由 Python 侧合成状态示意图。
 */
const mineflayer = require('mineflayer');
const { BotRenderer } = require('./mc_render');
const { voxelFrame } = require('./mc_voxel');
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

const bot = mineflayer.createBot({ host, port, username });

// 按攻略接入 mineflayer-pathfinder：A* 寻路 + 高液体代价 + 禁跑酷 + 安全下落。
// 不装/装不上时降级为传统按键控制，绝不拖垮主链路。
let pf = null;
let pfGoals = null;
let pfMovements = null;
let currentGoal = null;      // [x, y, z]
let activeGoalObj = null;    // 同一个 Goal 对象：脱困重设时复用，避免 GoalChanged 拒绝
let pathResets = 0;
let pathfinderEnabled = false;

// 攻略策略（autoplay-guides / mc_guide_refresh.py 自动刷新）热读取。
// 文件变化后由 Python 侧发 policy 命令重载，或下一轮新进程自动读取。
const POLICY_PATH = arg('policy', path.join(os.homedir(), '.dsh/team-game/app/guides/mc_guide_policy.json'));
let guidePolicy = {};
function loadGuidePolicy() {
  try {
    const raw = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
    const out = {};
    for (const r of raw.rules || []) {
      if (!r || !r.name || !r.config || typeof r.config !== 'object') continue;
      out[r.name] = Object.assign(out[r.name] || {}, r.config);
    }
    guidePolicy = out;
  } catch (e) { guidePolicy = {}; }
  return guidePolicy;
}
loadGuidePolicy();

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
bot.on('goal_reached', () => { currentGoal = null; activeGoalObj = null; });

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
// 攻略「目标被实心方块包围 / 能挖不等于能爬」：按策略多层向上搜索出口，
// 避免 bot 落入地下坑后只扫当前 y 层导致 0 候选、连续原地卡死。
function chooseExploreGoal(prefer) {
  if (!pf || !bot.entity || !getMcData()) return null;
  const Vec3 = bot.vec3 ? bot.vec3 : require('vec3');
  const p = bot.entity.position;
  const base = Math.floor(p.y);
  const cfg = guidePolicy.escapeRepath || {};
  const layers = Array.isArray(cfg.searchLayers) ? cfg.searchLayers : [0, 1, 2, 3, -1, -2];
  const preferHigherY = cfg.preferHigherY !== false;
  const hostile = /(zombie|skeleton|creeper|spider|enderman|witch|drowned)/i;
  const mobs = Object.values(bot.entities || {}).filter((e) =>
    e && e.position && e !== bot.entity && hostile.test(e.name || e.type || ''));
  const diag = { sampled: 0, nullBlock: 0, mob: 0, dry: 0, breath: 0, passage: 0, dig: 0 };
  const candidates = [];
  const digFallback = [];
  for (const dy of layers) {
    const y = base + dy;
    for (let dz = -16; dz <= 16; dz += 2) {
      for (let dx = -16; dx <= 16; dx += 2) {
        const dist = Math.hypot(dx, dz);
        if (dist < 4 || dist > 16) continue;
        const x = Math.floor(p.x) + dx;
        const z = Math.floor(p.z) + dz;
        let foot, head, ground;
        try {
          foot = bot.blockAt(new Vec3(x, y, z));
          head = bot.blockAt(new Vec3(x, y + 1, z));
          ground = bot.blockAt(new Vec3(x, y - 1, z));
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
        if (!passage) {
          // 兜底：周围全实心时选最近的可呼吸空气格，交给 A* canDig 挖穿出来
          if (dy >= -1 && dy <= 2 && dist <= 8) {
            digFallback.push({ x, y, z, score: -dist - Math.abs(dy) * 2, tier: 'dig', dy });
          }
          continue;
        }
        if (dry) diag.dry += 1;
        else if (breath) diag.breath += 1;
        else diag.passage += 1;
        let score = (dry ? 60 : breath ? 25 : 5) - Math.abs(dist - 12) * 0.8
          + (preferHigherY ? dy * 8 : 0);
        if (prefer && (prefer[0] || prefer[1])) {
          const n = Math.hypot(prefer[0], prefer[1]) || 1;
          score += 14 * (dx * prefer[0] + dz * prefer[1]) / (n * dist);
        }
        candidates.push({ x, y, z, score, tier: dry ? 'dry' : breath ? 'breath' : 'passage', dy });
      }
    }
    // 早停：当前层已有足够干燥落脚点就不必继续扫更高/更低层，避免每步上千次 blockAt
    if (candidates.filter((c) => c.tier === 'dry').length >= 12) break;
  }
  if (!candidates.length && digFallback.length) {
    diag.dig = digFallback.length;
    digFallback.sort((a, b) => b.score - a.score);
    warn('chooseExploreGoal.digFallback', JSON.stringify(diag));
    return digFallback[0];
  }
  if (!candidates.length) {
    warn('chooseExploreGoal', JSON.stringify(diag));
    return null;
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[Math.min(2, candidates.length - 1)];
}

// 以机器人所在区块的实际方块读数为准。空气是有效读数，未知位置不能当空气。
// 限时等待，不依赖完整的 5×5 区块范围（低视距服务器可能永远无法满足）。
let spawned = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function localBlocksReady() {
  if (!spawned || !bot.entity || botDead || shuttingDown) return false;
  try {
    const p = bot.entity.position.floored();
    return [-1, 0, 1].every(dy => !!bot.blockAt(p.offset(0, dy, 0))?.name);
  } catch (_) { return false; }
}
async function ensureChunks() {
  const deadline = Date.now() + 8000;
  while (!localBlocksReady()) {
    if (Date.now() >= deadline || botDead || shuttingDown) return false;
    await delay(100);
  }
  return true;
}

// 背包里可用来垫 1×1 塔的整方块（排除矿石/贵重方块）
function scaffoldItemIds() {
  try {
    const allow = /(^|_)(dirt|coarse_dirt|podzol|cobblestone|stone|oak_planks|spruce_planks|birch_planks|sandstone|gravel|netherrack|deepslate)($|_)/i;
    return (bot.inventory ? bot.inventory.items() : [])
      .filter((it) => it && it.name && allow.test(it.name))
      .map((it) => it.id);
  } catch (e) { return []; }
}

function initPathfinder(force) {
  if (!pf || !bot.pathfinder || (pathfinderEnabled && !force)) return;
  try {
    const m = guidePolicy.movements || {};
    pfMovements = new pf.Movements(bot);
    pfMovements.canDig = m.canDig !== false;         // 允许挖穿软方块/树叶，走出密林与口袋地形
    pfMovements.digCost = Number(m.digCost ?? 4);
    pfMovements.placeCost = Number(m.placeCost ?? 12); // 抬高垫方块代价，避免下坡乱垫
    pfMovements.allow1by1towers = m.allow1by1towers !== false;
    pfMovements.dontMineUnderFallingBlock = m.dontMineUnderFallingBlock !== false;
    pfMovements.allowParkour = m.allowParkour === true;
    pfMovements.maxDropDown = Number(m.maxDropDown ?? 3);
    pfMovements.liquidCost = Number(m.liquidCost ?? 4);
    pfMovements.allowSprinting = m.allowSprinting !== false;
    const scaffolds = scaffoldItemIds();
    if (scaffolds.length) pfMovements.scafoldingBlocks = scaffolds;
    bot.pathfinder.setMovements(pfMovements);
    bot.pathfinder.thinkTimeout = Number(m.thinkTimeout ?? 8000);
    bot.pathfinder.tickTimeout = Number(m.tickTimeout ?? 40);
    bot.pathfinder.searchRadius = Number(m.searchRadius ?? 192);
    pathfinderEnabled = true;
  } catch (e) {
    pf = null;
    pathfinderEnabled = false;
    warn('pathfinder-movements', e);
  }
}

// 攻略：pathfinder.stop() 会真停（清 stopPathing/stateGoal/path/控制位），
// 再 setGoal(null) 确保清干净；卡住时不能只喊 stop 等高通节点。
function trueStopPathing() {
  try { bot.pathfinder?.stop(); } catch (e) { warn('trueStop.stop', e); }
  try { bot.pathfinder?.setGoal(null); } catch (e) { warn('trueStop.setGoal', e); }
  for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']) {
    try { bot.setControlState(k, false); } catch (e) { warn('trueStop.control', e); }
  }
}

// 攻略：脱困重设必须用同一个 goal 对象，换对象会被 lib/goto.js 判 GoalChanged 拒绝
function restartGoal() {
  if (!activeGoalObj || !bot.pathfinder) return false;
  try {
    bot.pathfinder.setGoal(activeGoalObj, true);
    return true;
  } catch (e) {
    warn('restartGoal', e);
    return false;
  }
}

function checkGoalReached() {
  if (!currentGoal || !bot.entity) return;
  const p = bot.entity.position;
  if (Math.hypot(p.x - currentGoal[0], p.z - currentGoal[2]) < 2.5) {
    try { bot.pathfinder.stop(); } catch (e) { warn('goal.stop', e); }
    currentGoal = null;
    activeGoalObj = null;
  }
}

function setExploreGoal(prefer, force) {
  if (!pf || !pfGoals.GoalNear || !pathfinderEnabled) return null;
  checkGoalReached();
  if (currentGoalExists() && !force) return currentGoal;
  const g = chooseExploreGoal(prefer);
  if (!g) return null;
  try {
    activeGoalObj = new pfGoals.GoalNear(g.x, g.y, g.z, 2);
    bot.pathfinder.setGoal(activeGoalObj, true);
    currentGoal = [g.x, g.y, g.z];
  } catch (e) {
    activeGoalObj = null;
    warn('setExploreGoal', e);
    return null;
  }
  return currentGoal;
}
function currentGoalExists() { return !!(currentGoal && activeGoalObj); }

let readySent = false;
let renderer;
let botDead = false;   // bot 断开后 fail-fast：后续命令一律立即返回 error，不再等超时
let deaths = 0;
let awaitingRespawn = false;

function markBotDead(tag, e) {
  if (botDead) return;
  botDead = true;
  warn(tag, e);
  send({ type: 'error', message: 'Mineflayer bot 已断开' + (e ? '：' + errText(e) : '') });
}

function markReady() {
  if (readySent) return;
  readySent = true;
  send({ type: 'ready' });
}
bot.once('login', markReady);
bot.on('death', () => {
  deaths++;
  awaitingRespawn = true;
  if (modelBusy) pauseControl();
});
bot.on('spawn', () => { awaitingRespawn = false; });
bot.once('spawn', () => {
  markReady();
  // 攻略：导航前确保目标区域区块已加载，避免选不到干燥落脚点。
  spawned = true;
  ensureChunks().then(ready => { if (ready) initPathfinder(); });
});
bot.on('end', () => markBotDead('bot-end'));
bot.on('error', (e) => markBotDead('bot-error', e));

let renderDisabled = null;   // 环境性失败：永久缓存原因，避免每步重复等待 Chrome 超时
let renderFailures = 0;      // 暂时性失败：允许重试，累计到阈值才永久禁用
const RENDER_MAX_FAILURES = 3;
// 环境性：本机缺少依赖/组件，重试无意义；暂时性：服务抖动/截图超时/内容为空，可恢复。
const RENDER_ENV_MARKERS = ['canvas', 'prismarine-viewer', 'puppeteer-core', '未找到 Chrome', 'Cannot find module'];
const RENDER_TRANSIENT_MARKERS = ['服务未就绪', '超时', '内容为空'];

function isEnvRenderFailure(reason) {
  const s = String(reason || '');
  if (RENDER_TRANSIENT_MARKERS.some((k) => s.includes(k))) return false;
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
  if (!renderer) renderer = new BotRenderer(bot, CHROME);
  try {
    await renderer.capture(outPath);
  } catch (e) {
    const failed = renderer;
    renderer = null;
    await failed.close();
    throw e;
  }
}

// {} 仅表示成功读取的空背包。数据缺失或尚未就绪时返回 null，不把手持物再加一遍。
function inventoryCounts() {
  try {
    const items = bot.inventory?.items();
    if (!Array.isArray(items)) return null;
    const counts = Object.create(null);
    for (const item of items) {
      if (typeof item?.name !== 'string' || !item.name ||
          !Number.isSafeInteger(item.count) || item.count <= 0) return null;
      counts[item.name] = (counts[item.name] || 0) + item.count;
      if (!Number.isSafeInteger(counts[item.name])) return null;
    }
    return counts;
  } catch (_) { return null; }
}

function aliveStatus() {
  if (awaitingRespawn || bot.isAlive === false) return false;
  return Number.isFinite(bot.health) ? bot.health > 0 : null;
}

function crosshairState() {
  try {
    const block = targetBlock();
    if (block === null) return { crosshair: null, crosshairReady: true };
    const { x, y, z } = block.position;
    if (block.name && [x, y, z].every(Number.isInteger)) {
      return { crosshair: { name: block.name, position: { x, y, z } }, crosshairReady: true };
    }
  } catch (_) { /* 未加载射线接口时仍可供原探索流程读取方块。 */ }
  return { crosshair: null, crosshairReady: false };
}

function worldState() {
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
    health: Number.isFinite(bot.health) ? bot.health : null,
    food: Number.isFinite(bot.food) ? bot.food : null,
    alive: aliveStatus(), deaths,
    inventory: inventoryCounts(),
    heldItem: bot.heldItem?.name || null,
    dimension: bot.game?.dimension ?? null,
    gameVersion: bot.version ?? null,
    worldName: bot.game?.levelName || bot.game?.worldName || null,
    ...crosshairState(),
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

// 只有显式选择模型直控才走这条分支；自由探索仍由 A* 负责。
const motion = { w: 'forward', s: 'back', a: 'left', d: 'right', space: 'jump',
                 shift: 'sneak', ctrl: 'sprint' };
const collectLogs = new Set(['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log',
                             'dark_oak_log', 'mangrove_log', 'cherry_log', 'pale_oak_log']);
const slots = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const faces = [[0,-1,0], [0,1,0], [0,0,-1], [0,0,1], [-1,0,0], [1,0,0]];
let generation = 0;
let modelBusy = false;

function pauseControl() {
  generation++;
  // pathfinder.stop() + setGoal(null) 会强制把位置移回方块中心。仅在有路线时使用，
  // 否则直控的短步会被每次收尾抵消。
  if (currentGoal || activeGoalObj || bot.pathfinder?.goal || bot.pathfinder?.isMoving?.()) {
    trueStopPathing();
  } else {
    bot.clearControlStates?.();
  }
  currentGoal = null;
  activeGoalObj = null;
  if (bot.targetDigBlock) bot.stopDigging();
  if (bot.usingHeldItem) bot.deactivateItem();
}

function targetBlock() {
  // Mineflayer 的某些版本在 yaw 或 pitch 为零时 blockAtCursor 会漏判。
  const { position, eyeHeight, yaw, pitch } = bot.entity;
  if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) throw Error('无效的机器人视角');
  const Vec3 = require('vec3');
  const dir = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch),
                       -Math.cos(yaw) * Math.cos(pitch));
  return bot.world.raycast(position.offset(0, eyeHeight || 1.62, 0), dir, 4.5);
}

function rightClick(issues) {
  const item = bot.heldItem;
  if (!item) { issues.push('RB: 手中无物品'); return; }
  if (!getMcData()?.blocksByName?.[item.name]) {
    bot.activateItem();
    return;
  }
  const block = targetBlock();
  const face = faces[block?.face];
  // forceLook:ignore 让指令同步发出，取消后绝不由异步转向补发一次放置。
  if (!face || !bot._placeBlockWithOptions) {
    issues.push('RB: 无有效放置面或当前版本不支持定向放置');
    return;
  }
  const Vec3 = require('vec3');
  return bot._placeBlockWithOptions(block, new Vec3(...face),
    { forceLook: 'ignore', swingArm: 'right' }).catch(e => issues.push('RB: ' + errText(e)));
}

function collectSatisfied(collect) {
  if (aliveStatus() !== true) throw Error('原木采集暂停：角色死亡或生命值不可读');
  const counts = inventoryCounts();
  if (counts === null) throw Error('原木采集暂停：背包不可读');
  return (counts[collect.item] || 0) >= collect.target;
}

async function digOne(first, issues, collect) {
  const b = targetBlock();
  // 仅对准同一原木或普通石头，且不破坏脚下支撑。禁止对朝向之外的方块盲挖。
  if (!first || !b || !first.position.equals(b.position) || first.name !== b.name ||
      (collect && b.name !== collect.item) ||
      !/^(?:stone|[a-z_]+_log)$/.test(b.name) || !bot.canDigBlock(b) ||
      b.position.y < Math.floor(bot.entity.position.y) || !(bot.digTime(b) <= 5000)) {
    issues.push('LB: 目标移动、不可达、非原木/石头或超出挖掘限制');
    return;
  }
  // 延迟拾取可能在本次挖掘中途才同步到背包，及时取消尚未完成的挖掘。
  let timer, interrupted = false;
  const inventory = collect && bot.inventory;
  function onInventoryUpdate() {
    try {
      if (!collectSatisfied(collect)) return;
    } catch (_) { /* 背包读数丢失同样要停止，外层会复查并报错。 */ }
    interrupted = true;
    if (bot.targetDigBlock) bot.stopDigging();
  }
  try {
    inventory?.on?.('updateSlot', onInventoryUpdate);
    await Promise.race([
      bot.dig(b, 'ignore'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('挖掘超时')), 5200); }),
    ]);
    return b.name;
  } catch (e) {
    if (!interrupted || !collectSatisfied(collect)) throw e;
    issues.push('采集目标已达成，取消挖掘');
    return null;
  } finally {
    clearTimeout(timer);
    inventory?.off?.('updateSlot', onInventoryUpdate);
    if (bot.targetDigBlock) bot.stopDigging();
  }
}

async function modelAction(msg) {
  const { keys, dx, dy, wheel, collect } = msg;
  if (!Array.isArray(keys) || keys.length > 6 ||
      keys.some(s => !Array.isArray(s) || s.length > 16 || s.some(k => typeof k !== 'string' || k.length > 24)) ||
      ![dx,dy,wheel].every(Number.isInteger) || Math.abs(dx) > 150 || Math.abs(dy) > 150 || Math.abs(wheel) > 10) {
    throw Error('无效直控动作');
  }
  const held = keys.length === 6 && keys.every(s => s.length === 1 && s[0] === 'lb');
  if (collect !== undefined) {
    if (!collect || !collectLogs.has(collect.item) || Object.keys(collect).length !== 2 ||
        !Number.isInteger(collect.target) || collect.target < 1 || collect.target > 64) {
      throw Error('无效原木采集目标');
    }
    if (wheel || (!held && keys.some(s => s.some(k => !Object.hasOwn(motion, k))))) {
      throw Error('原木采集仅允许转向、移动或连续六片左键挖掘');
    }
  }
  const turn = generation;
  let slices = 0;
  function check() {
    if (turn !== generation || botDead || shuttingDown) throw Error('直控已取消');
    if (!localBlocksReady()) throw Error('world_not_ready');
    return collect && collectSatisfied(collect);
  }
  const reached = () => ({ slices, targetReached: true, issues: ['采集目标已达成，取消剩余动作'] });
  if (check()) return reached();
  const issues = [];
  // Mineflayer 的 yaw 向左为正、pitch 向上为正，默认灵敏度每像素 0.15 度。
  const scale = 0.15 * Math.PI / 180;
  if (dx || dy) await bot.look(bot.entity.yaw - dx * scale, clampPitch(bot.entity.pitch - dy * scale), true);
  if (check()) return reached();
  if (wheel) bot.setQuickBarSlot(((bot.quickBarSlot - wheel) % 9 + 9) % 9);
  const hit = held ? targetBlock() : null;
  // 固定首次命中的方块，避免等待期间可变对象被世界更新覆盖。
  const first = hit && { name: hit.name, position: hit.position.offset(0, 0, 0) };
  if (collect && held && first?.name !== collect.item) {
    return { slices: 0, issues: ['LB: 准星未命中指定树种，跳过挖掘'] };
  }
  let previous = [], placing = null;
  for (const chunk of keys) {
    if (check()) return reached();
    for (const [k, v] of Object.entries(motion)) bot.setControlState(v, chunk.includes(k));
    if (previous.includes('rb') && !chunk.includes('rb') && bot.usingHeldItem) bot.deactivateItem();
    for (const key of new Set(chunk)) {
      if (previous.includes(key) || Object.hasOwn(motion, key)) continue;
      const slot = /^[1-9]$/.test(key) ? Number(key) - 1 : slots.indexOf(key);
      if (slot >= 0) bot.setQuickBarSlot(slot);
      else if (key === 'lb') bot.swingArm();
      else if (key === 'rb' && !placing) placing = rightClick(issues);
      else issues.push('不支持或冲突的按键: ' + key);
    }
    previous = chunk;
    await delay(33);
    slices++;
  }
  if (check()) return reached();
  bot.clearControlStates();
  if (bot.usingHeldItem) bot.deactivateItem();
  if (placing) await placing;
  const dug = held ? await digOne(first, issues, collect) : null;
  const targetReached = check();
  return { slices, dug, issues: [...new Set(issues)], targetReached };
}

async function handle(msg) {
  const id = msg.id;
  // bot 已断开：control/look/jump/chat/state/render 立即回 error，不再空等到超时。
  // stop 仍允许，保证退出时能正常回收进程。
  if (botDead && msg.type !== 'stop') {
    send({ type: 'error', id, message: 'Mineflayer bot 已断开，无法执行命令' });
    return;
  }
  let turn = generation;
  if (shuttingDown) return;
  if (modelBusy && !['pause', 'stop', 'state'].includes(msg.type)) {
    send({ type: 'error', id, message: '直控动作尚未结束' });
    return;
  }
  if (['explore', 'repath', 'state', 'render'].includes(msg.type)) {
    const readOnly = msg.type === 'state' && msg.readOnly;
    if (!localBlocksReady()) {
      // 进入未加载区块时先撤销旧动作，等待期间不沿旧路径盲走。
      if (!readOnly) pauseControl();
      turn = generation;
      const ready = await ensureChunks();
      if (generation !== turn || shuttingDown) {
        send({ type: 'cancelled', id, ok: false, reason: '控制已切换' });
        return;
      }
      if (!ready) {
        send({ type: 'error', id, message: 'world_not_ready: 脚下区块未就绪' });
        return;
      }
    }
    if (!readOnly) initPathfinder();
  }
  switch (msg.type) {
    case 'pause':
      pauseControl();
      send({ type: 'pauseResult', id, ok: true });
      break;
    case 'model': {
      modelBusy = true;
      try {
        pauseControl();
        const result = await modelAction(msg);
        send({ type: 'modelResult', id, ok: true, ...result });
      } catch (e) {
        send({ type: 'modelResult', id, ok: false, reason: errText(e) });
      } finally {
        modelBusy = false;
        pauseControl();
      }
      break;
    }
    case 'explore': {
      // 攻略：由 A* 寻路器主导移动，模型只给方向偏好；避免持续按 W 顶墙。
      const prefer = Array.isArray(msg.prefer) ? msg.prefer : null;
      const force = !!msg.force;
      const g = pathfinderEnabled ? setExploreGoal(prefer, force) : null;
      send({ type: 'exploreResult', id, ok: !!g,
             goal: g, enabled: pathfinderEnabled, resets: pathResets });
      break;
    }
    case 'repath': {
      // 攻略脱困阶梯第 1 级：先真停旧路径（stop + setGoal(null) + 清控制位），
      // 再用同一个 goal 对象重设，而不是立刻盲跳或换新目标导致 GoalChanged。
      const cfg = guidePolicy.escapeRepath || {};
      const reuse = cfg.reuseGoal !== false;
      let reused = false;
      if (pathfinderEnabled && cfg.trueStop !== false) {
        trueStopPathing();
        if (reuse && activeGoalObj) reused = restartGoal();
      } else if (pathfinderEnabled) {
        try { bot.pathfinder.stop(); } catch (e) { warn('repath.stop', e); }
      }
      const g = pathfinderEnabled && !reused
        ? setExploreGoal(Array.isArray(msg.prefer) ? msg.prefer : null, true)
        : currentGoal;
      send({ type: 'repathResult', id, ok: !!g, goal: g,
             enabled: pathfinderEnabled, reused, resets: pathResets });
      break;
    }
    case 'policy': {
      // 攻略自动刷新后热重载 Movements/脱困规则，不打断当前轮次
      loadGuidePolicy();
      if (pathfinderEnabled) {
        const saved = activeGoalObj;
        trueStopPathing();
        initPathfinder(true);
        if (saved) { activeGoalObj = saved; restartGoal(); }
      }
      send({ type: 'policyResult', id, ok: true, rules: Object.keys(guidePolicy) });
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
      // Python 已转为 Mineflayer 的弧度和符号，直接加到当前朝向。
      const yaw = Number(msg.yaw) || 0;
      const pitch = Number(msg.pitch) || 0;
      if (bot.entity) {
        try {
          await bot.look(bot.entity.yaw + yaw, clampPitch(bot.entity.pitch + pitch), true);
        } catch (e) { warn('look', e); }
      }
      break;
    }
    case 'jump': {
      try {
        bot.setControlState('jump', true);
        setTimeout(() => {
          if (turn !== generation) return;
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
        send({ type: 'renderResult', id, ok: true, mode: 'offscreen', path: String(msg.path) });
      } catch (e) {
        const reason = errText(e);
        if (!renderDisabled) {
          warn('render', e);
          noteRenderFailure(reason);
        }
        try {
          fs.writeFileSync(String(msg.path), voxelFrame(bot));
          send({ type: 'renderResult', id, ok: true, mode: 'voxel', path: String(msg.path), reason });
        } catch (fallback) {
          fail(id, reason + ' / 体素视图不可用: ' + errText(fallback));
        }
      }
      break;
    }
    case 'state':
      if (!msg.readOnly) checkGoalReached();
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
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { pauseControl(); } catch (e) { warn('pause', e); }
  try { bot.end(); } catch (e) { warn('shutdown', e); }
  const guard = setTimeout(() => process.exit(1), 3400);
  try {
    if (renderer) await renderer.close();
  } catch (e) { warn('renderer.close', e); }
  clearTimeout(guard);
  process.exit(0);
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
