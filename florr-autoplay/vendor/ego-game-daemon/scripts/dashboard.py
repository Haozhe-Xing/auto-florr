#!/usr/bin/env python3
"""dashboard.py —— 挂机实时面板（只读的本地 Web UI）。

progress.sh 回答一屏的"现在跑到哪了"，但它是**一次性的**：想盯住就得反复敲。
这个脚本补上"实时"二字 —— 起一个只监听 127.0.0.1 的本地服务：

  /           面板页面（每 1.5 秒自己拉一次状态，不用手点刷新）
  /api/state  当前状态 JSON
  /shot       最新一张游戏截图（mtime 变了才换图）

面板上有什么：状态灯、本轮时长/步数/等级/死亡、天赋换装计数、**实时的游戏画面**、
最近 30 条事件流、跨轮累计战绩。只读 —— 不提供开停按钮，避免手滑。

用法：
  dashboard.py [--game florr.io] [--port 8787] [--host 127.0.0.1]

只监听回环地址，不对外；用标准库，无依赖。
"""
import argparse
import glob
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

RUNS = os.path.expanduser(os.environ.get("EGO_RUNS_DIR", "") or "~/.dsh/florr-runs")

# 事件 → 面板上的中文标签。没列到的走 event 原名。
LABELS = {
    "start": "开局",
    "decision": "决策",
    "end": "收尾",
    "death": "死亡",
    "respawn": "复活",
    "dead_respawn": "原地复活",
    "level_up": "升级",
    "restart": "重来",
    "loading": "加载中",
    "loading_dismiss_cap": "加载超时",
    "menu_click": "点开始",
    "talents": "天赋",
    "talents_fail": "天赋失败",
    "loadout": "换装",
    "loadout_wait": "换装等待",
    "loadout_fail": "换装失败",
    "vlm_fail": "模型失败",
    "step_error": "单步异常",
    "anti_idle": "防站桩",
    "afk_detected": "挂机检测",
    "afk_drag": "拖圆球",
    "afk_solved": "解开挂机检测",
    "afk_retry": "挂机重拖",
    "afk_failed": "挂机失败",
    "afk_ready": "点继续进服",
    "afk_cooldown": "挂机冷却",
    "afk_error": "挂机异常",
    "hud_deck": "读出卡组",
    "xp": "等级进度",
    "petal_change": "花瓣变化",
    "petal_names": "认出花瓣",
    "hud_error": "HUD 读取异常",
    "click_ui": "点界面",
    "click_skipped": "跳过点击",
    "click_ineffective": "点了没用",
    "zone_enter": "进入区域",
    "zone_named": "区域命名",
    "petal_stats": "读花瓣数值",
    "petal_stats_fail": "读花瓣数值失败",
    "bag_inventory": "背包卡牌统计",
    "bag_inventory_deferred": "背包统计推迟",
    "bag_inventory_fail": "背包统计失败",
    # 反思循环（让大模型积累经验）：模型自己写下的经验
    "lesson": "新经验",
    "lesson_none": "没反思出经验",
    "lesson_fail": "反思失败",
    # 玩家指令（dsh 对话 → 决策模型）：instruct.mjs
    "instruct": "玩家指令",
    "instruct_error": "玩家指令异常",
}
# 这些算"不好的事"，面板上标红
BAD = {"death", "restart", "vlm_fail", "step_error", "talents_fail",
       "loadout_fail", "loading_dismiss_cap", "click_ineffective",
       "afk_failed", "afk_error"}


def fmt_ms(ms):
    s = int((ms or 0) / 1000)
    if s < 60:
        return f"{s} 秒"
    return f"{s // 60} 分 {s % 60} 秒"


def ago(sec):
    if sec < 60:
        return f"{sec} 秒前"
    if sec < 3600:
        return f"{sec // 60} 分 {sec % 60} 秒前"
    return f"{sec // 3600} 小时 {(sec % 3600) // 60} 分前"


def clock(ms):
    """把「相对本轮起点的毫秒」写成 +1分10秒。"""
    s = int((ms or 0) / 1000)
    return f"+{s // 60}分{s % 60}秒" if s >= 60 else f"+{s}秒"


def load_events(path):
    out = []
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except Exception:
                    continue      # 正在写入时末尾半行是正常的
    except OSError:
        pass
    return out


def detail_of(e):
    """把一条事件压缩成一行人话。"""
    ev = e.get("event")
    for k in ("note", "reason", "why", "error"):
        v = e.get(k)
        if isinstance(v, str) and v.strip():
            return " ".join(v.split())[:120]
    if ev == "level_up":
        return f"{e.get('from')} → {e.get('to')}" + (f"（本级打到 {e.get('xpPct') * 100:.0f}%）" if isinstance(e.get("xpPct"), (int, float)) else "")
    if ev == "petal_change":
        idx = ",".join(str(k) for k in (e.get("diff") or []))
        return f"格子 {idx} 变了 · 等级 {e.get('level')}"
    if ev == "petal_names":
        if e.get("ok") is False:
            return f"没认出来（{e.get('error') or '模型没给结果'}）"
        cells = [s for s in (e.get("slots") or []) if s.get("name")]
        return " / ".join(f"{s.get('name')}" for s in cells[:10])[:120]
    if ev == "hud_deck":
        return "首次读出卡组"
    if ev == "xp":
        return f"{e.get('level')} 级 {round((e.get('pct') or 0) * 100)}%"
    if ev == "talents":
        return f"分配 {e.get('allocated') or 0} 点" + (f"，撤销 {e.get('revoked')}" if e.get("revoked") else "")
    if ev == "loadout":
        return f"换上 {e.get('applied') or 0} 张"
    if ev == "anti_idle":
        return "模型想站着不动，强制改向探索"
    if ev == "restart":
        return f"画面是 {e.get('screen')}，整套重来"
    if ev == "end":
        return f"{e.get('stopReason')} · {e.get('steps')} 步 · 最高 {e.get('bestLevel')} 级"
    if ev == "decision":
        act = e.get("type") or e.get("action") or ""
        return f"{act}" if act else ""
    if ev == "lesson":
        # 反思循环：模型自己写下的经验，直接显示原文（这是"积累经验"最该被看见的东西）
        return f"〔{e.get('tag') or 'other'}〕{e.get('text') or ''}"[:120]
    if ev == "instruct":
        mark = "开始生效" if e.get("state") == "active" else "已失效"
        return f"{mark}：{e.get('text') or ''}"[:120]
    return ""


def normalize_slots(slots):
    """把「卡组 10 格」的清单补齐成完整的两排。

    ⚠️ 不能"读不到名字就把这一格丢掉"：卡组是**按位置的 2×5 网格**，丢一格会让
    后面的格子整体前移，面板上直接错位（真机上上排第 5 格没认出来，清单就只剩
    9 格、看起来上排只有 4 格）。认名字的提示词本来就要求"看不清填 null"——
    那是**故意**不猜；像素明明已经读到这一格存在（有底色和图标指纹），
    所以这里保留位置、名字给个占位符，由前端把它画成"待认"。
    """
    out = []
    for idx, s in enumerate(slots or []):
        s = dict(s)
        if s.get("row") is None:
            s["row"] = idx // 5
        if s.get("i") is None:
            s["i"] = idx % 5
        if not s.get("name"):
            s["name"] = "？"
            s["unknown"] = True
        out.append(s)
    return out


