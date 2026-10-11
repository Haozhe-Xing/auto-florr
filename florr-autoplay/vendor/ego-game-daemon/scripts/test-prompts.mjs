// test-prompts.mjs —— 「提示词」层的回归：钉住那些"曾经写错、让模型读错东西"的措辞。
//
// 为什么单独成一套：主循环里模型的每一步都由提示词驱动，而提示词里的**事实性描述**
// （等级在屏幕哪、已投资节点长什么样）如果过期/写错，模型会稳定地读错 —— 而且
// **不报错**，只表现为"数字很离谱 / 老是点空"。2026-09-21 就踩到两处：
//   ① games.json 的 level 描述还在说"看角色名『Guest #xxxx』旁边的『N级』小标签"，
//      而角色名早就被改成 florrybot 了 → 模型找不到那个标签 → 等级读成 35/14/1/7。
//   ② 天赋节点的判据方向写反了（先是"鲜艳=未投资 / 灰暗=已投资"）。实测是三档：
//      **中性灰**（[108,108,108]，chroma 0）= 锁定；**暗彩色**（暗绿/暗蓝紫/暗橄榄，chroma 35~52）
//      = 已解锁但没投资（**最该按的**）；**亮彩色**（鲜绿/明黄，chroma ≥80，实测 121）= 已投资。
//      而且**每个节点都挂着红字数字徽章**，"有没有数字"根本不区分状态。
//      更要命的是 `reconcile` 让**模型可以推翻像素**（preferModel），所以提示词写反不只是自己错 ——
//      它会把像素侧算对的结论也一起带偏。
//   ③ 主提示词从没提过"挂机检测"浮层，且 screen 枚举里没有 panel。
//
// 跑法：node test-prompts.mjs   （纯 Node，无浏览器、无模型）
const __SKILLS_SELF = decodeURIComponent(new URL("../..", import.meta.url).pathname.replace(/\/$/, ""));   // 技能目录：相对自身定位，不再拼 ~/.workbuddy/skills
const S = __SKILLS_SELF;

const { readFileSync } = await import("node:fs");
const games = readFileSync(`${S}/ego-game-registry/games.json`, "utf8");
const gjson = JSON.parse(games);
const decide = readFileSync(`${S}/ego-vlm-decide/scripts/decide.mjs`, "utf8");
const review = readFileSync(`${S}/ego-game-daemon/scripts/review.mjs`, "utf8");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};

const lvlDesc = gjson?.games?.["florr.io"]?.stats?.fields?.level?.desc || "";

console.log("== 等级读数描述（games.json）==");
ok(lvlDesc.length > 20, "有 level.desc");
ok(/florrybot/.test(lvlDesc),
  "点名了**当前真实角色名** florrybot（旧的只提『Guest #xxxx』，模型照着找找不到）");
// 2026-09-21 用 crop-montage 从真截图裁 HUD 核实过：等级是**写在名字条下方那条经验条上**的
// 『14级』（黄底深色字）。之前写成「角色名左侧的裸数字、不一定带『级』字」是**错的** ——
// 那会让模型不去认那个（唯一正确的）『N级』标签。
ok(/经验条/.test(lvlDesc) && /名字条(正)?下方/.test(lvlDesc),
  "指明等级写在**名字条正下方的经验条**上（真机像素核实过的位置）");
ok(/『14级』|14级/.test(lvlDesc), "给出真实样例『14级』，并说明带『级』字");
ok(/不(要|能).*(读|猜)|别读|不要读/.test(lvlDesc) || /花瓣/.test(lvlDesc),
  "明确警告不要读别的数字（花瓣格子数量/天赋点数/伤害数字）");
ok(/天赋点/.test(lvlDesc),
  "点名『N 天赋点』这个具体干扰源（实测模型真把它读成等级 35）");

