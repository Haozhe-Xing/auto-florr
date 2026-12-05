#!/usr/bin/env python3
"""diag.py —— 给一轮挂机做"体检"。

为什么需要它：日志是逐事件的 JSONL，人肉 `tail` 只看得到最后几行。
真正坑人的是**静默失败** —— 天赋点每轮都花不出去、换装其实一次都没扫成功，
它们不报错、不崩溃、daemon 照样跑到 time_cap，只是每轮都白干。
这个脚本就是把这些"不响的警报"挑出来。

用法：
  diag.py                 # 诊断最近一轮
  diag.py <日志文件>      # 诊断指定一轮
"""
import collections
import json
import os
import sys

RUNS = os.path.expanduser(os.environ.get("EGO_RUNS_DIR") or "~/.workbuddy/ego-game-runs")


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
                continue          # 日志可能正在被写入，末尾半行是正常的
    return out


def pick_log(arg):
    if arg:
        return arg
    p = os.path.join(RUNS, "daemon.log.path")
    if os.path.exists(p):
        with open(p) as f:
            v = f.read().strip()
        if v:
            return v
    return None


def fmt_ms(ms):
    s = int((ms or 0) / 1000)
    return f"{s // 60} 分 {s % 60} 秒"


def main():
    path = pick_log(sys.argv[1] if len(sys.argv) > 1 else None)
    if not path or not os.path.exists(path):
        print("找不到日志文件。用法: diag.sh [日志路径]")
        sys.exit(1)

    ev = load_events(path)
    if not ev:
        print("日志是空的（可能刚启动还没写）")
        sys.exit(1)

    end = next((e for e in ev if e.get("event") == "end"), None)
    counts = collections.Counter(e.get("event") for e in ev)

    talents = [e for e in ev if e.get("event") == "talents"]
    loadouts = [e for e in ev if e.get("event") == "loadout"]
    t_alloc = sum(e.get("allocated") or 0 for e in talents)
    t_revoked = sum(e.get("revoked") or 0 for e in talents)
    lo_failed = [e for e in loadouts if not e.get("scanned")]

    step_errors = counts.get("step_error", 0)
    vlm_fails = counts.get("vlm_fail", 0)
    deaths = (end or {}).get("deaths", 0)
    restarts = (end or {}).get("restarts", 0)
    anti = (end or {}).get("antiIdle", 0)

    print("=" * 60)
    print(f"  挂机诊断 —— {os.path.basename(path)}")
    print("=" * 60)

    if end:
        print(f"  时长      {fmt_ms(end.get('elapsedMs'))} / {end.get('steps')} 步 "
              f"/ 最高 {end.get('bestLevel')} 级 / 收尾原因 {end.get('stopReason')}")
    else:
        print(f"  ⚠ 这一轮还没写出 end 事件（还在跑，或异常中断）")
    print(f"  死亡 {deaths}   复活 {(end or {}).get('respawns', 0)}   "
          f"整页重来 {restarts}   防站桩 {anti}")

    print("\n  ── 健康度 ──")
    print(f"  单步异常     {step_errors:<6} {'✓' if step_errors == 0 else '⚠'}")
    print(f"  VLM 失败     {vlm_fails:<6} {'✓' if vlm_fails == 0 else '⚠'}")
    if talents:
        flag = "✓" if (t_alloc > 0 or t_revoked == 0) else "⚠"
        print(f"  天赋         分配 {t_alloc} / 撤销 {t_revoked}   {flag}")
    if loadouts:
        flag = "✓" if not lo_failed else "⚠"
        print(f"  换装扫描     {len(loadouts) - len(lo_failed)}/{len(loadouts)} 成功   {flag}")

    # ---- 挑出"不响的警报" ----
    issues = []
    if step_errors:
        issues.append(f"单步异常 {step_errors} 次：已被兜住没让整轮挂掉，但说明有步骤在反复出错，"
                      f"看日志里 step_error 的 error 字段定位。")
    if vlm_fails:
        issues.append(f"VLM 调用失败 {vlm_fails} 次：连续 5 次会让 daemon 收手，检查本地 VLM 网关。")
    if talents and t_alloc == 0 and t_revoked > 0:
        why = (talents[-1].get("reason") or "")
        issues.append(f"天赋点一直没花出去（分配 0 / 撤销 {t_revoked}）：每次都按到已分配的节点又撤回。"
                      f"\n      最近一次原因：{why}"
                      f"\n      → 看 talents.mjs 的 preferModel 兜底有没有触发（日志里应有"
                      f"「颜色判据的节点都试过了 → 改用模型圈区域」）。")
    if lo_failed:
        why = (lo_failed[-1].get("reason") or "")
        issues.append(f"换装扫描失败 {len(lo_failed)} 次，花瓣格子没定位到：{why}"
                      f"\n      → 定位层应已带「框外扩重试」；仍失败就用手量区域或再问一次模型。")
    if restarts:
        issues.append(f"整页重来 {restarts} 次：说明卡在菜单/掉线过，看日志里 menu/loading 事件。")
    if not end:
        issues.append("这一轮没有 end 事件 —— 可能崩了或被强杀。用 autopilot.sh 跑可以自动再起。")

    print("\n  ── 需要关注 ──")
    if issues:
        for i, s in enumerate(issues, 1):
            print(f"  {i}. {s}")
    else:
        print("  ✓ 没发现明显问题，这一轮跑得挺顺。")

    if end and end.get("deathCauses"):
        print(f"\n  ── 死因 ──  {json.dumps(end['deathCauses'], ensure_ascii=False)}")
    if end:
        print(f"  策略轨迹：{end.get('strategyModes')} → 收尾停在 {end.get('finalStrategy')}")


if __name__ == "__main__":
    main()
