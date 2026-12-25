#!/usr/bin/env python3
"""AutoPlay 攻略官的联网检索与策略抽取器（纯标准库，自包含）。

用法：
  python3 guide_lookup.py minecraft "卡住 脱困 寻路" [--top 4] [--excerpts 4] [--json]
  python3 guide_lookup.py minecraft "卡住 脱困 寻路" --save "MC 导航与脱困" --policy

设计要点：
- 内置按游戏划分的高质量源（CURATED），Bing 检索作为补充，抓取失败逐个跳过。
- 抽取是确定性打分：必须命中「主题词」才相关，建议/因为/优先类句子加分，
  过滤按键/UI 说明，避免"查到了但没用"的静默退化。
- --save 写入 AutoPlay 软件知识库（~/.dsh/team-game/app/guides/*.md），
  --policy 把命中要点映射成可执行的 mc_guide_policy.json 策略配置。
"""
import argparse
import html as html_mod
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36")
GUIDES_DIR = Path(os.environ.get("AUTOPLAY_GUIDES_DIR",
                                 Path.home() / ".dsh/team-game/app/guides"))
POLICY_FILE = GUIDES_DIR / "mc_guide_policy.json"

# 按游戏分的高质量攻略源，缺失时仍可用 Bing 补充。
CURATED = {
    "minecraft": [
        "https://mineflayer.com/",
        "https://blog.csdn.net/gitblog_00911/article/details/151390264",
        "https://icode.best/i/395648422013837",
        "https://raw.githubusercontent.com/blueziii/mcp-mc-agent/main/PATHFINDER.md",
        "https://github.com/PrismarineJS/mineflayer-pathfinder",
    ],
    "florr.io": [
        "https://gamocean.com/game/florr-io",
        "https://iogameguide.com/guides/florr-io-guide.html",
    ],
}

STOPWORDS = {
    "怎么", "如何", "什么", "为什么", "是否", "可以", "需要", "的吗", "一下",
    "快速", "最佳", "最好", "攻略", "教程", "技巧", "解决", "问题", "自动",
    "the", "how", "to", "for", "with", "and", "of", "in", "on", "a", "an",
    "bot", "minecraft", "mineflayer",
}
GENERIC_QUESTION = {"怎么", "如何", "什么", "为什么", "是否", "how", "what", "why", "best"}
NOISE_PAT = re.compile(
    r"(^[A-Za-z]键[:：]|按[A-Za-z]|快捷键|复制链接|url_to_copy|跳转至|"
    r"cookie|隐私政策|登录注册|扫码|点击下载|立即下载|广告|版权所有)", re.I)
ADVICE_PAT = re.compile(
    r"(优先|建议|应该|不要|避免|改用|配置|设置|判据|阶梯|检测|使用|排除|限制|"
    r"because|should|avoid|prefer|instead|configure|use |try |check |stop|repath|"
    r"progress|stuck|backoff|liquid|parkour|goal|cost|debug)",
    re.I)


def tokens_of(question):
    """抽主题词：去掉疑问词与修饰词，按 2-4 字中文/英文词分组，主题词权重 3。"""
    q = question.lower()
    parts = re.findall(r"[\u4e00-\u9fff]{2,}|[a-z][a-z0-9_-]{1,}", q)
    toks, seen = [], set()
    for p in parts:
        if p in STOPWORDS or p in GENERIC_QUESTION:
            continue
        # 剥掉首尾疑问/修饰字
        p2 = re.sub(r"^(怎么|如何|什么|为什么|是否|如何|怎么)", "", p)
        p2 = re.sub(r"(攻略|教程|技巧|方法|问题)$", "", p2)
        cands = [p2] if len(p2) <= 4 else [p2[i:i + 3] for i in range(0, len(p2) - 1, 2)]
        for c in cands:
            if len(c) < 2 or c in STOPWORDS or c in GENERIC_QUESTION or c in seen:
                continue
            seen.add(c)
            toks.append({"t": c, "w": 3})
        # 额外补 2-gram，提升命中率
        for i in range(len(p) - 1):
            c = p[i:i + 2]
            if c in STOPWORDS or c in GENERIC_QUESTION or c in seen:
                continue
            seen.add(c)
            toks.append({"t": c, "w": 1})
    return toks[:24]


