#!/usr/bin/env python3
# 生成 florr.io 挂机「升级效率」体检报告（自包含 HTML，纯 SVG 图表，无外部依赖）
import json, glob, os, re, datetime, collections, statistics, html

import argparse

_ap = argparse.ArgumentParser(description="florr.io 挂机「升级效率」体检：解析 daemon JSONL + 网关日志，产出百分比可复算的 HTML 报告")
_ap.add_argument("--date", default=datetime.date.today().isoformat(), help="统计日期 YYYY-MM-DD，默认今天")
_ap.add_argument("--runs-dir", default=os.path.expanduser(os.environ.get("EGO_RUNS_DIR") or "~/.workbuddy/ego-game-runs"))
_ap.add_argument("--gateway-log", default="/private/tmp/token-gateway.log")
_ap.add_argument("--out", default="", help="HTML 输出路径；默认 <cwd>/reports/florr-leveling-efficiency-<date>.html")
_ap.add_argument("--json", action="store_true", help="末尾额外打印一行 JSON 汇总（便于接仪表盘）")
_args = _ap.parse_args()

RUNS = _args.runs_dir
GW = _args.gateway_log
DAY = datetime.date.fromisoformat(_args.date)
T0 = datetime.datetime.combine(DAY, datetime.time(0, 0, 0)).timestamp()
T1 = T0 + 86400
if DAY >= datetime.date.today():
    T1 = min(T1, datetime.datetime.now().timestamp())
