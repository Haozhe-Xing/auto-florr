// ego-game-daemon / bfread.mjs —— 照 betterflorr 插件的「读数面板」接一条旁路。
//
// 与 betterflorr 的区别（重要）：
//   betterflorr 是 Tampermonkey 用户脚本，装进浏览器全局、谁都能看见；它是**二创**，
//   协议 AGPL。这里不装脚本、不碰游戏代码，走 CDP 的 Page.addScriptToEvaluateOnNewDocument
//   —— 在**文档创建前**注入，之后每次导航都自动重挂一次，页面重载/daemon 重启都不用管。
//   页面里拿到的只是「多加了一个监听器」，游戏自己的处理链一个字符都没改。
//
// 抓两样（跟 betterflorr 一样的两样）：
//   ① window.WebSocket  → 服务端推来的 JSON 协议帧（在线人数 / 服时 / 顶号状态 / super ping / 服号）
//   ② canvas fillText   → 画布文字流（等级「29级」）
//
// 页面侧把样本塞进 window.__egoBfBuf，Node 侧按轮询去**抽干**（drain）—— 这样即使
// 轮询间隔比帧间隔长、或者某一步 daemon 忙，样本也不丢。
//
// 🔴 活体实测坑（2026-10-01，真机）：
//   · `Page.addScriptToEvaluateOnNewDocument` 只管**之后的**文档；页面早就加载完了的话，
//     当次立刻 `page.evaluate` 装一份也没用 —— **已经连好的那个 WebSocket 拿不到**
//     （socket 实例不可达，页面里 `window.florrio` 只有 utils，没有句柄）。
//     所以要么等一次导航（本次就是这样：装完 identifier=1，重载后才有第一帧），
//     要么在 daemon 起空间时就注入（daemon 每次重启都会重新 ensureSpace）。
//   · 当前 florr.io 画布上**没有 "Lvl"**，是「29级」这种中文后缀，见 bfstandard 的 LEVEL_ANCHOR_ZH。

import { classifyServerMessage, onlinePeople, multiLoginCheck, parseLevelFromPieces } from "./bfstandard.mjs";