def strip_html(s):
    s = re.sub(r"<(script|style|noscript|svg|head|nav|footer)[^>]*>[\s\S]*?</\1>",
               " ", s, flags=re.I)
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"</(p|div|li|h[1-6]|tr|pre|blockquote)>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html_mod.unescape(s)
    s = re.sub(r"[ \t\xa0]+", " ", s)
    return re.sub(r"\n\s*\n+", "\n", s)


def fetch(url, timeout=12):
    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": UA, "Accept-Language": "zh-CN,en;q=0.8"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            ct = r.headers.get("Content-Type") or ""
            if ct and not re.search(r"text/|xhtml|json", ct, re.I):
                return None
            return strip_html(r.read(300000).decode("utf-8", errors="ignore"))
    except Exception:
        return None


def bing_urls(query, limit=6):
    url = "https://www.bing.com/search?q=" + urllib.parse.quote(query)
    text = fetch(url, timeout=10)
    if not text:
        return []
    out = []
    for m in re.finditer(r'https?://[^\s"\'<>)]+', text):
        u = m.group(0).rstrip(".,;")
        if any(bad in u for bad in ("bing.com", "microsoft.com", "w3.org", "schema.org",
                                    ".png", ".jpg", ".css", ".js")):
            continue
        if u not in out:
            out.append(u)
        if len(out) >= limit:
            break
    return out


def excerpt_of(body, toks, max_excerpts=4):
    if not toks:
        return []
    topic = [t for t in toks if t["w"] >= 3] or toks
    total = sum(t["w"] for t in toks)
    scored = []
    lines = []
    for raw in body.splitlines():
        s = re.sub(r"\s+", " ", raw).strip()
        if len(s) <= 600:
            lines.append(s)
        else:
            # 长段落按中文句号 / 英文句点切句，避免整段被长度门槛误杀
            lines.extend(x.strip() for x in re.split(r"(?<=[。！？.!?])\s*", s) if x.strip())
    for s in lines:
        if not (18 <= len(s) <= 600) or NOISE_PAT.search(s):
            continue
        low = s.lower()
        hits = [t for t in toks if t["t"] in low]
        if not any(t["t"] in low for t in topic):
            continue
        score = sum(t["w"] for t in hits) / max(1.0, total)
        if ADVICE_PAT.search(s):
            score += 0.12
        if score >= 0.08:
            scored.append((score, s[:340]))
    scored.sort(key=lambda x: -x[0])
    out, seen = [], set()
    for score, s in scored:
        key = s[:60]
        if key in seen:
            continue
        seen.add(key)
        out.append({"score": round(score, 3), "text": s})
        if len(out) >= max_excerpts:
            break
    return out


def lookup(game, question, top=4, excerpts=4, per_chars=120000):
    toks = tokens_of(question)
    urls = list(CURATED.get(game, []))
    try:
        for u in bing_urls(f"{question} {game} 攻略"):
            if u not in urls:
                urls.append(u)
    except Exception:
        pass
    hits, fetched = [], 0
    for u in urls[:max(top + 4, 8)]:
        body = fetch(u)
        if not body or len(body) < 200:
            continue
        fetched += 1
        ex = excerpt_of(body[:per_chars], toks, excerpts)
        if ex:
            title = next((l.strip()[:90] for l in body.splitlines() if l.strip()), u)
            hits.append({"url": u, "title": title, "excerpts": ex})
        if len(hits) >= top:
            break
    return {"game": game, "question": question,
            "tokens": [t["t"] for t in toks], "fetched": fetched, "hits": hits}


