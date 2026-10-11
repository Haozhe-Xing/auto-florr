// scope-scan.mjs —— 静态扫「作用域外引用」（声明在某个块里，却在别处被用到 → ReferenceError）。
//
// 为什么需要它（2026-09-26 连续两次真事故，`node --check` 两次都照不出来）：
//   · 第 5 轮 daemon：步骤主循环读 `st.level / st.deathCause`，而 `const st` 只存在于 `readHud`
//     内部（`readHud` 被搬进旁路队列时把 `st` 一起带走了）→ 每步 `ReferenceError: st is not defined`。
//   · 第 6 轮 daemon：`ensurePanelLayout` / `defWithRegion` 定义在 `readHud` 里、调用在**步骤主循环**
//     （天赋面板 / 花瓣面板那两步）→ 每步 `ensurePanelLayout is not defined`，`#3 上线第一天就断`。
//   两次都是**作用域**错误而不是语法错误：`node --check` 只看 token 序列，看不懂"这个 `X`
//   在不在 `X` 所在的那个作用域里"。只有把块作用域链建起来才能确定性地抓。
//
// 🕰️ 2026-09-26 把它从"能跑"修到"能当护栏用"，踩到两条**比作用域逻辑本身更致命**的坑，
//    都不是语法错误、都不是判定逻辑问题，改的时候特别容易以为"跟我没关系"：
//   · 词法器把 **JSDoc 块注释整个漏掉**：`/**` 前面若紧跟一个模板字符串的收尾 `` ` ``，
//     `prevIsValue` 会判定"后面是值"，把注释分支挡掉 → `/**` 变成三个 op token，
//     注释正文被当代码切词，里面的 `真/假` 被当成**正则起点**，一次吞掉 121 字符，
//     中文字符落到代码通道变成 op token，几百行的作用域判定全部失真。
//     判据：**注释分支不许看 `prevIsValue`**，那东西只该管"除法还是正则"。
//   · `field.end + 1`（字符偏移）被当成 token 下标传给 `skipWs` → 后面所有下标运算错位。
//     词法器里 `start/end` 是**字符偏移**，`skipWs` / `matchParenFwd` 吃的是**下标**，别混。
//   ⚠️ 修判定逻辑的每一次改动，都要拿坏版本（有真泄漏的那份）复核"那几条还在报" ——
//      当天已经发生过一次"修着修着护栏被自己治哑"。
//
// 做法（无依赖，单趟）：
//   ① 切词：注释 / 字符串 / 模板串一律当成不透明（本文件里 "某处为什么错" 的长注释会提到
//      `st.level`，不过滤就永远统计不准）；
//   ② 用 `{` `}` 建块作用域栈；`const|let|var NAME`、`function NAME` 在**当前**作用域登记；
//      解构与箭头参数单独处理（下面 `collectDestructured`）；
//   ③ 每个标识符引用都从最内层块往上走，走完整个链都找不到，但**在文件别处有声明** → 报泄漏。
//     ⚠️ ③ 是关键：`Math` / `console` / import 进来的名字在别处**没有第二处声明**，天然不误报；
//        而真正出事的名字**一定会在文件里出现两次**（一次声明、一次引用），
//        所以「别处有声明、这里看不见」就是精确信号，不必区分"全局"与"模块级"。
//
// 用法：
//   const { findScopeLeaks } = await import("./scope-scan.mjs");
//   findScopeLeaks(src)      // → { leaks: [{name, line, col, declaredAt}], declaredTotal }
const KEYWORDS = new Set(["const", "let", "var", "function", "return", "if", "else", "for", "while",
  "do", "switch", "case", "default", "break", "continue", "new", "delete", "typeof", "instanceof",
  "in", "of", "try", "catch", "finally", "throw", "class", "extends", "super", "this", "await", "async",
  "yield", "import", "export", "from", "as", "null", "undefined", "true", "false", "void",
  "get", "set", "static", "satisfies"]);

