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
function errText(e) { return String(e && e.message ? e.message : e).split('\n')[0].slice(0, 300); }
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
const voxelPath = path.resolve('voxel/voxel.js');
const useVoxel = fs.existsSync(voxelPath) && fs.existsSync(path.join(os.homedir(),'.minecraft/versions/26.1/26.1.jar'));
if (!useVoxel) try { viewerFactory = require('prismarine-viewer').mineflayer; }
catch (e) { viewerFactory = null; warn('viewer-require', e); }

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
  try { bot.pathfinder.stop(); } catch (e) { warn('trueStop.stop', e); }
  try { bot.pathfinder.setGoal(null); } catch (e) { warn('trueStop.setGoal', e); }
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

const isLog = name => /_log$/.test(name) && !name.startsWith('stripped_');
function woodCount() {
  return bot.inventory.items().filter(i => isLog(i.name)).reduce((n,i) => n+i.count, 0);
}

async function digVisible(block) {
  const current = bot.blockAtCursor(4.5);
  if(current && current.position.equals(block.position) && current.name===block.name)
    return bot.dig(current,'ignore');
  return bot.dig(block,true,'raycast');
}
const skippedDrops = new Set();
function nextDrop() {
  return bot.nearestEntity(e=>e.name==='item' && !skippedDrops.has(e.id) &&
    e.position.distanceTo(bot.entity.position)<8 && isLog(e.getDroppedItem()?.name||''));
}
async function harvestWood() {
  await ensureChunks();
  initPathfinder();
  const pos = bot.entity.position;
  if (!bot.blockAt(pos)) return { phase: 'loading' };
  if (!pathfinderEnabled) return { phase: 'no-pathfinder' };
  const logs = woodCount();
  const move = (p, phase, range) => {
    bot.pathfinder.setGoal(new pfGoals.GoalNear(p.x, p.y, p.z, range));
    return { phase, logs, target: [p.x,p.y,p.z] };
  };
  const drop=nextDrop();
  if(drop) {
    const attempt=move(drop.position.floored(),'pickup',0);
    const start=pos.clone(), life=revision;
    for(let i=0;i<12;i++) {
      await bot.waitForTicks(4);
      if(life!==revision || fleeing) return {phase:'refresh',logs:woodCount()};
      if(woodCount()>logs || !bot.entities[drop.id]) {
        bot.pathfinder.setGoal(null);
        return {...attempt,before:logs,logs:woodCount(),phase:woodCount()>logs?'collected':'drop-gone'};
      }
    }
    if(bot.entity.position.distanceTo(start)>.5) return attempt;
    bot.pathfinder.setGoal(null);
    skippedDrops.add(drop.id);
    return {...attempt,phase:'skip-stalled-drop'};
  }
  const ids = bot.registry.blocksArray.filter(b => isLog(b.name)).map(b => b.id);
  const trees = bot.findBlocks({ matching: ids, maxDistance: 48, count: 64 })
    .filter(p => !(p.x === Math.floor(pos.x) && p.z === Math.floor(pos.z) && p.y < pos.y));
  for (const p of trees) {
    const b = bot.blockAt(p);
    if (!b || !bot.canDigBlock(b)) continue;
    // Trace to the block centre, including the near face of neighbouring logs.
    const eye = pos.offset(0, bot.entity.eyeHeight || 1.62, 0);
    const ray = p.offset(0.5, 0.5, 0.5).minus(eye);
    const hit = bot.world.raycast(eye, ray.normalize(), 4.5);
    if (!hit) continue;
    if (!hit.position.equals(p)) {
      if (hit.name.endsWith('_leaves') && bot.canDigBlock(hit)) {
        bot.pathfinder.setGoal(null);
        await digVisible(hit);
        return { phase: 'clear-leaves', logs, block: hit.name };
      }
      continue;
    }
    bot.pathfinder.setGoal(null);
    await digVisible(b);
    await bot.waitForTicks(12);
    return { phase: 'dig', block: b.name, before: logs, logs: woodCount() };
  }
  if (trees.length) return move(trees[0], 'approach', 1);
  return { phase: 'search', logs, target: setExploreGoal(null, true) };
}

let readySent = false;
let viewerPort = 38000 + (process.pid % 5000);
let viewerStarted = false;
let botDead = false;   // bot 断开后 fail-fast：后续命令一律立即返回 error，不再等超时
let shuttingDown = false;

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
// Wait for spawn so pose and inventory are available.
bot.once('spawn', () => {
  markReady();
  // 攻略：导航前确保目标区域区块已加载，避免选不到干燥落脚点。
  ensureChunks().then(initPathfinder);
});
bot.on('end', () => { if (!shuttingDown) markBotDead('bot-end', '连接已结束'); });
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
  if (useVoxel) {
    await ensureChunks();
    require(voxelPath)(bot,outPath);
    return;
  }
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