/** 页面侧钩子。**纯加监听，不改写任何既有处理逻辑。** */
export const HOOK_SOURCE = `(function(){
// 🔴🔴 版本接管（2026-10-04 真机挖出来的硬道理）：
//    Page.addScriptToEvaluateOnNewDocument 的注册**跨 daemon 重启累积**，而且这个 CDP
//    版本没有 Page.getScriptEvaluationsForIsolate，删不掉旧的。于是每次重启都往页面里
//    再叠一份钩子：旧的先跑（注册早）、把 window.__egoBfReady 顶上、自己收样本，
//    新的那份撞见 __egoBfReady 直接 return —— **新代码永远接管不了**。
//    真机症状：修完重拉，levelReads 里照样是 "baojiang921合成了一个超级品质的骨头！"
//    这种旧过滤器的产物、malformedSample 照样 [object ArrayBuffer]。
//    → 改成：不再靠 __egoBfReady 短路，而是**每次都重新接管**（重新挂 fillText 壳、
//      重新建桶），并打上 __egoBfVer 版本号；只有当前版本的实例才 Push。
//      旧实例闭包里那个数组就此变成**孤儿数组**，抽干拿不到它 —— 它再收也白收。
var VER=3;
// 🔴 用**实例号**闸门，不用"重新建数组"来隔离旧实例（试过，翻车）：
//   每次注入都新建一个 __egoBfBuf ⇒ 上一轮那个实例的壳还挂在原型上，它一直往旧数组推，
//   新数组是空的 —— 真机读数 frames:0（比"旧过滤器生效"还难查）。
//   改成：数组**复用**（上一轮那个也往同一个桶里推，样本不浪费），靠实例号区分谁在收：
//   当前实例才收，上一轮的壳因为实例号对不上直接哑火。
var INST=(window.__egoBfInst||0)+1;
window.__egoBfInst=INST;
window.__egoBfVer=VER;
function MY(){ try{return window.__egoBfInst===INST;}catch(e){return true;} }
var buf=(window.__egoBfBuf=window.__egoBfBuf||[]);
var wsb=(window.__egoBfBufWs=window.__egoBfBufWs||[]);
var CAP=3000;     // 画布文字桶
var CAPWS=1200;   // 协议帧桶 —— 🔴 必须跟文字桶分开，见下面 PW 的注释
// 帧体可能是二进制：WebSocket 推 ArrayBuffer 时 ev.data 不是字符串，直接 String()
// 会变成 "[object ArrayBuffer]"，然后被判成 not-json（真机实测 malformedFrames=717
// 却一个协议字段都读不出来，就是这个）。统一在这里解成文本。
// 🔴 判类型用 **Object.prototype.toString 的标签**，不用 instanceof：
//    instanceof 会跨 realm / 跨子类判定翻车（真机实测：帧体明明是 ArrayBuffer，
//    d instanceof ArrayBuffer 判定却是假，于是落到 String(d) 得到 [object ArrayBuffer]，
//    判成 not-json，online/serverTime 全读不出来）。标签这项不受 realm 影响。
//    ⚠️ 本段注释里绝不能出现反引号 —— HOOK_SOURCE 是模板字符串，一个反引号就截断它。
//       这次就是这么炸的（SyntaxError: Unexpected identifier）。
function DSTR(d){
  try{
    if(typeof d==='string')return d;
    var tag=Object.prototype.toString.call(d);
    if(tag==='[object ArrayBuffer]')return new TextDecoder().decode(new Uint8Array(d));
    if(tag==='[object Uint8Array]'||tag==='[object DataView]')return new TextDecoder().decode(new Uint8Array(d.buffer||d));
    if(tag==='[object Blob]')return '[binary blob '+((d&&d.size)||0)+'B]';
    return String(d);
  }catch(e){ try{return String(d);}catch(e2){return ""; } }
}
function P(o){ if(MY()&&buf.length<CAP) buf.push(o); }
// 🔴 协议帧走**自己那一个桶**。原来是一条总长 3000 的共用数组：画布文字每帧刷屏，
//    20 秒的抽干间隔里轻松写满 3000，P() 到容量就丢 —— 协议帧（onlineppl / settime /
//    supersupersuper2）全被文字挤掉，读数里 online 永远是 null（真机实测 frames=3000
//    打满、online=null）。分桶之后文字再怎么刷也挤不掉协议帧。
function PW(o){ if(MY()&&wsb.length<CAPWS) wsb.push(o); }
// 🔴 一个 socket **只挂一次**监听（打标记）。capWS 与下面的 addEventListener 镜像
//    都会调它，不加标记的话互相套娃 —— 实测每一条帧记两遍（7 条变 14 条）。
// 🔴 原生 WebSocket 与原生 addEventListener 都要**在替换之前**存下来。原因两连：
//    (a) 钩子会把原型上的 addEventListener 换成镜像，之后 socket 上那个方法走进的是
//        镜像 —— capWS 再走它就绕回自己（挂不上 or 套娃挂两遍）；
//    (b) 构造补丁也必须调原生构造器，不然拿到的是补丁壳自己。
// ⚠️ 这些注释里**不能出现反引号**：整个钩子是模板字符串包着的，一个反引号就把它提前
//    截断，直接 SyntaxError（这个坑踩过一次）。
// 🔴 原生构造器要从 __egoRealWS 取，不能从 window.WebSocket 取：上一版钩子留下的补丁壳
//    还挂在 window.WebSocket 上（累计重启好几个），直接拿它会套着套娃建 socket。
//    第一版存下真身的那个钩子会把真身挂在 window.__egoRealWS 上，顺着它一次就摸到原生。
var NATIVE_WS = window.__egoRealWS || window.WebSocket;
window.__egoRealWS = NATIVE_WS;
var NATIVE_ADD = NATIVE_WS && NATIVE_WS.prototype && NATIVE_WS.prototype.addEventListener;
function capWS(ws){
  try{
    if(!ws || ws.__egoBfMine)return;
    ws.__egoBfMine=1;                      // 一个 socket 只挂一次监听 —— 不加会翻倍（7 条变 14 条）
    // 两个**计数器**：「这个游戏到底建没建 ws / 到底推没推消息」这种问题，靠读数里的
    // byType 看不出来（没帧和"有帧但认不出类型"长得一样）。数变成数字，一眼可判。
    try{ window.__egoBfSock=(window.__egoBfSock||0)+1; }catch(e){}
    if(typeof NATIVE_ADD!=='function')return;
    NATIVE_ADD.call(ws,'message',function(ev){
      try{ window.__egoBfMsg=(window.__egoBfMsg||0)+1; }catch(e){}
      try{ PW({k:'ws', t:Date.now(), d:DSTR(ev.data).slice(0,9000)}); }catch(e){}
    });
  }catch(e){}
}
try{
  var O=NATIVE_WS;                          // 包**真身**，不包上一版留下的壳（否则套娃）
  function PWS(){ var ws=new O(arguments[0],arguments[1]); capWS(ws); return ws; }
  PWS.prototype=O.prototype;
  ['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(n){ PWS[n]=O[n]; });
  window.WebSocket=PWS;
}catch(e){}
// 镜像任何 "message" 注册：socket 重建 / 游戏重新挂监听时也能接住（活会话重连的兜底）
try{
  var OP=NATIVE_WS && NATIVE_WS.prototype;
  if(OP && !OP.__egoBfMirror){
    var OA=OP.addEventListener;              // 镜像里的"原生"（= NATIVE_ADD，同一个方法）
    OP.addEventListener=function(t,f,o){
      try{
        // 任何代码给某个 socket 挂 'message' 监听时，顺手也给自己挂一个。
        // 走 OA（原生）而不是 this.addEventListener —— 后者就是镜像本身，会绕回来。
        if(t==='message' && this && !this.__egoBfMine && typeof OA==='function'){
          capWS(this);
        }
      }catch(e){}
      return OA.apply(this,arguments);
    };
    OP.__egoBfMirror=1;
  }
}catch(e){}
// 取走并清空。🔴 必须**原地清空（length=0）**：抽干后要是把 window.__egoBfBuf 重新赋一个新数组，
//    钩子闭包里那个 buf 还是旧的 → 第二次抽永远是空数组（踩过一次，帧全丢）。
// 协议帧桶在前、文字桶在后：面板要的读数以协议帧为主，文字只是补等级
// 🔴 drain 顺手**捎一条 sockstat 信标**（把两个计数器的当前值带出来）：抽干是唯一
//    能跨进程读页面状态的通道，不借它把 sock/msg 送出来，就只能靠猜"游戏到底连没连"。
try{
  window.__egoBfDrain=function(){
    var w=wsb.slice(); wsb.length=0;
    var x=buf.slice(); buf.length=0;
    try{ w.push({k:'sockstat', t:Date.now(), s:window.__egoBfSock||0, n:window.__egoBfMsg||0}); }catch(e){}
    return w.concat(x);
  };
}catch(e){}

// 画布文字：只收**等级形态**的整串（"29级" / "Lvl 12" / "Level 7"）—— 见下面 fillText
// 里那条「超级品质」的实测坑。两种锚点都认。
// 🔴🔴 这里的反斜杠**必须写双反斜杠**：HOOK_SOURCE 是模板字符串，源码里单写一个 \s，
//    模板求值时会把它当成转义序列吃掉（\s → s、\d → d、\. → .），送到页面的正则就变成
//    "/^s*d{1,3}s*级s*$/"，一条都匹配不上 —— 症状是「钩子装上了、缓冲区却是空的」，
//    分不清是钩子没装还是正则坏了（2026-10-04 栽在这里，② 段全红查了半天）。
//    判据：看**求值后**的 HOOK_SOURCE，而不是源码。
var LEVEL_RE=/^\\s*\\d{1,3}\\s*级\\s*$|^\\s*[Ll][Vv][lL]\\.?\\s*\\d{1,3}\\s*$|^\\s*[Ll]evel\\s*\\d{1,3}\\s*$/;
// 画布文字：两种锚点都认（"Lvl"（旧） / "级"（当下降准））
try{
  ['OffscreenCanvasRenderingContext2D','CanvasRenderingContext2D'].forEach(function(nm){
    var p=window[nm]&&window[nm].prototype;
    // 🔴 只跳过"同一个实例自己刚装的那层壳"（否则同一次运行里重复注入会叠壳）。
    //    上一次重启留下的旧壳**必须换掉**：它的实例号已经过期，不换就会继续用旧过滤
    //    器收样本（真机现象：「修完重拉，levelReads 里还是『超级品质』」）。
    var o=p&&p.fillText;
    if(typeof o!=='function')return;
    if(o.__egoBfInst===INST)return;
    // 🔴 先**剥掉历次遗留的壳**、直接接回真身再包。上面那个"每次都重新接管"的说法
    //    带来一个新毛病：注册跨重启累积，于是每重启一次原型上就多包一层，跑十个
    //    重启调用链上就套十层壳（多一层就多一次 try/catch + 一次正则）。
    //    这里顺着 __egoBfPrev 往下剥到**最后一个没打实例号的**（原生 fillText），
    //    新壳永远直接接原生 —— 链长恒定为 2，重启多少次都不长。
    while(typeof o==='function'&&typeof o.__egoBfInst!=='undefined'){
      var base=o.__egoBfPrev;
      if(typeof base!=='function')break;
      o=base;
    }
    p.fillText=function(t){
      try{
        // 🔴 不能只判"串里有没有『级』"—— 中文里「超级品质」「顶级传说」「升级！」全含
        //    这个字。真机实测（2026-10-04）：聊天/合成提示
        //    "zzxx发现了一个超级品质的基本！" 就这样被收进来，再被 parseLevelFromText
        //    解出 170 这种垃圾数，把真正的 29级 顶掉，level 在 29/57/170 之间乱跳。
        //    改成**卡形态**：只收「数字+级」「Lvl+数字」「Level+数字」这几种整串。
        if(MY()&&typeof t==='string'&&LEVEL_RE.test(t)){
          P({k:'tx', t:Date.now(), s:t});
        }
      }catch(e){}
      return o.apply(this,arguments);
    };
    p.__egoBf=1;
    p.fillText.__egoBfInst=INST;           // 记住实例号：同实例别再叠壳，旧实例换掉它
    p.fillText.__egoBfPrev=o;              // 记住底层：下次接管时从这层剥回去（不层层加壳）
  });
}catch(e){}
})();`;

