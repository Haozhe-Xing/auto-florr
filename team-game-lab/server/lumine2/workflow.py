#!/usr/bin/env python3
"""Lumine2 工作流统一入口（零 LLM API token）。

  python3 workflow.py check                     # 环境自检（权重/工具/服务/浏览器/单测）
  python3 workflow.py serve [--port 8909]       # 前台启动本地推理服务
  python3 workflow.py infer 图.png "指令"       # 单帧判读：截图 -> thought + 6 段动作
  python3 workflow.py drive [config.json]       # 网页闭环：入口 -> 就绪门禁 -> 模型循环
  python3 workflow.py example                   # 打印可用配置模板

权重已在本地；服务与 ego-browser 由本 CLI 串起，不需要官方 CUDA server。
"""
import argparse, json, os, subprocess, sys, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PY = str(ROOT.parent / ".." / ".." / "modelscope-env" / "bin" / "python")  # 可被 ENV 覆盖
PY = os.environ.get("LUMINE2_PY") or str(Path.home() / "modelscope-env/bin/python")
DEFAULT_PORT = 8909
DRIVER = ROOT / "workflow.mjs"


def health(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2) as r:
            return json.loads(r.read())
    except Exception:
        return None


def ensure_model_assets():
    missing = []
    for f in ["config.json", "tokenizer.json", "model.safetensors.index.json"]:
        if not (ROOT / f).exists():
            missing.append(f)
    idx = ROOT / "model.safetensors.index.json"
    if idx.exists():
        try:
            shards = set(json.loads(idx.read_text())["weight_map"].values())
            for s in shards:
                if not (ROOT / s).exists():
                    missing.append(s)
        except Exception as e:
            missing.append("index-unreadable:" + str(e)[:60])
    return missing


def cmd_check(a):
    print("== Lumine2 工作流自检 ==")
    miss = ensure_model_assets()
    print(f"权重/配置: {'OK' if not miss else 'MISSING ' + ', '.join(miss)}")
    print(f"工具清单: {'OK ' + str(len(json.loads((ROOT/'tools.json').read_text())['tools'])) + ' tools' if (ROOT/'tools.json').exists() else 'MISSING'}")
    print(f"Python:    {PY} ({'exists' if Path(PY).exists() else 'missing'})")
    h = health(a.port)
    print(f"推理服务:  {json.dumps(h, ensure_ascii=False) if h else '未启动 (python3 workflow.py serve)'}")
    eb = subprocess.run(["which", "ego-browser"], capture_output=True, text=True)
    print(f"浏览器:    {eb.stdout.strip() or 'MISSING'}")
    for t in ["test-gate.mjs", "test-tools.mjs"]:
        p = subprocess.run(["node", str(ROOT / t)], cwd=str(ROOT), capture_output=True, text=True)
        last = (p.stdout.strip().splitlines() or [""])[-1]
        print(f"{t}: {'PASS' if p.returncode == 0 else 'FAIL'} {last}")
    return 0 if not miss else 1


def cmd_serve(a):
    print(f"启动推理服务 127.0.0.1:{a.port}（本地 MLX，预加载权重）", flush=True)
    os.execv(PY, [PY, str(ROOT / "act_server.py"), "--port", str(a.port), "--preload"])


