// ego-game-daemon / test-bfread.mjs —— bfread 的回归测试。
//
// 原则：**不拿桩糊弄过去**。HOOK_SOURCE 是页面侧真实脚本，这里起一个
// **本机真 WebSocket 服务**（node:http + sha1 握手 + 手工组帧，不依赖任何 npm 包），
// 拿 Node 自带的 WebSocket 客户端当"浏览器"，跑完钩子再去 buffer 里验帧。
// 这样「钩子到底抓不抓得到」「帧格式对不对」是跑出来的，不是猜的。
//
// 四段：
//   ① 钩子装上去之后，新建的 WebSocket 帧能否进 buffer（补丁式构造 + 监听镜像两条路）
//   ② 画布文字钩（'29级' / 'Lvl 12' 两种锚点）
//   ③ 真抓到的帧 → summarizeReadings → 面板读数对不对
//   ④ install / drain 的契约（绝不抛错、drain 会清空）

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";

// 看门狗：任何一路 await 没回来（例如 WS 连接没断干净拖住 server.close），
// 也别让整个测试进程挂着被外层 SIGTERM 杀掉 —— 那样 stdout 会整段丢失，
// 变成了「没输出」而不是「哪条没过」。这里到点自己带输出退出。
const watchdog = setTimeout(() => {
  fs.writeSync(1, "❌ test-bfread：看门狗 30s 到点强制退出（某处 await 没回来）\n");
  process.exit(3);
}, 30000);
watchdog.unref();

import { HOOK_SOURCE, installBfHooks, drainBfReadings, summarizeReadings } from "./bfread.mjs";
import { LEVEL_ANCHOR, LEVEL_ANCHOR_ZH, parseLevelFromText } from "./bfstandard.mjs";

let passed = 0, failed = 0;
function check(name, ok, extra) {
  if (ok) { passed++; return; }
  failed++;
  console.log("  ✗ " + name + (extra ? "\n      " + String(extra).slice(0, 300) : ""));
}
function note(s) { console.log("  · " + s); }

// ---------------------------------------------------------------- 最小 WS 服务
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function acceptKey(key) {
  return crypto.createHash("sha1").update(String(key) + WS_GUID).digest("base64");
}
function sendText(socket, msg) {
  const body = Buffer.from(msg, "utf8");
  let head;
  if (body.length < 126) head = Buffer.from([0x81, body.length]);
  else if (body.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(body.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(body.length), 2); }
  socket.write(Buffer.concat([head, body]));
}
// 发一条**二进制**帧（opcode 0x82）：真机就是这么推的 —— 钩子不解码的话 ev.data
// 是个 ArrayBuffer，String() 出来是 [object ArrayBuffer]，判成 not-json 后
// online / serverTime 一个都读不出来（2026-10-04 真机 malformedFrames=798 的来处）。
function sendBinary(socket, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const head = body.length < 126
    ? Buffer.from([0x82, body.length])
    : (() => { const h = Buffer.alloc(4); h[0] = 0x82; h[1] = 126; h.writeUInt16BE(body.length, 2); return h; })();
  socket.write(Buffer.concat([head, body]));
}
function startServer() {
  const clients = [];
  const server = http.createServer((req, res) => { res.end(); });
  server.on("upgrade", (req, socket) => {
    // 🔴 一定要留着 socket 句柄：WS 连接不断开，`server.close()` 会一直等，
    //    await 不到 → 测试进程挂死 → 最后被 SIGTERM 杀掉，连 stdout 都丢光。
    socket.setNoDelay(true);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " + acceptKey(req.headers["sec-websocket-key"]) + "\r\n\r\n"
    );
    socket.on("data", () => {});           // 客户端帧不解析（Node 客户端发的是掩码帧）
    socket.on("close", () => {
      const i = clients.indexOf(socket);
      if (i >= 0) clients.splice(i, 1);
    });
    clients.push(socket);
  });
  const port = 0;
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: async () => {
          // 🔴 顺序：先掐连接、再 server.close()。WS 连接不断开的话 close() 的回调
          //    永远等不到 → 测试进程挂死 → 被外层 SIGTERM 杀掉，stdout 还整段丢光。
          for (const s of clients) { try { s.destroy(); } catch {} }
          try { server.closeAllConnections(); } catch {}
          await new Promise((r) => server.close(r));
        },
        broadcast(list) { for (const s of clients) for (const m of list) sendText(s, m); },
        broadcastBinary(list) { for (const s of clients) for (const m of list) sendBinary(s, m); },
      });
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 造一个"浏览器 window"： bare WebSocket / 两个 canvas 原型都齐 */
function fakeWindow() {
  const win = {
    WebSocket: globalThis.WebSocket,
    OffscreenCanvasRenderingContext2D: function () {},
    CanvasRenderingContext2D: function () {},
  };
  win.OffscreenCanvasRenderingContext2D.prototype.fillText = function () {};
  win.CanvasRenderingContext2D.prototype.fillText = function () {};
  return win;
}
function runHook(win) {
  const fn = new Function("window", "with (window) {\n" + HOOK_SOURCE + "\n}");
  fn(win);
}