/** 前面那个 token 是"值"，则 `/` 不可能是注释开头（除法 / 正则）。 */
function prevIsValue(tokens, pos) {
  for (let k = pos - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type === "op" && /^\s+$/.test(t.value)) continue;
    if (t.type === "id" || t.type === "num" || t.type === "str") return true;
    if (t.type === "op" && ")]}".includes(t.value)) return true;
    return false;
  }
  return false;
}

/**
 * 切词：注释、字符串、模板串、正则字面量一律当成不透明整体（里面不许有 `{` 参与配平）。
 *
 * ⚠️ 必须逐个处理这四样，否则"某处为什么错"的长注释、URL、正则都会把后半行吞掉：
 *    2026-09-26 第一版只顾得上注释和字符串，扫 daemon.mjs 时 `{` 比 `}` 多 2 个
 *    —— `/^file:\/\//` 里那两个连续的 `/` 被当成行注释，把正则尾巴和后面半行代码
 *    一起吃掉了，结果是 1998 条假阳性。所以词法器的漏洞必须让它**显式炸出来**：
 *    见 `balanced()`。
 */
export function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i], c2 = src[i + 1];
    // ⚠️ 两条注释分支**不再看 `prevIsValue`** —— 2026-09-26 实测踩到：daemon.mjs 第 61 行的
    //    JSDoc `/**` 前面是上一个模板字符串的收尾 `` ` ``，`prevIsValue` 判定"后面是值"，
    //    于是注释分支被整个跳过 → `/**` 变成三个 op token（`/` `*` `*`），
    //    注释正文被当代码切词，里面注释里的 `真/假` 被当成**正则起点**，
    //    一口气吞掉 121 字符（第 96~98 行），中文字符落到代码通道变成 op token
    //    （`{"v":"次","t":"op"}`），后面几百行的作用域判定全部失真。
    //    注释里的 `//` / `/*` 在 JS 里本来就是注释，`prevIsValue` 只该管**正则**。
    if (c === "/" && c2 === "/") {
      while (i < src.length && src[i] !== "\n") i++; continue;
    }
    if (c === "/" && c2 === "*") {
      i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue;
    }
    // 正则字面量：前面不是"值" 且 后面还跟着东西 → 按 / … /flags 扫
    if (c === "/" && !prevIsValue(out, out.length) && i + 1 < src.length && !/[\s=:]/.test(src[i + 1])
        && !(src[i + 1] === "/" && src[i + 2] === "/")) {
      i++;
      let inClass = false;
      const _s0 = i;
      while (i < src.length && src[i] !== "/") { if (src[i] === "\\") i++; else if (src[i] === "[") inClass = true; else if (src[i] === "]") inClass = false; i++; }
      i++; while (i < src.length && /[gimsuy]/.test(src[i])) i++;
      out.push({ type: "str", value: "/", start: 0, end: 0 }); continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const q = c; i++;
      while (i < src.length && src[i] !== q) { if (src[i] === "\\") i++; i++; }
      i++; out.push({ type: "str", value: q, start: 0, end: 0 }); continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i; while (j < src.length && /[\w$]/.test(src[j])) j++;
      out.push({ type: "id", value: src.slice(i, j), start: i, end: j }); i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(c2 || ""))) {
      let j = i; while (j < src.length && /[\w.]/.test(src[j])) j++;
      out.push({ type: "num", value: src.slice(i, j), start: i, end: j }); i = j; continue;
    }
    out.push({ type: "op", value: c, start: i, end: i + 1 }); i++;
  }
  return out;
}

/** 取第 i 个 token 之前/之后**第一个非空 token**（切词时空白也当 op，直接取会拿到"空格"）。 */
const skipWs = (tk, i, dir) => {
  for (let k = i; k >= 0 && k < tk.length; k += dir) {
    const t = tk[k];
    if (t && (t.type !== "op" || !/^\s+$/.test(t.value))) return t;
  }
  return null;
};

/**
 * `fromIdx` 之后（跳过空白）是不是 `=>`？
 * ⚠️ 本词法器把 `=>` 切成 `=` 和 `>` **两个 token**，中间还可能夹着空白 token。
 *    按下标 `matched+2` 去取会拿到"空白"（`(r) => (` 里 matched+1 是 `=`、matched+2 是空格），
 *    于是箭头一律判不出来 —— 2026-09-26 卡在这：L1393-1397 的 `r` 连形参自己都被报成泄漏。
 *    判据要用 token 自己的 `end` 跨过 `=` 本身，别数下标。
 */
