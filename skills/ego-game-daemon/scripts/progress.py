#!/usr/bin/env python3
"""progress.py —— 一眼看清"现在跑到哪了"。

三个脚本回答三个不同的问题，别混：
  · stats.sh   **累计**战绩（跨轮，这号一共打了多久）
  · diag.sh    单轮**体检**（这一轮有没有静默失败）
  · progress.py **此刻**在跑吗、跑到第几步、几级了、死过没

用法：
  progress.py [game]        # 默认 florr.io
"""
import json
import os
import sys
import time

RUNS = os.path.expanduser(os.environ.get("EGO_RUNS_DIR") or "~/.workbuddy/ego-game-runs")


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
    return f"{sec // 3600} 小时 {sec % 3600 // 60} 分前"


def load_events(path):
    out = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except Exception:
                continue          # 正在写入时末尾半行是正常的
    return out


def main():
    game = sys.argv[1] if len(sys.argv) > 1 else "florr.io"
    print("=" * 60)
    print(f"  {game} 挂机进度")
    print("=" * 60)

    # ---------------- 当前这一轮 ----------------
    lp = os.path.join(RUNS, "daemon.log.path")
    log = None
    if os.path.exists(lp):
        with open(lp) as f:
            log = f.read().strip() or None
    if not log or not os.path.exists(log):
        print("  没有找到日志 —— 还没跑过，或日志被清掉了。")
        print(f"\n  起一轮：autopilot.sh {game} --total 480")
        return

    ev = load_events(log)
    if not ev:
        print("  日志是空的（可能刚启动，还没写出事件）")
        return

    age = int(time.time() - os.path.getmtime(log))
    ended = next((e for e in reversed(ev) if e.get("event") == "end"), None)

    if ended:
        status = f"已结束（{ended.get('stopReason')}）"
    elif age < 90:
        status = f"● 正在跑（日志 {age} 秒前更新）"
    else:
        status = f"○ 没在跑（日志 {ago(age)} 最后更新）"
    print(f"  状态        {status}")

    decisions = [e for e in ev if e.get("event") == "decision"]
    levels = [(e.get("stats") or {}).get("level") for e in decisions]
    levels = [l for l in levels if isinstance(l, int)]
    talents = sum((e.get("allocated") or 0) for e in ev if e.get("event") == "talents")
    loadouts = sum((e.get("applied") or 0) for e in ev if e.get("event") == "loadout")
    step_errors = sum(1 for e in ev if e.get("event") == "step_error")

    # 事件里的 ms 是「相对本轮起点」的毫秒，所以最后一条的 ms 就是已跑时长
    elapsed = ev[-1].get("ms") or 0

    if ended:
        print(f"  本轮        {fmt_ms(ended.get('elapsedMs'))} / {ended.get('steps')} 步")
        print(f"  等级        最高 {ended.get('bestLevel')}（收尾 {ended.get('lastLevel')}）")
        print(f"  死亡/复活   {ended.get('deaths')} / {ended.get('respawns')}")
    else:
        print(f"  本轮        {fmt_ms(elapsed)} / {len(decisions)} 步")
        print(f"  等级        {levels[-1] if levels else '?'}（本轮最高 {max(levels) if levels else '?'}）")
        print(f"  死亡/复活   {sum(1 for e in ev if e.get('event') == 'death')} / "
              f"{sum(1 for e in ev if e.get('event') == 'respawn')}")
    print(f"  天赋/换装   已分配 {talents} / 换装 {loadouts}")
    if step_errors:
        print(f"  单步异常    {step_errors} 次（已被兜住，没让整轮挂掉）")

    # 最近一条模型决策：这是"它在干嘛"最直接的答案
    if decisions:
        note = (decisions[-1].get("note") or "").strip().replace("\n", " ")
        if len(note) > 46:
            note = note[:46] + "…"
        print(f"  最近决策    {note}")

    # 最新截图：能确认"画面还活着"
    shot = os.path.join(RUNS, game, "latest.png")
    if os.path.exists(shot):
        print(f"  最新截图    {ago(int(time.time() - os.path.getmtime(shot)))}  "
              f"→ {os.path.relpath(shot, os.path.expanduser('~'))}")

    # ---------------- 累计 ----------------
    sp = os.path.join(RUNS, "stats.json")
    if os.path.exists(sp):
        try:
            with open(sp) as f:
                st = json.load(f).get(game)
            if st:
                t = st.get("totals") or {}
                causes = st.get("deathCauses") or {}
                c = "、".join(f"{k} {v}" for k, v in sorted(causes.items(), key=lambda x: -x[1])) or "无"
                print(f"\n  ── 累计（跨 {t.get('runs', 0)} 轮）──")
                print(f"  {fmt_ms(t.get('playMs'))} / {t.get('steps', 0)} 步 / 最高 {st.get('best', {}).get('level', '?')} 级")
                print(f"  死亡 {t.get('deaths', 0)} 次（{c}）")
        except Exception:
            pass

    print(f"\n  实时跟： tail -f {log}")
    print(f"  体检：   diag.sh {log}")


if __name__ == "__main__":
    main()