def health_check(ev, decisions, rnd):
    """扫一遍本轮事件，把"代码 bug 正在静默拖累效率"的模式挑出来报警。

    设计目的（2026-09-21）：连续踩过"天赋点花不出去 / 强卡掉进副槽 / 卡菜单一整轮"——
    都是代码错误、但面板上不显眼、要等好几天才被发现。这里把能离线从事件流里反推的
    异常聚成 alerts，面板顶部直接红/黄条提示，几分钟就能发现。
    阈值都带"数据量够才报警"的护栏，避免刚起步误报。
    """
    alerts = []
    n_dec = len(decisions)
    if n_dec < 10:
        return alerts

    # ── 天赋 ──
    # ⚠️ 不能只看"推迟了几次"就报警：**每一轮都会推迟**（刚复活 / 有危险时本来就该推迟，
    #    实测每轮 5~14 次属正常），按老口径会每轮都误报。真正该报的是"该花却花不出去"：
    #      ① 推迟理由扎堆在 **"才活 0 秒"** —— 生命计时被反复清零（2026-09-21 确诊过的那种）；
    #      ② 推迟很多次、却一次都没成功（allocated==0）。
    talents_ev = [e for e in ev if e.get("event") == "talents"]
    deferred = [e for e in ev if e.get("event") == "talents_deferred"]
    allocated = (rnd.get("talents") or 0)
    zero_life = sum(1 for e in deferred if "才活 0 秒" in str(e.get("reason") or ""))
    #      ③ 面板**开过**、却一点都没花出去，而且账上确实还有点 ——
    #         2026-09-21 实测定位于另一种根因：**候选节点集是错的**（把面板中央的花朵图形、
    #         以及一堆已投资节点当成"可点节点"），于是每次长按都 noop。
    #         它和①②是不同病，必须单独报：否则会被"推迟次数"类规则盖住，看着像正常波动。
    #         ⚠️ 2026-09-21 二次修正：这条**不能靠 `allocated` 判断**，也别断言"按过了" ——
    #         ① `allocated` 会被读数塌陷误读抬高（实测一轮里 3 次记 `allocated:23`，
    #            掩盖了"0 点花出去"，这条规则因此**漏报**）；
    #         ② `attempted && opened` 不等于"真按了"（也可能候选全被闸掉）。
    #         所以：**等级用三档计数判**（有可投节点 = bad，真没得点 = warn），
    #         "按了却没反应"这件事交给下面的 ⑤ 用逐次按压的 noops 判。
    tried = [e for e in talents_ev if e.get("attempted") and e.get("opened")]
    pts = max([e.get("points") or 0 for e in talents_ev] or [0])
    freshN = max([(e.get("nodesStates") or {}).get("fresh") or 0 for e in talents_ev] or [0])
    noops = sum((e.get("noops") or 0) for e in talents_ev)
    pressed = sum((e.get("pressed") or 0) for e in talents_ev)
    if allocated == 0 and len(tried) >= 3 and pts > 0:
        alerts.append({"level": "bad" if freshN > 0 else "warn", "text":
            f"天赋面板开了 {len(tried)} 次，一点都没花出去（账上还有 {pts} 点；"
            f"可投(暗彩) {freshN} 个、真按了 {pressed} 次）"
            f"→ 可投>0 却花不出去 = 判据/目标错了；可投=0 = 那一刻树上真没得点"})
    elif allocated == 0 and zero_life >= 5:
        alerts.append({"level": "bad", "text":
            f"天赋被“刚复活还脆”卡住（{zero_life} 次“才活 0 秒”推迟）→ 疑似生命计时被 loading / 菜单反复清零"})
    #      ④ 2026-10-02 修正：老口径把"**计划层本就没点可投**"也报成红条 —— **误报**。
    #         真日志（daemon-1790923572.log）：71 次 talents_deferred 里 **69 次**是
    #         `source:"planner"` + reason「当前无未分配天赋点，等级 28 距下一解锁点白蚁地狱
    #         （35 级）尚有差距」—— 那是计划层算完"还差 7 级才解锁新点"**主动收工**，
    #         属于"没得花"，不是"想花花不出去"。每轮顶一条红条，正好把真正要紧的
    #         ③⑤（开了面板却没花出去 / 按了没反应）盖住 —— 噪声盖信号。
    #         现在按推迟的**来源**拆成两类：
    #           · no_point —— 计划层说"没点可投/未到解锁点" ⇒ 正常待机，不该红；
    #           · blocked  —— 才活 0 秒 / 危险度 / 面板被挡 ⇒ 这才是真的被卡住。
    def _is_no_point(e):
        r = str(e.get("reason") or "")
        return e.get("source") == "planner" and ("无未分配天赋点" in r or "尚有差距" in r or "距下一解锁点" in r)

    no_point_defer = [e for e in deferred if _is_no_point(e)]
    blocked_defer = [e for e in deferred if not _is_no_point(e)]
    if allocated == 0 and len(blocked_defer) >= 12:
        alerts.append({"level": "bad", "text":
            f"天赋点一次都没投出去（{len(blocked_defer)} 次被卡住推迟、{len(talents_ev)} 次尝试，累计 {allocated} 点）"})
    elif allocated == 0 and not blocked_defer and len(no_point_defer) >= 12 and not tried:
        alerts.append({"level": "warn", "text":
            f"本阶段无未分配天赋点（{len(no_point_defer)} 次计划层主动跳过），累计 {allocated} 点 —— "
            f"到下一解锁点前不会开面板（属正常待机，除非红条里另有提示）"})
    elif len(blocked_defer) >= 25:
        alerts.append({"level": "warn", "text": f"天赋被反复推迟 {len(blocked_defer)} 次"})
    #      ⑤（2026-09-21 新增，**三档判据专属 + 不看 allocated**）**有可投节点、真按了，却次次毫无反应**。
    #         为什么"不看 allocated"：见 ③ 的注释 —— 它会被读数误读抬高，把"没花出去"从账面上抹掉。
    #         `noops`（真按了但点数没动）是**逐次按压**的事实，不受读数影响。
    #         判据：识别到可投(暗彩)节点 > 0，且空按 >= 3 次 → 按压目标/坐标/可投判据有真问题。
    if freshN > 0 and noops >= 3:
        alerts.append({"level": "bad", "text":
            f"识别到 **{freshN} 个可投(暗彩)节点**，按了 {pressed} 次里 {noops} 次毫无反应"
            f"→ 按压目标选错了（可投的那一档被跳过 / 坐标打在锁定节点或空白上）"})
    elif noops >= 5 and freshN == 0 and pressed >= 5:
        alerts.append({"level": "warn", "text":
            f"天赋按了 {pressed} 次、{noops} 次毫无反应，且**没识别到任何可投节点**"
            f"→ 要么这一刻树上真没得点，要么节点判据（chroma 三档）量不出可投的那一档"})
    #      ⑥（2026-09-22 新增）**面板开对了、但点数读不出来** —— 这种轮次只能整轮放弃。
    #         实测（daemon-1790008008）：连续 5 轮读到 null、面板白开 5 次、那 3 点一分没花；
    #         而同一张帧、同一个函数离线复读 3 次**全都能读出 3** → 是**小模型偶发胡说**
    #         （挂机走 router 的 `qwen2.5vl:3b`，而 `test-*-live` 用大模型，所以离线一直测不出来）
    #         撞上"两次全票"的严格口径。开局读数现在加了"单读兜底"，所以这条**还在报**就说明
    #         抖动比兜底能救的更频繁 → 该去查网关，或者进一步降低对读数这个量的依赖。
    #         判据：`opened=true 但 points=null` 的轮数 ≥3 —— 这是"白开面板"的直接计数。
    unread = [e for e in talents_ev if e.get("opened") and e.get("points") is None]
    if len(unread) >= 3:
        alerts.append({"level": "warn", "text":
            f"天赋面板开了 {len(tried)} 次、其中 {len(unread)} 轮**点数读不出**（VLM 读数不稳）"
            f"→ 这些轮次整轮放弃、点数没花出去（开局已加单读兜底；还频繁出现就查 VLM 网关）"})
    #      ④ 点数读数误读（2026-09-21 新增）：实测出现过「开局 23 → 按一下读到 0」被记成
    #         「分配 +23」+「天赋点已用完」，于是**这一轮剩下的点就没机会花了**。
    #         新代码把这种（像素见证该格没变 + 一按掉 >2 点）判成误读、不计账并继续，
    #         计数落在 e.misreads 上。误读本身不致命，但连着冒头说明读数不稳、天赋这步在空转。
    misreads = sum((e.get("misreads") or 0) for e in talents_ev)
    if misreads >= 2:
        alerts.append({"level": "warn", "text":
            f"天赋点数读数误读 {misreads} 次（已拦下、未记账）→ 点数读数不稳，天赋这一步可能在空转"})

    # ── 配装 ──
    loadout_ev = [e for e in ev if e.get("event") == "loadout"]
    applied = (rnd.get("loadout") or 0)
    if applied == 0 and len(loadout_ev) >= 2:
        alerts.append({"level": "bad", "text":
            f"换装一直没生效（{len(loadout_ev)} 次换装事件、累计换上 {applied} 张）"})
    deck_changes = (rnd.get("deckChanges") or 0)
    if n_dec >= 60 and deck_changes == 0:
        alerts.append({"level": "warn", "text": "卡组长时间无变化（配装可能没生效或被静默跳过）"})

    # ── 局内占比 ──
    ingame = sum(1 for e in decisions if (e.get("screen") or "") == "ingame")
    if n_dec >= 20:
        ratio = ingame / n_dec
        if ratio < 0.15:
            alerts.append({"level": "bad", "text":
                f"几乎没在局内（仅 {ratio * 100:.0f}% 决策在 ingame，疑似卡菜单/加载）"})

    # ── 模型/异常 ──
    vlm = (rnd.get("vlmFails") or 0)
    if vlm >= 5:
        alerts.append({"level": "warn", "text": f"模型调用失败 {vlm} 次（VLM 网关可能不稳）"})
    step_err = (rnd.get("stepErrors") or 0)
    if step_err >= 5:
        alerts.append({"level": "warn", "text": f"单步异常 {step_err} 次（已兜住，但偏高）"})

    # ── 界面语言漂移（2026-09-23 事故）──
    # 为什么值得单独盯：语言被外部改成第三种语言时，卡组里的名字**全变**（玫瑰→Rosa），
    # 而 `roleOf` 只认中文+英文 → 全部退化成 offense、`minHeal`（唯一硬约束）**静默架空** ——
    # 日志里没有任何"错误"，只是死亡率悄悄涨 4.8 倍。这是典型的"没有报错的功能失效"，
    # 所以只能靠"语言被改过"这个信号提前发现。
    # `lang_false_positive` 刻意列进来但**不触发任何告警**：它是"模型说界面语言不对、代码一查
    # 发现本来就是对"的留痕。3b 常态会误报，且一轮至多记一次（`langActed`），说明不了故障 ——
    # 列出来只是为了排障时能一眼区分"真改过"（lang_applied）和"只是模型看错"（lang_false_positive）。
    lang_ev = [e for e in ev if e.get("event") in (
        "lang_request", "lang_applied", "lang_apply_failed", "lang_pinned", "lang_pin_failed",
        "lang_false_positive")]
    if any(e.get("event") in ("lang_apply_failed", "lang_pin_failed") for e in lang_ev):
        alerts.append({"level": "bad", "text":
            "界面语言改回失败（读到界面语言不对，但写设置没成功）"})
    elif any(e.get("event") in ("lang_applied", "lang_pinned") for e in lang_ev):
        alerts.append({"level": "warn", "text":
            "界面语言被外部改过（已改回）：卡组名会跟着变，保命卡分类可能**静默**失效"})

    return alerts


def safe_name(s):
    """与 core.safeName / instruct.safeName 同规则（目录名必须一致，否则找不到）。"""
    return "".join(c if (c.isalnum() and c.isascii()) or c in "._-" else "_" for c in str(s))[:60]


def read_instruct(game, runs_dir=None):
    """当前玩家指令（instruct.mjs 落的那堆 json）—— 面板**只读**，不写。

    runs_dir 用**正在跑的 daemon 那个家**（日志所在目录），不要只信全局 RUNS：
    从仓库里起面板时 RUNS 会被解析成仓库自带的 florr-runs/，而 daemon 在
    ~/.ego-game/runs —— 读错目录就永远显示"没有指令"（实测踩过）。

    判据必须和 instruct.mjs 的 classify/pick 一致：生效中的优先（取最新），
    否则取最早排队的；过期/撤销的一律不显示（显示了会让人以为还在生效）。
    """
    d = os.path.join(runs_dir or RUNS, safe_name(game), "instruct")
    now = time.time() * 1000
    recs = []
    for p in glob.glob(os.path.join(d, "*.json")):
        try:
            with open(p) as f:
                r = json.load(f)
            if isinstance(r, dict):
                recs.append(r)
        except Exception:
            continue          # 一条坏文件不能搞挂面板
    if not recs:
        return {"state": "none"}

    def alive(r):
        if r.get("state") in ("expired", "cancelled"):
            return None
        ttl = r.get("ttlMs") or 180000
        if r.get("deliveredAt"):
            return "active" if now - r["deliveredAt"] < ttl else None
        return "pending" if now - (r.get("at") or 0) < ttl * 2 else None

    actives = [(r, alive(r)) for r in recs if alive(r) == "active"]
    if actives:
        r = max(actives, key=lambda x: x[0].get("deliveredAt") or 0)[0]
        return {"state": "active", "text": r.get("text") or "",
                "leftMs": max(0, (r.get("ttlMs") or 180000) - (now - r["deliveredAt"]))}
    pendings = [r for r in recs if alive(r) == "pending"]
    if pendings:
        r = min(pendings, key=lambda x: x.get("at") or 0)
        return {"state": "pending", "text": r.get("text") or "", "leftMs": None}
    return {"state": "none"}


def _clean_plan_obj(obj):
    """把模型误答的字符串 'null'/'none'/'无'/'nil' 归一成 None（历史 bug 事件的防御）。

    决策模型有时把"没有"答成字面字符串 "null"，planner 修好前发出的 plan 事件会带这种脏值；
    面板层在这里兜一道，避免原样吐出「换掉 null」「因为：null」。
    """
    if not isinstance(obj, dict):
        return obj
    out = {}
    for k, v in obj.items():
        if isinstance(v, str):
            s = v.strip()
            if s == "" or s.lower() in ("null", "none", "nil", "无"):
                v = None
        out[k] = v
    return out