function arrowAfter(tk, fromIdx) {
  const step = (k) => { while (k < tk.length && tk[k] && tk[k].type === "op" && /^\s+$/.test(tk[k].value)) k++; return k; };
  const ai = step(fromIdx);                 // 跳过空白 token
  const a = tk[ai];
  if (!a || a.type !== "op" || a.value !== "=") return false;
  const bi = step(ai + 1);                  // 🔴 全程用**下标**，别拿 token 的 start/end（那是字符偏移）
  const b = tk[bi];
  return !!(b && b.type === "op" && b.value === ">");
}

/** 从 `(` 起找配对的 `)`（形参表要按层切，不能只看下一行）。找不到返回 -1。 */
function matchParenFwd(tk, openIdx) {
  let depth = 0;
  for (let k = openIdx; k < tk.length; k++) {
    const t = tk[k];
    if (t.type === "op" && "({[".includes(t.value)) depth++;
    else if (t.type === "op" && ")}]".includes(t.value)) { depth--; if (depth === 0) return k; }
  }
  return -1;
}

/**
 * 取形参名。只看 depth===1 的标识符：解构里的名字同样会被收进来
 * （`({a,b}) => {}` 在 JS 里就是真声明），而 `= 默认值` 后面那段只是表达式。
 */
function collectParams(tk, openIdx) {
  const names = [];
  let depth = 0;
  for (let k = openIdx; k < tk.length; k++) {
    const t = tk[k];
    if (t.type === "op" && "({[".includes(t.value)) depth++;
    else if (t.type === "op" && ")}]".includes(t.value)) { depth--; if (depth === 0) break; }
    // 🔴 撞到 `=>` 就停：**箭头体不是形参表的一部分**。
    //    不截断的话，`.map((n) => +n.toFixed(4))` 会从外层 `.map(` 一路扫到 `.toFixed(`，
    //    把箭头**体里**的方法名 `toFixed` 收成形参（`ps=["toFixed"]`），
    //    而真正的形参 `n` 因为处在 `(n)` 的 depth 2 上被彻底漏掉
    //    —— 2026-09-26 实测：`n` 连形参自己都被报成泄漏（L1070 col44/col51 两条）。
    //    `=>` 在本词法器里是两个 token（`=` 和 `>`），中间夹着空白 token，要跳过空白再判。
    else if (t.type === "op" && t.value === "=" && depth === 1) {
      const nx = skipWs(tk, k + 1, +1);
      if (nx && nx.type === "op" && nx.value === ">") break;
    }
    else if (t.type === "id" && depth === 1 && !KEYWORDS.has(t.value)) {
      // 🔴 紧跟 `.` 的不是形参，是**属性访问**。
      //    2026-09-26 踩到：`const slots = (round.resolved || [])` 这个 `(` 前面是 `=`，
      //    按"=` 后面必是参数表"被认成形参表，`collectParams` 就把 `round` / `resolved`
      //    当成形参收走，再和真正的 `(r)` 合并成一张错表 —— 于是 `r` 被判成"看不见"，
      //    L1393-1397 连报 16 条假阳性。少这么一条，护栏在最常用的 `.map((x) => …)` 上
      //    直接失准。
      const nxt = skipWs(tk, k + 1, +1);
      const prv = skipWs(tk, k - 1, -1);
      // 两侧都要挡：`a.b` 里的 `b` 后面是 `.`，而 `.b` 里的 `b` 前面是 `.`
      // （只挡后面，`round.resolved` 会把 `resolved` 收进来，见下面 `parenIsParams` ③）。
      if (nxt && nxt.type === "op" && nxt.value === ".") continue;
      if (prv && prv.type === "op" && prv.value === ".") continue;
      names.push(t.value);
    }
  }
  return names;
}