/**
 * 装钩子。**绝不抛错** —— 装不上就当没这条旁路，主循环照走。
 *
 * 两件事：
 *   1. CDP 文档级注入（持久，之后每次导航自动重挂）
 *   2. 当前文档立刻 evaluate 一份（让**这次**会话也能用）
 *
 * @param page ego-browser 的 page 门面（有 page.cdp / page.evaluate）
 * @returns {Promise<{ok:boolean, why:string, docStart:boolean|null}>}
 */
export async function installBfHooks(page) {
  let docStart = null;
  try {
    if (typeof page.cdp !== "function") return { ok: false, why: "page.cdp 不可用", docStart: null };
    const r = await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOOK_SOURCE });
    docStart = r && typeof r === "object" ? (r.identifier || true) : true;
  } catch (err) {
    return { ok: false, why: "doc-start 注入失败: " + String((err && err.message) || err).slice(0, 120), docStart: null };
  }
  try {
    if (typeof page.evaluate !== "function") return { ok: false, why: "page.evaluate 不可用", docStart };
    await page.evaluate(HOOK_SOURCE);
  } catch (err) {
    return { ok: false, why: "当前文档注入失败: " + String((err && err.message) || err).slice(0, 120), docStart };
  }
  return { ok: true, why: "", docStart };
}