// ---------------------------------------------------------------- ① WebSocket 钩
fs.writeSync(1, "① WebSocket 钩子（真本机服务 + 真 Node WebSocket 客户端）\n");
const srv = await startServer();
const url = "ws://127.0.0.1:" + srv.port + "/";

const win = fakeWindow();
runHook(win);
// 🔴 看 __egoBfVer 而不是 __egoBfReady：钩子改成"每次都重新接管、靠版本号地盘"（见 VER=3
//    那段注释）—— __egoBfReady 那个布尔位一旦设置，后面每次 daemon 重启注入的新钩子都会
//    直接 return，真机上表现为「代码修好了、页面里还是旧的」。
check("① 钩子跑完 window.__egoBfVer 被顶成本版本", win.__egoBfVer === 3, String(win.__egoBfVer));
check("① 真身构造器被留存（下次接管时直接跳到原生，不套娃）", !!win.__egoRealWS);
check("① window.WebSocket 被换成补丁壳", win.WebSocket !== globalThis.WebSocket);
check("① 补丁壳的 prototype 指向原生（instanceof 不破）",
  win.WebSocket.prototype === globalThis.WebSocket.prototype);

const sock = new win.WebSocket(url);          // 走补丁壳新建
await sleep(250);
check("① 补丁壳建起来的连接是 open", sock.readyState === globalThis.WebSocket.OPEN,
  "readyState=" + sock.readyState + " (OPEN=" + globalThis.WebSocket.OPEN + ")");

const MSGS = [
  JSON.stringify({ type: "onlineppl", content: { us: 1234, eu: 567, as: 89, idk: 1011 } }),
  JSON.stringify({ type: "settime", content: { time: 1759305600000 } }),
  JSON.stringify({ type: "preventMultiLoginStatus", content: { allowed: false, reason: "logged in elsewhere" } }),
  JSON.stringify({ type: "backservercode", content: { servercode: "US1" } }),
  JSON.stringify({ type: "supersupersuper2", content: { super: "US1", time: 1759305660000 } }),
  JSON.stringify({ type: "needupdate", content: { goupdate: "1.5.3" } }),
  JSON.stringify({ type: "chatter", content: { name: "florrybot", chat: "hi" } }),
];
srv.broadcast(MSGS);
await sleep(400);

