#!/usr/bin/env python3
"""AutoPlay 攻略官自动刷新闭环。

按最近 MC 轮次统计诊断当前症状 → 自动挑选具体子问题联网查攻略 →
抽取高相关要点入库 → 合并生成 mc_guide_policy.json → 下一轮自动热生效。

纯标准库；联网失败、命中 0 篇时保持旧策略不变，绝不拖垮主循环。
"""
import argparse
import json
import os
import re
import statistics
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
GUIDES_DIR = Path(os.environ.get("AUTOPLAY_GUIDES_DIR",
                                 Path.home() / ".dsh/team-game/app/guides"))
ROUNDS_FILE = Path(os.environ.get("AUTOPLAY_ROUNDS_FILE",
                                  Path.home() / ".dsh/team-game/app/mc-rounds.jsonl"))
POLICY_FILE = GUIDES_DIR / "mc_guide_policy.json"
REPORT_FILE = GUIDES_DIR / "refresh-report.json"
LOOKUP = HERE / "guide_lookup.py"

# 症状 → 具体攻略问题（一次只问一个子问题，避免泛问命中噪声）
SYMPTOM_QUESTIONS = [
    ("escapes", 2.2,
     "频繁脱困 真停 stopPathing 同一个 goal 对象 pathfinder.stop GoalChanged repath"),
    ("travel", 4.0,
     "对角跳 y === 1 撞角 getMoveDiagonal path_reset stuck 2.4.5 PR 393"),
    ("movements", 0.0,
     "digCost placeCost scafoldingBlocks allow1by1towers thinkTimeout 挖穿 垫脚 Movements"),
    ("escape", 0.0,
     "净进展 进度监控 别只根据速度判断卡住 历史最近距离 MOVE_PROGRESS_EPS"),
    ("unreachable", 0.0,
     "目标不可达 竖井 实心方块包围 能挖不等于能爬 多层出口 垫脚"),
]


def _load_rounds(path=None, limit=200):
    p = Path(path) if path else ROUNDS_FILE
    try:
        rows = [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines()
                if l.strip()]
    except (OSError, ValueError):
        return []
    return [r for r in rows if isinstance(r, dict) and "escapes" in r
            and r.get("policy", "explore") == "explore"]


def diagnose(rounds_file=None, window=8):
    """从最近窗口统计诊断瓶颈，返回指标与症状标签。"""
    rows = _load_rounds(rounds_file)[-window:]
    if not rows:
        return {"rounds": 0, "avgEscapes": 0.0, "avgTravel": 0.0,
                "symptoms": [], "needsRefresh": False}
    escapes = [float(r.get("escapes") or 0) for r in rows]
    travels = [float(r.get("travel") or 0) for r in rows]
    ae, at = statistics.mean(escapes), statistics.mean(travels)
    symptoms = []
    if ae >= 2.2:
        symptoms.append("high_escapes")
    if at < 4.0:
        symptoms.append("low_travel")
    if any(int(r.get("rc") or 0) != 0 for r in rows):
        symptoms.append("nonzero_rc")
    return {
        "rounds": len(rows),
        "avgEscapes": round(ae, 2),
        "avgTravel": round(at, 2),
        "lowTravelRounds": sum(1 for t in travels if t < 2.0),
        "symptoms": symptoms,
        "needsRefresh": bool(symptoms),
    }


def choose_questions(diag, max_questions=3):
    """按症状挑最相关的具体攻略问题。"""
    ae = diag.get("avgEscapes", 0.0)
    at = diag.get("avgTravel", 99.0)
    ranked = []
    for key, limit, question in SYMPTOM_QUESTIONS:
        if key == "escapes":
            score = ae - limit
        elif key == "travel":
            score = limit - at
        else:
            score = -1.0
        ranked.append((score, question))
    ranked.sort(key=lambda x: -x[0])
    # 一次刷新覆盖多个具体子问题：最相关的症状排前，至少 5 问，避免策略缺项
    return [q for _, q in ranked[:max(5, max_questions)]]


