// ego-vlm-decide —— 视觉决策层：把截图 + 游戏控制模型 → 一个结构化动作。
//
// 只负责"看懂画面并给建议"，不碰浏览器、不认识具体游戏。
// 任何"看图决策"的循环都能复用它，不限于游戏。
//
// 它是一个 OpenAI 兼容接口的薄封装：换模型/换网关只改 providers.json 或传参，
// 不用改代码。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
export const PROVIDERS_PATH = `${SKILL_DIR}/providers.json`;

async function readJson(path, fallback) {
  try {
    const fs = await import("node:fs/promises");
    return JSON.parse(await fs.readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

export async function providers() {
  return readJson(PROVIDERS_PATH, { default: null, providers: {} });
}

/** 解析 provider：可传名字，也可直接传 { api, key, model }。 */
export async function resolveProvider(input) {
  if (input && typeof input === "object" && input.api) return input;
  const cfg = await providers();
  const name = input || cfg.default;
  const p = cfg.providers?.[name];
  if (!p) throw new Error(`未知 provider "${name}"。可用：${Object.keys(cfg.providers || {}).join(", ")}`);
  return { ...p, name };
}

// ---------------------------------------------------------------- 提示词

const isCentered = (def) =>
  (def?.controls?.move || "cursor") === "cursor" && def?.controls?.characterCentered !== false;

/**
 * 界面语言的**规范值**：只允许中文 / 英文两种。
 *
 * 为什么要有这个字段（2026-09-23 事故）：
 *   florr.io 的界面语言**不在浏览器里**，而是存在游戏自己的 localStorage（键 `florrio_lang`）。
 *   它被外部改成 `pt_BR` 之后，整副卡组的花瓣名都成了葡语（Folha/Pedra/Ferrão…），
 *   而"保命卡分类表"（`loadout.mjs::ROLE_WORDS`）只认中文 + 英文 —— 于是所有卡都退化成
 *   "输出"，`minHeal` 这条**唯一的硬约束被静默架空**，死亡率 0.64 → 3.05 次/小时。
 *   所以这里给模型两件事：① 界面"应该是"中文/英文这个**事实**（免得它把看不懂的文字
 *   误报成 panel/menu）；② 一个**表达"要改语言"的出口** `lang` —— 改语言这件事由代码执行
 *   （直接写游戏的 localStorage），**不让模型去点设置菜单**：那是 canvas 界面，
 *   点错一次就把别的设置一起改坏。
 *
 * 值写得宽容一点（小模型会写 `zh` / `zh-CN` / `中文` / `english`…），但只有
 * **规范值**能落到 `lang` 上，其余一律当 null（宁可不变，不可乱改）。
 */
export const LANG_CANON = {
  zh_CN: ["zh", "zh_cn", "zh-cn", "zh_hans", "zh-hans", "chinese", "cn", "中文", "简体中文", "简体"],
  en: ["en", "en_us", "en-us", "english", "英文", "英语"],
};
const LANG_VALUES = '"zh_CN"';
/** 把模型给的任意写法收敛成规范值；认不出来 → null（不猜）。 */
export function normalizeLang(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s || s === "null" || s === "none") return null;
  for (const [canon, aliases] of Object.entries(LANG_CANON)) {
    if (s === canon.toLowerCase() || aliases.includes(s)) return canon;
  }
  return null;
}

/**
 * 由游戏定义生成提示词 —— 提示词不为任何单个游戏硬编码。
 * 新增游戏只要填好 registry 里的 controls 字段。
 *
 * @param opts.knowledge 由 knowledge.mjs 生成的"知识块"（自己的实测经验 + 外部攻略）。
 *   放在 policy **后面**是有意的：先说通用规则，再补"针对你当前情况"的具体结论，
 *   模型的注意力更靠后，具体结论更容易盖过泛泛的规则。
 * @param opts.strategy  当前该用的打法指令（由 strategy.mjs 生成）。放在**最末尾**，
 *   因为它是"此时此刻就该怎么动"的即时指令，比长期经验更该被优先执行。
 */
export function buildPrompt(def, opts = {}) {
  const c = def?.controls || {};
  const move = c.move || "cursor";
  const attack = c.attack || "hold-lmb";
  const statFields = def?.stats?.fields || {};
  const statKeys = Object.keys(statFields);
  const L = [];

  const tpl = ['"screen":"ingame|menu|loading|dead|panel"', '"aim":[0.5,0.5]', '"hold":1500', '"startAt":null', '"clickAt":null'];
  if (statKeys.length) tpl.push(`"stats":{${statKeys.map((k) => `"${k}":null`).join(",")}}`);
  tpl.push('"danger":0', '"threat":""');
  tpl.push('"note":"简短中文说明"');
  tpl.push('"lang":null');
  tpl.push('"pickup":null');

  L.push("这是浏览器游戏的实时画面。只输出一个 JSON 对象，不要任何其它文字、不要代码块：");
  L.push(`{${tpl.join(",")}}`);
  L.push("");
  L.push("screen 判断（务必区分 menu 和 loading）：");
  L.push("- ingame=能看到自己的角色和地图、正在游戏中；");
  L.push("- menu=登录页/开始页（标题页），且**已加载完成、按钮已经画出来了**（怎么认见下面「开始页面怎么认」一段）；");
  L.push("- loading=还在连接或加载（出现『连接中』『加载中』『Connecting』『Loading』、进度条，或者被提到的按钮**还没出现**）。");
  L.push("  此时对着游戏画面点击是无效的 —— 请如实报告 loading，不要谎报成 menu；");
  L.push("  **但 loading 不等于「什么都不做」**：如果画面上叠着一个可以关掉的浮层（教程/新手引导的『继续』『下一步』『知道了』、cookie 或公告弹窗的『关闭』『×』、版本更新框），");
  L.push("  **掉线重连也归这一类**：本游戏会频繁掉线，弹出『重新连接』『重新连接中』『Reconnect』『重试』『Retry』之类的按钮 —— ");
  L.push("  看到就照报 screen=loading 并给出 clickAt=那个按钮的坐标，把它点掉；**不要干等，更不要整页刷新**");
  L.push("  （本作加载很慢，整页刷新一次要好几分钟，代价远高于点一下重连）。");
  L.push("  请照样报 screen=loading，并给出 clickAt=那个按钮的坐标，把它点掉；只有画面上确实没有任何可点的浮层时，clickAt 才填 null。");
  L.push("- dead=明确死亡或断开连接。");
  L.push("  死亡结算页通常有两个按钮：**绿色的『继续』= 复活**，灰色的『关闭』只是关掉弹窗。");
  L.push("  ⚠️ **死亡结算页报 dead，不要报 menu**（实测把死亡页当成 menu 会让死亡不计账）：");
  L.push("  它**没有**开始页那个大标题 logo，绿色按钮也**更小**（实测大 logo 页约 122px 宽 vs 死亡页 79~90px）；开始页没有灰色『关闭』。");
  L.push("  此时报 screen=dead，并给出 clickAt=绿色『继续』的坐标；**绝对不要点『关闭』**，点了会卡在死亡页。");
  L.push("- panel=画面上叠着一个**功能面板/弹窗**（背包、卡组编辑、天赋树、合成、设置）；");
  L.push("  此时报 screen=panel，clickAt 给面板上的可点元素（如右上角关闭『×』）。");
  // ── 背包 / 天赋这类面板里的**清单是可以滚动的**（2026-09-29 补）──
  // 为什么必须写：面板里的花瓣/天赋列表**一屏装不下**（真帧实测背包清单滚动条滑块只占约 27%，
  // 下面还有好几屏）。模型先前默认"看到的就是全部"，于是会得出"包里没有这张卡/没有这个天赋"
  // 的结论 —— 而真值往往只是**没滚到**。这条提醒是让"看不到"不再等同于"没有"。
  L.push("  ⚠️ **背包 / 天赋这类面板里的清单是可以滚动的**：鼠标滚轮在面板上 = **上下滑动列表**");
  L.push("  （不是缩放视角）。所以「面板里没看到某个花瓣 / 某个天赋」**不等于它没有** —— ");
  L.push("  大概率只是没滚到那一段，**不要据此判定'没有/用完了'**。");
  L.push("  但**你不用自己去滚、也不要去点或拖滚动条**：");
  L.push("  ① 你的输出里没有滚动这个动作（只有 aim/hold/clickAt）；");
  L.push("  ② 面板里的花瓣是**拖拽**装备的，拖到滚动条 / 拖到格子上会把卡组改坏。");
  L.push("  背包清单的翻页由 bot 自己的统计流程用滚轮完成，你只管照实报 screen 与 clickAt。");
  L.push("");
  // ── 开始页面（标题页）专门判据（2026-09-22 补；下面每条"事实"都用真截图核过，不是凭印象写的）──
  // 为什么必须单独写一块：这是**唯一一个"背景和局内长得一模一样"的页面** ——
  // 标题页背景就是同一片草地、同样有飘落的花瓣和三角装饰，所以"看到草地和花瓣"在这里**零区分力**。
  // 实测模型两头都错过：
  //   · 把**局内**帧报成 menu（`1790068950407-d99.png`：岩石墙区域、角色就在画面中间，却报了 menu
  //     + startAt=[0.6,0.65]）→ 代码会以为该重来 → **整页刷新白丢一整局**（本作加载要好几分钟）；
  //   · 把开始页报成 ingame → 对着标题页按住左键"打怪"，永远进不去。
  // 所以判据必须写成**正面特征 + "没有"的东西**（底部卡组栏 / 左上角血条）两面夹。
  // 坐标侧只给"大致范围 + 拿不准填 null"：按钮的真值由 monitor.detectMenuStart 纯像素负责
  // （见 SKILL.md「位置类事实一律交给像素，不让模型猜」）。
  L.push("【开始页面（标题页）怎么认】—— 这一页**必须**报 screen=\"menu\"，别报成 ingame / loading：");
  L.push("- **正面特征（三样同时出现才算）**：");
  L.push("  ① 画面正中偏上有一个**很大的游戏标题文字**（本作是白色粗体「florr.io」，比画面上任何字都大）；");
  L.push("  ② 标题下方一行：**账号名**（如「florrybot」）＋紧挨它右边一个**绿色圆角按钮**，按钮上写着「开始」、右侧带一个 ▶ 三角；");
  L.push("  ③ **没有**自己的角色、**没有**左上角的昵称条/血条/经验条、**没有**屏幕底部的卡组栏。");
  L.push("- ⚠️ **最容易搞错的一点：开始页的背景就是局内的同一片草地**（一样有飘落的花瓣和三角装饰），");
  L.push("  所以「看到绿草地和花瓣」**不能**当成 ingame —— 只认上面那三样，尤其看**底部有没有卡组栏、左上角有没有血条**。");
  L.push("- ⚠️ **反向也危险**：局内帧**没有**那个大标题、也**没有**绿色「开始」按钮。若把局内报成 menu，");
  L.push("  bot 会以为该重新开始而**整页刷新 → 白丢一整局**（本作加载要好几分钟）。**判不准就别报 menu。**");
  L.push("- 报 menu 时**同时给 startAt** = 绿色「开始」按钮**中心**的 0..1 坐标：实测中心约 [0.56, 0.54]，");
  L.push("  水平大致落在 0.45~0.70、垂直 0.46~0.62 之间（按钮本身很宽，给**按钮**不要给账号名、也不要给 ▶ 右侧的空白）。");
  L.push("  **拿不准就把 startAt 填 null** —— bot 有纯像素检测兜底；一个猜错的坐标会点到空白草地上，代价更大。");
  L.push("");
  L.push("【重要】『挂机检测』浮层（本作会不定期弹，超时不解会被踢下线）：");
  L.push("- 形如『挂机检测 / 将圆球拖动到终点』（英文 AFK Check / drag the ball to the end），通常是半透明区域里一条路径 + 一个圆球 + 一个终点。");
  L.push("- ⚠️ **它既不是 menu、不是 loading、也不是 panel** —— 此时请务必报 **screen=\"ingame\"**（角色仍在局内，只是被浮层盖住）。");
  L.push("  这一点很重要：bot 靠**上一帧没被判成「面板打开」**来判断该不该去自动解除；你一旦把它报成 panel，");
  L.push("  bot 这一步就会跳过解除、然后被踢下线。报成 menu 也不对，但那是另一个后果：bot 会以为该重来，白整页刷新、丢掉整整一局。");
  L.push("- **不要自己动手点它或拖它**：解除动作由 bot 的像素流程完成（要沿走廊**连续拖动**，不是单击一下）。");
  L.push("  所以此时 clickAt 填 null、hold 填 0，只有 note 写『挂机检测浮层』即可。**给了坐标反而有害** ——");
  L.push("  bot 会去单击那个球（单击解不开），点两三次没反应就把这个位置永久记进『点不动』黑名单，以后连真按钮都不点了。");
  L.push("");
  L.push("【界面语言】");
  L.push("- 本作的界面语言应当保持在**中文**（英文也认得；bot 每轮开局都会核对一次）。");
  L.push("- **认按钮优先看位置和颜色，不要只认文字** —— 同一个按钮换个语言就换了字（「开始」/「Play」/「Jogar」）；");
  L.push("  按钮的位置、大小、颜色是**不变的**，拿不准时以那三样为准。");
  L.push(`- 如果你**确实看到**界面文字既不是中文也不是英文（葡语、俄语之类），把 \`lang\` 填成 ${LANG_VALUES}`);
  L.push("  （意思是「请把界面改回中文」）—— **这是你有权做的**，填了 bot 就会去改：它写游戏的设置项并重载页面，");
  L.push("  你不用操心怎么做。此时 ① screen / aim / clickAt **照样照实报**，不要因为看不懂文字就改报 panel 或 menu。");
  L.push("- ⚠️ **不要自己点左上角「设置」去逐项找语言**：那是 canvas 画的界面，点错一次会把别的设置一起改坏。");
  L.push("- 界面本来就是中文或英文时，`lang` **必须填 null** —— 不要每步都填，也不要凭猜填；填错会让 bot 白重载一次（很慢）。");
  L.push("");
  L.push("危险预判（**避免突发死亡的关键，务必如实评估**）：");
  L.push("- danger = 你估计**接下来约 3 秒内**自己死掉的概率：0=绝对安全，1=必死。");
  L.push("- threat = 最可能杀死你的东西（如「蜈蚣」「三只瓢虫包夹」「残血贴脸」）；当前没威胁就填空字符串。");
  L.push("- 判断依据：血量是否见底、是否被多只敌人包夹、身边是否有明显强于自己的敌人、是否已被逼到角落。");
  L.push("- **danger>=0.7 视为紧急：此时 aim 必须是撤离方向，hold 必须填 0（停手跑路）**；");
  L.push("  不要贪刀、不要想着「再打一下」—— 活着才有输出。");
  L.push("操作原理（必须理解后再回答）：");

  if (move === "cursor" && isCentered(def)) {
    L.push("- 你的角色始终在屏幕中心附近，会自动跟随鼠标移动。");
    L.push("- aim 表示把鼠标放到哪里，角色会朝那个方向走；离中心越远，走得越快。");
    L.push("- 例如：往右上 [0.8,0.25]，往左下 [0.2,0.8]，往上 [0.5,0.15]。");
    L.push("- aim=[0.5,0.5] 等于原地不动，除非确实要原地等待，否则不要这样填。");
  } else if (move === "cursor") {
    L.push("- 角色跟随鼠标移动；aim 填你想让角色走到的位置（0..1 相对坐标）。");
  } else if (move === "click") {
    L.push("- 移动方式是点击目标位置；aim 填要点击的坐标（0..1 相对坐标）。");
  } else if (move === "keys") {
    L.push("- 这个游戏用键盘移动，而当前只能控制鼠标；请只给出用鼠标能完成的操作（瞄准、点击、按住）。");
  }

  if (attack === "hold-lmb") {
    L.push("- hold=按住鼠标左键的毫秒数，用于攻击。**只要画面里能看到敌人就填 1000~2500**；");
    L.push("  不要因为敌人不在正中心、或者只有一只、或者很小就填 0 —— 武器会在你周围自动打。");
  } else if (attack === "click") {
    L.push("- 攻击靠点击；hold 填 0，用 aim 指向要点击的目标。");
  } else if (attack === "none") {
    L.push("- 本游戏没有攻击动作，hold 恒填 0。");
  }

  L.push("- 若需要点击某个界面元素（教程的『继续』按钮、确认框、拾取按钮等），给出 clickAt=它的 0..1 坐标；不需要点击就填 null。");
  L.push("  **教程弹窗会挡住画面、让角色无法行动，看到就优先点掉它。**");
  L.push("- 判断方向和敌我态势时要**扫视整张画面，包括四角与边缘** —— 目标经常不在正中心，");
  L.push("  只看中心会得出『什么都没有』的错误结论，进而原地站着不动。");
  L.push("- 若画面是 menu（开始页）且能看到「开始/Play」按钮，额外给出 startAt=该按钮的 0..1 坐标");
  L.push("  （怎么认这一页、坐标给不准怎么办，见上面「开始页面怎么认」一段；拿不准就填 null）。");
  // ── 拾取优先（2026-09-23 玩家要求）────────────────────────────────────────
  // 为什么值得单开一块：掉落的花瓣/卡牌是**唯一的成长来源**（等级、卡组全靠它），
  // 而模型默认的行为是"看到怪就打/没怪就乱走" —— 掉落物掉在脚边也常常视而不见，
  // 表现为"一直在打但等级和卡组就是上不去"。这一块就是把"捡东西"提到打怪之前。
  // 写法要点（都是为了让 3b 也能照做）：
  //   · 先说**长什么样**（小方块 + 花瓣图标 + 稀有度色边框），否则它认不出哪个是掉落物；
  //   · 再说**怎么捡**：本作是走上去**自动**拾取，所以**不要点**（点了也没用，还浪费一步）；
  //   · 最后给**唯一的例外**（保命），否则它会为了捡卡往怪堆里钻。
  L.push("【拾取优先】—— 地上的掉落物（花瓣/卡牌）要**优先**去捡：");
  L.push("- **长什么样**：散落在地上的**小方块**，方块里是花瓣的图标，边框常带稀有度的颜色");
  L.push("  （绿/黄/蓝/紫/红…）。它**不会自己飞过来**，必须走过去踩到才捡得到。");
  L.push("- **怎么捡：走过去就行，不用点** —— 本作是碰到自动拾取。所以 clickAt 仍然填 null，");
  L.push("  把 **aim 指向**你要捡的那个掉落物即可（角色会自动走过去把它捡了）。");
  L.push("- **优先级：安全的前提下，拾取优先于打怪。** 掉落物是等级和卡组的唯一来源，");
  L.push("  一直不捡就会『一直在打，但等级和卡组上不去』。宁可少打两下，也要先把脚边的捡了。");
  L.push("- 有多个掉落物时：**先捡离你最近的**；距离差不多就先捡**边框颜色/稀有度更高**的那个。");
  L.push("- ⚠️ **唯一的例外是保命**：danger>=0.7、或明显会被围死时，**不要为了捡卡往危险里钻** ——");
  L.push("  这时 aim 给撤离方向、pickup 填 null。活着才有输出。");
  L.push("- 把 **pickup** 填成你决定去捡的那个掉落物的 0..1 坐标；没看到掉落物、或此刻不该捡，就填 null。");
  L.push("");
  // 鼠标当前位置：给模型一个"已知参照点"，它才能发现自己坐标的系统性偏移。
  // 实测踩过：缓存的开始按钮 [0.4613,0.3646] 与模型自述的 [0.53,0.51] 差了约 15%，
  // 而截图**拍不到系统光标**，模型无从察觉 —— 所以要同时给数值 + 在画面上画青色十字。
  if (opts.cursorAt && Array.isArray(opts.cursorAt)) {
    const [cu, cv] = opts.cursorAt;
    L.push(`- 当前鼠标（准星）位于 [${Number(cu).toFixed(3)}, ${Number(cv).toFixed(3)}]，画面上已用**青色十字**标出。`);
    L.push("  请拿它当参照来校准坐标：若你这次给的位置和这个十字几乎重合、而上一步并**没生效**，");
    L.push("  说明存在系统性偏移 —— 按偏移量修正，不要反复提交同一个坐标。");
  }
  if (c.notes) L.push(`- 补充：${c.notes}`);
  if (def?.policy) L.push("", `策略：${def.policy}`);
  if (opts.knowledge) L.push("", opts.knowledge);
  // 地图 / 区域上下文（2026-09-30 新增）：由调用方（游戏侧）生成的**中性块** —— 这一层不认识
  // 具体游戏，只负责把它拼进去。用来告诉模型"现在在哪个区域、这片区域对你适不适配"，
  // 免得把"等级过高导致画面变暗"误判成死亡/加载。
  if (opts.map) L.push("", opts.map);

  if (statKeys.length) {
    L.push("", "另外在 stats 里如实填写这些**成果指标**（用来统计战绩）：");
    for (const k of statKeys) {
      const f = statFields[k] || {};
      L.push(`- stats.${k}（${f.type || "text"}）：${f.desc || ""}`);
    }
    L.push("  **看不清或本来就看不到就填 null，绝对不要猜** —— 编出来的数字会污染统计。");
  }

  // 策略指令放**最末尾**：它是"此时此刻该怎么动"的即时命令，
  // 而前面那些是长期规则。实测把即时指令放在最后，模型执行得更坚决。
  if (opts.strategy) L.push("", opts.strategy);

  // 作战计划（2026-09-27：决策层 122B 低频制定，每步注入 —— 玩家定的节奏）。
  // 放在策略指令**之后**：计划比打法更具体（具体到一个坐标、一个目标名），
  // 越靠后执行得越坚决。计划块内部自带「danger>=0.7 保命仍最高优先」的让位条款，
  // 所以放最后不会压过安全护栏。
  if (opts.plan) L.push("", opts.plan);

  // 玩家指令（2026-09-28 新增：instruct.mjs —— dsh 对话 → 决策模型的写方向）。
  // 放在作战计划**之后**，也就是整条提示词的最末尾：这里的规律是"越靠后执行得越坚决"，
  // 而玩家是唯一真正在看画面的人，他的即时判断该压过模型和 122B 的既定节奏。
  // ⚠️ 但块内自带让位条款（danger 高时先活下来），所以放最后也不会压过安全护栏。
  if (opts.instruct) L.push("", opts.instruct);

  return L.join("\n");
}

// ---------------------------------------------------------------- 解析

export const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const pair = (v) => (Array.isArray(v) && v.length >= 2 ? [clamp01(v[0]), clamp01(v[1])] : null);

/** 从一段文本里抠出**第一个完整且括号配对**的 JSON 对象。
 *
 * 不能用 /\{[\s\S]*?\}/ —— 那是非贪婪的，遇到嵌套对象（比如 {"stats":{"level":2}}）
 * 会在内层第一个 } 就截断，直接产生非法 JSON。实测加了 stats 字段后整个循环全挂在这里。
 */
export function extractJson(text) {
  const s = String(text || "");
  const start = s.indexOf("{");
  if (start < 0) throw new Error(`回复里没有 JSON: ${s.slice(0, 120)}`);
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  throw new Error(`JSON 括号没闭合: ${s.slice(0, 120)}`);
}

/** 从 VLM 回复里抠出 JSON。模型常会包 ```json 代码块，还会带尾逗号，都要容忍。 */
export function parseAction(text) {
  let s = String(text || "").trim();
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  let raw = extractJson(s);
  try {
    return normalize(JSON.parse(raw));
  } catch {
    // 常见病：} 或 ] 前多了个逗号
    raw = raw.replace(/,(\s*[}\]])/g, "$1");
    return normalize(JSON.parse(raw));
  }
}