/**
 * 这个 `(` 是**形参表**还是**普通括号**？两条判据，缺一条就会炸出上千条假阳性：
 *   ① 配对的 `)` 后面紧跟 `{` → 是参数表（`function f(a){}` / `catch(e){}` / 对象方法 `m(a){}`）。
 *      ⚠️ 反例必须挡掉：`if (x) {` / `while (x) {` / `switch (x) {` 后面也紧跟 `{`，
 *         于是 `x` 会被当成形参，反而**淹没真泄漏**。所以前面是关键字的一律不算。
 *   ② 前面是 `=` / `=>` / `)`（IIFE）或 `async` / `function` → 也是参数表。
 *
 * 🕰️ 2026-09-26 第一版只写了「括号不参与作用域，跳过」，于是**所有箭头/函数形参都没登记**，
 *    daemon.mjs 立刻炸出 2002 条假阳性（emit x109 / run x89 / action x62 …），
 *    —— 而且坏版本 2000 条、好版本 2002 条，**两个版本报的数几乎一样**，
 *       看上去就像"这个扫描器测不出东西"。假阳性不是噪音，是**把护栏本身废掉了**。
 */
function parenIsParams(tk, openIdx) {
  const matched = matchParenFwd(tk, openIdx);
  if (matched < 0) return false;
  const n = skipWs(tk, matched + 1, +1);
  // ⚠️ `=>` 在本词法器里是 `=` 和 `>` **两个 token**（中间还夹着空白 token），
  //    所以"配对括号后面跟的是箭头"得跳过空白再判。
  const isArrow = (!!n && n.type === "op" && n.value === "=>") || arrowAfter(tk, matched + 1);
  // ① 配对 `)` 后紧跟 `{` → 函数体 / 对象方法 / `catch (e) {`。
  //    ⚠️ 反例必须挡掉：`if (x) {` / `while (x) {` / `switch (x) {` 后面也紧跟 `{`，
  //        于是 `x` 会被当成形参，反而**淹没真泄漏**。所以前面是关键字的一律不算。
  if (n && n.type === "op" && n.value === "{") {
    const before = skipWs(tk, openIdx - 1, -1);
    if (!(before && before.type === "id" && KEYWORDS.has(before.value))) return true;
  }
  // ② 🔴 配对 `)` 后紧跟 `=>` → **这个括号就是箭头的形参表**。
  //    这是唯一一条不需要看"前面是什么"的判据，也是最该先成立的：
  //    `.map((n) => …)` 里**只有内层 `(n)` 是形参表**，外层 `.map(` 是调用参数列表。
  //    2026-09-26 之前写成"`.foo(` 前面是 `.` 就是形参表"，于是外层也被判成形参表 ——
  //    后果：外层把它扫到的东西（`toFixed`）当形参收走，内层的 `n` 反而漏掉，
  //    `n` 连形参自己都被报成泄漏（L1070 col44 / col51 两条）。
  if (isArrow) return true;
  const prev = skipWs(tk, openIdx - 1, -1);
  // ③ 前面是 `=` / `=>` / `)`（IIFE）/ `,` / `(` → 也只能是形参表。
  //    ⚠️ `=` 这一条不能收：收了 `const readRegion = (name, fn, isOk = (r) => …)` 的
  //       三个形参全丢（2026-09-26 试过只留 `)` `,`，立刻冒出 `name x8` / `p x8` / `im x7`
  //       三条假阳性）。它唯一的风险是 `const a = (x.y || [])` 这种**分组括号** ——
  //       但那个括号里的属性名会被 `collectParams` 两侧躲 `.` 的规则挡掉，不会污染。
  if (prev && prev.type === "op" && ["=", "=>", ")", "(", ","].includes(prev.value)) return true;
  return !!(prev && prev.type === "id" && ["async", "function"].includes(prev.value));
}

/**
 * 顺着 `const/let/var` 之后找**整条声明语句**的所有名字：
 *   `const a = 1, b = 2` 里的两个、`const [a,b] = x` / `const {a,b} = x` 里的解构名。
 * ⚠️ 只取第一个名字是不够的 —— `const a = …, b = …` 里的 `b` 会被当成"没声明的引用"，
 *    而 `b` 在文件里十有八九别处也用过，于是又是一条假阳性（2026-09-26 实测踩到）。
 */