console.log("\n== 主决策提示词（decide.mjs::buildPrompt）==");
ok(/screen":"ingame\|menu\|loading\|dead\|panel/.test(decide),
  "screen 枚举里包含 panel（否则模型永远不会报 panel，而代码里有依赖它的闸门）");
ok(/挂机检测/.test(decide), "提示词里提到了『挂机检测』浮层（原来一个字都没写）");
ok(/将圆球拖动到终点|AFK Check|drag the ball/.test(decide), "描述了挂机检测长什么样（拖圓球到终点 / AFK Check）");
// 最关键的一条：挂机浮层必须报 ingame、绝不能报 panel —— 否则会触发 afk_skipped_panel
// 闸门、跳过像素版挂机解除，然后被踢下线。
ok(/挂机检测[\s\S]{0,400}?screen=\\"ingame\\"/.test(decide),
  "明确要求把挂机检测报成 ingame 屏（不是 panel）—— 源文件里写作反斜杠转义的双引号");
ok(/跳过解除|报成 panel/.test(decide),
  "说清了为什么不能报 panel（bot 会跳过自动解除 → 被踢下线）");
// 反过来的坑：叫模型给出圆球坐标 → bot 会去**单击**球（单击解不开），
// 而 clickRepeat>2 就写进 inertClicks + 跨轮知识，把那个位置永久拉黑。
ok(/clickAt 填 null/.test(decide) && /hold 填 0/.test(decide),
  "要求挂机浮层时 clickAt=null、hold=0（不要给坐标，否则球的位置会被「点不动」黑名单拉黑）");
ok(/不要自己动手|不是单击|连续拖动/.test(decide),
  "说明解除由 bot 像素流程连续拖拽完成，模型不要自己点/拖");

console.log("\n== 天赋节点判据（review.mjs）==");
// 判据必须是**三档**（2026-09-21 用"整帧逐候选"量 + 帧对差分实测定论，不是推理）：
//   中性灰 [108,108,108] chroma 0 = **锁定**（按了没反应 → 算未投资，但别指望有反应）；
//   暗彩色（暗绿/暗蓝紫/暗橄榄…）chroma 35~52 = **已解锁但没投资 = 最该按的**；
//   亮彩色（鲜绿/明黄…）chroma ≥80（实测 121）= **已投资**（按下去只会撤销）。
// ⚠️ 这条曾两度被写反：先是"鲜艳=未投资"，改成两档时又把**锁定**当成了**未投资**（只按灰节点 → 一点没花出去）。
// ⚠️ 根因之一是把**面板红底(113)/花朵图形(142)** 当成了"未投资样本"。钉死三档，防止再走回头路。
// ⚠️ 只断言"提到中性灰"是不够的（两档版本也这么说）——必须同时钉住**暗彩色 = 该按**这一档，
//    否则两档模型能再次通过这条断言（这是它上次蒙混过关的原因）。
ok(/中性灰/.test(review) && /锁定/.test(review)
  && /暗彩色/.test(review) && /最该按/.test(review)
  && /亮彩色/.test(review) && /已经投资过/.test(review),
  "三档方向都写对：中性灰=锁定 / 暗彩色=最该按 / 亮彩色=已投资(别按)");
ok(/别只看/.test(review) && /数字/.test(review),
  "明确警告别只看角上有没有数字（实测三种节点的角上都挂着数字）");
// chooseTalentNode 的候选是**像素已判过未投资**的，所以提示词绝不能引导模型"看到数字就答 null"，
// 否则新上线的模型选节点功能会被自己一句话关掉（答 null → 每次退回纯代码排序）。
{
  const i = review.indexOf("chooseTalentNode");
  const seg = review.slice(i, i + 3000);
  ok(!/带数字的是已投资|没有数字/.test(seg), "chooseTalentNode 不把「有没有数字」当候选判据");
  ok(/已经由像素判据确认过还没投资/.test(seg), "明确告诉模型候选已由像素确认未投资（只需按目标挑）");
}

