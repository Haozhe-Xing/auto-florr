#!/bin/bash
# 给"定位层"做**实机标定**：拿一个人工量出的真值坐标当标准答案，看各条路径差多少像素。
#
# 为什么需要它：定位层的"正确答案"是**已知的**（按钮就在那儿），所以精度是可以客观量的。
# 换新游戏、或者改了评分/阈值之后，跑一遍就知道有没有退化 —— 比"看着像是对的"靠谱得多。
#
# 用法：
#   verify.sh florr.io --ask "主菜单正中央绿色的『开始』按钮" --truth 1008,433
#   verify.sh florr.io --kind menuStart --truth 1008,433          # 顺便测"注册表提示"这条路
#   verify.sh florr.io --ask "..." --truth 1008,433 --region 880,380,1180,500   # 只在小窗里测二分
#   verify.sh florr.io --ask "..." --truth 1008,433 --rounds 3 --size 110
#
# 输出每一路的：落点像素、误差、source。误差 ≤ 元素尺寸的一半就算"能点中"。
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
CLI="${HOME}/.local/bin/ego-browser"

GAME="${1:-}"; shift || true
[ -z "$GAME" ] && { echo "usage: verify.sh <game> --truth X,Y [--ask 描述] [--kind 元素名] [--region x0,y0,x1,y1]" >&2; exit 2; }

ASK=""; KIND=""; TRUTH=""; REGION=""; ROUNDS=4; SIZE=110
while [ $# -gt 0 ]; do
  case "$1" in
    --ask) ASK="${2-}"; shift 2;;
    --kind) KIND="${2-}"; shift 2;;
    --truth) TRUTH="${2-}"; shift 2;;
    --region) REGION="${2-}"; shift 2;;
    --rounds) ROUNDS="${2-}"; shift 2;;
    --size) SIZE="${2-}"; shift 2;;
    *) echo "未知参数：$1" >&2; exit 2;;
  esac
done
[ -z "$TRUTH" ] && { echo "必须给 --truth X,Y（人工量出的真实坐标）" >&2; exit 2; }
[ -z "$ASK" ] && [ -z "$KIND" ] && { echo "至少给一个：--ask 描述 或 --kind 元素名" >&2; exit 2; }

q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

KEY="${LOCAL_API_KEY:-}"
[ -z "$KEY" ] && { echo "LOCAL_API_KEY 未设置 —— 标定必须能问模型" >&2; exit 2; }

"$SKILLS_ROOT/ego-browser-core/scripts/ego-up.sh" || exit 1

cat <<EOF | "$CLI" nodejs 2>&1 | grep -v '^\[ego-browser:notice\]'
const core = await import("${SKILLS_ROOT}/ego-browser-core/scripts/core.mjs");
const pixels = await import("${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs");
const { registry, resolveGame } = await import("${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs");
const vlm = await import("${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs");
const loc = await import("${SELF_DIR}/locate.mjs");
const uiLoc = await import("${SELF_DIR}/targets.mjs");
const fs = await import("node:fs");

const reg = await registry();
const { key, def } = resolveGame(reg, $(q "$GAME"));
const { page } = await core.ensureSpace(key, def, {});
await page.waitForTimeout(300);
const shot = await core.shot(page, key, "verify");
const buf = fs.readFileSync(shot.screenshot);
const img = pixels.decodePng(buf);
const b64 = buf.toString("base64");
let provider = await vlm.resolveProvider(process.env.EGO_VLM_PROVIDER || undefined);
provider.key = $(q "$KEY");

const TRUTH = $(q "$TRUTH").split(",").map(Number);
const SIZE = Number($(q "$SIZE"));
const ROUNDS = Number($(q "$ROUNDS"));
const REGION_RAW = $(q "$REGION");
const KIND = $(q "$KIND");
const ASK_OVERRIDE = $(q "$ASK");
const ASK = ASK_OVERRIDE || (KIND ? uiLoc.resolveTarget(def, KIND, key).ask : "");
const region = REGION_RAW ? REGION_RAW.split(",").map(Number) : null;

console.log("截图 " + img.width + "x" + img.height + "  真值 " + JSON.stringify(TRUTH) + "  元素尺寸 " + SIZE);
const err = (x, y) => Math.round(Math.hypot(x - TRUTH[0], y - TRUTH[1]));
const hit = (e) => (e <= SIZE / 2 ? "能点中" : "偏得多");

if (KIND) {
  const r = await uiLoc.findOn(page, core, { def, key, vlm, provider, img, b64 }, KIND, {});
  if (r.ok) {
    const x = r.at[0] * img.width, y = r.at[1] * img.height;
    console.log("[注册表提示] source=" + r.source + " 落点=" + JSON.stringify([Math.round(x), Math.round(y)])
      + " 误差=" + err(x, y) + "px  " + hit(err(x, y)));
  } else console.log("[注册表提示] 没找到：" + r.why);
}

const z = await loc.refineByZoom(vlm, provider, img, ASK, { maxRounds: ROUNDS, expectSize: SIZE, ...(region ? { start: region } : {}) });
if (z.ok) {
  console.log("[二分] " + z.rounds + " 轮，区域=" + JSON.stringify(z.box.map(Math.round))
    + " 中心误差=" + err((z.box[0] + z.box[2]) / 2, (z.box[1] + z.box[3]) / 2) + "px");
  const need = SIZE;
  const cands = z.chain.slice().reverse();
  for (let i = 0; i < cands.length; i++) {
    const rg = cands[i];
    const win = (loc.boxW(rg) < need || loc.boxH(rg) < need) ? loc.expandBox(rg, Math.round(need * 0.6), img) : rg;
    const s = loc.snapToElement(img, win, { expectSize: need });
    if (s.ok) {
      console.log("  链[" + i + "] 像素锁定 " + JSON.stringify([Math.round(s.cx), Math.round(s.cy)])
        + " 误差=" + err(s.cx, s.cy) + "px  " + hit(err(s.cx, s.cy)));
      break;
    } else console.log("  链[" + i + "] 锁不上（" + s.why + "）");
  }
} else console.log("[二分] 没定到：" + z.why);

const r = await loc.locate(vlm, provider, img, { ask: ASK, expectSize: SIZE }, { b64 });
if (r.ok) {
  const x = r.at[0] * img.width, y = r.at[1] * img.height;
  console.log("[完整链路] source=" + r.source + " 落点=" + JSON.stringify([Math.round(x), Math.round(y)])
    + " 误差=" + err(x, y) + "px  " + hit(err(x, y)));
  if (r.how) console.log("           " + r.how);
} else console.log("[完整链路] 失败：" + r.why);
EOF
