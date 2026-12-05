#!/usr/bin/env python3
"""游戏成果统计 —— 读 stats.json，输出可读的战绩报告。

数据来源分两类，报告里也分开呈现：
  ① 引擎硬指标（步数 / 死亡 / 复活 / 重开 / 时长）—— 由 daemon 自己数，永远可信；
  ② 画面指标（等级 / 死因）—— 由 VLM 每步回报，看不清会填 null，所以可能缺。
"""
import json
import os
import sys
from datetime import datetime

RUNS = os.path.expanduser(os.environ.get("EGO_RUNS_DIR") or "~/.workbuddy/ego-game-runs")
STATS = os.path.join(RUNS, "stats.json")


def human(ms):
    s = int((ms or 0) / 1000)
    h, s = divmod(s, 3600)
    m, s = divmod(s, 60)
    if h:
        return f"{h} 小时 {m} 分"
    if m:
        return f"{m} 分 {s} 秒"
    return f"{s} 秒"


def num(v, dash="—"):
    return dash if v is None else v


def local_ts(iso, fmt="%m-%d %H:%M"):
    """daemon 写的是 ISO/UTC，直接显示会差 8 小时。统一转成本地时间。"""
    try:
        s = str(iso)
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).astimezone().strftime(fmt)
    except Exception:
        return str(iso)[5:16].replace("T", " ")


def bar(pct, width=24):
    filled = int(round(pct / 100 * width))
    return "█" * filled + "·" * (width - filled)


def report(name, g):
    t = g.get("totals", {}) or {}
    cur = g.get("current")

    runs = t.get("runs", 0) + (1 if cur else 0)
    play = t.get("playMs", 0) + (cur.get("playMs", 0) if cur else 0)
    steps = t.get("steps", 0) + (cur.get("steps", 0) if cur else 0)
    deaths = t.get("deaths", 0) + (cur.get("deaths", 0) if cur else 0)
    respawns = t.get("respawns", 0) + (cur.get("respawns", 0) if cur else 0)
    restarts = t.get("restarts", 0)
    anti = t.get("antiIdle", 0) + (cur.get("antiIdle", 0) if cur else 0)
    afk_seen = t.get("afkSeen", 0) + (cur.get("afkSeen", 0) if cur else 0)
    afk_ok = t.get("afkSolved", 0) + (cur.get("afkSolved", 0) if cur else 0)
    best = (g.get("best") or {}).get("level")

    print("=" * 58)
    print(f"  {name} —— 挂机战绩")
    print("=" * 58)
    print(f"  挂机轮次      {runs} 轮" + ("   （含 1 轮进行中）" if cur else ""))
    print(f"  累计时长      {human(play)}")
    print(f"  累计决策      {steps} 步" + (f"   （约 {human(play / steps)}/步）" if steps else ""))
    print(f"  最高等级      {num(best)}")
    print()
    print("  ── 生存 ──")
    print(f"  死亡次数      {deaths}")
    print(f"  复活次数      {respawns}")
    if deaths:
        print(f"  平均每条命    存活 {human(play / deaths)}" + (f"，约 {deaths / (play / 3600000):.1f} 次/小时" if play else ""))
    if restarts:
        print(f"  整页重来      {restarts} 次（掉线/卡死才会用，越少越好）")
    if afk_seen:
        rate = f"（解开率 {afk_ok / afk_seen * 100:.0f}%）" if afk_seen else ""
        print(f"  挂机检测      出现 {afk_seen} 次，解开 {afk_ok} 次{rate}")

    if cur:
        print()
        print("  ── 进行中这一轮 ──")
        ing = cur.get("ingameSteps", 0)
        tot = cur.get("steps", 0)
        pct = (ing / tot * 100) if tot else 0
        print(f"  时长 {human(cur.get('playMs'))}   决策 {tot} 步   等级 {num(cur.get('lastLevel'))}")
        if cur.get("xpPct") is not None:
            xp = cur.get("xpPct") or 0
            print(f"  等级进度      第 {num(cur.get('lastLevel'))} 级已打到 {bar(xp)} {xp * 100:.0f}%")
        print(f"  真正在玩的比例 {bar(pct)} {pct:.0f}%   （{ing}/{tot} 步在游戏内）")
        print(f"  本轮死亡 {cur.get('deaths', 0)} 次   复活 {cur.get('respawns', 0)} 次   防站桩干预 {cur.get('antiIdle', 0)} 次")
        if cur.get("afkSeen", 0):
            print(f"  本轮挂机检测 {cur.get('afkSeen', 0)} 次   解开 {cur.get('afkSolved', 0)} 次"
                  f"   失败 {cur.get('afkFails', 0)} 次   点「继续」 {cur.get('afkReadyClicks', 0)} 次")

    # deathCauses 是累计值（含进行中那一轮），不要再叠加 cur，否则当轮死因翻倍
    causes = dict(g.get("deathCauses") or {})
    if causes:
        print()
        print("  ── 死于谁（TOP）──")
        for k, v in sorted(causes.items(), key=lambda kv: -kv[1])[:8]:
            share = v / sum(causes.values()) * 100
            print(f"  {str(k):<8} {v:>3} 次  {bar(share, 16)} {share:.0f}%")

    ups = g.get("levelUps") or []
    if ups:
        print()
        print("  ── 升级记录（最近 8 次）──")
        for u in ups[-8:]:
            extra = f"   升级时本級经验条 {u.get('xpPct') * 100:.0f}%" if u.get("xpPct") is not None else ""
            print(f"  {local_ts(u.get('at'), '%m-%d %H:%M:%S')}  等级 {u.get('from')} → {u.get('to')}{extra}")

    # ── 花瓣（卡组）──
    # 上排=卡组大槽，下排=带 [1]..[5] 键的小槽；名字来自视觉模型，认不出的格子留空。
    petals = g.get("petals") or {}
    slots = petals.get("slots") or []
    changes = g.get("petalChanges") or []
    if slots or changes:
        print()
        print("  ── 花瓣（卡组）──")
        if slots:
            print(f"  最近一次读出（{local_ts(petals.get('at'))}）：")
            for row, label in ((0, "上排"), (1, "下排")):
                cells = [s for s in slots if s.get("row") == row]
                cells.sort(key=lambda s: s.get("i", 0))
                if cells:
                    print(f"    {label}  " + "  ".join(f"{(s.get('name') or '?')}[{s.get('rarity') or '—'}]" for s in cells))
        if changes:
            print(f"  卡组变化 {len(changes)} 次（最近 5 次）：")
            for c in changes[-5:]:
                idx = ",".join(str(k) for k in (c.get("diff") or []))
                print(f"    {local_ts(c.get('at'), '%m-%d %H:%M:%S')}  格子 {idx}   等级 {num(c.get('level'))}")

    past = g.get("runs") or []
    if past:
        print()
        print("  ── 最近几轮 ──")
        for r in past[-5:]:
            print(
                f"  {local_ts(r.get('startedAt'))}  "
                f"{human(r.get('playMs')):>12}  {r.get('steps', 0):>4} 步  "
                f"最高 {num(r.get('bestLevel'))} 级  死 {r.get('deaths', 0)}  "
                f"[{r.get('stopReason') or '?'}]"
            )
    print()


