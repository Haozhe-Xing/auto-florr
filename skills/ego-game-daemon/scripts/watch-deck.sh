#!/bin/bash
# watch-deck.sh —— 盯当前这轮 daemon，等它进局内后确认
# 122B 槽位定位 + deckcells 节流键那套证据完整复现。
# 用法：bash watch-deck.sh [最长等多少秒，默认 600]
#
# 背景（2026-10-01）：daemon 常卡在 死亡→重生→菜单→重载→loading 的循环里，
# 这时 frames 里压根没有 in-game 帧，ensureDeckCells 直接 early-return，
# 于是 hud_deck / ui_layout 一条都不会出现。**这不是缺陷**，得等它真进局内。
# 这个脚本就是干等这件事，攒够证据就收工，别让人对着空白日志瞎猜。

LIMIT="${1:-600}"
RUNS="${EGO_RUNS_DIR:-${HOME}/.ego-game/runs}"
LOG="$(ls -t "$RUNS"/daemon-*.log 2>/dev/null | head -1)"
[ -z "$LOG" ] && LOG="$(ls -t "$RUNS"/florr.io/daemon-*.log 2>/dev/null | head -1)"
if [ -z "$LOG" ]; then echo "（找不到日志）"; exit 1; fi
echo "观察目标：$LOG"
echo "起点：$(date +%H:%M:%S)"

i=0
while [ $i -lt "$LIMIT" ]; do
  # 只认 **本轮日志** 里新出现的证据；旧日志的残留会假绿
  HUD="$(node -e '
    const fs = require("fs");
    const f = process.argv[1];
    let hud = null, ui = [], dec = 0;
    for (const l of fs.readFileSync(f, "utf8").split("\n")) {
      if (!l.trim()) continue;
      if (l.indexOf("hud_deck") >= 0) { try { const j = JSON.parse(l); hud = j; } catch (e) {} }
      if (l.indexOf("ui_layout") >= 0) { try { ui.push(JSON.parse(l)); } catch (e) {} }
      if (l.indexOf("\"decision\"") >= 0) dec++;
    }
    process.stdout.write(JSON.stringify({ hud, ui, dec }));
  ' "$LOG" 2>/dev/null)"

  echo "[$(date +%H:%M:%S)] 决策 ${i} 轮轮询：$HUD" | head -c 400; echo

  echo "$HUD" | grep -q '"hud":null' || echo "$HUD" | grep -q '"hud":{}' || \
  echo "$HUD" | grep -q 'hud_deck' || {
    # 有 hud_deck 了 → 打印关键字段
    echo "--- hud_deck ---"
    echo "$HUD" | node -e '
      const fs=require("fs"); const s=fs.readFileSync(0,"utf8").trim();
      try{ const o=JSON.parse(s);
        console.log("  i="+o.hud.i, "geoWhy="+o.hud.geoWhy, "probed="+o.hud.probed);
        const v=o.hud.vector||""; console.log("  vector="+v.slice(0,120));
        const r=o.hud.rarityCounts||{}; console.log("  rarityCounts="+JSON.stringify(r));
      }catch(e){ console.log("  "+s.slice(0,300)); }'
    echo "--- ui_layout 组 ---"
    echo "$HUD" | node -e '
      const fs=require("fs"); const s=fs.readFileSync(0,"utf8").trim();
      try{ const o=JSON.parse(s);
        const g={}; for(const u of o.ui){ (g[u.group]=g[u.group]||[]).push(u.model||"?"); }
        for(const k in g) console.log("  group="+k+"  x"+g[k].length+"  model="+g[k][0]);
      }catch(e){ console.log("  "+s.slice(0,300)); }'
    echo "证据齐全，收工。"
    exit 0
  }
  sleep 20
  i=$((i + 20))
done
# 超时即"没能证明"，exit 1 —— 但话得有数据撑。
# 早期这版只丢一句"多半还在死亡/重载循环里"（纯猜测），实测 700 秒超时时就真没采到过一张
# 看清的局内帧，猜对了却不给证据。现在把 screen 分布和 in-game 帧数直接摆出来：
# 到底是一次都没进局内（early-return，压根没轮到），还是进了但读名一直被跳（另一回事）。
node -e '
  const fs = require("fs");
  const f = process.argv[1];
  const sc = {}, dec = [];
  let ingame = 0, skip = 0, ui = 0;
  for (const l of fs.readFileSync(f, "utf8").split("\n")) {
    if (!l.trim()) continue; let j; try { j = JSON.parse(l); } catch (e) { continue; }
    if (j.event === "decision") { sc[j.screen] = (sc[j.screen] || 0) + 1; dec.push(j.i); if (j.screen === "ingame") ingame++; }
    if (j.event === "petal_names_skipped") skip++;
    if (j.event === "ui_layout") ui++;
  }
  process.stdout.write("  决策 " + dec.length + " 步（i=" + (dec.length ? dec[dec.length - 1] : "?") + "）\n");
  process.stdout.write("  最近画面分布: " + JSON.stringify(sc) + "\n");
  process.stdout.write("  进局内帧: " + ingame + " ｜ ui_layout: " + ui + " ｜ 读名跳过: " + skip + "\n");
  const played = Object.entries(sc).filter(e => e[0] !== "dead" && e[0] !== "menu" && e[0] !== "loading");
  process.stdout.write("  " + (ingame === 0
    ? "一次都没进到局内 → ensureDeckCells 全程 early-return，hud_deck 本就不该出现（不是回归，等它进局内）"
    : "进过局内 " + ingame + " 帧，但读名仍被跳过 → 看的是 HUD 淡入/阈值那条线，别往 122B 槽位上查") + "\n");
  if (played.length === 0) process.stdout.write("  ⚠️ dead/menu/loading 三态占比 100%：daemon 卡在死亡循环里，这是打法/策略层面的事，不是卡组识别\n");
' "$LOG"
exit 1