# ── 迭代（RSI）指标 ────────────────────────────────────────────────────────
# 「迭代」= 这一路**自己变强**的速度：经验/等级涨得多快、攒了多少新花瓣、学了多少东西。
# 单看自己没有参照物 —— 所以双路（基线 / RSI）时一定要**对着另一路比**，否则没法回答
# "RSI 到底有没有用"。指标全部从 daemon 日志的已有事件里数出来，不新增采集：
#   · 经验 / 等级：xp 事件带 level + pct。pct 是**本级经验条的长度比例**（0~1），
#     🔴 各等级升下一级所需的经验不同（scale 不同）—— 所以绝对经验**没法**拿
#       `level*100 + pct*100` 去凑（那是个线性假数，跨级比就是错的）。
#       能细的、且不用猜的那条：**本级进度涨多快（%/小时）**，只在**同一级内**取样本；
#       跨级那一下是重新计数（99%→2%），混进来会算出负速率。升级 ETA 也由它推。
#   · 新花瓣：petal_names 事件里 slot.isNew === true 的名字（去重）
#   · 学习信号：strategy_change / rl_reward / lesson 三类事件（打法被改写 + 奖励回传）
# 死亡这类**效率**指标不进这张卡 —— 「本轮」里已经有了，而迭代要回答的是"变强有多快"。
ITER_WINDOW_SEC = 30 * 60        # 速率窗口（取最近半小时的增量 / 小时）
ITER_MIN_SPAN_MS = 60 * 1000     # 窗口跨度小于这个数就退回全程口径
ITER_STALE_SEC = 3 * 3600        # 对照路日志超过这个岁数就判「未起」


def _iter_rates(runs, game):
    """算一路的迭代速率（全部按每小时折算）。读不到数据就 ok=False + why。"""
    out = {"ok": False, "dir": runs, "windowSec": ITER_WINDOW_SEC}
    lp = os.path.join(runs, "daemon.log.path")
    log = None
    try:
        if os.path.exists(lp):
            log = open(lp).read().strip() or None
    except OSError:
        log = None
    if not log or not os.path.exists(log):
        out["why"] = "这个目录里没有 daemon 日志"
        return out
    ev = load_events(log)
    xp = [e for e in ev
          if e.get("event") == "xp" and isinstance(e.get("ms"), (int, float))
          and isinstance(e.get("level"), int)]
    if not os.path.exists(log) or len(xp) < 2:
        out["why"] = "日志还没有 xp 事件（至少 2 条才谈得上速率）"
        return out

    t1 = xp[-1]["ms"]
    t0 = max(xp[0]["ms"], t1 - ITER_WINDOW_SEC * 1000)
    wxp = [e for e in xp if e["ms"] >= t0]
    if wxp[-1]["ms"] - wxp[0]["ms"] < ITER_MIN_SPAN_MS:
        wxp = xp                                   # 窗口太窄 → 全程口径（宁可慢半拍也别瞎报）
        t0, t1 = xp[0]["ms"], xp[-1]["ms"]
    hours = max((t1 - t0) / 3600000.0, 1e-9)
    out["windowSec"] = int((t1 - t0) / 1000)

    # ── 本级经验速率（%/小时）：只在**同一级内**取样本 ──
    # 🔴 scale 陷阱：pct 是"本级已得经验 / 本级升下一级所需经验"的比例，而每级的分母不同。
    #    所以这里既不用 `level*100 + pct*100` 那套线性假数（跨级比直接错），
    #    也不能把跨级的样本混进来 —— 升级瞬间 pct 从 ~0.99 掉到 ~0.02 是**重新计数**，
    #    当成负增长会得出"经验在倒退"的结论。做法是切段、取最长的同 level 段。
    segs = []
    for e in wxp:
        if segs and segs[-1][0] == e["level"]:
            segs[-1][1].append(e)
        else:
            segs.append((e["level"], [e]))
    same_lv, same_samples = (max(segs, key=lambda s: len(s[1])) if segs else (None, []))
    pct_per_hour = None
    pct_span_h = None
    if len(same_samples) >= 2:
        a, b = same_samples[0], same_samples[-1]
        span = b["ms"] - a["ms"]
        if span >= ITER_MIN_SPAN_MS:
            pa = float(a.get("pct") or 0.0)
            pb = float(b.get("pct") or 0.0)
            pct_span_h = span / 3600000.0
            pct_per_hour = round((pb - pa) / pct_span_h * 100.0, 3)   # 个百分点/小时
    # 升级 ETA：还差多少本级进度 ÷ 当前速度。别写成"永远升不下去"的负数——倒退就是读不到。
    eta_h = None
    cur_pct = float(wxp[-1].get("pct") or 0.0)
    if pct_per_hour is not None and pct_per_hour > 1e-6:
        eta_h = round((1.0 - cur_pct) * 100.0 / pct_per_hour, 2)

    seg = [e for e in ev if isinstance(e.get("ms"), (int, float)) and e["ms"] >= t0]
    new, seen = [], set()
    for e in seg:
        if e.get("event") != "petal_names":
            continue
        for s in (e.get("slots") or []):
            if s.get("isNew") and s.get("name") and s["name"] not in seen:
                seen.add(s["name"])
                new.append(s["name"])

    # 卡组读次 = 重新认了一遍卡组（换卡/开局后必认一次）：认得越勤，说明"对局面"的认知在跟着走。
    deck_reads = sum(1 for e in seg if e.get("event") == "petal_names")
    learn_ev = ("strategy_change", "rl_reward", "lesson")
    learn = sum(1 for e in seg if e.get("event") in learn_ev)
    out.update({
        "ok": True,
        "xpLevel": wxp[-1]["level"],
        "xpPct": round(cur_pct, 4),          # 当前本级经验条比例（0~1）
        "xpSamples": len(wxp),
        "pctPerHour": pct_per_hour,          # 本级进度涨速（百分点/小时）
        "pctSpanHours": round(pct_span_h, 3) if pct_span_h else None,
        "etaToNextHours": eta_h,
        "crossedLevel": len(segs) > 1,       # 窗口内跨级过（前端据此说明口径）
        "levelPerHour": (wxp[-1]["level"] - wxp[0]["level"]) / hours,
        "levelFrom": wxp[0]["level"],
        "levelTo": wxp[-1]["level"],
        "newPetals": new,
        "newPetalsPerHour": len(new) / hours,
        "deckReads": deck_reads,
        "deckReadsPerHour": deck_reads / hours,
        "learn": learn,
        "learnPerHour": learn / hours,
    })
    return out


def _baseline_runs(runs):
    """对照路的目录：显式 EGO_BASELINE_RUNS 优先；否则按「-rsi」后缀找同族的那一路。"""
    env = (os.environ.get("EGO_BASELINE_RUNS") or "").strip()
    if env:
        return env
    d = os.path.dirname(os.path.normpath(runs))
    b = os.path.basename(os.path.normpath(runs))
    if b.endswith("-rsi"):
        return os.path.join(d, b[:-len("-rsi")])
    return os.path.join(d, b + "-rsi")