let woodMode=false, revision=0, frameRevision=0, fleeing=false, lastEscape=0;
bot.on('death',()=>{revision++; fleeing=false;});
bot.on('physicsTick',()=>{
  if(!woodMode || !pathfinderEnabled || bot.health<=0 || Date.now()-lastEscape<800) return;
  const danger=bot.nearestEntity(e=>/^(zombie|husk|drowned|skeleton|creeper|spider|witch|zombie_villager)$/.test(e.name) &&
      e.position.distanceTo(bot.entity.position)<7);
  if(!danger) {
    if(fleeing) { bot.pathfinder.setGoal(null); fleeing=false; }
    return;
  }
  const pos=danger.position;
  lastEscape=Date.now();
  if(!fleeing) revision++;
  fleeing=true;
  bot.pathfinder.setGoal(new pfGoals.GoalInvert(new pfGoals.GoalNear(pos.x,pos.y,pos.z,10)));
});
function woodStatus() {
  const logs = woodCount(), aim = bot.blockAtCursor(4.5)?.name || 'air';
  const ids = bot.registry.blocksArray.filter(b=>isLog(b.name)).map(b=>b.id);
  const tree = bot.findBlocks({matching:ids,maxDistance:32,count:8})
    .find(p=>!(p.x===Math.floor(bot.entity.position.x)&&p.z===Math.floor(bot.entity.position.z)&&p.y<bot.entity.position.y));
  const drop = nextDrop();
  return {logs,aim,fleeing,health:bot.health,drop:!!drop,nearest:tree ? Object.values(tree.minus(bot.entity.position.floored())) : null};
}
async function actWood(a) {
  if(fleeing || frameRevision!==revision || bot.health<=0)
    return {source:'safety-assist',phase:fleeing?'evade':'refresh',logs:woodCount()};
  if (nextDrop())
    return {source:'pickup-assist',...await harvestWood()};
  const keys = (a.keys_33ms||[]).flat().map(k=>String(k).toLowerCase());
  const dx = Number(a.mouse?.dx)||0, dy = Number(a.mouse?.dy)||0;
  const map = {w:'forward',s:'back',a:'left',d:'right',space:'jump',lshift:'sneak',lctrl:'sprint'};
  const moves=keys.filter(k=>map[k]);
  const attack=keys.includes('lb');
  if(!attack && !moves.length && !dx && !dy)
    return {source:'idle-assist',...await harvestWood()};
  if(bot.pathfinder) bot.pathfinder.setGoal(null);
  const before=woodCount();
  if(dx||dy) await bot.look(bot.entity.yaw-dx*0.00262,clampPitch(bot.entity.pitch-dy*0.00262),true);
  if(moves.length) {
    try {
      for(const k of moves) bot.setControlState(map[k],true);
      await bot.waitForTicks(4);
    } finally { bot.clearControlStates(); }
  }
  if(attack) {
    const b=bot.blockAtCursor(4.5);
    if(b && isLog(b.name) && bot.canDigBlock(b) && !(b.position.y<bot.entity.position.y &&
       b.position.x===Math.floor(bot.entity.position.x)&&b.position.z===Math.floor(bot.entity.position.z))){
      await digVisible(b);
      await bot.waitForTicks(12);
      return {source:'lumine2',phase:'dig',block:b.name,before,logs:woodCount()};
    }
    return {source:'aim-assist',...await harvestWood()};
  }
  return {source:'lumine2',phase:moves.length?'move':'look',before,logs:woodCount()};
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
    case 'wood': {
      try {
        send({ type: 'woodResult', id, ...await actWood(msg.action||{}) });
      } catch (e) {
        if (/Block not in view|Digging aborted|digging cancelled/i.test(errText(e)) && !botDead) {
          if(!fleeing && bot.health>0 && pathfinderEnabled) {
            const pos=bot.entity.position.floored();
            bot.pathfinder.setGoal(new pfGoals.GoalInvert(new pfGoals.GoalNear(pos.x,pos.y,pos.z,1)));
          }
          send({type:'woodResult',id,source:'reposition-assist',phase:'reposition',logs:woodCount()});
        } else send({ type: 'woodResult', id, phase: 'failed', reason: errText(e) });
      }
      break;
    }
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
      // 攻略脱困阶梯第 1 级：先真停旧路径（stop + setGoal(null) + 清控制位），
      // 再用同一个 goal 对象重设，而不是立刻盲跳或换新目标导致 GoalChanged。
      await ensureChunks();
      initPathfinder();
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
        woodMode=!!msg.wood;
        await renderHeadless(String(msg.path));
        frameRevision=revision;
        renderFailures = 0;        // 成功一次即清零，暂时性失败确实可恢复
        send({ type: 'renderResult', id, ok: true, path: String(msg.path), wood: msg.wood ? woodStatus() : null });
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