def esc(s):
    return (
        str(s)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def render_html(name, g):
    """生成一份自包含的 HTML 战绩报表（无外部依赖，可直接分享/存档）。"""
    t = g.get("totals", {}) or {}
    cur = g.get("current") or {}
    play = t.get("playMs", 0) + (cur.get("playMs") or 0)
    steps = t.get("steps", 0) + (cur.get("steps") or 0)
    deaths = t.get("deaths", 0) + (cur.get("deaths") or 0)
    respawns = t.get("respawns", 0) + (cur.get("respawns") or 0)
    best = (g.get("best") or {}).get("level")

    # deathCauses 是**累计**的（daemon 在死亡发生时就写进去了，进行中那一轮也已包含），
    # 所以这里绝不能再把 cur.deathCauses 加一遍 —— 否则当轮死因会被重复计数。
    causes = dict(g.get("deathCauses") or {})
    total_causes = sum(causes.values()) or 1

    ing = cur.get("ingameSteps") or 0
    tot = cur.get("steps") or 0
    ing_pct = (ing / tot * 100) if tot else 0

    cards = [
        ("累计挂机", human(play)),
        ("决策步数", f"{steps}"),
        ("最高等级", num(best)),
        ("死亡 / 复活", f"{deaths} / {respawns}"),
        ("平均每条命", human(play / deaths) if deaths else "—"),
        ("进行中在玩比例", f"{ing_pct:.0f}%"),
    ]
    card_html = "".join(
        f'<div class="card"><div class="k">{esc(k)}</div><div class="v">{esc(v)}</div></div>'
        for k, v in cards
    )

    if causes:
        rows = "".join(
            f'<div class="bar-row"><span class="lbl">{esc(k)}</span>'
            f'<span class="bar"><i style="width:{v / total_causes * 100:.1f}%"></i></span>'
            f'<span class="num">{v}</span></div>'
            for k, v in sorted(causes.items(), key=lambda kv: -kv[1])
        )
        causes_html = f'<div class="sec"><h2>死于谁</h2>{rows}</div>'
    else:
        causes_html = '<div class="sec"><h2>死于谁</h2><p class="muted">还没有死亡记录</p></div>'

    ups = g.get("levelUps") or []
    ups_html = (
        "".join(
            f'<li><span class="muted">{esc(local_ts(u.get("at"), "%m-%d %H:%M:%S"))}</span> '
            f'等级 {esc(u.get("from"))} → <b>{esc(u.get("to"))}</b></li>'
            for u in ups[-12:]
        )
        or '<li class="muted">还没有升级记录</li>'
    )

    past = list(g.get("runs") or [])
    if cur:
        past = past + [{**cur, "stopReason": "进行中"}]
    run_rows = "".join(
        f"<tr><td>{esc(local_ts(r.get('startedAt')))}</td>"
        f"<td>{esc(human(r.get('playMs')))}</td>"
        f"<td>{esc(r.get('steps', 0))}</td>"
        f"<td>{esc(num(r.get('bestLevel')))}</td>"
        f"<td>{esc(r.get('deaths', 0))}</td>"
        f"<td class='muted'>{esc(r.get('stopReason') or '?')}</td></tr>"
        for r in past[-12:]
    )

    return f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{esc(name)} 挂机战绩</title>
<style>
  :root {{ color-scheme: dark; }}
  * {{ box-sizing: border-box; }}
  body {{ margin:0; padding:32px; background:#0f1420; color:#e8edf7;
    font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; }}
  .wrap {{ max-width:900px; margin:0 auto; }}
  h1 {{ font-size:26px; margin:0 0 4px; }}
  h2 {{ font-size:15px; margin:0 0 14px; color:#9fb0cc; font-weight:600;
    text-transform:uppercase; letter-spacing:.06em; }}
  .sub {{ color:#7386a3; font-size:13px; margin-bottom:26px; }}
  .cards {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:26px; }}
  .card {{ background:#171e2e; border:1px solid #232c40; border-radius:12px; padding:14px 16px; }}
  .card .k {{ font-size:12px; color:#7386a3; margin-bottom:6px; }}
  .card .v {{ font-size:21px; font-weight:650; letter-spacing:.01em; }}
  .sec {{ background:#171e2e; border:1px solid #232c40; border-radius:12px; padding:18px 20px; margin-bottom:18px; }}
  .bar-row {{ display:flex; align-items:center; gap:12px; margin:7px 0; }}
  .lbl {{ width:88px; flex:none; font-size:14px; }}
  .bar {{ flex:1; height:9px; background:#0d1220; border-radius:6px; overflow:hidden; }}
  .bar i {{ display:block; height:100%; background:linear-gradient(90deg,#3b82f6,#22d3ee); border-radius:6px; }}
  .num {{ width:40px; text-align:right; color:#9fb0cc; font-variant-numeric:tabular-nums; }}
  ul {{ margin:0; padding-left:20px; }}
  li {{ margin:5px 0; }}
  table {{ width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }}
  th,td {{ text-align:left; padding:7px 10px; border-bottom:1px solid #232c40; font-size:13.5px; }}
  th {{ color:#7386a3; font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.05em; }}
  tr:last-child td {{ border-bottom:none; }}
  .muted {{ color:#7386a3; }}
  footer {{ color:#5c6b85; font-size:12px; margin-top:22px; }}
</style></head><body><div class="wrap">
<h1>{esc(name)} 挂机战绩</h1>
<div class="sub">生成于 {esc(datetime.now().strftime("%Y-%m-%d %H:%M:%S"))} · 数据源 stats.json</div>
<div class="cards">{card_html}</div>
{causes_html}
<div class="sec"><h2>升级记录</h2><ul>{ups_html}</ul></div>
<div class="sec"><h2>最近几轮</h2>
<table><thead><tr><th>开始</th><th>时长</th><th>步数</th><th>最高等级</th><th>死亡</th><th>结束原因</th></tr></thead>
<tbody>{run_rows or '<tr><td colspan="6" class="muted">暂无记录</td></tr>'}</tbody></table></div>
<footer>硬指标（步数/死亡/复活/时长）由引擎自数，准确；等级与死因由视觉模型回报，看不清会留空。</footer>
</div></body></html>
"""


def main():
    args = list(sys.argv[1:])
    html_out = None
    if "--html" in args:
        i = args.index("--html")
        rest = args[i + 1:]
        if rest and not rest[0].startswith("-"):
            html_out = rest[0]
            args = args[:i] + rest[1:]
        else:
            html_out = os.path.join(RUNS, "stats.html")
            args = args[:i] + rest

    if not os.path.exists(STATS):
        print("还没有统计数据（stats.json 不存在）。先跑一次 daemon.sh 就会自动开始统计。")
        return 1
    with open(STATS) as f:
        data = json.load(f)

    want = args[0] if args else None
    keys = [want] if want and want in data else list(data.keys())
    if not keys:
        print("stats.json 里还没有任何游戏的记录。")
        return 1

    for k in keys:
        report(k, data[k])

    if html_out:
        with open(html_out, "w") as f:
            f.write(render_html(keys[0], data[keys[0]]))
        print(f"HTML 报表已写出：{html_out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