def snapshot(game):
    """读一次磁盘，算出面板要显示的全部内容。"""
    now = time.time()
    state = {"game": game, "ok": False, "updatedAt": now}

    lp = os.path.join(RUNS, "daemon.log.path")
    log = None
    if os.path.exists(lp):
        with open(lp) as f:
            log = f.read().strip() or None
    if not log or not os.path.exists(log):
        state["status"] = {"code": "none", "label": "还没跑过", "detail": ""}
        state["feed"] = []
        state["cmd"] = f"autopilot.sh {game} --total 480"
        return state

    ev = load_events(log)
    if not ev:
        state["status"] = {"code": "booting", "label": "刚启动", "detail": "日志还没有事件"}
        state["feed"] = []
        state["log"] = log
        return state

    age = int(now - os.path.getmtime(log))
    ended = next((e for e in reversed(ev) if e.get("event") == "end"), None)

    if ended:
        status = {"code": "ended", "label": "已结束", "detail": str(ended.get("stopReason") or "")}
    elif age < 90:
        status = {"code": "running", "label": "正在跑", "detail": f"日志 {age} 秒前更新"}
    else:
        status = {"code": "idle", "label": "没在跑", "detail": f"日志 {ago(age)} 最后更新"}
    state["status"] = status
    state["log"] = log

    decisions = [e for e in ev if e.get("event") == "decision"]
    levels = [(e.get("stats") or {}).get("level") for e in decisions]
    levels = [l for l in levels if isinstance(l, int)]
    elapsed = ev[-1].get("ms") or 0

    if ended:
        state["round"] = {
            "elapsedMs": ended.get("elapsedMs"),
            "steps": ended.get("steps"),
            "level": ended.get("lastLevel"),
            "bestLevel": ended.get("bestLevel"),
            "deaths": ended.get("deaths") or 0,
            "respawns": ended.get("respawns") or 0,
        }
    else:
        state["round"] = {
            "elapsedMs": elapsed,
            "steps": len(decisions),
            "level": levels[-1] if levels else None,
            "bestLevel": max(levels) if levels else None,
            "deaths": sum(1 for e in ev if e.get("event") == "death"),
            "respawns": sum(1 for e in ev if e.get("event") == "respawn"),
        }
    state["round"]["talents"] = sum((e.get("allocated") or 0) for e in ev if e.get("event") == "talents")
    state["round"]["loadout"] = sum((e.get("applied") or 0) for e in ev if e.get("event") == "loadout")
    state["round"]["stepErrors"] = sum(1 for e in ev if e.get("event") == "step_error")
    state["round"]["vlmFails"] = sum(1 for e in ev if e.get("event") == "vlm_fail")
    # HUD 进度：本级经验条打到多少（最近一次 xp 心跳）+ 卡组变化次数
    xps = [e for e in ev if e.get("event") == "xp"]
    if xps:
        state["round"]["xpPct"] = xps[-1].get("pct")
        if state["round"].get("level") is None:
            state["round"]["level"] = xps[-1].get("level")
    state["round"]["deckChanges"] = sum(1 for e in ev if e.get("event") == "petal_change")
    names = [e for e in ev if e.get("event") == "petal_names" and e.get("ok") is not False]
    if names:
        state["deck"] = normalize_slots(names[-1].get("slots"))

    if decisions:
        state["lastNote"] = " ".join((decisions[-1].get("note") or "").split())[:200]

    # 当前打法：策略机为什么这么打（不是"在打"，是"为什么换/为什么保持"）。
    scs = [e for e in ev if e.get("event") == "strategy_change"]
    if scs:
        last = scs[-1]
        state["strategy"] = {
            "mode": last.get("to"),
            "label": last.get("label"),
            "reason": " ".join((last.get("reason") or "").split())[:160],
            "stalled": bool(last.get("stalled")),
        }
    # 玩家指令（dsh 对话 → 决策模型）：面板只读，回执来自 instruct.mjs 写回的状态。
    # 用日志所在目录当 runs —— 那就是**正在跑的那个 daemon**的家。
    state["instruct"] = read_instruct(game, os.path.dirname(log) if log else None)

    # 作战计划（planner）：决策模型低频定的"卡组构筑思路 / 点天赋思路"。
    # build / talent 是 2026-09-28 起加的字段，只有 plan 事件才带（daemon.mjs 的 plan emit）。
    # 整组可选：模型答不出来时这两个字段是 null，面板据此显示"模型未给出"。
    plans = [e for e in ev if e.get("event") == "plan"]
    if plans:
        lp = plans[-1]
        made_at = lp.get("madeAt")
        # madeAt 由 daemon 以毫秒（Date.now()）写入；本函数 now 是秒，需归一。
        # 阈值 1e11 区分单位（2026 年秒级 epoch ≈ 1.79e9，毫秒级 ≈ 1.79e12）。
        made_at_s = (made_at / 1000.0) if (made_at and made_at > 1e11) else made_at
        state["plan"] = {
            "i": lp.get("i"),
            "model": lp.get("model"),
            "ms": lp.get("ms"),
            "madeAgoSec": max(0, int(now - made_at_s)) if made_at_s else None,
            # 防御：历史 plan 事件里模型误答的 "null" 字符串，面板层也归一掉
            "build": _clean_plan_obj(lp.get("build")) if lp.get("build") else None,
            "talent": _clean_plan_obj(lp.get("talent")) if lp.get("talent") else None,
        }

    # 背包卡牌统计（数量 + 稀有度）：daemon 周期开背包认一遍所有格子。
    # 事件名 bag_inventory；只读最新一条（轮内多次扫描取最近一次）。
    # 🔴 "最近一条" ≠ "最近一条成功"（2026-10-04 RSI 路踩的）：i=6 读到 5 张，之后几次
    #    「背包没开 / 一张没认出来」把 total 写成 0 ⇒ 取最近一条，面板从此永远显示 0，
    #    看上去像"统计停了"。背包统计是评测读数：数字取**最近一次真的读到东西**的那次；
    #    最近一次尝试的结果单独记进 latest*（失败就在卡片上明说，绝不假装刚刷新过）。
    biLatest = next((e for e in reversed(ev) if e.get("event") == "bag_inventory"), None)
    bi = next((e for e in reversed(ev)
               if e.get("event") == "bag_inventory" and (e.get("total") or 0) > 0), None)
    if bi is None:
        bi = biLatest          # 一次都没成功过 → 也只能如实报最近那次（数字会是 0）

    # 🔴🔴 数字来源按**可信度**排三档，从高到低取第一个有的：
    #   ① 本轮日志里最近一次**成功**（total>0）的扫描；
    #   ② 都没有 → **落盘快照** <RUNS>/florr.io/bag-inventory.json（上一轮的"上次成功
    #      读数"；2026-10-04 起失败不再覆盖它，所以它一定是个真读数）；
    #   ③ 连快照都没有 → 才如实报最近那次失败（total 会是 0，卡片写着"没扫到"）。
    #   ⚠️ ② 不能省：真机上 daemon 每重启一次就换一个新日志文件，新日志里第一次扫描
    #      往往还没到（10 分钟节奏）或者恰好失败 ⇒ 不回落快照，面板会一路显示 0 /
    #      "还没统计过背包"，而上一轮明明读到过数 —— 数字凭空消失比显示旧值糟得多。
    #      （2026-10-04 RSI 路实测：刚重拉完，新日志里只有一条失败扫描，面板显示 0。）
    _snap = None
    if not (bi and (bi.get("total") or 0) > 0):
        try:
            import json as _bj
            with open(os.path.join(RUNS, "florr.io", "bag-inventory.json"), "r",
                      encoding="utf-8") as _bf:
                _snap = _bj.load(_bf)
        except Exception:
            _snap = None
        if _snap and (_snap.get("total") or 0) > 0:
            bi = _snap
    if bi:
        # ⚠️ 时间戳陷阱（2026-09-29 踩）：daemon 的 emit 写入的 `ms` 是**相对 t0 的耗时**
        #    （见 daemon.mjs emit：JSON.stringify({ ms: Date.now() - t0, ...obj })），
        #    **不是 epoch** —— 拿它当 epoch 去减会得到 ~1.79e9 秒的垃圾。
        #    正确来源：优先事件显式带的 `at`（epoch 毫秒，新 daemon 才有）；
        #    否则用「日志起始 epoch + 相对毫秒」还原（log 文件名 daemon-<epoch>.log 即 daemon 启动时刻）。
        at_s = None
        at_ms = bi.get("at")
        # 快照那份 `at` 是 **ISO 字符串**（petalstats 用 new Date().toISOString() 写的），
        # 和事件流里的 epoch 毫秒不是同一种东西 —— 混着算会得到垃圾，按类型分开走。
        try:
            if isinstance(at_ms, str):
                from datetime import datetime as _dt
                at_s = _dt.fromisoformat(at_ms.replace("Z", "+00:00")).timestamp()
            elif at_ms:
                at_s = (at_ms / 1000.0) if at_ms > 1e11 else float(at_ms)
        except Exception:
            at_s = None
        if at_s is None and not isinstance(at_ms, str):
            try:
                base = int(os.path.basename(log).split("-")[1].split(".")[0])
                rel = bi.get("ms")
                if rel is not None:
                    at_s = base + rel / 1000.0
            except Exception:
                at_s = None
        state["bag"] = {
            "total": bi.get("total"),
            "stacks": bi.get("stacks"),
            "slots": bi.get("slots"),
            # 卡牌收集效率（数量 × 2^稀有度rank 的几何加权）—— 强化学习奖励信号之一。
            # 由 daemon 的 scanBagInventory 算好随 bag_inventory 事件带过来（rl.mjs::efficiencyOf 同源口径）。
            "efficiency": bi.get("efficiency"),
            # via="panel-read" 才是**真数量**（读到格子右上角的 xN 徽标）；
            # via="identify" 是兜底，只有名字/稀有度、没有数量（每格按 1 计）—— 面板要明说。
            "via": bi.get("via"),
            "model": bi.get("model"),
            "countGuessed": bi.get("countGuessed"),
            # 覆盖面：清单是**可滚动**的，一屏只是切片（真帧实测滑块在 y381/366/435 之间移动，
            # 同一天 22:14 看得见 3 行史诗、22:50 只剩 1 行）。所以必须把"读了几屏 / 有没有读全"
            # 一起报出来 —— 数字本身对，但它可能只覆盖一部分背包。
            "views": bi.get("views"),
            "swept": bi.get("swept"),
            "scrollable": bi.get("scrollable"),
            "complete": bi.get("complete"),
            "rarityFromTile": (bi.get("panel") or {}).get("rarityFromTile"),
            "byRarity": bi.get("byRarity") or {},
            "byPetal": bi.get("byPetal") or {},
            "reason": bi.get("reason"),
            "agoSec": max(0, int(now - at_s)) if at_s else None,
            # 最近一次尝试（可能失败）单独带着 —— 卡片要能说清"数字是哪一帧的、
            # 最新一次扫没扫到"，否则 0 会被当成"包里没东西"。
            "latestFailed": bool(biLatest is not None and (biLatest.get("total") or 0) <= 0),
            "latestReason": (biLatest or {}).get("reason") or None,
            "latestTotal": (biLatest or {}).get("total"),
            # 数字是不是来自**落盘快照**（上一轮的读数）→ 卡片要明说，别让人当成刚刷新的
            "fromSnapshot": bi is _snap,
            "stale": bool(_snap.get("stale")) if bi is _snap else False,
        }

    # 强化学习状态：Q 表（来自最新 rl_reward 事件的 q 字段，或持久化的 rl.json）+ 最近一次奖励
    lr = next((e for e in reversed(ev) if e.get("event") == "rl_reward"), None)
    rl_q = None
    if lr and lr.get("q"):
        rl_q = lr["q"]
    else:
        # 老一点没带 q 字段时，直接读 rl.json（与 daemon 同源持久化）
        try:
            import json as _json
            with open(os.path.join(RUNS, "rl.json"), "r", encoding="utf-8") as _f:
                rl_q = _json.load(_f).get("Q")
        except Exception:
            rl_q = None
    if rl_q is not None:
        # 奖励口径：R = α·Δlevel + β·Δeff − γ·death（详见 rl.mjs）
        # γ 从 2026-09-30 起**不再是常数**：它按「死亡停机时长 ÷ 升一级时长」折算
        # （实测 γ≈0.066，而旧口径写死 4 —— 差 60 倍）。所以面板必须读事件里 daemon
        # 实际用的那个 gamma，不能写死；否则面板显示"− 4·死亡"、线上却是"− 0.066·死亡"。
        _lr_gamma = (lr or {}).get("gamma")
        state["rl"] = {
            "Q": rl_q,
            "lastReward": lr.get("reward") if lr else None,
            "lastKind": lr.get("kind") if lr else None,
            "lastParts": (lr or {}).get("parts"),
            "gamma": _lr_gamma,
            "weights": {"alpha": 1, "beta": 1,
                        "gamma": _lr_gamma if isinstance(_lr_gamma, (int, float)) else None},
        }

    # 等级曲线：给面板画 sparkline 用
    state["levels"] = levels[-120:]

    # 事件流：只要"看得懂"的，最多 30 条，新的在上
    feed = []
    for e in reversed(ev):
        ev_name = e.get("event")
        if ev_name == "decision" and not (e.get("note") or "").strip():
            continue
        feed.append({
            "event": ev_name,
            "label": LABELS.get(ev_name, ev_name),
            "bad": ev_name in BAD,
            "t": clock(e.get("ms")),
            "detail": detail_of(e),
        })
        if len(feed) >= 30:
            break
    state["feed"] = feed

    # 最新截图：能一眼确认"画面还活着"
    shot = os.path.join(RUNS, game, "latest.png")
    if os.path.exists(shot):
        st = os.stat(shot)
        state["shot"] = {
            "mtime": int(st.st_mtime),
            "ageSec": int(now - st.st_mtime),
            "url": f"/shot?t={int(st.st_mtime)}",
        }

    # 累计
    sp = os.path.join(RUNS, "stats.json")
    if os.path.exists(sp):
        try:
            with open(sp) as f:
                stt = json.load(f).get(game)
            if stt:
                t = stt.get("totals") or {}
                state["cumulative"] = {
                    "runs": t.get("runs", 0),
                    "playMs": t.get("playMs", 0),
                    "steps": t.get("steps", 0),
                    "deaths": t.get("deaths", 0),
                    "bestLevel": (stt.get("best") or {}).get("level"),
                    "causes": sorted((stt.get("deathCauses") or {}).items(), key=lambda x: -x[1]),
                }
                # 花瓣清单的兜底：这一轮的日志里还没出现 petal_names（比如刚起轮），
                # 就用手上一轮落盘的 petal 清单顶上 —— 否则面板上的花瓣一开始永远是空的。
                if not state.get("deck"):
                    slots = ((stt.get("petals") or {}).get("slots") or [])
                    if slots:
                        state["deck"] = normalize_slots(slots)
                        state["deckStale"] = True
                if state["round"].get("xpPct") is None:
                    cur = stt.get("current") or {}
                    if cur.get("xpPct") is not None:
                        state["round"]["xpPct"] = cur.get("xpPct")
        except Exception:
            pass

    state["ok"] = True
    state["alerts"] = health_check(ev, decisions, state.get("round", {}))

    # ── 区域地图：去过哪些区域、各待了多久 ──
    # 两个来源：zones.json（daemon 每轮落盘，跨轮累计，**最权威**）和本轮 zone_summary 事件
    # （正在跑的一轮时 zones.json 还是上一轮，靠它覆盖成实时数据）。
    zones = []
    zp = os.path.join(RUNS, game, "zones.json")
    if os.path.exists(zp):
        try:
            zones = json.load(open(zp)).get("zones") or []
        except Exception:
            pass
    summ = next((e for e in reversed(ev) if e.get("event") == "zone_summary"), None)
    if summ and summ.get("zones"):
        zones = summ["zones"]
    state["zones"] = zones
    state["zoneCalls"] = summ.get("calls") if summ else None
    # 当前所在区域：取最近一次成功命名
    nz = next((e for e in reversed(ev) if e.get("event") == "zone_named" and e.get("name")), None)
    state["zoneCurrent"] = nz.get("name") if nz else None

    # ── 迭代（RSI）：本路速率 + 对照路。RSI 路没起时对照就是「未起」，如实标出来，
    #    别拿"差 -100%"这种假数字糊弄（那比没有更糟）。
    here = _iter_rates(RUNS, game)
    bdir = _baseline_runs(RUNS)
    base = None
    if os.path.normpath(bdir) != os.path.normpath(RUNS):
        base = _iter_rates(bdir, game)
        if base["ok"] and (time.time() - os.path.getmtime(base["dir"])) > ITER_STALE_SEC:
            base["ok"] = False
            base["why"] = "对照路日志早就停了（可能只跑了几分钟或已收工）"
    state["iteration"] = {"here": here, "baselineDir": bdir, "baseline": base}
    return state