function normalize(o) {
  const screen = String(o.screen || "ingame").toLowerCase();

  // 成果指标：只收干净的标量，脏数据一律丢掉（宁可缺，不可错）
  const stats = {};
  if (o.stats && typeof o.stats === "object" && !Array.isArray(o.stats)) {
    for (const [k, v] of Object.entries(o.stats)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "number" && Number.isFinite(v)) stats[k] = v;
      else if (typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "null") stats[k] = v.trim().slice(0, 40);
    }
  }

  // danger：模型估计的"接下来几秒的死亡概率"，0..1。
  // 老模型/老回复不带这个字段 —— 缺就当 0（安全），让避险逻辑安静地不生效。
  // 绝不能因为缺字段就反过来把整步误判成危险（那会让它一直站着手不打）。
  const dRaw = Number(o.danger);
  const danger = Number.isFinite(dRaw) ? Math.max(0, Math.min(1, dRaw)) : 0;

  return {
    screen: ["ingame", "menu", "loading", "dead", "panel"].includes(screen) ? screen : "ingame",
    aim: pair(o.aim),
    startAt: pair(o.startAt),
    clickAt: pair(o.clickAt),
    hold: Math.max(0, Math.min(3000, Number(o.hold) || 0)),
    stats,
    danger,
    // 只接受字符串：模型偶尔会把 threat 填成对象/数组，String() 会变成 "[object Object]"，
    // 那种垃圾宁可丢掉（同 stats 的"宁缺勿错"原则）。
    threat: typeof o.threat === "string" ? o.threat.trim().slice(0, 60) : "",
    note: String(o.note || "").slice(0, 200),
    // 界面语言：只有规范值能落地（`normalizeLang` 认不出的写法一律 null）。
    // 缺字段 = 老格式/模型没填 → null（"不表态"，绝不因此改变行为）。
    lang: normalizeLang(o.lang),
    // 拾取目标：模型决定去捡的那个掉落物的坐标（见提示词【拾取优先】）。
    // 目前**只记录、不改行为**（aim 仍然是模型自己给的），所以它永远是"增强"不是"劫持"：
    // 填了 → 这一步的意图在日志里可查（能统计"到底有没有在捡东西"）；不填 → null，零影响。
    pickup: pair(o.pickup),
  };
}

