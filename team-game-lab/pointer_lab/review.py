import json, subprocess, sys, shutil
from pathlib import Path

stage = sys.argv[1]
metrics = dict(
    pressure=int(
        subprocess.check_output(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"])
    ),
    diskGiB=round(shutil.disk_usage(".").free / 2**30, 2),
    memory=subprocess.check_output(["memory_pressure", "-Q"], text=True).splitlines()[
        -1
    ],
    swap=subprocess.check_output(["sysctl", "vm.swapusage"], text=True).strip(),
)
guide = "你负责监管这次独立的 Lumine2 鼠标精调实验。只根据提供的摘要审查，不调用工具，不改动任何程序。只返回 JSON，含 decision (allow/stop/review)、reason 和 advice 中文简短字符串。"
info = "MC 保持单角色离屏运行。额外实验仅隔离本机网页，训练场景和评测场景使用不重叠种子。受控串行执行，磁盘保留至少 45 GiB，新增文件限制 400 MiB，内存压力非正常、实际已用交换空间 used 严格大于 10240 MiB (total 是分配容量，不能作为已用量) 或单进程 MLX 超过 12 GiB 即停止。不会自动部署权重。"
ctx = (
    Path(stage + ".txt").read_text()
    if Path(stage + ".txt").exists()
    else "检查是否适合先开始采集，并给出评测注意事项。"
)
node = sorted(
    (Path.home() / ".workbuddy/binaries/node/platforms/darwin-arm64/versions").glob(
        "*/bin/node"
    )
)[-1]
cli = "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs"
cmd = [
    str(node),
    cli,
    "--agents",
    json.dumps(
        {
            "pointer-audit": {
                "description": "Mouse experiment supervision",
                "prompt": guide,
                "tools": [],
            }
        },
        ensure_ascii=False,
    ),
    "--agent",
    "pointer-audit",
    "--tools",
    "",
    "--strict-mcp-config",
    "--max-turns",
    "2",
    "--model",
    "custom-local:auto",
    "--output-format",
    "json",
    "-p",
    guide + info + json.dumps(metrics) + ctx,
]
raw = json.loads(subprocess.check_output(cmd, timeout=145))
record = raw[-1] if isinstance(raw, list) else raw
res = record.get("result", "")
print(str(res)[:360])
answer = json.JSONDecoder().raw_decode(res[res.index("{") :])[0]
assert answer["decision"] in ("allow", "review", "stop")
Path(stage + ".review.json").write_text(
    json.dumps(dict(metrics=metrics, review=answer), ensure_ascii=False, indent=2)
)

if answer["decision"] != "allow":
    raise SystemExit(2)