// 🔴 协议帧现在进**独立桶** `__egoBfBufWs`（文字再多也不会挤掉它），读帧要把两边合起来，
//    只读 `__egoBfBuf` 会看到 0 帧 —— 症状和"钩子没装上"一模一样，别误判。
const buf1 = [...(win.__egoBfBufWs || []), ...(win.__egoBfBuf || [])];
const wsFrames = buf1.filter((e) => e.k === "ws");
// 🔴 断言"正好 7 帧"而不是"≥7"：广播是发给**所有**连着的 socket 的，
//    多一条连接就多 7 帧 —— 放宽成 ≥ 会把「补丁壳根本没生效」也蒙过去，所以这里
//    先按"只有这一条连接"断言精确值，下面镜像那条路另起一段再验。
check("① 补丁壳那一条抓到 7 帧", wsFrames.length === 7, "实抓 " + wsFrames.length);
check("① 帧里带着完整 JSON 负载", wsFrames.some((e) => typeof e.d === "string" && e.d.includes("onlineppl")));
check("① 七种协议类型一帧不漏",
  ["onlineppl", "settime", "preventMultiLoginStatus", "backservercode", "supersupersuper2", "needupdate", "chatter"]
    .every((t) => wsFrames.some((e) => String(e.d).includes('"' + t + '"'))));
// 🔴 计数器：真机上「没接到任何协议帧」和「接到了但认不出类型」在读数里长得一模一样
//    （都是 byType={} / online=null），光看读数只能猜。数成数字就能一次分清：
//    sock=0 → 游戏压根没建 ws；sock>0 且 msg=0 → 建了但一条没推；两者都 >0 还 byType 空，
//    才是"解析/分类"那边的问题。
check("① 钩子见过了这个 socket（__egoBfSock）", (win.__egoBfSock || 0) >= 1, String(win.__egoBfSock));
check("① 消息累计起来了（__egoBfMsg ≥ 7）", (win.__egoBfMsg || 0) >= 7, String(win.__egoBfMsg));
const ss1 = summarizeReadings([{ k: "sockstat", t: 1, s: 3, n: 812 }, { k: "tx", s: "29级" }], { nowMs: 1 });
check("① sockstat 信标把 sock/msg 带出来", ss1.socks === 3 && ss1.msgs === 812, ss1.socks + "/" + ss1.msgs);
check("① frames 不含 sockstat 信标（它只是捎带通道，不是一帧）", ss1.frames === 1, String(ss1.frames));

// 监听镜像：故意用**原生**构造（绕开补丁壳），靠 addEventListener 镜像补监听
sock.close();
await sleep(150);
// 🔴 清空要**原地**（length=0）：钩子闭包里那个数组仍然是 window.__egoBfBuf /
//    __egoBfBufWs，重新赋值只会新开几个空数组，之后什么都抽不到。
win.__egoBfBufWs.length = 0;
win.__egoBfBuf.length = 0;
// 🔴 这条路要**还原浏览器的原型链语义**：真实浏览器里 addEventListener 是
//    WebSocket.prototype 上的普通方法，钩子覆盖原型 ⇒ 任何 socket 走 addEventListener
//    都会命中镜像。Node 的 WebSocket（undici）把 addEventListener 转发到内部 EventTarget，
//    覆盖原型它压根不理 —— 所以这里只做一个**空壳子类**：不给它自己的 addEventListener，
//    让属性查找顺着原型链落到钩子刚装好的镜像上（查找是动态的，顺序无所谓）。
class MirrorWS extends globalThis.WebSocket {}
const sock2 = new MirrorWS(url);
await sleep(250);
sock2.addEventListener("message", () => {});     // 原生构造 → 只能靠镜像补监听
srv.broadcast([JSON.stringify({ type: "settime", content: { time: 1759305700000 } })]);
await sleep(350);
const after = [...(win.__egoBfBufWs || []), ...(win.__egoBfBuf || [])].filter((e) => e.k === "ws");
check("① addEventListener 镜像生效（原生构造的 socket 也能接住）",
  after.length === 1, "实抓 " + after.length);
try { sock2.close(); } catch {}