# ---------------------------------------------------------------- 页面
#
# 🔴 页面 HTML 必须**热加载**（见 page_html），不能像以前那样当模块级常量用：
#    面板是常驻进程，`HTML = r"""..."""` 只在启动时求值一次，之后改磁盘**一点用都没有**，
#    而 HTTP 响应照常 200 —— 从外部看"改了没生效"和"本来就该这样"一模一样。
#    本次的真凶就是被这个坑放大：HTML 里 `el.innerHTML =` 前缀被人删掉了（浏览器不报错、
#    node --check 也过、后端单测只测 API 聚合），面板上「背包卡牌统计」的标题和 meta 文案
#    照常显示、内容区却永远是空的 —— 正是"我明明有背包统计啊"这个假象的来源。
#    热加载之后，改完文件刷新页面就见效，不用重启面板，这类"以为改了其实没改"当场现形。
HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>挂机实时面板</title>
<!-- 万一 iframe 的沙箱把脚本掐了（那就是 setIs 都跑不了），没有 JS 也别停在旧画面上 -->
<noscript><meta http-equiv="refresh" content="5"></noscript>
<style>
  :root {
    --bg: #f6f7f9; --card: #ffffff; --line: #e3e6ea; --text: #1b1f24;
    --dim: #6b7280; --accent: #2563eb; --ok: #16a34a; --warn: #d97706; --bad: #dc2626;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #14171c; --card: #1c2027; --line: #2b313a; --text: #e6e9ef;
      --dim: #9aa3b2; --accent: #60a5fa; --ok: #4ade80; --warn: #fbbf24; --bad: #f87171;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 20px; background: var(--bg); color: var(--text);
    font: 14px/1.6 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  .wrap { max-width: 1180px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 0 0 4px; display: flex; align-items: center; gap: 10px; }
  .sub { color: var(--dim); font-size: 12px; margin-bottom: 16px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--dim); flex: none; }
  .dot.running { background: var(--ok); box-shadow: 0 0 0 4px color-mix(in srgb, var(--ok) 22%, transparent); animation: pulse 1.6s infinite; }
  .dot.ended   { background: var(--dim); }
  .dot.idle    { background: var(--warn); }
  .dot.booting { background: var(--accent); }
  @keyframes pulse { 50% { opacity: .35; } }
  .grid { display: grid; grid-template-columns: 1.15fr 1fr; gap: 14px; align-items: start; }
  @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
  .card h2 { font-size: 12px; color: var(--dim); font-weight: 600; margin: 0 0 12px; letter-spacing: .04em; }
  .ztb { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
  .ztb th, .ztb td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--line); }
  .ztb th { color: var(--dim); font-weight: 600; font-size: 11px; letter-spacing: .03em; }
  .ztb td.here { color: var(--accent); }
  .ztb .cap { color: var(--dim); font-size: 11px; margin-top: 8px; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .stat { background: var(--bg); border: 1px solid var(--line); border-radius: 9px; padding: 9px 11px; }
  .stat .k { font-size: 11px; color: var(--dim); }
  .stat .v { font-size: 20px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .stat .v small { font-size: 12px; font-weight: 400; color: var(--dim); }
  .shot { width: 100%; border-radius: 8px; border: 1px solid var(--line); display: block; background: #000; }
  .cap { font-size: 11px; color: var(--dim); margin-top: 7px; }
  .feed { max-height: 420px; overflow-y: auto; }
  .row { display: flex; gap: 9px; padding: 6px 0; border-bottom: 1px solid var(--line); }
  .row:last-child { border-bottom: 0; }
  .tag { flex: none; font-size: 11px; padding: 1px 7px; border-radius: 5px; background: var(--bg);
         border: 1px solid var(--line); color: var(--dim); height: fit-content; }
  .tag.bad { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 40%, var(--line)); }
  .row .t { flex: none; color: var(--dim); font-size: 11px; font-variant-numeric: tabular-nums; width: 58px; }
  .row .d { color: var(--text); }
  .row .d:empty::after { content: "—"; color: var(--dim); }
  .empty { color: var(--dim); padding: 30px 0; text-align: center; }
  code { background: var(--bg); border: 1px solid var(--line); padding: 1px 6px; border-radius: 5px; font-size: 12px; }
  .note { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 9px 11px;
          font-size: 12.5px; margin-top: 12px; }
  .foot { margin-top: 14px; font-size: 11px; color: var(--dim); }

  /* ── 自检告警条：health_check 扫出来的"代码 bug 静默拖累效率"模式 ── */
  .alerts { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
  .alerts:empty { display: none; }   /* 没告警就不占地方 */
  .alert { display: flex; gap: 9px; align-items: flex-start; border-radius: 9px; padding: 10px 13px;
           font-size: 13px; line-height: 1.5; border: 1px solid; }
  .alert .ico { flex: none; width: 16px; text-align: center; font-weight: 700; }
  .alert.bad  { color: var(--bad);  background: color-mix(in srgb, var(--bad) 12%, var(--card));
                border-color: color-mix(in srgb, var(--bad) 45%, var(--line)); }
  .alert.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, var(--card));
                border-color: color-mix(in srgb, var(--warn) 45%, var(--line)); }
  .alert .txt b { font-weight: 650; }
  .embedded .alerts { margin-bottom: 10px; }
  .embedded .alert { font-size: 12px; padding: 8px 10px; }
  .spark { width: 100%; height: 44px; display: block; }

  /* ── 花瓣卡组：照着游戏里那两排的位置画 ──
     上排 5 格较大（当前卡组）、下排 5 格较小（带 [1]~[5] 键位），两排左右起点不同，
     这里也刻意不按列对齐，免得看久了误以为两排是一一对应的。 */
  .deckmeta { font-size: 10px; font-weight: 400; letter-spacing: 0; }
  .drow { display: grid; grid-template-columns: repeat(5, 1fr); gap: 7px; }
  .drow + .drow { margin-top: 7px; }
  .slot { border: 1px solid var(--line); border-radius: 8px; padding: 7px 4px 5px; text-align: center;
          background: var(--bg); min-width: 0; }
  .slot .sw { height: 5px; border-radius: 3px; margin: 0 2px 6px; background: var(--line); }
  .slot .nm { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .slot .rr { font-size: 10px; color: var(--dim); }
  .slot.unknown { border-style: dashed; }
  .slot.unknown .nm { color: var(--dim); font-weight: 400; }
  .drow.small .slot { padding: 5px 3px 4px; }
  .drow.small .slot .nm { font-size: 11px; }

  /* ── 预览模式：被塞进侧边栏 iframe 时的紧凑版 ──
     侧边栏只有三成宽，两列布局挤成一团，所以这里强制单列、缩字号、
     压掉图表高度。桌面浏览器里打开仍然是原来的宽版。 */
  .embedded body { padding: 10px; }
  .embedded .wrap { max-width: none; }
  .embedded h1 { font-size: 15px; }
  .embedded .grid { grid-template-columns: 1fr; gap: 10px; }
  .embedded .card { padding: 10px 12px; }
  .embedded .stats { grid-template-columns: repeat(2, 1fr); gap: 8px; }
  .embedded .stat .v { font-size: 17px; }
  .embedded .spark { height: 28px; }
  .embedded .feed { max-height: 200px; }
  .embedded .slot { padding: 5px 2px 4px; border-radius: 6px; }
  .embedded .slot .nm { font-size: 10.5px; }
  .embedded .slot .rr { font-size: 9px; }
  .embedded .drow { gap: 4px; }
  .embedded .drow + .drow { margin-top: 4px; }
  .embedded .note { font-size: 12px; }
  .tag-embed { font-size: 10px; color: var(--dim); border: 1px solid var(--line);
               border-radius: 4px; padding: 0 5px; font-weight: 400; }

  /* ── 迭代（RSI）：速率表。差值为正/负用颜色区分 ──
     表格压缩到 4 列，字号比事件流小一档，免得在侧边栏里把下面的卡挤下去。 */
  .itb { font-size: 12px; }
  .itb td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .itb td.here { color: var(--accent); font-weight: 650; }
  .itb td.void { color: var(--dim); opacity: .75; }
  .up { color: var(--ok); }
  .down { color: var(--bad); }
  .flat { color: var(--dim); }
  .embedded .itb { font-size: 11.5px; }
  .embedded .itb td { padding: 4px 5px; }

  /* ── 悬停展开的「具体经验条」── 鼠标移到本级经验那一行才出现，
     默认 display:none 不占高度；浮层 pointer-events:none，
     这样面板 1.5s 自刷新重画时鼠标仍压在这一行上、:hover 不会掉。 */
  .itb .hint { color: var(--dim); font-size: 10.5px; opacity: .8; margin-left: 4px; }
  .itb .xprow > td { position: relative; padding-bottom: 0; }
  .itb .xpbar { display: none; pointer-events: none; }
  .itb .xprow:hover .xpbar { display: block; padding: 6px 2px 2px; }
  .xpbar-track {
    height: 9px; border-radius: 5px; overflow: hidden;
    background: color-mix(in srgb, var(--dim) 28%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dim) 35%, transparent);
  }
  .xpbar-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--ok)); }
  .xpmeta { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; font-size: 11px; }
  .xpmeta .xplev { color: var(--accent); font-weight: 650; }
  .xpmeta .xpnum { font-variant-numeric: tabular-nums; }
  .xpmeta .xprate { color: var(--ok); }
  .xpmeta .xpeta { color: var(--dim); }
  .xpmeta .xpwhy { flex-basis: 100%; color: var(--dim); opacity: .8; font-size: 10.5px; }