# 攻略要点 → AutoPlay 可执行策略映射（关键词命中即产出对应配置字段）
POLICY_RULES = [
    (("进度监控", "没挪动", "也没靠近", "净进展", "progress"),
     "progressAnchor", {"eps": 0.35, "threshold": 7, "anchorEps": 2.0, "basis": "net_progress"},
     "判卡看『相对锚点净进展』而非帧间位移之和，锚点 2 格/7 步避免正常绕障被误判卡住。"),
    (("repath", "重新计算路径", "重新规划", "重算"),
     "escapeLadder", {"first": "repath", "order": ["repath", "jump", "backoff"]},
     "脱困阶梯第一步先重规划路径，而不是立刻跳跃。"),
    (("stoppathing", "pathfinder.stop()", "真停", "goalchanged", "同一个 goal 对象"),
     "escapeRepath", {"trueStop": True, "reuseGoal": True, "clearControls": True},
     "pathfinder.stop() 只置标志位，卡住时须先 setGoal(null)+清控制位真停，并用同一个 goal 对象重设，避免 GoalChanged 拒绝。"),
    (("目标不可达", "竖井", "能挖不等于能爬", "实心方块包围", "垫脚"),
     "escapeRepath", {"searchLayers": [0, 1, 2, 3, -1, -2], "preferHigherY": True},
     "目标被实心方块包围时向上搜索多层可呼吸落脚点，A* 配合 canDig/垫塔爬出深坑。"),
    (("对角跳", "撞角", "if (y === 1) return", "getmovediagonal", "pr #393"),
     "pathfinderPatch", {"diagonalJumpReturn": True, "upstreamPR": 393},
     "2.4.5 对角跳会擦到抬高方块边角反复 path_reset('stuck')；按上游 PR #393 在 getMoveDiagonal 开头 if (y === 1) return。"),
    (("瞎跳", "跳一下", "jump", "瞎动"),
     "noBlindJump", {"enabled": True, "maxJumpStreak": 1},
     "禁止连续原地盲跳，跳跃只作为阶梯中的单次动作。"),
    (("backoff", "后退", "回退"),
     "escapeLadder", {"order": ["repath", "jump", "backoff"]},
     "脱困最后一级后退并转向，重新选择方向。"),
    (("unreachable", "不要无限重试", "上限", "次数"),
     "giveUpAfter", {"maxLadderCycles": 3, "onExhaust": "report_unreachable"},
     "阶梯用尽后如实标记 unreachable 并换目标，不无限重试。"),
    (("liquidcost", "避免进入", "液体", "水", "water"),
     "movements", {"liquidCost": 4, "allowWater": False, "priority": "dry_landing"},
     "移动规则提高液体代价，优先干燥落脚点、避开水域。"),
    (("parkour", "跑酷", "跳崖", "maxdropdown"),
     "movements", {"allowParkour": False, "maxDropDown": 3},
     "关闭跑酷并限制安全下落高度，避免掉坑。"),
    (("digcost", "placecost", "scafoldingblocks", "allow1by1towers", "thinktimeout", "垫脚", "挖穿"),
     "movements", {"canDig": True, "digCost": 4, "placeCost": 12, "allow1by1towers": True,
                   "dontMineUnderFallingBlock": True, "thinkTimeout": 8000,
                   "tickTimeout": 40, "searchRadius": 192},
     "按实战配置补齐挖/垫代价与 1×1 垫塔、thinkTimeout=8000，让 A* 能处理台阶与口袋地形。"),
    (("pathfinder", "a*", "寻路", "避障"),
     "navigator", {"engine": "mineflayer-pathfinder", "goal": "GoalNear"},
     "用 A* 寻路器替代手写按键试错，goal 用 GoalNear 避免目标被实心方块包围而不可达。"),
]