/**
 * 抽干页面缓冲：`window.__egoBfBuf` 取回来并清空。
 * @returns {Promise<Array<{k:string,t:number,d?:string,s?:string}>>}
 */
export async function drainBfReadings(page) {
  try {
    if (typeof page.evaluate !== "function") return [];
    const b = await page.evaluate(() => {
      // 走钩子自带的 Drain：它**原地清空**闭包里那个数组，不会把引用换掉
      if (typeof window.__egoBfDrain === "function") return window.__egoBfDrain();
      // 两个桶各自原地清空（不能重新赋值，钩子闭包里拿的是旧引用）。
      // 协议帧排在前：面板里它才是"读得出来的真值"，文字只是补一个等级。
      const wz = window.__egoBfBufWs;
      if (Array.isArray(wz)) {
        const snapW = wz.slice(); wz.length = 0;
        const snapT = Array.isArray(window.__egoBfBuf) ? window.__egoBfBuf.slice() : [];
        if (window.__egoBfBuf) window.__egoBfBuf.length = 0;
        return snapW.concat(snapT);
      }
      // 🔴 先快照、后清空、返回快照：顺序反了（先 length=0 再 return）返回的就是空数组。
      const x = window.__egoBfBuf;
      if (!Array.isArray(x)) return [];
      const snap = x.slice();                      // 同样原地清空，别重新赋值
      x.length = 0;
      return snap;
    });
    return Array.isArray(b) ? b : [];
  } catch {
    return [];   // 页面刚崩/导航中 → 这一轮没读数就当没读数
  }
}

/**
 * 把抽回来的原始样本压成面板要的那几项读数。**纯函数**，可离线单测。
 *
 * 只认 betterflorr 认过的那 8 种协议类型（其余一律不猜），并且**不做任何时序推断**：
 * 每一项的 ts 就记那帧到手的时刻，谁新谁旧由调用方比。
 *
 * @param {Array} entries drainBfReadings 的返回
 * @param {{nowMs?:number, prevLevel?:number|null}} opts
 *        prevLevel 传上一轮已知的等级：等级只涨不跌，跨轮也守住单调（防画布错位给假值）
 */