// ---------------------------------------------------------------- ② 画布文字钩
fs.writeSync(1, "② 画布文字钩\n");
const ctx2 = { canvas: {} };
win.CanvasRenderingContext2D.prototype.fillText.call(ctx2, "29级", 13, 11);
win.OffscreenCanvasRenderingContext2D.prototype.fillText.call(ctx2, "Lvl 12", 22, 15);
win.CanvasRenderingContext2D.prototype.fillText.call(ctx2, "蚂蚁地狱", 44, 22);
const tx = (win.__egoBfBuf || []).filter((e) => e.k === "tx");
const framesForSummary = [...wsFrames, ...tx];   // ③ 用它，别用当前 buffer（① 后半段清过）
check("② 抓到 '29级'", tx.some((e) => e.s === "29级"));
check("② 抓到 'Lvl 12'（旧锚点仍认）", tx.some((e) => e.s === "Lvl 12"));
check("② 不相关的字符串不进 buffer", !tx.some((e) => e.s === "蚂蚁地狱"));

// ---------------------------------------------------------------- ③ 读数汇总
fs.writeSync(1, "③ summarizeReadings → 面板读数\n");
const summary = summarizeReadings(framesForSummary, { nowMs: 1 });
check("③ 在线人数 us", summary.online && summary.online.us === 1234, JSON.stringify(summary.online));
check("③ 在线人数 idk", summary.online && summary.online.idk === 1011);
check("③ 服务器时间", summary.serverTime === 1759305600000, String(summary.serverTime));
check("③ 被顶号：rejected 为真", summary.multiLogin && summary.multiLogin.rejected === true);
check("③ 被顶号：带上 reason", summary.multiLogin && summary.multiLogin.reason === "logged in elsewhere");
check("③ 服号", summary.serverCode === "US1", String(summary.serverCode));
check("③ super ping 广播", summary.superPing && summary.superPing.content.super === "US1");
check("③ needupdate 版本号", summary.needUpdate === "1.5.3", String(summary.needUpdate));
check("③ 聊天入列", summary.chat.length > 0 && summary.chat[0].name === "florrybot");
check("③ 协议类型分布有 onlineppl", summary.byType.onlineppl >= 1, JSON.stringify(summary.byType));
check("③ 等级（'级' 锚点）", summary.level === 29, String(summary.level));
check("③ 等级候选都留着（别人的等级不伪装成自己的）",
  summary.levelReads.includes("29级"), JSON.stringify(summary.levelReads));

// 没有 Lvl 也不该炸：现在真实页面就是这个样子
const onlyZh = summarizeReadings([{ k: "tx", t: 1, s: "119级" }], { nowMs: 1 });
check("③ 只有中文锚点照样给出等级", onlyZh.level === 119, String(onlyZh.level));