function collectDeclarators(tk, i) {
  const names = [];
  // mode: "top"=声明语句主干 / "pattern"=解构组（要收名字） / "valueGroup"=值里的花括号（不收）
  let mode = "top", nest = 0, cd = 0, state = "name";
  for (let k = i; k < tk.length; k++) {
    const t = tk[k];
    if (t.type !== "op") {
      if (mode === "pattern" && t.type === "id" && !KEYWORDS.has(t.value)) names.push(t.value);
      else if (mode === "top" && state === "name" && t.type === "id" && !KEYWORDS.has(t.value)) { names.push(t.value); state = "value"; }
      continue;
    }
    const v = t.value;
    if (mode !== "top") {                       // 组内部：只关心括号配平，别的都不算声明
      // 解构组关掉 → 后面是**源表达式**，state 必须翻成 "value"：
      //   否则 `for (const [name, box] of Object.entries(r.regions))` 会把 `Object` 也登记成
      //   声明（2026-09-26 实测唯一的残留假阳性），于是 `Object.keys(...)` 变成"看得见"。
      //   `const {a} = x, y = 2` 那种"组后还有声明"不受影响：中间的 `=` 会先把 state 翻回 value，
      //   逗号那条规则再把它翻回来。
      if ("])}".includes(v)) { if (--nest === 0) { mode = "top"; state = "value"; } }
      else if ("({[".includes(v)) nest++;
      continue;
    }
    // 值位置的 `{` 不是解构：它是对象/函数体。⚠️ 收进去会出两件事 ——
    //   (a) 把整个函数体的标识符登记成声明（2026-09-26：`const readHud = async () => {`
    //       一路吞到 1406 行，把里面的 `ensurePanelLayout` 登记进父作用域，真泄漏被洗白）；
    //   (b) 它里面的逗号会把 state 翻回"待声明"，于是下一行的 `{ img: im, b64: bb }` 被
    //       当成解构，跨行多收一个 `b64`（实测同一份文件里两条一起犯）。
    if ("({[".includes(v)) { mode = state === "name" ? "pattern" : "valueGroup"; nest = 1; continue; }
    if (v === "(") { cd++; continue; }
    if (v === ")") { if (cd > 0) cd--; else break; continue; }   // 配平完再来一个 → 语句结束
    if (v === ";") break;
    if (v === "=") { state = "value"; continue; }
    // ⚠️ 逗号什么时候算"下一个声明者"？看它在不在值里面：`const a = 1, b = 2` 算，
    //    而 `Math.max(6, Math.round(x))` 里的不算 —— 不分清楚的话 `Math.round` 会被
    //    登记成声明，于是每处 `Math.xxx` 都变成"看得见"，一批全局级别的假阳性。
    if (v === "," && cd === 0) { state = "name"; continue; }
  }
  return names;
}

/**
 * 扫一坨源码，返回「作用域外引用」清单。
 * @param {string} src
 * @returns {{ leaks: Array<{name,line,col,declaredAt}>, declaredTotal: number }}
 */