export function summarizeReadings(entries, { nowMs = Date.now(), prevLevel = null } = {}) {
  const out = {
    nowMs,
    // frames 里**不含** sockstat 信标（它只是把 sock/msgs 捎出来的通道，不是一帧）
    frames: entries.reduce((n, e) => n + (e && e.k === "sockstat" ? 0 : 1), 0),
    socks: 0,            // 钩子见过的 socket 数（0 = 游戏压根没建 ws）
    msgs: 0,             // 累计收到的消息条数（0 = 建了但一条没推）
    byType: {},          // 协议类型 → 帧数（先看协议到底在推什么）
    online: null,        // { us, eu, as, idk }  在线人数
    serverTime: null,    // settime.time（服务端毫秒时间戳）
    serverCode: null,    // backservercode
    superPing: null,     // supersupersuper2 最后一次
    needUpdate: null,    // needupdate.goupdate
    multiLogin: null,    // { rejected, reason } —— 「不要开两个 florr」自检口
    chat: [],            // chatter 最近几条
    level: null,         // 画布文字里的等级（「级」锚点）
    levelReads: [],      // 见到的所有等级文本 —— 让别人头顶的等级不伪装成自己的
    unknownFrames: 0,
    malformedFrames: 0,
    malformedSample: [],  // 前几条 not-json 的原文（二进制帧/自制编码时排障用）
  };
  // 等级候选计数：自己那个等级**每帧都在画**（一个抽干窗口里成百上千次），
  // 路过的玩家只是偶尔飘一下。所以取「窗口内出现次数最多」的那个值。
  // 🔴 不能用 max()、也不能用「最近值 + 单调不降」：真机实测（2026-10-04）大厅里
  //    同时飘着别人的 170级 / 155级，max() 每轮都锁死那个最高假值，读数从 29 一路
  //    被抬到 170；改成单调更是只涨不跌，一旦被路人顶上去就永远回不来。
  const levelCount = new Map();
  for (const e of entries) {
    if (!e) continue;
    if (e.k === "sockstat") { out.socks = e.s ?? 0; out.msgs = e.n ?? 0; continue; }
    if (e.k === "tx") {
      if (typeof e.s === "string") {
        if (out.levelReads.length < 32) out.levelReads.push(e.s);
        const n = parseLevelFromPieces([e.s]);
        if (n != null) levelCount.set(n, (levelCount.get(n) || 0) + 1);
      }
      continue;
    }
    if (e.k !== "ws") continue;
    const c = classifyServerMessage(e.d);
    if (c.why === "not-json") {
      out.malformedFrames++;
      if (out.malformedSample.length < 3 && typeof e.d === "string") {
        out.malformedSample.push(e.d.slice(0, 120));
      }
      continue;
    }
    if (!c.ok) {
      if (c.why === "unknown-type") out.unknownFrames++;
      continue;
    }
    out.byType[c.type] = (out.byType[c.type] || 0) + 1;
    switch (c.type) {
      case "onlineppl": { const o = onlinePeople(c); if (o && (o.us != null || o.eu != null || o.as != null)) out.online = o; break; }
      case "settime":   { const t = c.content && c.content.time; if (typeof t === "number") out.serverTime = t; break; }
      case "backservercode": { const v = c.content && c.content.servercode; if (v != null) out.serverCode = v; break; }
      case "supersupersuper2": { out.superPing = { content: c.content, atMs: e.t ?? nowMs }; break; }
      case "needupdate": { const g = c.content && c.content.goupdate; if (g != null) out.needUpdate = g; break; }
      case "preventMultiLoginStatus": { out.multiLogin = multiLoginCheck(c); break; }
      case "chatter": {
        const n = c.content && (c.content.name || c.content.chat);
        if (n != null) {
          out.chat.push({ name: c.content.name ?? null, chat: c.content.chat ?? null, atMs: e.t ?? nowMs });
          if (out.chat.length > 12) out.chat.shift();
        }
        break;
      }
      default: break;
    }
  }
  // 出现次数最多的那个值 = 自己的等级（每帧都在画）。
  // 🔴 平票时**让给先出现的那个**：HUD 先画、路人飘字后画，桶里顺序就能区分先后；
  //    反过来说，平票取"较大"会让路人的 132级 顶掉自己的 29级（真机实测 level
  //    在 132 与 29 之间来回翻）。
  let lev = null, levN = 0;
  for (const [n, c] of levelCount) {
    if (c > levN) { lev = n; levN = c; }
  }
  out.level = lev;
  // 兜底：这一轮一个等级文本都没抓到（比如刚重连、画布还没重绘）时，
  // 沿用上一轮的读数（daemon 会把 run.bf.level 传进来），而不是掉回 null。
  if (out.level == null && prevLevel != null) out.level = prevLevel;
  return out;
}