// ── 开始页面（标题页）判定（2026-09-22 补）──────────────────────────────────
// 为什么要单独钉：这是**唯一一个"背景和局内一模一样"的页面**（同一片草地 + 飘落花瓣），
// 所以"看到草地"在这里零区分力 —— 实测模型两头都错过：把**局内**帧报成 menu
// （`1790068950407-d99.png`：岩石墙区域、角色就在画面中间，却报了 menu + startAt=[0.6,0.65]）
// → 代码以为该重来 → 整页刷新白丢一局；把开始页报成 ingame → 对着标题页按住左键，永远进不去。
// ⚠️ 断言打在**生成出来的提示词**上（不是源码文本）：只查源码会让"块写了但没 push 进去"漏网。
console.log("\n== 开始页面（标题页）判定 ==");
{
  const { buildPrompt } = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
  // 这一块是无条件拼进去的（不依赖 def），所以空 def 也能测出来。
  const prompt = buildPrompt({}, {});
  ok(/【开始页面（标题页）怎么认】/.test(prompt), "提示词里有**独立的开始页判定块**（不是夹在枚举里一句话）");
  ok(/很大的游戏标题文字/.test(prompt) && /florr\.io/.test(prompt),
    "正面特征①：很大的标题 logo（点名 florr.io）");
  ok(/账号名/.test(prompt) && /绿色圆角按钮/.test(prompt) && /「开始」/.test(prompt),
    "正面特征②：账号名 + 紧挨它的绿色圆角「开始」按钮（这才是它，不是别的绿按钮）");
  ok(/没有\*\*自己的角色/.test(prompt) && /卡组栏/.test(prompt) && /血条/.test(prompt),
    "正面特征③：**没有**角色 / 左上角血条经验条 / 底部卡组栏（「没有的东西」才是关键判据）");
  ok(/背景就是局内的同一片草地/.test(prompt) && /不能\*\*当成 ingame/.test(prompt),
    "点明最大的陷阱：开始页背景就是局内那片草地 → 不能据此判 ingame");
  ok(/把局内报成 menu/.test(prompt) && /白丢一整局/.test(prompt),
    "反向警告：局内帧报成 menu 会整页刷新白丢一局（实测踩过）");
  ok(/startAt[\s\S]{0,120}?按钮\*\*中心\*\*/.test(prompt) && /0\.56, 0\.54/.test(prompt),
    "startAt 要按钮**中心**，并给出实测参考值 [0.56, 0.54]");
  ok(/拿不准就把 startAt 填 null/.test(prompt),
    "拿不准就填 null（位置类事实交给像素兜底，不许瞎猜 —— 猜错会点到空白草地上）");
  // 死亡页口径：把它从 menu 里摘出来（代码侧有独立 dead 分支，且死亡要记账）
  ok(!/menu=登录页\/开始页\/死亡重来页/.test(prompt) && /menu=登录页\/开始页（标题页）/.test(prompt),
    "枚举里 menu **不再**包含「死亡重来页」（那条老说法会让死亡不计账）");
  ok(/死亡结算页报 dead，不要报 menu/.test(prompt) && /绿色按钮也\*\*更小\*\*/.test(prompt) && /122px/.test(prompt),
    "死亡页明确要求报 dead，并给出判别依据：**更小的绿按钮 + 没有大 logo**（122px vs 79~90px）");
  ok(/开始页没有灰色『关闭』/.test(prompt), "补充正面对照：开始页**没有**灰色『关闭』（死亡页才有）");

  // 注册表里的"为什么"（防以后有人把 menuStartAt 当成死亡页坐标用）
  const why = gjson?.games?.["florr.io"]?.["$menuStartAtWhy"] || "";
  const menuAt = gjson?.games?.["florr.io"]?.["menuStartAt"];
  ok(/6 张真帧/.test(why) && /起名页/.test(why) && /死亡结算页/.test(why),
    "games.json 解释了开始页与「起名页 / 死亡结算页」的区别（用真帧核过）");
  ok(/122/.test(why) && /79~90/.test(why) && /尺寸是唯一的判别依据/.test(why),
    "写下了尺寸这个唯一判别依据（122 vs 79~90）");
  ok(Array.isArray(menuAt) && Math.abs(menuAt[0] - 0.5576) < 1e-6 && Math.abs(menuAt[1] - 0.5422) < 1e-6,
    "menuStartAt 仍是像素实测值 [0.5576, 0.5422]（别被手改）", JSON.stringify(menuAt));
}