// ---------------------------------------------------------------- 调用

/**
 * 真的发一次请求（**只管发，不管调度**）。
 * @param provider { api, key, model, maxTokens }
 * @param b64      PNG 的 base64
 * @param prompt   由 buildPrompt 生成
 */
export async function callOnce(provider, b64, prompt, opts = {}) {
  const body = {
    model: provider.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
          { type: "text", text: prompt },
        ],
      },
    ],
    max_tokens: provider.maxTokens || 200,
  };
  // 硬超时：网关偶发连得上但一直不回。之前没超时，整步就那么挂着，
  // 外表看只是"这一步很久"，实际是模型已经失联了。
  const timeoutMs = opts.timeoutMs ?? provider.timeoutMs ?? 45000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${provider.api}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${provider.key}` },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    if (ac.signal.aborted) throw new Error(`模型调用超时 ${timeoutMs}ms（${provider.model}）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

/**
 * 调一次模型。默认走 dsh auto-model 调度器（多模型 + 压力感知 + 失败自动切换），
 * 调度器不在就退回单点直连 —— 两种情况下返回值都是回复文本，调用方无感。
 *
 * @param opts.router    显式传 false 可强制走直连（排查问题时用）
 * @param opts.onMeta    (meta) => void，拿到 { model, key, attempts, via } 便于记日志
 */