// ---------------------------------------------------------------- ⑤ 真机三个 bug 的回归
// 这三条都是 2026-10-04 从**真机日志**里挖出来的（不是脑补的）：
//   那条 bf_readout 事件是 `{"frames":3000,"online":null,"level":170,"malformedFrames":717}`
//   —— 3000 打满、online 恒 null、level 在 29/57/170 之间乱跳、717 条判成 not-json。
fs.writeSync(1, "⑤ 真机三个 bug 的回归（打满 / 顶号 / 二进制帧）\n");
{
  const win5 = fakeWindow();
  runHook(win5);
  const c5 = { canvas: {} };
  const fill5 = win5.CanvasRenderingContext2D.prototype.fillText;

  // (a) 含「级」字的聊天/合成提示，绝不能当等级文本收进来
  fill5.call(c5, "zzxx发现了一个超级品质的基本！", 1, 1);
  fill5.call(c5, "Franklinisgod合成了一个超级品质的幸运草！", 2, 2);
  fill5.call(c5, "29级", 3, 3);
  const tx5 = (win5.__egoBfBuf || []).filter((e) => e.k === "tx");
  check("⑤ 滤掉「超级品质」这类含『级』字但非等级的提示",
    !tx5.some((e) => e.s.indexOf("超级") >= 0), JSON.stringify(tx5.map((e) => e.s)));
  check("⑤ 真等级形态照收", tx5.some((e) => e.s === "29级"));

  // (b) 大厅里飘着路人的 170级 —— 不能把 max() 当成自己的等级
  const mix = [{ k: "tx", t: 1, s: "170级" }].concat(
    Array.from({ length: 200 }, () => ({ k: "tx", t: 2, s: "29级" })));
  const s5mix = summarizeReadings(mix, { nowMs: 1 });
  check("⑤ 取窗口内出现次数最多的值（路人 170级 不能顶掉自己的 29级）",
    s5mix.level === 29, String(s5mix.level));
  const s5prev = summarizeReadings([], { nowMs: 1, prevLevel: 57 });
  check("⑤ 本轮抓不到就沿用上一轮等级", s5prev.level === 57, String(s5prev.level));
  // 平票要让给**先出现**的：HUD 先画、路人飘字后画。真机实测平票取较大值时，
  // level 会在 132（路人名字板）与 29（自己）之间来回翻。
  const tie = summarizeReadings(
    [...Array.from({ length: 50 }, () => ({ k: "tx", s: "29级" })),
     ...Array.from({ length: 50 }, () => ({ k: "tx", s: "132级" }))], { nowMs: 1 });
  check("⑤ 平票取先出现的值（路人的 132级 不该顶掉 29级）", tie.level === 29, String(tie.level));

  // (c) 协议帧桶与文字桶分开：文字把 3000 写满，协议帧也不能被挤掉
  for (let i = 0; i < 3005; i++) fill5.call(c5, "29级", i, i);
  check("⑤ 文字桶确实写满（3000）", (win5.__egoBfBuf || []).length === 3000,
    String((win5.__egoBfBuf || []).length));
  const s5b = new win5.WebSocket(url);            // 补丁壳新建，走 capWS 挂监听
  await sleep(120);
  // 🔴 帧是**广播**给所有连着的客户端的，要用 srv.broadcast —— 直接
  //    sendText(客户端 socket, …) 那玩的是 net.Socket，Node 客户端没有 .write。
  srv.broadcast([JSON.stringify({ type: "onlineppl", content: { us: 9 } })]);
  await sleep(250);
  const wsB = win5.__egoBfBufWs || [];
  check("⑤ 文字写满后协议帧仍进自己的桶（没被文字挤掉）",
    wsB.filter((e) => e.k === "ws").length >= 1, String(wsB.length));
  // (d) 二进制帧：WebSocket 推 ArrayBuffer 时 String(ev.data) 会是 [object ArrayBuffer]，
  //     判成 not-json 却一个字段都读不出来 —— 这条就是 717 的来源，留个样本好查
  const bad = summarizeReadings([{ k: "ws", t: 1, d: "[object ArrayBuffer]" }], { nowMs: 1 });
  check("⑤ 非 JSON 帧计入 malformedFrames", bad.malformedFrames === 1);
  check("⑤ 非 JSON 帧带原文样本（排障用）",
    bad.malformedSample.length === 1 && bad.malformedSample[0] === "[object ArrayBuffer]",
    JSON.stringify(bad.malformedSample));
  srv.broadcastBinary([Buffer.from(JSON.stringify({ type: "onlineppl", content: { us: 7 } }))]);
  await sleep(250);
  const wsDec = (win5.__egoBfBufWs || []).map((e) => String(e.d || ""));
  check("⑤ 二进制帧被解码成 JSON（不再只剩 [object ArrayBuffer]）",
    wsDec.some((d) => d.includes("onlineppl")), JSON.stringify(wsDec.slice(0, 3)));
  const s5bin = summarizeReadings(
    (win5.__egoBfBufWs || []).concat([{ k: "ws", t: 1, d: '{"type":"onlineppl","content":{"us":7}}' }]),
    { nowMs: 1 });
  check("⑤ 解码后的协议帧能读出在线人数", s5bin.online && s5bin.online.us === 7,
    JSON.stringify(s5bin.online));
  s5b.close();
}

