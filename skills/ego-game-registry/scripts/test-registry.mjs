// test-registry.mjs —— games.json 的纯数据校验（不需要浏览器、不需要网络）。
//
// 为什么值得单独测：注册表是**唯一真值**，换游戏只改这个文件、不动代码。
// 于是所有错误都表现为"数据写错了"，而数据错误的典型症状是**运行时静默失效**：
//   · 步骤 `type` 写错一个字母 → runSteps 只记一条 skip，那一步等于没执行
//   · 坐标写成 `[0.5, 44]`（忘了写成小数）→ 点飞了，且日志看着正常
//   · `retry.steps` 里漏了 `probe` → 挂死时不会触发重载，退化成"干等到天亮"
// 这些在真机上都要烧掉几十分钟才能反推出来，放在这里跑一次是**毫秒级**的。
//
// 用法： node test-registry.mjs
import { readFile } from "node:fs/promises";
import { existsSync as fsa, readFileSync } from "node:fs";

const __SKILLS_SELF = decodeURIComponent(new URL("../..", import.meta.url).pathname.replace(/\/$/, ""));   // 技能目录：相对自身定位，不再拼 ~/.workbuddy/skills
const S = __SKILLS_SELF;
const REG = `${S}/ego-game-registry`;
const { STEP_TYPES } = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const pixels = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const { registry, GAMES_PATH } = await import(`${REG}/scripts/registry.mjs`);

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const in01 = (v) => isNum(v) && v >= 0 && v <= 1;

// ─────────────────────────── 0. 文件与顶层
console.log("== 文件能读、顶层结构对 ==");
const raw = await readFile(GAMES_PATH, "utf8");
let doc = null;
try { doc = JSON.parse(raw); } catch (e) { /* 下面断言会报出来 */ }
ok(!!doc, "games.json 是合法 JSON");
ok(doc && doc.games && typeof doc.games === "object", "顶层有 games 对象");
ok(doc && typeof doc.$comment === "string", "顶层有 $comment 说明（坐标 0..1、时间 ms）");

// controls 的合法取值**从文件自带的 $controlsSchema 解析**，
// 这样"文档里允许的值"和"测试校验的值"不可能漂移。
const allowed = {};
for (const [k, v] of Object.entries(doc?.$controlsSchema || {})) {
  if (typeof v !== "string" || !v.includes("=")) continue;
  allowed[k] = v.split("|").map((s) => s.trim().split("=")[0].trim()).filter(Boolean);
}
ok(allowed.move?.includes("cursor") && allowed.attack?.includes("hold-lmb"),
  "$controlsSchema 能解析出取值白名单", JSON.stringify(allowed));

// ─────────────────────────── 1. 逐个游戏校验
const reg = await registry();
const names = Object.keys(reg.games || {});
ok(names.length > 0, "至少注册了一个游戏", names.join(","));

/** 递归校验步骤序列。返回 {types:Set, problems:[]} */
function checkSteps(steps, where) {
  const problems = [];
  const types = new Set();
  if (!Array.isArray(steps)) {
    problems.push(`${where} 不是数组`);
    return { types, problems };
  }
  steps.forEach((s, i) => {
    const at = `${where}[${i}]`;
    if (!s || typeof s !== "object") { problems.push(`${at} 不是对象`); return; }
    if (!STEP_TYPES.includes(s.type)) {
      problems.push(`${at}.type="${s.type}" 不在 runSteps 白名单（${STEP_TYPES.join("/")}）`);
      return;
    }
    types.add(s.type);

    if (s.type === "click") {
      if (!Array.isArray(s.at) || s.at.length !== 2) problems.push(`${at}.at 必须是 [fx,fy]`);
      else if (!s.at.every(in01)) problems.push(`${at}.at=${JSON.stringify(s.at)} 超出 0..1（写成像素了？）`);
      if (!s.label) problems.push(`${at} 缺 label（日志里要靠它认这一步）`);
    }
    if (s.type === "wait") {
      if (!isNum(s.ms) || s.ms <= 0) problems.push(`${at}.ms 必须是正数`);
    }
    if (s.type === "waitCanvas" || s.type === "waitFor" || s.type === "probe") {
      if (s.timeout !== undefined && (!isNum(s.timeout) || s.timeout <= 0)) problems.push(`${at}.timeout 必须是正数`);
      if (s.type === "waitFor" && !s.js) problems.push(`${at} 缺 js 表达式`);
    }
    if (s.type === "reload") {
      if (s.waitUntil !== undefined && !["commit", "domcontentloaded", "load"].includes(s.waitUntil))
        problems.push(`${at}.waitUntil="${s.waitUntil}" 不是合法值`);
    }
    if (s.type === "setStorage" || s.type === "ensureStorage") {
      const hasItems = s.items && Object.keys(s.items).length;
      const hasRemove = Array.isArray(s.remove) && s.remove.length;
      if (!hasItems && !hasRemove) problems.push(`${at} 既没 items 也没 remove，等于空操作`);
      if (s.type === "ensureStorage" && !s.settleMs) problems.push(`${at} 改了设置要重载，建议给 settleMs`);
    }
    if (s.type === "retry") {
      if (!isNum(s.times) || s.times < 1) problems.push(`${at}.times 必须 >= 1`);
      if (!Array.isArray(s.steps) || !s.steps.length) problems.push(`${at}.steps 不能为空`);
      const sub = checkSteps(s.steps, `${at}.steps`);
      sub.problems.forEach((p) => problems.push(p));
      sub.types.forEach((t) => types.add(t));
    }
  });
  return { types, problems };
}