export async function call(provider, b64, prompt, opts = {}) {
  const bridge = await import(`${SCRIPTS_DIR}/router-bridge.mjs`).catch(() => null);
  const router = opts.router === false ? null : await bridge?.getRouter?.();

  if (!router) {
    if (opts.onMeta) opts.onMeta({ model: provider?.model, attempts: 1, via: "direct" });
    return callOnce(provider, b64, prompt, opts);
  }

  const { result, entry, attempts } = await router.run(
    (e) => callOnce(bridge.providerFor(e, provider), b64, prompt, opts),
    opts.routerOpts
  );
  if (opts.onMeta) {
    opts.onMeta({ model: entry.model, key: entry.key, attempts, via: "router" });
  }
  return result;
}

/** 一步到位：拿到 base64 图 + 游戏定义，返回一个结构化动作。 */
export async function decide(provider, b64, def, opts = {}) {
  const text = await call(provider, b64, buildPrompt(def, opts), opts);
  return parseAction(text);
}

/**
 * 模型调度器的接线情况（供调用方打日志）。
 * 无人值守时最怕"以为在用多模型，其实一直在走老路" —— 所以让程序自己说出来。
 */
export async function routerInfo() {
  const bridge = await import(`${SCRIPTS_DIR}/router-bridge.mjs`).catch(() => null);
  return (await bridge?.info?.()) || { ok: false, reason: "router-bridge 不可用" };
}