// ---------------------------------------------------------------- ⑥ 旧注册残留要被接管
// 真机现象查过两条，都是"注册删不掉"引出来的：
//   (a) 重拉 daemon 之后 levelReads 里还是 "baojiang921合成了一个超级品质的骨头！"
//       （旧过滤器的产物）—— Page.addScriptToEvaluateOnNewDocument 的注册跨 daemon
//       重启累积、本版 CDP 又没有 getScriptEvaluationsForIsolate 可删，旧钩子一直占着
//       __egoBfReady 那个短路位，新代码永远接管不了；
//   (b) 改成"每次重新建桶接管"之后读数反过来 frames:0 —— 上一轮那个壳还挂在原型上，
//       它往**旧数组**推，新桶是空的。最终版：桶**复用** + **实例号**闸门（旧壳实例号
//       过期自动哑火，不靠换数组制造孤儿）。
fs.writeSync(1, "⑥ 旧注册残留：实例号接管 + 桶复用\n");
{
  const w6 = fakeWindow();
  const nativeFill = w6.CanvasRenderingContext2D.prototype.fillText;
  runHook(w6);                                   // 先当它是"上一轮 daemon 留下的残留注册"
  const oldFill = w6.CanvasRenderingContext2D.prototype.fillText;
  check("⑥ 旧注册确实挂上了画布壳", oldFill !== nativeFill);
  const shared = w6.__egoBfBuf;                  // 🔴 桶是**复用**的，不是每次新建

  runHook(w6);                                   // 新一轮注入接管
  const newFill = w6.CanvasRenderingContext2D.prototype.fillText;
  check("⑥ 实例号自增（新实例接管）", w6.__egoBfInst === 2, String(w6.__egoBfInst));
  check("⑥ 新版本接管了画布壳（旧短路位不再卡住）", newFill !== oldFill);
  check("⑥ 桶是复用的（换数组会让新壳没桶可推 → frames:0）", w6.__egoBfBuf === shared);

  const c6 = { canvas: {} };
  newFill.call(c6, "29级", 1, 1);
  check("⑥ 新实例收的样本进当前桶", shared.length === 1 && shared[0].s === "29级",
    JSON.stringify(shared.map((e) => e.s)));
  // 旧壳**还在**（注册删不掉，页面里它照样会跑），但实例号过期 ⇒ 推不进桶
  oldFill.call(c6, "170级", 2, 2);
  check("⑥ 旧实例因为实例号过期而哑火（推不进桶）", shared.length === 1,
    JSON.stringify(shared.map((e) => e.s)));

  const drained = w6.__egoBfDrain();
  check("⑥ 抽干拿得到当前实例的样本",
    Array.isArray(drained) && drained.some((e) => e && e.k === "tx" && e.s === "29级"),
    JSON.stringify(drained));
  check("⑥ 抽干后桶清空（旧壳再跑也不会把旧样本捞回来）", shared.length === 0);

  // 注册删不掉，只能保证**调用链长度恒定**：新壳顺着 __egoBfPrev 剥回真身再包
  runHook(w6); runHook(w6); runHook(w6);
  let depth = 0, f = w6.CanvasRenderingContext2D.prototype.fillText;
  while (typeof f === "function" && depth < 16) { depth++; f = f.__egoBfPrev; }
  check("⑥ 多次注入调用链长度恒定（新壳直接接回真身，不层层加壳）", depth <= 2, "深度 " + depth);
  w6.CanvasRenderingContext2D.prototype.fillText.call(c6, "29级", 1, 1);
  check("⑥ 五次注入后仍能正常收样本（剥壳没把原生剥没了）", shared.length === 1,
    JSON.stringify(shared.map((e) => e.s)));
  shared.length = 0;
}