</style>
</head>
<body>
<div class="wrap">
  <h1><span class="dot" id="dot"></span><span id="title">挂机实时面板</span></h1>
  <div class="sub" id="sub">加载中…</div>

  <div class="alerts" id="alerts"></div>

  <div class="grid">
    <div>
      <div class="card" style="margin-bottom:14px">
        <h2>当前画面</h2>
        <img class="shot" id="shot" alt="最新截图">
        <div class="cap" id="shotCap"></div>
      </div>
      <div class="card">
        <h2>最近在干什么</h2>
        <div class="note" id="note"></div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h2>决策在想什么</h2>
        <div id="think"></div>
      </div>
      <div class="card">
        <h2>区域地图 <span class="deckmeta" id="zoneMeta"></span></h2>
        <div id="zones"></div>
      </div>
    </div>

    <div>
      <div class="card" style="margin-bottom:14px">
        <h2>迭代（RSI）<span class="deckmeta" id="iterMeta"></span></h2>
        <div id="iter"></div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h2>本轮</h2>
        <div class="stats" id="stats"></div>
        <svg class="spark" id="spark" viewBox="0 0 300 44" preserveAspectRatio="none" style="margin-top:12px"></svg>
        <div class="cap">等级曲线（最近 120 步）</div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h2>花瓣（卡组）<span class="deckmeta" id="deckMeta"></span></h2>
        <div id="deck"></div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h2>背包卡牌统计 <span class="deckmeta" id="bagMeta"></span></h2>
        <div id="bag"></div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h2>强化学习 <span class="deckmeta" id="rlMeta"></span></h2>
        <div id="rl"></div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <h2>事件流</h2>
        <div class="feed" id="feed"></div>
      </div>
      <div class="card">
        <h2>累计（跨轮）</h2>
        <div id="cum" class="sub" style="margin:0"></div>
      </div>
    </div>
  </div>

  <div class="foot" id="foot"></div>
</div>

<script>
const $ = (id) => document.getElementById(id);
let lastShotMtime = 0;

// 被 iframe 嵌着（侧边栏），或显式带了 ?preview=1 → 切紧凑版
const q = new URLSearchParams(location.search);
if (window.self !== window.top || q.has("preview")) {
  document.documentElement.classList.add("embedded");
  $("title").insertAdjacentHTML("afterend", '<span class="tag-embed">侧边栏预览</span>');
}

function fmtMs(ms) {
  const s = Math.round((ms || 0) / 1000);
  return s < 60 ? s + " 秒" : Math.floor(s / 60) + " 分 " + (s % 60) + " 秒";
}

function statCards(r) {
  const xp = (r.xpPct == null) ? "" : `<small> 本级 ${Math.round(r.xpPct * 100)}%</small>`;
  const deck = r.deckChanges ? `<small> / 花瓣变 ${r.deckChanges}</small>` : "";
  const cells = [
    ["时长", fmtMs(r.elapsedMs)],
    ["步数", r.steps ?? "?"],
    ["等级", (r.level ?? "?") + '<small> / 最高 ' + (r.bestLevel ?? "?") + '</small>' + xp],
    ["死亡", r.deaths + '<small> / 复活 ' + r.respawns + '</small>'],
    ["天赋", r.talents],
    ["换装", r.loadout + deck],
  ];
  return cells.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");
}