def build_policy(hits):
    text = "\n".join(e["text"] for h in hits for e in h["excerpts"]).lower()
    policy = {"generatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
              "rules": []}
    for keys, name, cfg, why in POLICY_RULES:
        if any(k.lower() in text for k in keys):
            policy["rules"].append({"name": name, "config": cfg, "why": why})
    return policy


def render_md(res, policy=None):
    L = [f"# 查攻略 · {res['game']}", "",
         f"- 问题：{res['question']}",
         f"- 词元：{' / '.join(res['tokens']) or '(无)'}",
         f"- 抓取 {res['fetched']} 篇，命中 {len(res['hits'])} 篇", ""]
    for i, h in enumerate(res["hits"], 1):
        L.append(f"## {i}. {h['title']}")
        L.append(h["url"])
        for e in h["excerpts"]:
            L.append(f"  · {e['text']}   [{e['score']}]")
        L.append("")
    if policy and policy["rules"]:
        L.append("## 可执行策略映射")
        for r in policy["rules"]:
            L.append(f"- **{r['name']}**：{r['why']} → `{json.dumps(r['config'], ensure_ascii=False)}`")
        L.append("")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("game")
    ap.add_argument("question")
    ap.add_argument("--top", type=int, default=4)
    ap.add_argument("--excerpts", type=int, default=4)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--save", metavar="TITLE", help="写入 AutoPlay 知识库")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--policy", action="store_true", help="同时生成 mc_guide_policy.json")
    ap.add_argument("--ingest", action="append", default=[], metavar="FILE",
                    help="导入 agent 通过网页抓取并保存的真实攻略正文（可多次）")
    ap.add_argument("--source-url", action="append", default=[], metavar="URL",
                    help="与 --ingest 一一对应的来源 URL / 标题")
    a = ap.parse_args()
    res = lookup(a.game, a.question, top=a.top, excerpts=a.excerpts)
    toks = tokens_of(a.question)
    for idx, f in enumerate(a.ingest):
        try:
            body = Path(f).read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        ex = excerpt_of(body, toks, a.excerpts)
        if ex:
            src = a.source_url[idx] if idx < len(a.source_url) else str(f)
            title = next((l.strip("# ").strip()[:90] for l in body.splitlines()
                          if l.strip().startswith("#")), src)
            res["hits"].insert(0, {"url": src, "title": title, "excerpts": ex})
    res["hits"] = res["hits"][:a.top]
    policy = build_policy(res["hits"]) if a.policy else None
    if a.save:
        GUIDES_DIR.mkdir(parents=True, exist_ok=True)
        # 文件名保持 ASCII：仓库 API 推送对中文路径的 git cat-file 会失败，中文标题存 frontmatter
        slug = re.sub(r"[^A-Za-z0-9_-]+", "-", a.save).strip("-") or "guide"
        if a.replace:
            for p in GUIDES_DIR.glob("*" + slug + "*.md"):
                p.unlink()
        path = GUIDES_DIR / f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{slug}.md"
        body = render_md(res, policy)
        fm = (f"---\ntitle: {a.save}\ngame: {a.game}\n"
              f"addedAt: {datetime.now().isoformat(timespec='seconds')}\n"
              f"source: autoplay-guides\n---\n\n")
        path.write_text(fm + body, encoding="utf-8")
        if policy:
            POLICY_FILE.write_text(json.dumps(policy, ensure_ascii=False, indent=2),
                                   encoding="utf-8")
        if a.json:
            print(json.dumps({"saved": str(path), "policy": policy, "result": res},
                             ensure_ascii=False, indent=2))
        else:
            print(path)
        return 0 if res["hits"] else 2
    if a.json:
        print(json.dumps({"result": res, "policy": policy}, ensure_ascii=False, indent=2))
    else:
        print(render_md(res, policy))
    return 0 if res["hits"] else 2


if __name__ == "__main__":
    sys.exit(main())