// ---------------------------------------------------------------- ④ install / drain
fs.writeSync(1, "④ install / drain 契约\n");
{
  const calls = [];
  const fakePage = {
    cdp: async (m, p) => { calls.push(["cdp", m, !!p.source]); return { identifier: "42" }; },
    evaluate: async (src) => { calls.push(["eval", src === HOOK_SOURCE]); },
  };
  const r = await installBfHooks(fakePage);
  check("④ install 返回 ok", r.ok === true, JSON.stringify(r));
  check("④ install 走了 Page.addScriptToEvaluateOnNewDocument",
    calls.some((c) => c[0] === "cdp" && c[1] === "Page.addScriptToEvaluateOnNewDocument"));
  check("④ 文档级注入带了钩子源码", calls.some((c) => c[0] === "cdp" && c[2] === true));
  check("④ 当前文档也 evaluate 了一份", calls.some((c) => c[0] === "eval" && c[1] === true));
}
{
  const fakePage = {
    cdp: async () => { throw new Error("cdp 炸了"); },
    evaluate: async () => { throw new Error("evaluate 炸了"); },
  };
  const r = await installBfHooks(fakePage);
  check("④ inject 炸了也返回 ok:false 而不是抛出",
    r && r.ok === false && typeof r.why === "string" && r.why.length > 0, JSON.stringify(r));
}
{
  const win2 = fakeWindow();
  win2.__egoBfBuf = [{ k: "tx", t: 1, s: "29级" }, { k: "ws", t: 2, d: "{}" }];
  // 🔴 drainBfReadings 的页面侧代码里写的是 `window`（浏览器全局）。在 Node 里跑这条桩，
  //    必须先把假 window 挂到 globalThis 上 —— 不然 ReferenceError 被 try/catch 吞掉，
  //    看起来就是"drain 永远取回 0 条"，很容易误判成钩子没挂。
  const savedWindow = globalThis.window;
  globalThis.window = win2;
  const fakePage = {
    cdp: async () => ({ identifier: "1" }),
    evaluate: async (fn) => fn(),        // 让 drainBfReadings 里那段页面侧代码真的跑起来
  };
  const got = await drainBfReadings(fakePage);
  check("④ drain 取回缓冲", got.length === 2, "实取 " + got.length);
  check("④ drain 清空（不会重复记账）", win2.__egoBfBuf.length === 0);
  globalThis.window = savedWindow;
}
{
  const s = await drainBfReadings({ evaluate: async () => { throw new Error("页面挂了"); } });
  check("④ drain 在页面挂掉时返回空数组而不是抛出", Array.isArray(s) && s.length === 0);
}

// 顺手钉住「照抄 betterflorr 会踩的坑」：Lvl 前缀锚点对中文后缀一条都不认
check("① 历史锚点 Lvl 对 '29级' 抽空（说明为什么必须两种都留）",
  parseLevelFromText("29级", { anchor: LEVEL_ANCHOR }) === null);
check("① 中文锚点 级 对 'Lvl 12' 抽空（方向相反，同一个套不上）",
  parseLevelFromText("Lvl 12", { anchor: LEVEL_ANCHOR_ZH }) === null);
check("① 中文锚点 级 对 '29级' 抽到 29", parseLevelFromText("29级", { anchor: LEVEL_ANCHOR_ZH }) === 29);

// 收尾：**先断客户端、再 close 服务**。WS 连接不断开，`server.close()` 会一直等下去。
try { sock.close(); } catch {}
try { sock2.close(); } catch {}
await srv.close();
fs.writeSync(1, "④ 收尾：服务已关\n");

fs.writeSync(1, "\n" + (failed === 0 ? "✅" : "❌") + " test-bfread：" + passed + " 通过 / " + failed + " 失败\n");
process.exit(failed === 0 ? 0 : 1);