// ── 界面语言（2026-09-23 事故）──────────────────────────────────────────────
// 起因：florr 的界面语言存在 localStorage.florrio_lang，被外部改成 pt_BR 后整副卡组都成葡语名，
// 而 ROLE_WORDS 只认中文+英文 → 全部退化成 offense → minHeal（唯一硬约束）**静默**架空，
// 死亡率 0.64→3.05 次/小时。所以这里钉三件事：① 提示词必须声明"界面应该是中文/英文"这个事实；
// ② 必须给模型一个**表达"要改语言"的出口**，且**禁止它自己去点设置菜单**；
// ③ registry 必须每轮开局把语言**钉死**（代码侧兜底）。
console.log("\n== 界面语言 ==");
{
  const { buildPrompt, parseAction } = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
  const prompt = buildPrompt({}, {});
  ok(/【界面语言】/.test(prompt), "提示词里有独立的【界面语言】块");
  ok(/应当保持在\*\*中文\*\*/.test(prompt) && /英文也认得/.test(prompt),
    "声明『界面应当是中文（英文也认得）』这个事实");
  ok(/不要只认文字/.test(prompt) && /Jogar/.test(prompt),
    "点明按钮文字会随语言变（开始/Play/Jogar），让模型优先看位置+颜色");
  ok(/既不是中文也不是英文/.test(prompt) && /照样照实报/.test(prompt),
    "明确要求：看不懂的语言**照样照实报** screen/坐标，不许因为读不懂就改报 panel/menu");
  ok(/\*\*这是你有权做的\*\*/.test(prompt) && /\x22zh_CN\x22/.test(prompt),
    "明确告诉模型**它有权**表达「请把界面改回中文」，并给出唯一取值 \"zh_CN\"（玩家 2026-09-23 点名要的一条）");
  ok(/不要因为看不懂文字就改报 panel 或 menu/.test(prompt),
    "看不懂的语言**照样照实报** screen/坐标（不许因为读不懂就改报 panel/menu）");
  ok(/`lang` \*\*必须填 null\*\*/.test(prompt) && /不要每步都填/.test(prompt),
    "界面正常时必须填 null（实测 3b 会把字段当占位符复述，白触发重载）");
  ok(!/\x22en\x22（英文）/.test(prompt),
    "提示词**不再**提供 en：落盘值永远是注册表的目标值，模型这个字段只是『信号』不是『设定』（防与每轮钉死互相打架）");
  ok(/不要自己点左上角「设置」/.test(prompt) && /canvas/.test(prompt),
    "同时**禁止**它自己去点设置菜单：canvas 界面点错一次会把别的设置一起改坏");
  ok(/\x22lang\x22:null/.test(prompt), "JSON 模板里给出 `lang` 字段（缺失时的默认值是 null）");

  // 解析层：宽容但只收规范值
  ok(parseAction('{"screen":"ingame","lang":"zh-CN"}').lang === "zh_CN", "zh-CN → zh_CN（小模型的写法要宽容）");
  ok(parseAction('{"screen":"ingame","lang":"english"}').lang === "en", "english → en");
  ok(parseAction('{"screen":"ingame","lang":"de_DE"}').lang === null, "不认识的语言 → null（宁可不变，不可乱改）");
  ok(parseAction('{"screen":"menu","aim":[0.5,0.5]}').lang === null, "旧格式没有 lang 字段 → null（向后兼容）");

  // registry：每轮开局钉死语言（代码侧兜底，不依赖模型）
  const entry = gjson?.games?.["florr.io"]?.entry || [];
  const pin = entry.find((s) => s?.type === "ensureStorage" && s?.items?.florrio_lang);
  ok(!!pin, "entry 里有一步 ensureStorage 把 florrio_lang 钉死（幂等：已是目标值就整步跳过）");
  ok(pin?.items?.florrio_lang === "zh_CN", "钉的值是 zh_CN（与词表的中文口径一致）", JSON.stringify(pin?.items));
  ok(entry.indexOf(pin) < entry.findIndex((s) => s?.label === "开始"),
    "钉语言排在『点开始』**之前**（否则第一轮的界面还是错的）");
  const st = gjson?.games?.["florr.io"]?.storage;
  ok(st?.langKey === "florrio_lang", "registry 里声明了 storage.langKey（daemon 读它写语言，不硬编码）");

  // daemon 侧：**开局显式核对一次**。
  // ⚠️ 为什么非这样不可（实测踩到）：`def.entry` 只被 `replayEntry` 调用，而它只挂在
  // 5 条重启路径上 —— 正常开局（页面本来就在局内）**一次都不执行**。第一版只加在 entry 里，
  // 重启后新实例第一帧就是 `screen=ingame` → 整轮没跑 entry → 语言仍然是 pt_BR。
  const dsrc = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const pinAt = dsrc.indexOf('event: "lang_pinned"');
  const loopAt = dsrc.indexOf("for (let i = 0; i < cfg.steps; i++)");
  ok(pinAt > 0 && loopAt > 0 && pinAt < loopAt,
    "语言核对排在主循环**之前**（开局就跑，不依赖「这轮恰好又挂了」）");
  ok(/def\?\.storage\?\.langKey/.test(dsrc) && /def\?\.storage\?\.langDefault/.test(dsrc),
    "键名与目标值都从 registry 的 storage 读（不硬编码到 daemon 里）");
  ok(/lang_pin_failed/.test(dsrc) && /lang_ok/.test(dsrc),
    "稳态记 lang_ok、失败记 lang_pin_failed（静默失败要留痕）");
  // 模型侧修复的节流：实测 3b 会在看不懂的画面里连着几步复述 lang（界面已经是中文了还在报），
  // 而修一次要整页重载、会白丢一局 —— 所以要求连续 2 步佐证，并且一轮只重载一次。
  ok(/langStreak === 2/.test(dsrc) && /langActed/.test(dsrc),
    "模型报的语言问题要**连续 2 步**佐证、且一轮只修一次（防 3b 复述字段导致整轮反复重载）");
  // 修语言这一小段单独切出来断言 —— 它踩过两个坑，都写进测试免复发：
  //   ① 「写」和「重载」必须原子。旧版 = `setStorage`（无条件写）+ 闸门 `reloadIfAllowed`；
  //      闸门**会退避拒绝**，被拒后留下「存储已是 zh_CN、页面还渲染葡语」的半成品，而下一轮开局
  //      那次核对读到"已是目标值" → 记 `lang_ok` → 永远不修（原事故顺另一扇门回来）。
  //      `ensureStorage` = 先读 → 真不一致才写 → 写完自己重载，不存在中间态。
  //   ② 3b 误报必须零代价：提示词里 `lang` 唯一合法值就是目标值 zh_CN，它只表达"这屏字我读不懂"，
  //      界面本来就对时也会照抄。`ensureStorage` 读到达标就整步跳过（不写不重载）。
  const fixAt = dsrc.indexOf('event: "lang_request"');
  const fixEnd = dsrc.indexOf("steps += 1;", fixAt);
  const fixBlock = dsrc.slice(fixAt, fixEnd > 0 ? fixEnd : fixAt + 3000);
  ok(fixAt > 0 && /type: "ensureStorage"/.test(fixBlock),
    "模型侧修语言用 ensureStorage（幂等）：已是目标值就整步跳过 → 3b 误报零代价，不白重载丢一局");
  ok(!/reloadIfAllowed\("lang_fix"/.test(fixBlock) && !/type: "setStorage"/.test(fixBlock),
    "不许拆成『setStorage 无条件写 + 闸门重载』：闸门一退避就留下『存储已改、页面没重载』的半成品，且下轮读到已是目标值 → 永远不修");
  ok(/lang_false_positive/.test(fixBlock),
    "界面本来就对时记 lang_false_positive（不重载、不写，只留痕以便排障时区分『真改过』与『模型看错』）");
  ok(/replayEntry\("lang_fix"/.test(fixBlock),
    "真改动过（重载了）才重放入口，把对局拿回来");
  ok(/apply: langWant/.test(fixBlock),
    "落盘值永远是注册表的目标值（模型那个字段是信号、不是设定）");
}

// ── 拾取优先（2026-09-23 玩家要求"增加一个拾取卡牌优先的 prompt"）──────────────
// 背景：掉落的花瓣/卡牌是**唯一的成长来源**（等级、卡组全靠它），而模型默认行为是
// "看到怪就打 / 没怪就乱走"，掉落物掉在脚边也常视而不见 —— 表现为"一直在打，
// 但等级和卡组就是上不去"。这一块就是把"捡东西"提到打怪之前。
// 每条断言对应一个"不写就会踩"的坑：
//   · 不描述长什么样 → 模型根本认不出哪个是掉落物；
//   · 不说"走过去自动拾取" → 它会给 clickAt 去点，白费一步（本作不用点）；
//   · 不给例外（保命）→ 它会为了捡卡往怪堆里钻，死亡率反而上升。
console.log("\n== 拾取优先 ==");
{
  const { buildPrompt, parseAction } = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
  const prompt = buildPrompt({}, {});
  const at = prompt.indexOf("【拾取优先】");
  const block = at >= 0 ? prompt.slice(at, at + 900) : "";
  ok(at >= 0, "提示词里有独立的【拾取优先】块");
  ok(/小方块/.test(block) && /花瓣的图标/.test(block),
    "说清掉落物**长什么样**（地上的小方块 + 花瓣图标）—— 不描述模型根本认不出哪个是掉落物");
  ok(/碰到自动拾取|自动拾取/.test(block) && /不用点|不需要点击|不要点击/.test(block),
    "点明**走过去自动拾取、不用点**（本作点了也没用，还白费一步）");
  ok(/clickAt 仍然填 null|clickAt.*null/.test(block),
    "捡东西时 clickAt 仍然填 null（拾取不靠点击）");
  ok(/aim\s*指向|aim 指向/.test(block), "说清靠 **aim 指向**掉落物走过去");
  ok(/拾取优先于打怪|优先于打怪/.test(block), "明确**优先级：安全前提下拾取优先于打怪**");
  ok(/离你最近的|最近的/.test(block), "多个掉落物时先捡最近的（避免它在两个之间来回犹豫）");
  ok(/danger>=0\.7|danger>=0\.7/.test(block) && /不要为了捡卡往危险里钻|往危险里钻/.test(block),
    "唯一的**例外是保命**：danger>=0.7 时不许为捡卡往危险里钻（否则死亡率反升）");
  ok(/"\x22?pickup\x22?:null/.test(prompt) || /"pickup":null/.test(prompt),
    "JSON 模板里给出 `pickup` 字段（缺失时的默认值是 null）");

  // 解析：坐标类字段的通用口径 —— 越界夹、垃圾丢、缺字段 null
  ok(JSON.stringify(parseAction('{"screen":"ingame","pickup":[0.31,0.42]}').pickup) === "[0.31,0.42]",
    "pickup 正常坐标照收");
  ok(JSON.stringify(parseAction('{"screen":"ingame","pickup":[1.9,-0.5]}').pickup) === "[1,0]",
    "pickup 越界夹到 0..1（绝不能把角色指挥出画面）");
  ok(parseAction('{"screen":"ingame","pickup":"0.3,0.4"}').pickup === null, "pickup 是字符串 → 丢");
  ok(parseAction('{"screen":"ingame","aim":[0.5,0.5]}').pickup === null, "缺 pickup 字段 → null（向后兼容）");
}

// ── 面板内可滚动（2026-09-29 玩家要求"提醒决策模型背包和天赋区域可以滚轮滑动"）────
// 背景：模型默认"看到的就是全部"，而背包/天赋这类面板的清单**一屏装不下**
// （真帧实测背包滚动条滑块只占约 27%，下面还有好几屏）。于是它会得出"包里没有这张卡 /
// 没有这个天赋"的结论 —— 真值往往只是没滚到。这条提醒要让"看不到"不再等同于"没有"。
// 同时必须反向钉一条：滚轮在**局内**是缩放视角、在**面板内**才是滑动列表。老版 controls.notes
// 只写了"滚轮=缩放"，模型照着理解就会以为面板里也只能是缩放 → 不敢/不会去够下面的内容。
console.log("\n== 面板内可滚动 ==");
{
  const { buildPrompt } = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
  const prompt = buildPrompt({}, {});
  const at = prompt.indexOf("清单是可以滚动的");
  const block = at >= 0 ? prompt.slice(Math.max(0, at - 200), at + 800) : "";
  ok(at >= 0, "提示词里点明**背包 / 天赋面板的清单是可以滚动的**（不给这条，模型会把一屏当全部）");
  ok(/上下滑动列表/.test(block) && /不是缩放视角|不是缩放/.test(block),
    "明确面板上滚轮 = **上下滑动列表**、不是缩放（与局内的语义相反，必须写反例）");
  ok(/不等于它没有|不等于没有/.test(block),
    "明确『面板里没看到某个花瓣/天赋 ≠ 没有』（消除「看不到=没有」这个默认假设）");
  ok(/没滚到那一段/.test(block) && /不要据此判定/.test(block),
    "给出真正的解释：大概率只是**没滚到**，并禁止据此判『没有/用完了』");
  ok(/不要去点或拖滚动条/.test(block) && /会把卡组改坏/.test(block),
    "禁止模型自己去点/拖滚动条（花瓣是**拖拽**装备的，拖到条上会改坏卡组）");
  ok(/你不用自己去滚|不用自己去滚/.test(block),
    "说清翻页由 bot 侧流程用滚轮完成，模型只管照实报 screen 与 clickAt");
  // 反过来的坑：提醒"可以滚"很容易被理解成"你可以输出一个滚动动作"，而模型**没有**这个动作
  // （输出契约只有 aim/hold/clickAt）。多出来的字段会被 parseAction 丢掉，但模型会白费一步去规划它。
  ok(/"clickAt":null/.test(prompt) && !/"scroll"/.test(prompt) && !/"wheel"/.test(prompt),
    "JSON 模板里**没有** scroll/wheel 字段（提醒归提醒，输出契约不变，别让模型去规划不存在的动作）");

  // registry 侧：滚轮的**分区语义**要写在游戏自己的操作提示里（这段是原样拼进提示词的）
  const notes = gjson?.games?.["florr.io"]?.controls?.notes || "";
  ok(/滚轮/.test(notes) && /面板内/.test(notes) && /上下滑动列表/.test(notes),
    "controls.notes 区分了面板内滚轮 = 上下滑动列表");
  ok(/局内/.test(notes) && /缩放画面视角/.test(notes),
    "controls.notes 同时保留**局内**滚轮 = 缩放视角（两条并存，不能只留一条）");
  ok(/一屏装不下/.test(notes) && /没滚到那一段|只是没滚到/.test(notes),
    "写下了『一屏装不下 / 看不到≠没有』这个事实（实测滑块只占约 27%）");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