def _merge_policy(old, new):
    """同名规则合并 config（后写覆盖同键），保留所有已生效规则。"""
    rules = {}
    order = []
    for src in (old or {}, new or {}):
        for r in src.get("rules") or []:
            name, cfg = r.get("name"), r.get("config")
            if not name or not isinstance(cfg, dict):
                continue
            if name not in rules:
                rules[name] = {"name": name, "config": {}, "why": ""}
                order.append(name)
            rules[name]["config"].update(cfg)
            if r.get("why"):
                rules[name]["why"] = r["why"]
    return {"generatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "rules": [rules[n] for n in order]}


def _lookup(question, top=4, excerpts=6):
    """优先用随软件分发的 guide_lookup.py；失败时返回空命中。"""
    if not LOOKUP.is_file():
        return {"game": "minecraft", "question": question, "tokens": [],
                "fetched": 0, "hits": []}
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("guide_lookup", LOOKUP)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.lookup("minecraft", question, top=top, excerpts=excerpts)
    except Exception as e:
        return {"game": "minecraft", "question": question, "tokens": [],
                "fetched": 0, "hits": [], "error": str(e)[:200]}


def refresh(questions=None, ingest=(), source_urls=(), save_title="MC 导航与脱困",
            top=4, excerpts=6, diag=None, rounds_file=None):
    """联网刷新攻略并落地知识库 + 策略；无命中时保留旧策略。"""
    if not LOOKUP.is_file():
        return {"ok": False, "error": "guide_lookup.py 不存在", "changed": False}
    import importlib.util
    spec = importlib.util.spec_from_file_location("guide_lookup", LOOKUP)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    diag = diag or diagnose(rounds_file)
    qs = list(questions) if questions else choose_questions(diag)
    # agent 抓取并沉淀的真实攻略正文（带出处 URL），联网失败也能稳定命中
    cached = sorted((HERE / "guides" / "cache").glob("*.md"))
    ingest = list(ingest) + [str(p) for p in cached if str(p) not in [str(x) for x in ingest]]
    hits, seen = [], set()
    all_questions = []
    for q in qs:
        res = _lookup(q, top=top, excerpts=excerpts)
        all_questions.append({"question": q, "tokens": res.get("tokens", []),
                              "fetched": res.get("fetched", 0),
                              "hits": len(res.get("hits") or [])})
        for h in res.get("hits") or []:
            key = (h.get("url"), tuple(e["text"][:60] for e in h.get("excerpts") or []))
            if key not in seen:
                seen.add(key)
                hits.append(h)

    # agent 抓取的高价值正文，按同样词元门禁抽要点，绝不无条件信任
    src_map = {str(f): source_urls[idx] for idx, f in enumerate(ingest)
               if idx < len(source_urls)}
    for f in cached:
        try:
            for line in Path(f).read_text(encoding="utf-8").splitlines()[:8]:
                if line.startswith("source: "):
                    src_map[str(f)] = line.split(":", 1)[1].strip()
                    break
        except OSError:
            continue
    for f in ingest:
        try:
            body = Path(f).read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        toks = []
        for q in qs:
            toks.extend(mod.tokens_of(q))
        ex = mod.excerpt_of(body, toks, max(24, excerpts))
        if ex:
            src = src_map.get(str(f), str(f))
            title = next((l.strip("# ").strip()[:90] for l in body.splitlines()
                          if l.strip().startswith("#")), src)
            hits.insert(0, {"url": src, "title": title, "excerpts": ex})

    if not hits:
        report = {"ok": False, "changed": False, "at": datetime.now().isoformat(timespec="seconds"),
                  "diagnosis": diag, "questions": all_questions, "reason": "无有效攻略命中"}
        REPORT_FILE.parent.mkdir(parents=True, exist_ok=True)
        REPORT_FILE.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return report

    # 策略基于全部命中要点生成，知识库正文只展示得分最高的若干篇
    old = {}
    try:
        old = json.loads(POLICY_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    policy = _merge_policy(old, mod.build_policy(hits))
    hits = hits[:max(top * 2, 6)]

    GUIDES_DIR.mkdir(parents=True, exist_ok=True)
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", save_title).strip("-") or "guide"
    for p in GUIDES_DIR.glob("*" + slug + "*.md"):
        p.unlink()
    path = GUIDES_DIR / f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{slug}.md"
    res = {"game": "minecraft", "question": " | ".join(qs),
           "tokens": [t["t"] for q in qs for t in mod.tokens_of(q)][:24],
           "fetched": sum(x["fetched"] for x in all_questions), "hits": hits}
    fm = (f"---\ntitle: {save_title}\ngame: minecraft\n"
          f"addedAt: {datetime.now().isoformat(timespec='seconds')}\n"
          f"source: autoplay-guide-refresh\n---\n\n")
    path.write_text(fm + mod.render_md(res, policy), encoding="utf-8")
    POLICY_FILE.write_text(json.dumps(policy, ensure_ascii=False, indent=2), encoding="utf-8")

    report = {"ok": True, "changed": True, "at": datetime.now().isoformat(timespec="seconds"),
              "diagnosis": diag, "questions": all_questions,
              "saved": str(path), "policy": str(POLICY_FILE),
              "ruleNames": [r["name"] for r in policy["rules"]],
              "topScore": max((e["score"] for h in hits for e in h["excerpts"]), default=0)}
    REPORT_FILE.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def maybe_auto_refresh(rounds_file=None, min_interval_sec=900, now=None):
    """每轮结束调用：仅在症状持续且距上次刷新足够久时自动联网刷新。"""
    now = now if now is not None else time.time()
    diag = diagnose(rounds_file)
    if not diag.get("needsRefresh"):
        return None
    try:
        last = REPORT_FILE.stat().st_mtime
    except OSError:
        last = 0.0
    if now - last < min_interval_sec:
        return None
    return refresh(diag=diag, rounds_file=rounds_file)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", nargs="?", default="auto", choices=["auto", "refresh", "diagnose"])
    ap.add_argument("--question", action="append", default=[])
    ap.add_argument("--ingest", action="append", default=[])
    ap.add_argument("--source-url", action="append", default=[])
    ap.add_argument("--rounds", default=None)
    ap.add_argument("--interval", type=int, default=900)
    a = ap.parse_args()
    if a.cmd == "diagnose":
        print(json.dumps(diagnose(a.rounds), ensure_ascii=False, indent=2))
        return 0
    if a.cmd == "refresh":
        r = refresh(questions=a.question or None, ingest=a.ingest,
                    source_urls=a.source_url, rounds_file=a.rounds)
    else:
        r = maybe_auto_refresh(a.rounds, min_interval_sec=a.interval)
    print(json.dumps(r or {"ok": True, "changed": False, "reason": "无需刷新"},
                     ensure_ascii=False, indent=2))
    return 0 if (r or {}).get("ok", True) else 1


if __name__ == "__main__":
    sys.exit(main())