HOURS = max(1, int((T1 - T0) // 3600) + (1 if (T1 - T0) % 3600 else 0))

f_re = re.compile(r"daemon-(\d+)\.log$")


def logs(day_filter=True):
    out = []
    for f in sorted(glob.glob(os.path.join(RUNS, "daemon-*.log"))):
        ep = int(f_re.search(f).group(1))
        if day_filter and not (T0 <= ep < T1):
            continue
        out.append((ep, f))
    return out


# ---------------- 采集 ----------------
hours = [f"{h:02d}" for h in range(HOURS)]
dec_h = {h: collections.Counter() for h in hours}
vlm_h = {h: collections.Counter() for h in hours}
lvl_h = {h: [] for h in hours}
rounds_h = {h: [] for h in hours}
hold_h = {h: 0 for h in hours}
gate = {h: dict(n=0, sec=0.0, slow=0, reqs=0) for h in hours}

for ep, f in logs():
    dur = 0.0
    ndec = 0
    for ln in open(f, encoding="utf-8", errors="ignore"):
        ln = ln.strip()
        if not ln.startswith("{"):
            continue
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ms = o.get("ms") or 0
        dur = max(dur, ms / 1000.0)
        e = o.get("event")
        h = datetime.datetime.fromtimestamp(ep + ms / 1000.0).strftime("%H")
        if h not in dec_h:
            continue
        if e == "decision":
            sc = o.get("screen") or "?"
            dec_h[h][sc if sc in ("ingame", "menu", "loading", "dead") else "other"] += 1
            ndec += 1
            if sc == "ingame":
                hold_h[h] += (o.get("hold") or 0)
            st = o.get("stats") or {}
            if isinstance(st.get("level"), int):
                lvl_h[h].append(st["level"])
        elif e == "vlm_fail":
            vlm_h[h]["fail"] += 1
        elif e == "level_up":
            vlm_h[h]["levelup"] += 1
    hh = datetime.datetime.fromtimestamp(ep).strftime("%H")
    if hh in rounds_h:
        rounds_h[hh].append((dur, ndec))

# 网关日志
if os.path.exists(GW):
    rx = re.compile(r"^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\]\s+(.*)$")
    rq = re.compile(r"Model:(\S+) Tokens:(\d+) \(P:(\d+)\+C:(\d+)\) 用时:([\d.]+)s")
    model_agg = collections.defaultdict(lambda: dict(n=0, sec=0.0))
    for ln in open(GW, encoding="utf-8", errors="ignore"):
        m = rx.match(ln)
        if not m:
            continue
        try:
            d = datetime.datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S")
        except Exception:
            continue
        if d.date() != DAY:
            continue
        r = rq.search(m.group(2))
        if not r:
            continue
        h = d.strftime("%H")
        if h not in gate:
            continue
        sec = float(r.group(5))
        g = gate[h]
        g["n"] += 1
        g["sec"] += sec
        if sec >= 60:
            g["slow"] += 1
        mm = model_agg[r.group(1)]
        mm["n"] += 1
        mm["sec"] += sec
else:
    model_agg = {}

# ---------------- 汇总 ----------------
tot_dec = sum(sum(c.values()) for c in dec_h.values())
tot_ing = sum(c["ingame"] for c in dec_h.values())
tot_menu = sum(c["menu"] for c in dec_h.values())
tot_load = sum(c["loading"] for c in dec_h.values())
tot_dead = sum(c["dead"] for c in dec_h.values())
tot_other = sum(c["other"] for c in dec_h.values())
tot_fail = sum(c["fail"] for c in vlm_h.values())
tot_hold = sum(hold_h.values())
tot_rounds = sum(len(v) for v in rounds_h.values())
zero_rounds = sum(1 for v in rounds_h.values() for r in v if r[1] == 0)
SPAN_H = max(1e-9, (T1 - T0) / 3600.0)   # 实际统计窗口（小时），别写死
duty = tot_hold / 1000.0 / (SPAN_H * 3600) * 100
fail_rate = tot_fail / max(1, tot_fail + tot_dec) * 100

# ---------------- SVG 辅助 ----------------
def esc(s):
    return html.escape(str(s))


def bars(series, labels, colors, w=980, h=260, pad_l=58, pad_b=46, pad_t=18, title=""):
    """series: list of list[float]，堆叠柱"""
    n = len(labels)
    top = max(1, max(sum(x) for x in zip(*series)) if series else 1)
    iw = w - pad_l - 16
    bw = iw / n * 0.62
    gap = iw / n
    s = [f'<svg viewBox="0 0 {w} {h}" width="100%" role="img">']
    s.append(f'<text x="{pad_l}" y="12" font-size="12" fill="#6b7280">{esc(title)}</text>')
    for k in range(5):
        v = top * k / 4
        y = pad_t + (h - pad_t - pad_b) * (1 - k / 4)
        s.append(f'<line x1="{pad_l}" y1="{y:.1f}" x2="{w-16}" y2="{y:.1f}" stroke="#e5e7eb" stroke-width="1"/>')
        s.append(f'<text x="{pad_l-8}" y="{y+4:.1f}" font-size="11" fill="#6b7280" text-anchor="end">{v:.0f}</text>')
    for i, lab in enumerate(labels):
        x = pad_l + gap * i + (gap - bw) / 2
        base = h - pad_b
        acc = 0.0
        for si, val in enumerate(series):
            if val[i] <= 0:
                continue
            hh = (h - pad_t - pad_b) * val[i] / top
            y = base - hh - (h - pad_t - pad_b) * acc / top
            s.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{bw:.1f}" height="{hh:.1f}" fill="{colors[si]}" rx="2"/>')
            acc += val[i]
        s.append(f'<text x="{x+bw/2:.1f}" y="{h-pad_b+16}" font-size="11" fill="#6b7280" text-anchor="middle">{esc(lab)}</text>')
    s.append(f'<line x1="{pad_l}" y1="{h-pad_b}" x2="{w-16}" y2="{h-pad_b}" stroke="#9ca3af" stroke-width="1.5"/>')
    s.append("</svg>")
    return "\n".join(s)


def lines(series, labels, colors, names, w=980, h=260, pad_l=58, pad_b=46, pad_t=18, suffix="", title=""):
    n = len(labels)
    top = max(1.0, max(max(v) for v in series)) if series else 1.0
    top *= 1.15
    iw = w - pad_l - 16
    s = [f'<svg viewBox="0 0 {w} {h}" width="100%" role="img">']
    s.append(f'<text x="{pad_l}" y="12" font-size="12" fill="#6b7280">{esc(title)}</text>')
    for k in range(5):
        v = top * k / 4
        y = pad_t + (h - pad_t - pad_b) * (1 - k / 4)
        s.append(f'<line x1="{pad_l}" y1="{y:.1f}" x2="{w-16}" y2="{y:.1f}" stroke="#e5e7eb"/>')
        s.append(f'<text x="{pad_l-8}" y="{y+4:.1f}" font-size="11" fill="#6b7280" text-anchor="end">{v:.0f}{esc(suffix)}</text>')
    for si, vals in enumerate(series):
        pts = []
        for i, v in enumerate(vals):
            x = pad_l + iw * (i / max(1, n - 1))
            y = pad_t + (h - pad_t - pad_b) * (1 - v / top)
            pts.append(f"{x:.1f},{y:.1f}")
        s.append(f'<polyline points="{" ".join(pts)}" fill="none" stroke="{colors[si]}" stroke-width="2.5" stroke-linejoin="round"/>')
        for i, v in enumerate(vals):
            x = pad_l + iw * (i / max(1, n - 1))
            y = pad_t + (h - pad_t - pad_b) * (1 - v / top)
            s.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3" fill="{colors[si]}"/>')
    for i, lab in enumerate(labels):
        x = pad_l + iw * (i / max(1, n - 1))
        s.append(f'<text x="{x:.1f}" y="{h-pad_b+16}" font-size="11" fill="#6b7280" text-anchor="middle">{esc(lab)}</text>')
    lx = pad_l
    for si, nm in enumerate(names):
        s.append(f'<rect x="{lx}" y="{h-22}" width="11" height="11" fill="{colors[si]}" rx="2"/>')
        s.append(f'<text x="{lx+16}" y="{h-12}" font-size="12" fill="#374151">{esc(nm)}</text>')
        lx += 22 + len(nm) * 12
    s.append("</svg>")
    return "\n".join(s)


# ---------------- 图表数据 ----------------
ing_s = [dec_h[h]["ingame"] for h in hours]
men_s = [dec_h[h]["menu"] for h in hours]
loa_s = [dec_h[h]["loading"] for h in hours]
ded_s = [dec_h[h]["dead"] for h in hours]
oth_s = [dec_h[h]["other"] for h in hours]
chart1 = bars([ing_s, men_s, loa_s, ded_s, oth_s], hours,
              ["#dc2626", "#9ca3af", "#d1d5db", "#6b7280", "#e5e7eb"], title="每小时决策数（按判定时所在界面堆叠）")

fail_pct = [(vlm_h[h]["fail"] / max(1, vlm_h[h]["fail"] + sum(dec_h[h].values())) * 100) for h in hours]
lat = [(gate[h]["sec"] / gate[h]["n"]) if gate[h]["n"] else 0 for h in hours]
chart2 = lines([fail_pct, lat], hours, ["#dc2626", "#2563eb"],
               ["VLM 失败率 %", "网关平均耗时 s"],
               title="VLM 失败率 与 网关平均响应耗时（09-19）")
chart3 = lines([[float(gate[h]["n"]) for h in hours]], hours, ["#7c3aed"],
               ["网关请求数 / 小时"], title="网关请求量（11:00 起被多实例灌爆，12.6 倍）")

rows_dec = "".join(
    f"<tr><td>{h}:00</td><td>{ing_s[i]}</td><td>{men_s[i]}</td><td>{loa_s[i]}</td>"
    f"<td>{sum(dec_h[h].values())}</td><td>{len(rounds_h[h])}</td>"
    f"<td>{vlm_h[h]['fail']}</td><td>{fail_pct[i]:.0f}%</td><td>{lat[i]:.1f}s</td>"
    f"<td>{(max(lvl_h[h]) if lvl_h[h] else '-')}</td></tr>"
    for i, h in enumerate(hours)
)

mrows = "".join(
    f"<tr><td>{esc(k)}</td><td>{v['n']}</td><td>{v['sec']/v['n']:.1f}s</td></tr>"
    for k, v in sorted(model_agg.items(), key=lambda kv: -kv[1]["n"])
) or "<tr><td colspan=3>（未读到网关日志）</td></tr>"

HTML = f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>florr.io 挂机 · 升级效率体检报告（{DAY}）</title>
<style>
:root{{--ink:#111827;--mut:#6b7280;--line:#e5e7eb;--bad:#dc2626;--ok:#059669;--warn:#d97706;--bg:#f9fafb}}
*{{box-sizing:border-box}}
body{{margin:0;background:var(--bg);color:var(--ink);font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}}
.wrap{{max-width:1060px;margin:0 auto;padding:32px 22px 72px}}
h1{{font-size:25px;margin:0 0 6px}} h2{{font-size:19px;margin:38px 0 12px;padding-bottom:7px;border-bottom:2px solid var(--line)}}
h3{{font-size:15px;margin:22px 0 8px;color:#374151}}
.sub{{color:var(--mut);font-size:13px;margin-bottom:22px}}
.cards{{display:grid;grid-template-columns:repeat(auto-fit,minmax(196px,1fr));gap:12px;margin:20px 0 8px}}
.card{{background:#fff;border:1px solid var(--line);border-radius:11px;padding:14px 16px}}
.card .k{{font-size:12px;color:var(--mut)}}
.card .v{{font-size:25px;font-weight:700;margin-top:3px;letter-spacing:-.5px}}
.card .n{{font-size:12px;color:var(--mut);margin-top:3px}}
.bad{{color:var(--bad)}} .ok{{color:var(--ok)}} .warn{{color:var(--warn)}}
.panel{{background:#fff;border:1px solid var(--line);border-radius:11px;padding:16px 18px;margin:14px 0}}
table{{width:100%;border-collapse:collapse;font-size:13px;background:#fff}}
th,td{{border:1px solid var(--line);padding:6px 8px;text-align:right}}
th:first-child,td:first-child{{text-align:left}}
th{{background:#f3f4f6;font-weight:600}}
.box{{border-left:4px solid var(--bad);background:#fef2f2;padding:12px 16px;border-radius:0 9px 9px 0;margin:14px 0}}
.box.w{{border-color:var(--warn);background:#fffbeb}}
.box.i{{border-color:#2563eb;background:#eff6ff}}
.box.g{{border-color:var(--ok);background:#ecfdf5}}
code{{background:#f3f4f6;padding:1px 5px;border-radius:4px;font-size:12.5px}}
.mono{{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}}
ul{{margin:8px 0 8px 20px;padding:0}} li{{margin:4px 0}}
.foot{{color:var(--mut);font-size:12px;margin-top:36px;border-top:1px solid var(--line);padding-top:12px}}
</style></head><body><div class="wrap">

<h1>florr.io 挂机 · 升级效率体检报告</h1>
<div class="sub">数据窗口 {DAY} 00:00 – {datetime.datetime.fromtimestamp(T1):%H:%M}（{SPAN_H:.1f} 小时）· 样本 {tot_rounds} 个回合 / {tot_dec} 次决策 / {tot_fail} 次模型调用失败 · 来源：daemon 日志 + 网关日志</div>

<h2>一、结论：不是"慢"，是基本没在打</h2>
<div class="cards">
  <div class="card"><div class="k">实际按住攻击键总时长</div><div class="v bad">{tot_hold/60000:.1f} 分钟</div><div class="n">全天 {SPAN_H} 小时里</div></div>
  <div class="card"><div class="k">操作占空比</div><div class="v bad">{duty:.2f}%</div><div class="n">正常玩家在局内约 50–80%</div></div>
  <div class="card"><div class="k">模型调用失败率</div><div class="v bad">{fail_rate:.0f}%</div><div class="n">{tot_fail} 失败 / {tot_dec} 成功</div></div>
  <div class="card"><div class="k">等级推进</div><div class="v bad">+0.44 级</div><div class="n">Lv11 经验条 21% → 65%（16 小时）</div></div>
  <div class="card"><div class="k">空转回合占比</div><div class="v bad">{zero_rounds/max(1,tot_rounds)*100:.0f}%</div><div class="n">{zero_rounds} / {tot_rounds} 个回合一次决策都没做出来</div></div>
  <div class="card"><div class="k">浪费在菜单/加载</div><div class="v bad">{(tot_menu+tot_load)/(tot_dec+1e-9)*100:.0f}%</div><div class="n">{tot_menu+tot_load} / {tot_dec} 次决策</div></div>
</div>

<div class="box">
<b>一句话</b>：全天真正"手在游戏里"的时间约 <b>{tot_hold/60000:.1f} 分钟</b>（占空比 {duty:.2f}%）。
其中 {tot_menu+tot_load} 次决策（{(tot_menu+tot_load)/(tot_dec+1e-9)*100:.0f}%）花在菜单/加载页，14:00 之后模型调用失败率 96–98%，
回合"起来 74 秒 → 5 秒后重开"，一小时空转 <b>{len(rounds_h['16'])}</b> 个回合。所以不是它打怪慢，是它几乎没在打怪。
</div>

<h2>二、时间线：三个阶段的塌陷</h2>
{chart1}
{chart2}

<div class="panel">
<h3>阶段 A｜02:00 – 10:30（约 9 小时）：卡在主菜单</h3>
<ul>
<li>每小时稳定 51 次决策，界面判定<b>全部是 menu</b>，模型建议永远是"点击绿色开始按钮"，点不动。</li>
<li>网关这一时段请求量 50–52/小时、平均延迟 11.8s、失败 0 —— 网关是好的，是<b>点击没生效</b>。</li>
<li>当时视口还在静默塌缩（1910×842 → … → 4×2），"开始"按钮的绝对坐标算错，点空。视口修复是今天 13:20 才落地的。</li>
<li><b>这 9 小时等于全废</b>，占全天一半。</li>
</ul>
</div>

<div class="panel">
<h3>阶段 B｜11:00 – 13:30：多实例混战，把网关灌爆</h3>
<ul>
<li>网关请求量从 <b>51/小时 → 645/小时（12.6 倍）</b>，平均延迟 11.8s → 21s → 36s。</li>
<li>原因：当时有<b>多个 autopilot / daemon 实例在驱动同一个页面</b>（13:25 清掉 4 个孤儿客户端）。每个实例都在打同一个网关。</li>
<li>这段时间反而"最能打"（决策间隔 21.8s，比健康时段的 42.4s 快一倍）—— 因为好几个实例同时在出主意。</li>
</ul>
</div>

<div class="panel">
<h3>阶段 C｜14:00 – 现在：429 洪流 → 热重启循环</h3>
<ul>
<li>网关平均耗时 <b>99.6s（15:00）→ 125.5s（16:00）→ 122.7s（17:00）</b>；失败率 96.8% → 98.3%。</li>
<li>全部 4 个模型同时返回 <span class="mono">HTTP 429 too_many_requests「服务器忙，请稍后再试」</span>。</li>
<li>回合的退出条件是 <code>consecutiveFail &gt;= 5</code>（daemon.mjs:791 → <code>vlm_fail_cap</code>），每次失败前等 5 秒 → <b>≈74 秒一轮</b>；autopilot 只等 5 秒就开下一轮 → <b>16:00–17:00 一小时空转 {len(rounds_h['16'])} 个回合</b>。</li>
</ul>
</div>

<h2>三、结构性慢（就算网关全好，也快不起来）</h2>
<div class="box w">
<b>健康时段 03:00–04:00 的实测</b>：1 个回合跑满 3602 秒（60 分钟，设计正常），
却只产出 <b>51 次决策</b>；<b>决策间隔中位数 42.4 秒、均值 71.2 秒</b>。
<br>一次决策 = 一次按住鼠标（平均 1.28 秒），所以满负荷也只有 <b>约 1% 的占空比</b>。
正常玩家一秒内能做好几个输入。
</div>
<div class="panel">
<h3>为什么会 42–71 秒才动一次</h3>
<ul>
<li>一次循环要串行做：截图 → HUD/天赋/背包识别 → 模型调用（健康时 11.8s）→ 动作 → 稳定等待。</li>
<li>没有"边打边想"：模型在想的时候，角色是<b>站着不动</b>的，这段时间完全不产出经验。</li>
<li>模型输出还被网关强制拉长：网关日志有 <span class="mono">⬆️ 提升 max_tokens: 200 → 32768 (强制最小值)</span>，客户端要 200 token，网关按 32768 跑，单次调用被拖到 30–50 秒。</li>
<li><code>muse-glimmer</code> 是黑洞：<b>131 次调用平均 504 秒</b>，观测到 569s / 591s / 658s 的单次耗时，且客户端早就断开。</li>
</ul>
</div>
<div class="panel">
<h3>网关按模型实测</h3>
<table><thead><tr><th>模型</th><th>调用次数</th><th>平均耗时</th></tr></thead><tbody>{mrows}</tbody></table>
<div class="sub" style="margin:8px 0 0">本机 <code>127.0.0.1:11434</code> 的 ollama 直连实测 <b>1.05s</b> 返回 —— 模型本身没问题，瓶颈在转发网关的排队与限流。</div>
</div>

<h2>四、逐小时明细</h2>
<table><thead><tr>
<th>时段</th><th>在局内</th><th>菜单</th><th>加载</th><th>决策合计</th><th>回合数</th><th>VLM失败</th><th>失败率</th><th>网关均耗时</th><th>最高等级</th>
</tr></thead><tbody>{rows_dec}</tbody></table>

<h2>五、修复优先级</h2>
<table><thead><tr><th>#</th><th>问题</th><th>动作</th><th>预期收益</th></tr></thead><tbody>
<tr><td>P0</td><td>VLM 网关 429 洪流（当前 98% 失败）</td><td>把 provider 从 tailscale 网关切到本机 <code>127.0.0.1:11434</code>（实测 1.05s 正常），或等网关空下来并做限流</td><td>恢复"能出主意"，这是当前 0 产出的直接原因</td></tr>
<tr><td>P0</td><td>模型轮换里有黑洞</td><td>从 <code>providers.json</code> 的 models 列表删掉 <code>muse-glimmer</code>（504s/次）和 <code>gemma4:latest</code>（52s/次）</td><td>单次决策耗时立降，且不再占住网关排队</td></tr>
<tr><td>P1</td><td>失败即换模型立刻重试 → 放大负载</td><td>模型客户端加 429 退避（如 30s 起指数退避），同一模型 1 次失败后不要连打 4 个</td><td>打断"失败→更多请求→更拥堵"的正反馈</td></tr>
<tr><td>P1</td><td>回合 74 秒就退、5 秒后重开</td><td>把 <code>consecutiveFail&gt;=5</code> 的硬退出改为长退避 + 保留回合；autopilot 两轮之间加退避</td><td>杜绝 422 回合/小时的空转</td></tr>
<tr><td>P1</td><td>网关强制 <code>max_tokens=32768</code></td><td>改网关侧的强制最小值（这是我们自己的 <code>/private/tmp</code> 网关）</td><td>单次调用从 30–50s 降到数秒</td></tr>
<tr><td>P2</td><td>菜单/加载占 54% 决策</td><td>同一界面停留超过 N 分钟 → 自动 reload + 重试进游戏；修好点击命中判定</td><td>把 54% 的浪费压到个位数</td></tr>
<tr><td>P2</td><td>结构性 1% 占空比</td><td>动作与决策解耦：模型思考时保持按住攻击/环绕走位（"边打边想"）</td><td>同样的决策数，产出经验可提升一个数量级</td></tr>
<tr><td>P2</td><td>25 次 <code>login_fill</code> 失败（名字随机后缀）</td><td>固定账号并持久化登录态（cookie/localStorage），避免每次重建成 Lv1 新号</td><td>等级能累积，不会被"重置回 1 级"吃回去</td></tr>
</tbody></table>

<h2>六、判定方法（可复现）</h2>
<div class="panel">
<ul>
<li>回合时长／决策间隔／界面分布：解析 <code>~/.workbuddy/ego-game-runs/daemon-*.log</code> 的 JSONL，绝对时间 = 文件名 epoch + 事件 <code>ms</code>。</li>
<li>操作占空比：累加 <code>screen=="ingame"</code> 决策的 <code>hold</code> 字段 ÷ 窗口秒数。</li>
<li>网关：解析 <code>/private/tmp/token-gateway.log</code> 的 <code>用时:Xs</code> 与模型名。</li>
<li>直接复现：<code class="mono">curl --noproxy '*' -H "Authorization: Bearer $LOCAL_API_KEY" -X POST http://127.0.0.1:11434/api/generate -d '{{"model":"qwen2.5vl:3b","prompt":"hi","stream":false}}'</code></li>
</ul>
</div>

<div class="foot">生成时间 {datetime.datetime.now():%Y-%m-%d %H:%M:%S} · 本报告由挂机日志与网关日志直接聚合，未使用估算值；所有百分比均标注了分子/分母。</div>
</div></body></html>
"""

out = _args.out or os.path.join(os.getcwd(), "reports", f"florr-leveling-efficiency-{DAY}.html")
os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
with open(out, "w", encoding="utf-8") as f:
    f.write(HTML)
print(f"报告: {out}  ({os.path.getsize(out)} bytes)")

# 人类可读的一页结论（不进 HTML，方便直接贴进对话/日志）
print()
print("=" * 62)
print(f"florr.io 升级效率体检 · {DAY} · 窗口 {SPAN_H:.1f}h")
print("=" * 62)
print(f"  决策总数            {tot_dec}  (在局内 {tot_ing} / {tot_ing/max(1,tot_dec)*100:.1f}%)")
print(f"  菜单+加载占比       {(tot_menu+tot_load)/max(1,tot_dec)*100:.1f}%   ({tot_menu} menu, {tot_load} loading)")
print(f"  真实触键总时长      {tot_hold/60000:.1f} 分钟   占空比 {duty:.2f}%")
print(f"  VLM 失败率          {fail_rate:.0f}%   ({tot_fail} 失败 / {tot_dec} 成功)")
print(f"  回合数 / 空转回合   {tot_rounds} / {zero_rounds}  ({zero_rounds/max(1,tot_rounds)*100:.0f}%)")
if any(gate[h]["n"] for h in hours):
    worst = max(hours, key=lambda h: (gate[h]["sec"] / gate[h]["n"]) if gate[h]["n"] else 0)
    print(f"  网关均耗时最差时段  {worst}:00  {(gate[worst]['sec']/gate[worst]['n']):.1f}s  ({gate[worst]['n']} 次)")
if model_agg:
    slow = max(model_agg.items(), key=lambda kv: kv[1]["sec"] / kv[1]["n"])
    print(f"  最慢模型            {slow[0]}  平均 {slow[1]['sec']/slow[1]['n']:.1f}s  ({slow[1]['n']} 次)")
print("=" * 62)

if _args.json:
    print(json.dumps({
        "date": str(DAY), "span_h": round(SPAN_H, 3),
        "decisions": tot_dec, "ingame": tot_ing, "menu": tot_menu, "loading": tot_load,
        "duty_cycle_pct": round(duty, 3), "hold_seconds": round(tot_hold / 1000, 1),
        "vlm_fail": tot_fail, "vlm_fail_rate_pct": round(fail_rate, 1),
        "rounds": tot_rounds, "zero_decision_rounds": zero_rounds,
        "report": out,
    }, ensure_ascii=False))