export function findScopeLeaks(src, opts = {}) {
  const { traceName = null, traceMax = 5 } = opts;
  const tk = tokenize(src);
  const scopes = [{ kind: "program", decls: new Set(), parent: null }];
  const stack = [0];
  const declaredEverywhere = new Map();     // name -> 首次声明的位置
  const leaks = [];
  const seen = new Set();

  const cur = () => scopes[stack[stack.length - 1]];
  const lineOf = (pos) => src.slice(0, pos).split("\n").length;
  const colOf = (pos) => pos - (src.lastIndexOf("\n", pos - 1) + 1) + 1;
  const declare = (name, pos) => {
    cur().decls.add(name);
    if (!declaredEverywhere.has(name)) declaredEverywhere.set(name, { line: lineOf(pos), col: colOf(pos) });
  };

  let i = 0, pendingParams = null, pendingNames = null, traced = 0;
  while (i < tk.length) {
    const t = tk[i];

    // ---- 块 / 函数体 ----
    if (t.type === "op" && t.value === "{") {
      const kind = Array.isArray(pendingParams) ? "func" : "block";
      scopes.push({ kind, decls: new Set(), parent: stack[stack.length - 1], line: lineOf(t.start) });
      if (Array.isArray(pendingParams)) for (const p of pendingParams) scopes[scopes.length - 1].decls.add(p);
      pendingParams = null; pendingNames = null;
      stack.push(scopes.length - 1);
      i++;                                   // 空块 `{ }` 立刻合上
      if (tk[i] && tk[i].type === "op" && tk[i].value === "}") { stack.pop(); i++; }
      continue;
    }
    if (t.type === "op" && t.value === "}") { if (stack.length > 1) stack.pop(); i++; continue; }
    // 形参表：登记到**紧随其后的那个 `{`** 上去（函数体/箭头体）。`(` 与 `)` 都不产生作用域。
    //   ⚠️ 顺序要紧：形参在 `(...)` 里就见完了，`=>` 才出现 —— 所以必须在 `(` 处取值，
    //      不能在 `=>` 处才拍脑袋（第一版就是这么写的，结果一个形参都没登记上）。
    if (t.type === "op" && t.value === "(") {
      if (pendingParams === "paren" || parenIsParams(tk, i)) {
        const ps = collectParams(tk, i);
        if (Array.isArray(pendingParams)) {
          // 已经在某个参数表里了。里面的括号只有一种情况是**嵌套箭头的参数表**
          // （`(box) => ({…})` 里那个包住对象字面量的 `(` 只是分组，不能算）。
          // 分错的后果都很硬：把分组当参数表 → 形参被对象键名顶掉（`box` 假阳性）；
          // 把嵌套箭头当分组 → 真正的内层形参丢失。所以一律**并入**，宁可少报不误报。
          const matched = matchParenFwd(tk, i);
          const n = matched < 0 ? null : skipWs(tk, matched + 1, +1);
          const arrowNext = (n && n.type === "op" && n.value === "=>") || arrowAfter(tk, matched + 1);
          if (arrowNext) {
            pendingParams = [...new Set([...pendingParams, ...ps])];
            // 🔴 合并完必须**同步刷新豁免表**：外层参数表是空的时候（`(round.resolved || [])`
            //    那种分组括号扫出来就是空表），`r` 会一路漏到内层才被认出来，
            //    中间那几处引用全被当成"看不见"报成假阳性。
            pendingNames = new Set(pendingParams);
          }
          i++; continue;
        }
        pendingParams = ps;
        // 形参**本身**不能再当引用复核一遍 —— 它们要等 `{` 打开才进作用域，
        // 于是 `(im, origB64) => {}` 里的 `im` 此刻"看不见"，又被别处的同名声明捞回来，
        // 报成一条假阳性。登记期间直接跳过（下面 `pendingNames`）。
        pendingNames = new Set(ps);
      }
      i++; continue;
    }
    if (t.type === "op" && (t.value === "[" || t.value === ")" || t.value === "]")) { i++; continue; }
    // 语句结束就把悬着的形参表清掉：表达式体箭头 `(x) => x.a` 后面没有 `{`，
    // 那份 pending 会一直挂着，把后面一条语句的参数表全带偏。
    if (t.type === "op" && t.value === ";") { pendingParams = null; pendingNames = null; i++; continue; }

    // ---- 声明：一个 token 只干一件事，别整语句扫（那样遇到第一个 `const` 就会吞掉半份文件）----
    if (t.type === "id" && (t.value === "const" || t.value === "let" || t.value === "var")) {
      for (const n of collectDeclarators(tk, i + 1)) declare(n, t.start);
      // 跳过 `const` 与紧随其后的名字/开括号，后面的 `= 值` 照常扫（里面可能是别的东西）。
      i += 2; continue;
    }
    // 函数声明名立刻登记；形参留给紧跟其后的 `(`（下面 `(` 分支里 `pendingParams==="paren"`）。
    if (t.type === "id" && t.value === "function") {
      const nxt = tk[i + 1];
      if (nxt && nxt.type === "id" && !KEYWORDS.has(nxt.value)) declare(nxt.value, t.start);
      pendingParams = "paren";
      i++; continue;
    }
    // `catch (e) {}`：形参表长在关键字后面，得先记住"下一个 `(` 是参数表"。
    if (t.type === "id" && t.value === "catch") { pendingParams = "paren"; i++; continue; }
    // `=>` 只负责"别把已经攒下的形参表冲掉"：`(a,b) => {}` 的取值发生在 `(` 处，
    // 这里再动一次就会把 `a,b` 抹成空数组（第一版栽在这）。
    if (t.type === "op" && t.value === "=>") {
      if (!Array.isArray(pendingParams)) {
        const prev = skipWs(tk, i - 1, -1);
        if (prev && prev.type === "id" && !KEYWORDS.has(prev.value)) pendingParams = [prev.value];
      }
      i++; continue;
    }

    // ---- 引用 ----
    if (t.type === "id" && !KEYWORDS.has(t.value)) {
      const prev = skipWs(tk, i - 1, -1), next = skipWs(tk, i + 1, +1);
      const isProperty = prev && prev.type === "op" && prev.value === ".";
      const afterOpen = prev && prev.type === "op" && "{,".includes(prev.value);
      const isKey = afterOpen && next && next.type === "op" && next.value === ":";
      const isShorthand = afterOpen && (!next || next.type !== "op" || !"=:".includes(next.value));
      if (!isProperty && !isKey && !isShorthand && !(pendingNames && pendingNames.has(t.value))) {
        // 🔴 `stack` 装的是**作用域下标**（[0,22] 这种），不是 0..length-1 的连续下标。
        //    第一版写成 `for (k = stack.length-1; k>=0; k--) if (scopes[k]...)` —— 那只查了
        //    scopes[1] 和 scopes[0]，**永远漏掉 scopes[22]**，于是所有嵌套函数里的引用全被
        //    判成"看不见"，daemon.mjs 直接炸出 2002 条假阳性（emit x109 / run x89 / action x62 …）。
        //    症状很迷惑：同一条日志里 `scopes[22].decls.has("emit")` 明明是 true，
        //    上面这圈循环却返回 -1 —— 因为循环压根没走到 22。下标迭代 vs 取值迭代，差一个层次。
        let found = false, foundIn = -1;
        for (let n = stack.length - 1; n >= 0; n--) {
          const k = stack[n];
          if (scopes[k].decls.has(t.value)) { found = true; foundIn = k; break; }
        }
        if (!found) {
          const other = declaredEverywhere.get(t.value);
          if (other) {
            const key = `${t.value}@${t.start}`;
            if (!seen.has(key)) {
              seen.add(key);
              // ⚠️ 用**自己的**计数器，别拿 leaks.length 当闸 —— 别的名字先报满 5 条，
              //    就会把想看的那条悄悄吞掉（调试"为什么这条假阳性"时踩过）。
              if (traceName && t.value === traceName && traced < traceMax) {
                traced++;
                const recheck = stack.map((k) => k + ":" + scopes[k].decls.has(t.value));
                console.log("[trace] " + JSON.stringify({ name: t.value, tok: i, type: t.type, line: lineOf(t.start), stack, foundIn, recheck }));
              }
              leaks.push({ name: t.value, line: lineOf(t.start), col: colOf(t.start), declaredAt: other });
            }
          }
        }
      }
    }
    i++;
  }
  // ⚠️ 词法器的洞会让结果整体失真（1998 条假阳性、或者完全抓不到真泄漏），
  //    与其悄悄给一份错答案，不如在这里**炸出来** —— 配平是词法器正确性的最低要求。
  return { leaks, declaredTotal: declaredEverywhere.size, unbalanced: findUnbalanced(tk) };
}

/** `{[(` 与 `}])` 的计数差（正数 = 有开没闭）。 */
export function findUnbalanced(tk) {
  let open = 0, close = 0, paren = 0;
  for (const t of tk) {
    if (t.type !== "op") continue;
    if (t.value === "{" || t.value === "(" || t.value === "[") open++;
    if (t.value === "}" || t.value === ")" || t.value === "]") close++;
  }
  return open - close;
}