def cmd_infer(a):
    h = health(a.port)
    if not h or not h.get("loaded"):
        print(f"推理服务未就绪，请先运行: python3 {ROOT/'workflow.py'} serve --port {a.port}", file=sys.stderr)
        return 2
    img = str(Path(a.image).resolve())
    if not Path(img).exists():
        print("图片不存在: " + img, file=sys.stderr)
        return 2
    payload = json.dumps({"frames": [img], "instruction": a.instruction, "history": [],
                          "maxTokens": a.max_tokens, "mode": a.mode}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{a.port}/act", data=payload,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        out = json.loads(r.read())
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0 if out.get("ok") else 1


def cmd_drive(a):
    cfg_path = Path(a.config).resolve() if a.config else ROOT / "workflow.json"
    if not cfg_path.exists():
        print("配置不存在: " + str(cfg_path), file=sys.stderr)
        return 2
    cfg = json.loads(cfg_path.read_text())
    # ego-browser 的 nodejs 不透传自定义 env；把生效配置落到固定路径供驱动读取。
    (ROOT / ".active-config.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2))
    port = int(cfg.get("port", DEFAULT_PORT))
    h = health(port)
    if not h or not h.get("loaded"):
        print(f"推理服务未就绪（端口 {port}），请先运行: python3 {ROOT/'workflow.py'} serve --port {port}", file=sys.stderr)
        return 2
    env = os.environ.copy()
    env["LUMINE2_CONFIG"] = str(cfg_path)
    print(f"驱动网页: {cfg.get('url')}  配置: {cfg_path}", flush=True)
    p = subprocess.run(["ego-browser", "nodejs"], cwd=str(ROOT), env=env,
                       input=DRIVER.read_text(), capture_output=True, text=True,
                       timeout=a.timeout)
    print(p.stdout)
    if p.stderr:
        print(p.stderr, file=sys.stderr)
    run_id = cfg.get("runId") or "run-"
    if run_id.endswith("-"):
        cands = sorted((ROOT / "runs").glob(run_id + "*"), key=lambda x: x.stat().st_mtime)
        if not cands:
            return p.returncode
        run_dir = cands[-1]
    else:
        run_dir = ROOT / "runs" / run_id
    summary = run_dir / "summary.json"
    if summary.exists():
        print("\n== 运行汇总 ==")
        print(summary.read_text())
    print(f"\n帧与日志: {run_dir}")
    return p.returncode


def cmd_example(a):
    cfg = {
        "url": "https://chvin.github.io/react-tetris/",
        "instruction": "玩游戏并尽量得高分。菜单点击开始；游戏中用 Left/Right 移动、Up 旋转、Down 加速、Space 掉落。",
        "steps": 8, "historyFrames": 4, "warmupMs": 2500,
        "maxTokens": 96, "mode": "Adaptive Thinking", "port": DEFAULT_PORT,
        "runId": "wf-tetris-demo",
        # 入口：点“重玩(R)”开局。canvas 游戏必须真实指针点击，el.click() 无效。
        "preclickSteps": [{"text": "重玩(R)", "xy": [0.55, 0.74], "waitMs": 2000}],
        "ready": {"enabled": True, "timeoutMs": 30000, "pollMs": 800,
                  "minCanvas": 0, "textGone": ["正在[^。\\n]{0,12}[…\\.]", "loading|matchmaking"],
                  "textHas": [], "requireFrameChange": True, "stableFrames": 2,
                  "note": "DOM 动画菜单可能误判为可玩；site-specific 门禁请用 textHas 指明 HUD 关键词"},
        "hostAssist": {"enabled": False, "points": []}
    }
    print(json.dumps(cfg, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser(description="Lumine2 工作流（本地 MLX，零 API token）")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("check"); p.add_argument("--port", type=int, default=DEFAULT_PORT); p.set_defaults(fn=cmd_check)
    p = sub.add_parser("serve"); p.add_argument("--port", type=int, default=DEFAULT_PORT); p.set_defaults(fn=cmd_serve)
    p = sub.add_parser("infer"); p.add_argument("image"); p.add_argument("instruction")
    p.add_argument("--port", type=int, default=DEFAULT_PORT); p.add_argument("--max-tokens", type=int, default=96)
    p.add_argument("--mode", default="Adaptive Thinking"); p.set_defaults(fn=cmd_infer)
    p = sub.add_parser("drive"); p.add_argument("config", nargs="?")
    p.add_argument("--timeout", type=int, default=600); p.set_defaults(fn=cmd_drive)
    sub.add_parser("example").set_defaults(fn=cmd_example)
    a = ap.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