function sparkline(levels) {
  const svg = $("spark");
  if (!levels || levels.length < 2) { svg.innerHTML = ""; return; }
  const w = 300, h = 44, pad = 4;
  const lo = Math.min(...levels), hi = Math.max(...levels);
  const span = Math.max(hi - lo, 1);
  const pts = levels.map((v, i) => {
    const x = pad + (w - 2 * pad) * (i / (levels.length - 1));
    const y = h - pad - (h - 2 * pad) * ((v - lo) / span);
    return [x, y];
  });
  const line = pts.map(p => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
  const area = line + ` ${(w - pad).toFixed(1)},${h - pad} ${pad},${h - pad}`;
  const stroke = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#2563eb";
  svg.innerHTML =
    `<polygon points="${area}" fill="${stroke}" opacity=".12"/>` +
    `<polyline points="${line}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<text x="${w - pad}" y="12" text-anchor="end" font-size="9" fill="currentColor" opacity=".55">${hi}</text>` +
    `<text x="${w - pad}" y="${h - 2}" text-anchor="end" font-size="9" fill="currentColor" opacity=".55">${lo}</text>`;
}

// 「决策在想什么」：当前打法 + 为什么、卡组构筑思路、点天赋思路、玩家指令的回执。
// 面板是只读的 —— 这里只**呈现**决策链路，下指令走 florr-say（instruct.mjs）。
function thinkCard(strategy, ins, plan) {
  const el = $("think");
  if (!el) return;
  const esc = (v) => String(v == null ? "" : v).replace(/</g, "&lt;");
  const rows = [];

  if (strategy) {
    rows.push(['打法',
      esc(strategy.label || strategy.mode || "?") +
      (strategy.reason ? `　<span style="color:var(--dim)">因为：${esc(strategy.reason)}</span>` : "") +
      (strategy.stalled ? '　<span style="color:var(--warn)">（判定为停滞）</span>' : "")]);
  }

  // 卡组构筑思路 / 点天赋思路：决策模型在 plan 事件里给的"为什么"。
  // 这两段是用户最想看的 —— 决策模型准备把卡组往哪走、这阶段要不要去点天赋。
  if (plan && (plan.build || plan.talent)) {
    const b = plan.build || {};
    const bits = [];
    if (b.archetype) bits.push(`走「${esc(b.archetype)}」`);
    if (b.want) bits.push(`优先补 ${esc(b.want)}`);
    if (b.swap) bits.push(`换掉 ${esc(b.swap)}`);
    if (b.why) bits.push(esc(b.why));
    const ago = (plan.madeAgoSec == null) ? "" :
      `　<span style="color:var(--dim)">（决策模型 ${plan.madeAgoSec} 秒前制定）</span>`;
    if (bits.length) rows.push(['卡组思路', bits.join('；') + ago]);
    if (plan.talent) {
      const t = plan.talent;
      rows.push(['点天赋',
        (t.want ? '本阶段去点' : '本阶段不去点') +
        (t.why ? `　因为：${esc(t.why)}` : '')]);
    }
  } else if (plan) {
    rows.push(['卡组思路', '<span style="color:var(--dim)">模型这一份计划没给出（可选字段，答不出就省略）</span>']);
  }

  const insState = (ins && ins.state) || "none";
  if (insState === "active") {
    const left = ins.leftMs == null ? "" : `　<span style="color:var(--dim)">还剩 ${Math.round(ins.leftMs / 1000)} 秒失效</span>`;
    rows.push(['玩家指令', '<span style="color:var(--ok)">✅ 已生效</span>' + left +
      `<div style="margin-top:3px">${esc(ins.text)}</div>`]);
  } else if (insState === "pending") {
    rows.push(['玩家指令', '<span style="color:var(--warn)">⏳ 等 daemon 下一步取走</span>' +
      `<div style="margin-top:3px">${esc(ins.text)}</div>`]);
  } else {
    rows.push(['玩家指令',
      '<span style="color:var(--dim)">没有。想插手就在 dsh 终端里 </span>' +
      '<code>florr-say "要它做什么"</code>']);
  }

  el.innerHTML = rows.map(([k, v]) =>
    `<div style="display:flex;gap:8px;padding:3px 0;border-bottom:1px solid var(--line)">` +
    `<div style="flex:none;width:66px;color:var(--dim);font-size:11px">${k}</div>` +
    `<div style="min-width:0;font-size:12.5px">${v}</div></div>`).join("");
}

function deckCard(deck, stale) {
  const el = $("deck"), meta = $("deckMeta");
  if (!deck || !deck.length) {
    el.innerHTML = '<div class="empty" style="padding:12px 0">还没认出卡组（开局或刚换卡后会自动认一次）</div>';
    meta.textContent = "";
    return;
  }
  // 按 row 分行。⚠️ 不能"丢格子"：位置就是信息 —— 第 5 格认不出来时也要占着那一格，
  // 否则整排往前挤一位，看起来就像换了卡。
  const rows = [[], []];
  deck.forEach((s) => { (rows[s.row] || rows[0]).push(s); });
  el.innerHTML = rows.map((r, ri) => r.length
    ? `<div class="drow${ri === 1 ? " small" : ""}">` + r.map((s) => {
        const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
        const bg = /^#[0-9a-f]{6}$/i.test(s.bg || "") ? s.bg : "transparent";
        return `<div class="slot${s.unknown ? " unknown" : ""}" title="第${s.row + 1}排 第${s.i + 1}格${s.icon ? " · 图标 " + s.icon : ""}">` +
          `<div class="sw" style="background:${bg}"></div>` +
          `<div class="nm">${esc(s.name || "？")}</div>` +
          `<div class="rr">${esc(s.rarity || "")}</div></div>`;
      }).join("") + `</div>`
    : "").join("");
  const unk = deck.filter((s) => s.unknown).length;
  const bits = [];
  if (stale) bits.push("上轮留档");
  if (unk) bits.push(`待认 ${unk} 格`);
  meta.textContent = bits.length ? "（" + bits.join(" · ") + "）" : "";
}

function zoneCard(zones, cur, calls) {
  const el = $("zones"), meta = $("zoneMeta");
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  if (!zones || !zones.length) {
    el.innerHTML = '<div class="empty" style="padding:12px 0">还没去过区域（开局几分钟、模型认出区域名后才出现）</div>';
    meta.textContent = "";
    return;
  }
  const rows = zones.slice(0, 12).map((z) => {
    const here = z.name === cur ? ' class="here"' : "";
    return `<tr><td${here}>${esc(z.name)}</td><td>${fmtMs(z.ms)}</td>` +
      `<td>${z.levelUps || 0}</td><td>${z.deaths || 0}</td><td>${z.visits || 0}</td></tr>`;
  }).join("");
  const callMsg = (calls == null) ? "" : `　· 为认区域问模型 ${calls} 次`;
  el.innerHTML =
    `<table class="ztb"><thead><tr><th>区域</th><th>停留</th><th>↑级</th><th>死亡</th><th>趟</th></tr></thead>` +
    `<tbody>${rows}</tbody></table>` +
    `<div class="cap">区域名由模型读小地图文字（像素只判变没变）${callMsg}</div>`;
  meta.textContent = cur ? `当前：${cur}` : "";
}

function bagCard(bag) {
  const el = $("bag"), meta = $("bagMeta");
  if (!bag) {
    el.innerHTML = '<div class="empty" style="padding:12px 0">还没统计过背包（开启 --bag-inventory 后，每次刚复活会扫一次）</div>';
    meta.textContent = "";
    return;
  }
  const esc = (t) => String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  // 稀有度色（与 deckCard 的格子底色同源，仅用于文字着色）
  const RC = {
    common: "#2e7d32", unusual: "#b59f00", rare: "#5b6bd6", epic: "#9333ea",
    legendary: "#dc2626", mythic: "#0891b2", ultra: "#db2777", super: "#14b8a6",
  };
  const RANK = { common: 0, unusual: 1, rare: 2, epic: 3, legendary: 4, mythic: 5, ultra: 6, super: 7 };
  const rank = (r) => (r in RANK ? RANK[r] : 99);
  const color = (r) => RC[r] || "var(--dim)";

  const byR = bag.byRarity || {};
  const rarChips = Object.keys(byR).sort((a, b) => rank(a) - rank(b))
    .map((r) => `<span class="chip" style="color:${color(r)}">${esc(r)} <b>${byR[r]}</b></span>`).join("");

  const byP = bag.byPetal || {};
  // 透视表：每行一种卡牌，每列一个稀有度（按稀有度排序），末列合计。
  // 这样「同一朵花在不同稀有度下各几张」一眼可见，比平铺列表好读（用户要的就是这个视角）。
  const RC_CN = { epic: "史诗", rare: "稀有", unusual: "罕见", common: "普通",
                  legendary: "传说", mythic: "神话", ultra: "究极", super: "超级" };
  const piv = {};
  for (const k of Object.keys(byP)) {
    const i = k.lastIndexOf("|");
    if (i < 0) continue;
    const nm = k.slice(0, i), rar = k.slice(i + 1);
    (piv[nm] = piv[nm] || {})[rar] = byP[k];
  }
  const cols = Object.keys(byR).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const headCols = cols.map((r) =>
    `<th style="text-align:center;color:${color(r)}">${RC_CN[r] || esc(r)}</th>`).join("");
  const pTotal = (nm) => Object.values(piv[nm]).reduce((x, y) => x + y, 0);
  const rows = Object.keys(piv).sort((a, b) => pTotal(b) - pTotal(a) || a.localeCompare(b))
    .map((nm) => {
      const cells = cols.map((r) => {
        const v = piv[nm][r] || 0;
        return v
          ? `<td style="text-align:center;color:${color(r)};font-weight:600">${v}</td>`
          : `<td style="text-align:center;color:var(--dim)">·</td>`;
      }).join("");
      return `<tr><td>${esc(nm)}</td>${cells}<td style="text-align:center;font-weight:700">${pTotal(nm)}</td></tr>`;
    }).join("");

  // 卡牌收集效率：数量 × 稀有度权重。权重 = 2^稀有度rank（普通1 / 罕见2 / 稀有4 / 史诗8 …），
  // 几何加权让越稀有的卡越「值钱」（史诗 ≈ 8 张普通），更符合「收集效率」语义。
  // 想整体调权重就改下面这张表（key 必须和 rarity 名一致）。
  const RARITY_WEIGHT = { common: 1, unusual: 2, rare: 4, epic: 8, legendary: 16, mythic: 32, ultra: 64, super: 128 };
  const W = (r) => RARITY_WEIGHT[r] != null ? RARITY_WEIGHT[r] : Math.pow(2, rank(r));
  let eff = 0;
  const contrib = Object.keys(byR).sort((a, b) => rank(b) - rank(a)).map((r) => {
    const c = byR[r] || 0, w = W(r), e = c * w;
    eff += e;
    return { r, c, w, e };
  });
  const effChips = contrib.map((x) =>
    `<span class="chip" style="color:${color(x.r)}">${RC_CN[x.r] || esc(x.r)} <b>${x.e.toLocaleString()}</b></span>`).join("");

  // 数据来源必须写在脸上：via="panel-read" 才是**真数量**（读到格子右上角的 xN 徽标）；
  // via="identify" 只是兜底，只有名字/稀有度、没有数量（每格按 1 计）—— 绝不能让"14 张"那种
  // 看不出问题的错值冒充准确统计（这正是本卡这次被修的原因）。
  const fallback = bag.via !== "panel-read";
  const guessed = bag.countGuessed || 0;
  const warn = fallback
    ? '<div class="cap" style="color:#dc2626">⚠️ 这次走的是**兜底识别**：只有名字/稀有度，'
      + '**没有数量**（每格按 1 计），不是真实数量。</div>'
    : (guessed
      ? `<div class="cap" style="color:#b45309">⚠️ ${guessed} 堆没读到数量徽标，已按 1 计。</div>`
      : "");

  // 🔴 数字可能是**上一帧**的：最近一次扫描没读到东西（total=0）时，卡片必须明说
  //    —— 否则要么把 0 当成"包里没东西"，要么把上一次的真值当成"刚刚刷新过"。
  //    （2026-10-04 RSI 路：读到 5 张之后连着几次没扫到，卡片一路显示 0。）
  const staleNote = bag.latestFailed
    ? '<div class="cap" style="color:#b45309">⚠️ 最近一次扫描<b>没读到东西</b>'
      + '（' + String(bag.latestReason || "背包没开 / 一张没认出来").slice(0, 90) + '）；'
      + '下面是<b>上一次成功读数</b>的结果，不是本轮的。</div>'
    : (bag.fromSnapshot
      ? '<div class="cap" style="color:#b45309">⚠️ 本轮日志里<b>还没扫过背包</b>'
        + '（刚重启 / 还没到第一个节奏点）；下面是<b>落盘快照</b>里上一次成功读数。</div>'
      : "");

  // 覆盖面必须如实写：清单可滚动，一屏只是切片。只有"回到顶 + 翻到底"才敢说读全了。
  const views = bag.views == null ? 1 : bag.views;
  const tileRar = bag.rarityFromTile;
  const rarNote = (tileRar != null && !fallback)
    ? `　· 稀有度按格子底色逐格读出（${tileRar}/${bag.stacks ?? "?"} 格；不采信模型按分区标题的推断）`
    : "";
  let coverage;
  if (fallback) {
    coverage = '<div class="cap">覆盖面：本次为兜底识别，只覆盖可见格。</div>';
  } else if (bag.scrollable === false) {
    coverage = `<div class="cap">覆盖面：清单一屏装得下，**已读全**${rarNote}</div>`;
  } else if (bag.complete) {
    coverage = `<div class="cap">覆盖面：清单可滚动，已**从顶翻到底**读完 ${views} 屏（${bag.swept ?? 0} 次翻屏）${rarNote}</div>`;
  } else {
    coverage = `<div class="cap" style="color:#b45309">⚠️ 覆盖面：清单可滚动，本次只读到 ${views} 屏`
      + `${bag.scrollable ? "（未翻到底）" : ""} —— **不是整包**${rarNote}</div>`;
  }

  el.innerHTML =
    `<div class="cap" style="margin-top:6px">卡牌收集效率（数量 × 2^稀有度权重）：<b style="font-size:15px;color:#1f2430">${eff.toLocaleString()}</b>` +
    `　<span class="dim">权重 普通1/罕见2/稀有4/史诗8/传说16…</span></div>` +
    `<div class="chips" style="margin-top:4px">${effChips}</div>` +
    staleNote +
    warn +
    coverage;

  const ago = bag.agoSec == null ? "" : `　· ${bag.agoSec} 秒前`;
  const src = fallback ? "兜底识别（无数量）" : `整屏阅读 ${bag.model || ""}`.trim();
  meta.textContent = `${src}${ago}`;
  meta.title = bag.reason || "";
}

// ── 迭代（RSI）：本路速率 vs 对照路 ──
// 三条口径都是"每小时折算"；对照路没起就老老实实写「未起」，不编数字。
function iterCard(it) {
  const el = $("iter"), meta = $("iterMeta");
  const h = (it && it.here) || {};
  if (!h.ok) {
    el.innerHTML = '<div class="empty" style="padding:12px 0">速率还在攒（' +
      (h.why || "日志还没到能算速率的长度") + '）</div>';
    if (meta) meta.textContent = "";
    return;
  }
  const b = (it && it.baseline) || null;
  const has = !!(b && b.ok);
  const bd = has ? b : null;

  // 差值：目前这几条都是"越大越好"，先不引 lowerBetter（真要加死亡/步数时再开这个开关）
  function delta(cur, base) {
    if (!bd || base === 0 || base == null) return '<td class="void">—</td>';
    const d = cur - base;
    if (Math.abs(d) < 1e-6) return '<td class="flat">±0</td>';
    const pct = d / Math.abs(base) * 100;
    const cls = d > 0 ? "up" : "down";
    return '<td class="' + cls + '">' + (d > 0 ? "+" : "−") + Math.abs(pct).toFixed(0) + "%</td>";
  }
  const n1 = (v, d) => (v == null ? "—" : v.toFixed(d === undefined ? 1 : d));
  const row = (label, cur, base) =>
    "<tr><td>" + label + '</td><td class="num here">' + cur + "</td>" +
    (has ? '<td class="num void">' + base + "</td>" : '<td class="void">未起</td>') +
    delta(cur, base) + "</tr>";

  const np = h.newPetals || [];
  // 具体经验条：鼠标移到「本级经验」那一行就展开 —— 条长 = 本级当前进度，
  // 旁边把"涨多快 / 还要多久升级 / 采了几样"摊开。（浮层 pointer-events:none，
  // 自刷新重画时鼠标仍压在这一行上，:hover 不会掉。）
  const xpRow = (h2) => {
    if (!h2) return "";
    const lvl = h2.xpLevel == null ? "—" : h2.xpLevel;
    const pct = Math.max(0, Math.min(100, (h2.xpPct == null ? 0 : h2.xpPct) * 100));
    const rate = h2.pctPerHour;
    const eta = h2.etaToNextHours;
    return '<tr class="xprow">' +
      "<td>本级经验<span class=\"hint\"> ↩ 悬停看经验条</span>" +
        '<div class="xpbar">' +
          '<div class="xpbar-track"><div class="xpbar-fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
          '<div class="xpmeta">' +
            '<span class="xplev">Lv.' + esc0(lvl) + "</span>" +
            '<span class="xpnum">' + pct.toFixed(1) + "%</span>" +
            '<span class="xprate">' + (rate == null ? "—" : (rate > 0 ? "+" : "") + rate.toFixed(2) + " %/h") + "</span>" +
            '<span class="xpeta">' + (eta == null ? "升级 ETA —" : "ETA ≈ " + eta.toFixed(1) + " h") + "</span>" +
            '<span class="xpwhy">跨级不折算：每级升下一级的所需经验不同，进度按本级经验条比例算</span>' +
          "</div>" +
        "</div>" +
      "</td>" +
      '<td class="num here">' + (rate == null ? "—" : rate.toFixed(2) + " %/h") + "</td>" +
      (has ? '<td class="num void">' + (bd.pctPerHour == null ? "—" : bd.pctPerHour.toFixed(2) + " %/h") + "</td>"
           : '<td class="void">未起</td>') +
      delta(rate, has ? bd.pctPerHour : null) +
    "</tr>";
  };
  el.innerHTML =
    '<table class="ztb itb"><tbody>' +
    xpRow(h) +
    row("等级", n1(h.levelPerHour, 2) + " 级/h（" + h.levelFrom + "→" + h.levelTo + "）",
        has ? n1(bd.levelPerHour, 2) + " 级/h" : null) +
    row("新花瓣", np.length + " 张（" + n1(h.newPetalsPerHour) + " /h）",
        has ? bd.newPetals.length + " 张" : null) +
    row("卡组读次", h.deckReads + " 次（" + n1(h.deckReadsPerHour) + " /h）",
        has ? bd.deckReads + " 次" : null) +
    row("学习信号", h.learn + " 次（" + n1(h.learnPerHour) + " /h）",
        has ? bd.learn + " 次" : null) +
    "</tbody></table>" +
    (np.length
      ? '<div class="cap">本窗口新花瓣：' + np.slice(0, 8).map(t => esc0(t)).join("、") +
        (np.length > 8 ? " 等 " + np.length + " 张" : "") + "</div>"
      : "") +
    '<div class="cap">口径：最近 ' + Math.round(h.windowSec / 60) + " 分钟折算成每小时" +
    (has ? "　· 对照 <code>" + esc0(it.baselineDir) + "</code>"
         : "　· 对照路（<code>" + esc0(it.baselineDir) + "</code>）未起，暂无对照") +
    "</div>";

  if (meta) {
    const role = /-rsi$/.test(String(h.dir || "")) ? "RSI 路" : "基线路";
    meta.textContent = role + "　· " + (it.baseline && it.baseline.ok ? "有对照" : "对照未起");
  }
}
function esc0(t) { return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;"); }

// 强化学习卡：把 Bandit 的 Q 表（各模式累计奖励）和最近一次奖励画出来，可观测、可审计。
function rlCard(rl) {
  const el = $("rl"), meta = $("rlMeta");
  if (!el) return;
  if (!rl || !rl.Q) {
    el.innerHTML = '<div class="empty">强化学习还没数据（要等几条命 / 一次背包扫描后才有 Q 表）</div>';
    if (meta) meta.textContent = "";
    return;
  }
  const L = { farm: "正常刷怪", explore: "换区域探索" };
  const Q = rl.Q;
  const modes = Object.keys(Q);
  const maxV = Math.max(1, ...modes.map(m => Math.abs(Q[m] || 0)));
  const rows = modes.map(m => {
    const v = Q[m] || 0;
    const w = Math.max(4, Math.round((Math.abs(v) / maxV) * 100));
    const col = v >= 0 ? "#16a34a" : "#dc2626";
    const bar = `<div style="height:8px;width:${w}%;background:${col};border-radius:4px"></div>`;
    return `<div class="rlrow"><span class="rlm">${L[m] || m}</span>` +
      `<span class="rlbar">${bar}</span><span class="rlv" style="color:${col}">${v.toFixed(2)}</span></div>`;
  }).join("");
  const w = rl.weights || { alpha: 1, beta: 1 };
  // γ 不是常数：daemon 按「死亡停机 ÷ 升一级时长」折算（实测 ≈0.066）。读不到就显示推导式本身，
  // 绝不回退成写死的 4 —— 那正是 2026-09-30 被推翻的旧口径，显示出来等于误导。
  const gTxt = (w.gamma == null) ? "停机时长÷升一级时长" : (+w.gamma).toFixed(4);
  const lp = rl.lastParts || {};
  const last = rl.lastReward == null ? "—" : `${rl.lastReward >= 0 ? "+" : ""}${rl.lastReward}` +
    `（${rl.lastKind === "scan" ? "效率增量" : "这条命"}：等级+${lp.levelGain || 0}` +
    `${lp.effGain ? "，效率+" + lp.effGain : ""}${lp.deaths ? "，死亡-" + lp.deaths : ""}）`;
  el.innerHTML =
    `<div class="rlrows">${rows}</div>` +
    `<div class="cap" style="margin-top:6px">奖励口径：R = ${w.alpha}·Δ等级 + ${w.beta}·Δ效率 − <b>${gTxt}</b>·死亡</div>` +
    `<div class="cap">最近一次奖励：<b>${last}</b></div>` +
    `<div class="cap dim">Bandit 只在「正常刷怪 ↔ 换区域探索」间择优；保命模式（保守/重建）永远优先。</div>`;
  if (meta) meta.textContent = "安全钉死的多臂 Bandit（rl.mjs）";
}

function render(s) {
  const st = s.status || {};
  // 自检告警条：health_check 从事件流里反推出来的"代码 bug 正静默拖累效率"模式
  const al = s.alerts || [];
  $("alerts").innerHTML = al.length
    ? al.map(a => `<div class="alert ${a.level}"><span class="ico">${a.level === "bad" ? "✕" : "!"}</span>` +
        `<span class="txt">${String(a.text).replace(/</g, "&lt;")}</span></div>`).join("")
    : "";

  $("dot").className = "dot " + (st.code || "");
  $("title").textContent = s.game + " · " + (st.label || "");
  $("sub").textContent = st.detail ? st.detail : "";

  if (s.ok && s.round) {
    $("stats").innerHTML = statCards(s.round);
    sparkline(s.levels);
    $("note").textContent = s.lastNote || "（模型还没回报）";
    const warns = [];
    if (s.round.stepErrors) warns.push("单步异常 " + s.round.stepErrors + " 次（已兜住）");
    if (s.round.vlmFails) warns.push("模型失败 " + s.round.vlmFails + " 次");
    if (warns.length) { $("note").textContent += "　⚠ " + warns.join("，"); }
  } else {
    $("stats").innerHTML = "";
    sparkline(null);
    $("note").textContent = s.cmd ? "还没跑过。起一轮：" + s.cmd : "刚启动，还没有数据。";
  }

  // 模型上一句话已经在「最近在干什么」里了，这里不重复渲染
  thinkCard(s.strategy, s.instruct, s.plan);
  deckCard(s.deck, s.deckStale);
  bagCard(s.bag);
  rlCard(s.rl);
  iterCard(s.iteration);
  zoneCard(s.zones, s.zoneCurrent, s.zoneCalls);

  if (s.shot) {
    if (s.shot.mtime !== lastShotMtime) {           // mtime 没变就不换图，省得闪
      lastShotMtime = s.shot.mtime;
      $("shot").src = s.shot.url;
    }
    const stale = s.shot.ageSec > 120 ? "　⚠ 画面可能已经停了" : "";
    $("shotCap").textContent = "最新截图 " + s.shot.ageSec + " 秒前" + stale;
  } else {
    $("shot").removeAttribute("src");
    $("shotCap").textContent = "还没有截图";
  }

  const feed = s.feed || [];
  $("feed").innerHTML = feed.length
    ? feed.map(r => `<div class="row"><span class="t">${r.t}</span>` +
        `<span class="tag${r.bad ? " bad" : ""}">${r.label}</span>` +
        `<span class="d">${(r.detail || "").replace(/</g, "&lt;")}</span></div>`).join("")
    : '<div class="empty">还没有事件</div>';

  const c = s.cumulative;
  $("cum").textContent = c
    ? `跨 ${c.runs} 轮 · ${fmtMs(c.playMs)} · ${c.steps} 步 · 最高 ${c.bestLevel ?? "?"} 级 · 死亡 ${c.deaths} 次` +
      (c.causes && c.causes.length ? "（" + c.causes.map(x => x[0] + " " + x[1]).join("、") + "）" : "")
    : "还没有累计数据";

  let foot = s.log
    ? `每 1.5 秒自动刷新 · 只读面板 · 日志 <code>${s.log}</code>`
    : "每 1.5 秒自动刷新 · 只读面板";
  if (document.documentElement.classList.contains("embedded")) {
    foot += ' · <a href="/" target="_blank" rel="noopener">新窗口打开</a>';
  }
  $("foot").innerHTML = foot;
}

async function tick() {
  try {
    const r = await fetch("/api/state", { cache: "no-store" });
    render(await r.json());
  } catch (e) {
    // 在沙箱 iframe 里最常见的失败是跨域：ATS 头没带上时 r.json() 之前的 fetch 就抛了。
    // 提示要能区分这两种情况，否则只会看到"面板服务还在吗"的误导。
    $("sub").textContent = "拿不到状态 —— 跨域被拦（面板缺 CORS 头？）或面板服务没起来";
  }
}
tick();
setInterval(tick, 1500);
</script>
</body>
</html>
"""
# ---------------------------------------------------------------- 页面热加载
# 🔴 常驻进程 + 模块级常量 = 「改了磁盘不生效」的经典坑：
#    `HTML = r"""..."""` 在 import 时求值一次，之后面板一直吐这份内存副本，
#    HTTP 响应还是 200，所以从外面看完全分不清"忘了改"和"本来就这样"。
#    现在改成按文件 mtime 热加载：文件一改，下一次请求自动用新页面，不用重启面板。
#    （2026-10-04 修：删了 `el.innerHTML =` 前缀导致的"背包统计空白"就栽在这上面。）
_HTML_CACHE = {"mtime": None, "html": ""}   # 只在文件 mtime 变化时才重读


def _read_html_raw():
    # 从当前磁盘上的 dashboard.py 里抠出页面 HTML 常量的内容。
    #
    # 🔴 必须**行首锚定**地找那个常量：这段函数上方的注释里就写了
    #    「HTML = r""" + 三点示意，裸 find 会先撞上它，抠出 3 个字符的"页面"。
    #    所以这里用 (?m)^HTML\s*=\s*r + 三个引号 的锚定写法。
    import re as _re
    with open(__file__, "r", encoding="utf-8") as f:
        s = f.read()
    m = _re.search(r'(?m)^HTML\s*=\s*r"""', s)
    if not m:
        raise RuntimeError("dashboard.py: 找不到行首的 HTML 常量")
    a = m.end()
    b = s.find('"""', a)
    if b < 0:
        raise RuntimeError("dashboard.py: HTML 常量没有闭合")
    return s[a:b]


def page_html():
    """取页面 HTML：按文件 mtime 热加载，文件没动就直接返回缓存。"""
    try:
        mt = os.path.getmtime(__file__)
    except OSError:
        mt = None
    if _HTML_CACHE["mtime"] != mt:
        _HTML_CACHE["html"] = _read_html_raw()
        _HTML_CACHE["mtime"] = mt
    return _HTML_CACHE["html"]

# ---------------------------------------------------------------- Handler



class Handler(BaseHTTPRequestHandler):
    game = "florr.io"

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        # 塞进 dsh 侧边栏时页面跑在**沙箱 iframe**里（opaque origin），里面那句
        # fetch('/api/state') 就成了跨域请求 —— 没有这一头会被浏览器直接拦掉：
        # 页面出得来、数字全是空的。加上它才能在侧边栏里正常预览。
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        # 简单 GET 不会预检，但保不齐以后加自定义头，顺手把预检答了
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in ("/", "/index.html"):
            # 🔴 2026-10-04：以前这里直接用**模块级常量 `HTML`** —— 面板是常驻进程，
            #    文件在进程启动时读进内存一次，**之后改磁盘完全不生效**，而 `_send` 一声不响，
            #    于是"改了面板没变化"成了一个查不出来的坑（本次的真凶就是它：HTML 里
            #    `el.innerHTML =` 被删了，改完磁盘跑进程还是老页面）。
            #    现在按 **mtime 热加载**：文件一改，下一拍请求自动用新页面。
            self._send(200, page_html().encode("utf-8"), "text/html; charset=utf-8")
        elif path == "/api/state":
            body = json.dumps(snapshot(self.game), ensure_ascii=False).encode("utf-8")
            self._send(200, body, "application/json; charset=utf-8")
        elif path == "/shot":
            p = os.path.join(RUNS, self.game, "latest.png")
            if not os.path.exists(p):
                self._send(404, b"no screenshot yet", "text/plain; charset=utf-8")
                return
            with open(p, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")   # 同 _send：给 iframe 用
            self.end_headers()
            self.wfile.write(data)
        else:
            self._send(404, b"not found", "text/plain; charset=utf-8")

    def log_message(self, *a):
        pass          # 别把每次轮询都打到终端


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--game", default="florr.io")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8787)
    args = ap.parse_args()

    Handler.game = args.game
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    url = f"http://{args.host}:{args.port}/"
    print(url, flush=True)
    meta = os.path.join(RUNS, "dashboard.json")
    try:
        with open(meta, "w") as f:
            json.dump({"url": url, "port": args.port, "pid": os.getpid(), "game": args.game}, f)
    except OSError:
        pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