/** 走遍 ui 段，把 `[x,y]` 数组和 `*X`/`*Y` 标量都验一遍范围。 */
function checkCoords(node, path, problems) {
  if (Array.isArray(node)) {
    if (node.length === 2 && node.every(isNum)) {
      if (!node.every(in01)) problems.push(`${path}=${JSON.stringify(node)} 超出 0..1`);
      return;
    }
    node.forEach((v, i) => checkCoords(v, `${path}[${i}]`, problems));
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith("$")) continue;
      // checkboxY: {名字: y} 这种"标量坐标映射"
      if (/Y$/.test(k) && v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(isNum)) {
        for (const [n2, y] of Object.entries(v)) if (!in01(y)) problems.push(`${path}.${k}.${n2}=${y} 超出 0..1`);
        continue;
      }
      if (/[XY]$/.test(k) && isNum(v)) { if (!in01(v)) problems.push(`${path}.${k}=${v} 超出 0..1`); continue; }
      checkCoords(v, `${path}.${k}`, problems);
    }
  }
}

for (const name of names) {
  const g = reg.games[name];
  console.log(`\n== ${name} ==`);

  // ---- 基础字段
  ok(typeof g.url === "string" && /^https?:\/\//.test(g.url), "url 是 http(s) 地址", String(g.url));
  ok(typeof g.canvas === "boolean", "canvas 是布尔");
  ok(isNum(g.loadMs) && g.loadMs > 0, "loadMs 是正数", String(g.loadMs));
  ok(Array.isArray(g.entry), "entry 是数组");

  // ---- 控制模型（取值必须来自 $controlsSchema）
  const c = g.controls || {};
  if (allowed.move) ok(allowed.move.includes(c.move), `controls.move 合法（${allowed.move.join("|")}）`, String(c.move));
  if (allowed.attack) ok(allowed.attack.includes(c.attack), `controls.attack 合法（${allowed.attack.join("|")}）`, String(c.attack));
  ok(typeof c.characterCentered === "boolean", "controls.characterCentered 是布尔");

  // ---- 入口步骤
  const { types, problems } = checkSteps(g.entry, "entry");
  ok(problems.length === 0, "entry 步骤全部合法", problems.slice(0, 3).join(" ; "));
  ok(types.has("waitCanvas"), "entry 有 waitCanvas（等画布出现）");

  // ---- ui 坐标
  const coordProblems = [];
  checkCoords(g.ui || {}, "ui", coordProblems);
  ok(coordProblems.length === 0, "ui 里所有坐标都在 0..1", coordProblems.slice(0, 3).join(" ; "));

  // ---- uiTargets：给模型看的"这个东西长什么样"，空字符串等于没写
  const targets = g.uiTargets || {};
  const badTargets = Object.entries(targets)
    .filter(([k, v]) => !k.startsWith("$") && (typeof v !== "string" || v.trim().length < 4))
    .map(([k]) => k);
  ok(badTargets.length === 0, "uiTargets 每条都有可读描述", badTargets.join(","));

  // ---- 指针/复活这类"硬依赖"必须在 uiTargets 里有描述
  for (const crit of ["menuStart", "deadRespawn"]) {
    if (g[crit] !== undefined || targets[crit] !== undefined) {
      ok(typeof targets[crit] === "string" && targets[crit].length > 4, `uiTargets.${crit} 有描述（自愈要靠它）`);
    }
  }
}

// ─────────────────────────── 2. florr.io：这轮加固的回归护栏
// 上一轮实测踩到：点完「以游客身份游玩」会**主线程挂死**卡在「连接中……」，
// 截图看着正常、点击全部失效。当时只能靠"模型连判 12 次 loading（≈5 分钟）"才发现。
// 下面这几条把"入口必须自带挂死恢复"和"改设置必须走 storage 而非点画布"钉住。
console.log("\n== florr.io：入口韧性 + 设置写入路径（本轮加固的护栏）==");
{
  const fl = reg.games["florr.io"];
  if (!fl) {
    ok(false, "florr.io 仍在注册表里");
  } else {
    const walk = (steps, acc = { types: new Set(), hasProbeInRetry: false }) => {
      for (const s of steps || []) {
        acc.types.add(s.type);
        if (s.type === "retry") {
          const sub = walk(s.steps, acc);
          if ((s.steps || []).some((x) => x.type === "probe")) acc.hasProbeInRetry = true;
          void sub;
        }
      }
      return acc;
    };
    const acc = walk(fl.entry);
    ok(acc.types.has("retry"), "entry 里有 retry（一次点不进去能自己重来）");
    ok(acc.hasProbeInRetry, "retry 里带 probe（挂死要能被判出来，否则退化成干等）");

    const realm = fl.ui?.realm;
    ok(!!realm, "ui.realm 存在（服务器设置的可复用描述）");
    if (realm) {
      ok(typeof realm.storageKey === "string" && realm.storageKey.length > 0, "realm.storageKey 有值");
      ok(realm.appliesAfterReload === true, "realm 标注了「改完必须重载才生效」");
      const okKeys = Object.keys(realm.options || {});
      const svKeys = Object.keys(realm.storageValues || {});
      ok(okKeys.length > 0 && okKeys.every((k) => svKeys.includes(k)),
        "realm.options 与 storageValues 的档位键一一对应", `${okKeys.join(",")} vs ${svKeys.join(",")}`);
      ok(Array.isArray(realm.regionsInWasm) && realm.regionsInWasm.length > 0, "realm 记了 wasm 里的真实节点名");
      ok(typeof realm.howToSet === "string" && realm.howToSet.includes("ensureStorage"),
        "realm.howToSet 明确指向 ensureStorage（不要点画布下拉）");
    }

    const sg = fl.ui?.settingsGame;
    ok(!!sg, "ui.settingsGame 存在（设置页控件坐标）");
    if (sg) {
      ok(Array.isArray(sg.realmBox), "settingsGame.realmBox 是坐标对");
      ok(Array.isArray(sg.realmListRows) && sg.realmListRows.length === 4, "settingsGame.realmListRows 有 4 行");
      ok(!!sg.checkboxY && Object.keys(sg.checkboxY).length > 0, "settingsGame.checkboxY 记了勾选框纵坐标");
      ok(typeof sg.$comment === "string" && sg.$comment.includes("悬停"),
        "settingsGame 记下了「选项行要先悬停再按下再微移」这个交互坑");
    }

    for (const k of ["settingsRealmBox", "settingsRealmRow", "settingsCheckbox"]) {
      ok(typeof fl.uiTargets?.[k] === "string" && fl.uiTargets[k].length > 4, `uiTargets.${k} 有描述`);
    }
  }
}

// ─────────────────────────── 3. 端到端：把真实 entry 喂给 runSteps（假 page，不碰浏览器）
// 这是本轮加固的**因果验证**，不只是结构检查：证明"点完游客后主线程挂死"确实能被
// probe 判出来 → 重载 → 再点一次 → 最终顺利进游戏。
// （真机代价：这件事以前要靠模型连判 12 次 loading ≈ 5 分钟 + 十几次模型调用才发现。）
console.log("\n== 端到端：入口在「主线程挂死」下能自愈（假 page）==");
{
  const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);

  /**
   * 假 page：`hangTimes` 表示前几次点游客后主线程挂住（evaluate 永不 settle）。
   * `store` = localStorage 的**预置内容**。默认已含语言键的目标值，即"稳态" ——
   * ensureStorage 是幂等的，稳态下整步跳过、**不产生额外重载**（这是"每轮都跑也免费"的依据）。
   */
  const makePage = (hangTimes, store = { florrio_lang: "zh_CN" }) => {
    const st = { alive: true, guest: 0, reloads: 0, store: { ...store } };
    globalThis.localStorage = {
      getItem: (k) => (k in st.store ? st.store[k] : null),
      setItem: (k, v) => { st.store[k] = String(v); },
      removeItem: (k) => { delete st.store[k]; },
    };
    const page = {
      info: async () => ({ w: 1910, h: 842 }),
      waitForTimeout: async () => {},
      reload: async () => { st.reloads++; st.alive = true; },   // 重载 = 页面恢复
      mouse: {
        click: async (x, y, o) => {
          if (o && o.label && o.label.includes("游客")) {
            st.guest++;
            if (st.guest <= hangTimes) st.alive = false;
          }
        },
      },
      keyboard: { press: async () => {} },
      waitForFunction: async () => true,
      evaluate: async (fn, arg) => (st.alive ? fn(arg) : new Promise(() => {})),
    };
    return { page, st };
  };

  for (const hangTimes of [1, 2]) {
    const { page, st } = makePage(hangTimes);
    let log = null;
    let threw = null;
    try { log = await core.runSteps(page, reg.games["florr.io"].entry); } catch (e) { threw = e; }
    ok(!threw, `挂死 ${hangTimes} 次后入口仍能跑完（没把整轮带走）`,
      threw ? String(threw.message).slice(0, 70) : "");
    ok(st.guest === hangTimes + 1, `挂死 ${hangTimes} 次 → 重载后又点了一次游客（共 ${st.guest} 次）`);
    ok(st.reloads === hangTimes, `重载次数等于挂死次数（${st.reloads}）`);
    ok((log || []).some((l) => /retry#\d+ 失败/.test(l)), "失败的那次被记进日志（排障能看见）");
  }

  // 反面：如果页面**一直**挂着（重载也救不回来），retry 用尽后应当抛 —— 这交给
  // daemon 的 replayEntry 兜住（那里会记 entry_error 且不冒泡成 step_error）。
  {
    const { page, st } = makePage(99);
    let threw = null;
    try { await core.runSteps(page, reg.games["florr.io"].entry); } catch (e) { threw = e; }
    ok(!!threw && threw.hung === true, "一直挂死 → retry 用尽后抛 PageHungError（err.hung=true）");
    ok(st.reloads === 2, "retry times=3 → 只重载 2 次（最后那次失败不再重载）", String(st.reloads));
  }

  // ---- 界面语言钉死（2026-09-23 事故）----
  // 事故：florr 的界面语言存在 localStorage.florrio_lang，被外部改成 pt_BR 后整副卡组都成葡语名，
  // 而 loadout.mjs::ROLE_WORDS 只认中文+英文 → 所有卡退化成「输出」→ minHeal（唯一硬约束）
  // **静默**架空，死亡率 0.64→3.05 次/小时。entry 里那步 ensureStorage 就是代码侧的兜底。
  {
    const { page, st } = makePage(0);
    const log = await core.runSteps(page, reg.games["florr.io"].entry);
    ok(st.reloads === 0, "语言已是目标值 → 整步跳过、零重载（幂等 ⇒ 每轮跑一次也是免费的）",
      `reloads=${st.reloads}`);
    ok((log || []).some((l) => /ensureStorage 已是目标值/.test(l)), "日志里写明「已是目标值，跳过」");
  }
  {
    const { page, st } = makePage(0, { florrio_lang: "pt_BR" });
    const log = await core.runSteps(page, reg.games["florr.io"].entry);
    ok(st.store.florrio_lang === "zh_CN", "语言被改成 pt_BR → 写回 zh_CN", JSON.stringify(st.store));
    ok(st.reloads === 1, "改完**自动重载一次**让设置生效（florr 的设置只在重载后生效）", String(st.reloads));
    ok((log || []).some((l) => /ensureStorage \+\[florrio_lang=zh_CN\]/.test(l)),
      "写语言这件事进日志（排障时能一眼看见「这轮是它改的」）");
  }
  {
    const { page, st } = makePage(0, {});
    await core.runSteps(page, reg.games["florr.io"].entry);
    ok(st.store.florrio_lang === "zh_CN", "语言键整个缺失（首次/被清空）→ 补上 zh_CN");
  }
}

// ─────────────────────────── 3. 起名页（本轮新增）
// 2026-09-18 踩到：点完「以游客身份游玩」，本地游客账号失效时会到**起名页**
// （"这朵美丽的小花叫做……"）。它是 canvas 画的（DOM 里没有 input），daemon 只认「开始」
// 按钮，于是把标题页那套旧坐标套上去点空白草地 —— 整轮 0% 在局内。
// 下面几条把"注册表必须声明起名页怎么过"钉住，缺了就红。
console.log("\n== florr.io：起名页（本轮新增的入口分支）==");
{
  const g = reg.games["florr.io"];
  const entryTypes = [];
  const walk = (steps) => (steps || []).forEach((s) => {
    entryTypes.push(s.type);
    if (s.type === "retry") walk(s.steps);
  });
  walk(g.entry);
  ok(entryTypes.includes("loginIfAsked"),
    "entry 里有 loginIfAsked（起名页出现时才会动手，对标题页零副作用）", entryTypes.join(","));
  // 位置要对：必须排在「点游客」之后。排在前面等于还没到那一页就去看，永远认不出来。
  const flat = [];
  const walkOrder = (steps) => (steps || []).forEach((s) => {
    if (s.type === "retry") walkOrder(s.steps); else flat.push(s);
  });
  walkOrder(g.entry);
  const iGuest = flat.findIndex((s) => s.label === "以游客身份游玩");
  const iLogin = flat.findIndex((s) => s.type === "loginIfAsked");
  ok(iGuest >= 0 && iLogin > iGuest,
    `loginIfAsked 排在「以游客身份游玩」之后（${iGuest} → ${iLogin}）`);

  const lg = g.login || {};
  ok(typeof lg.name === "string" && lg.name.length >= (lg.minLen || 3) && lg.name.length <= (lg.maxLen || 12),
    `login.name="${lg.name}" 长度落在 ${lg.minLen}~${lg.maxLen}（florr.io 只收 3~12 位字母数字）`);
  ok(/^[A-Za-z0-9]+$/.test(lg.name || ""), "login.name 只含字母数字（中文/符号会被服务端拒）");
  ok(Array.isArray(lg.fieldAt) && lg.fieldAt.every(in01) && Array.isArray(lg.submitAt) && lg.submitAt.every(in01),
    "login.fieldAt / submitAt 都在 0..1", JSON.stringify([lg.fieldAt, lg.submitAt]));
  // 兜底坐标必须和「现场识别」量出来的值一致，否则识别一旦失败就会点到别处
  ok(lg.submitAt && lg.submitAt[0] > lg.fieldAt[0],
    `「确定」在输入框右侧（${lg.fieldAt?.[0]} → ${lg.submitAt?.[0]}）`);
  ok(Math.abs((lg.submitAt?.[1] ?? 0) - (lg.fieldAt?.[1] ?? 0)) < 0.05,
    "「确定」与输入框基本同高（实测同一条带，差 0.0005）");
  ok(typeof lg.attempts === "number" && lg.attempts >= 1,
    "login.attempts >= 1（昵称永久唯一，撞名要能自动换后缀重来）");

  // 兜底坐标 vs core 的现场识别：同一个页面必须给出同一个位置，否则两者之中有一个是错的
  const naming = `${process.env.EGO_RUNS_DIR || (process.env.HOME || "") + "/.workbuddy/ego-game-runs"}/florr.io/1789735334107-name-0-before.png`;
  if (fsa(naming)) {
    const rr = core.findNameField(pixels.decodePng(readFileSync(naming)));
    ok(rr.ok, "真帧：现场识别认得出起名页", rr.why || "");
    if (rr.ok) {
      ok(Math.abs(rr.fieldAt[0] - lg.fieldAt[0]) < 0.01 && Math.abs(rr.fieldAt[1] - lg.fieldAt[1]) < 0.01,
        `现场识别的输入框中心与注册表兜底一致（识别 ${rr.fieldAt.map((v) => v.toFixed(4))} vs 兜底 ${lg.fieldAt.map((v) => v.toFixed(4))}）`);
      ok(rr.submitAt && Math.abs(rr.submitAt[0] - lg.submitAt[0]) < 0.01,
        `现场识别的「确定」中心与注册表兜底一致（识别 ${rr.submitAt?.[0]?.toFixed(4)} vs 兜底 ${lg.submitAt[0]}）`);
    }
  } else console.log("  - 跳过：真·起名页截图不存在");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
