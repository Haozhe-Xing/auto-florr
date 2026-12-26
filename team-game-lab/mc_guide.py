#!/usr/bin/env python3
"""AutoPlay 攻略官产出的策略配置读取器。

攻略库位于 ~/.dsh/team-game/app/guides/（可由 autoplay-guides 专家刷新），
安装版 Resources/guides/ 内附一份默认基线。所有读取失败都回退到内置默认策略，
保证攻略是增强而不是主链路依赖。
"""
import json
import os
from pathlib import Path

USER_GUIDES_DIR = Path.home() / ".dsh/team-game/app/guides"
BUNDLE_GUIDES_DIR = Path(__file__).resolve().parent / "guides"

DEFAULTS = {
    "progressAnchor": {"eps": 0.35, "threshold": 7, "anchorEps": 2.0, "basis": "net_progress"},
    "escapeLadder": {"first": "repath", "order": ["repath", "jump", "backoff"]},
    "escapeRepath": {"trueStop": True, "reuseGoal": True, "clearControls": True},
    "pathfinderPatch": {"diagonalJumpReturn": True, "upstreamPR": 393},
    "giveUpAfter": {"maxLadderCycles": 3, "onExhaust": "report_unreachable"},
    "movements": {"liquidCost": 4, "allowWater": False, "priority": "dry_landing",
                  "canDig": True, "digCost": 4, "placeCost": 12,
                  "allow1by1towers": True, "dontMineUnderFallingBlock": True,
                  "allowParkour": False, "maxDropDown": 3,
                  "thinkTimeout": 8000, "tickTimeout": 40, "searchRadius": 192},
    "navigator": {"engine": "mineflayer-pathfinder", "goal": "GoalNear"},
}

HINT = ("攻略：看净进展而非帧间抖动；卡住先重规划路径，再单次跳跃，最后后退转向；"
        "优先干燥落脚点，避开水域与红色怪物，阶梯用尽换目标不无限瞎跳")


def policy_path():
    """优先用户可刷新目录，其次安装版内置基线。"""
    for d in (USER_GUIDES_DIR, BUNDLE_GUIDES_DIR):
        p = d / "mc_guide_policy.json"
        if p.is_file():
            return p
    return USER_GUIDES_DIR / "mc_guide_policy.json"


_CACHE = {"path": None, "mtime": None, "policy": None}


def load_policy(path=None):
    """把攻略策略 JSON 归并到默认配置上；按 mtime 缓存，文件刷新后自动生效。"""
    p = Path(path) if path else policy_path()
    if path is None:
        try:
            mtime = p.stat().st_mtime
        except OSError:
            mtime = None
        if _CACHE["policy"] is not None and _CACHE["path"] == str(p) and _CACHE["mtime"] == mtime:
            return json.loads(json.dumps(_CACHE["policy"]))
    out = json.loads(json.dumps(DEFAULTS))
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        for rule in data.get("rules") or []:
            name, cfg = rule.get("name"), rule.get("config")
            if not name or not isinstance(cfg, dict):
                continue
            if name in out and isinstance(out[name], dict):
                out[name].update(cfg)
    except (OSError, ValueError, TypeError):
        pass
    if path is None:
        _CACHE.update({"path": str(p), "mtime": mtime, "policy": json.loads(json.dumps(out))})
    return out


def progress_cfg(policy=None):
    return (policy or load_policy())["progressAnchor"]


def anchor_eps(policy=None):
    try:
        return max(0.5, float((policy or load_policy())["progressAnchor"].get("anchorEps", 2.0)))
    except (TypeError, ValueError):
        return 2.0


def movements_cfg(policy=None):
    return (policy or load_policy())["movements"]


def escape_repath_cfg(policy=None):
    return (policy or load_policy())["escapeRepath"]


def pathfinder_patch_cfg(policy=None):
    return (policy or load_policy())["pathfinderPatch"]


def escape_order(policy=None):
    order = (policy or load_policy())["escapeLadder"].get("order") or DEFAULTS["escapeLadder"]["order"]
    return [x for x in order if x in ("repath", "jump", "backoff")] or DEFAULTS["escapeLadder"]["order"]


def max_ladder_cycles(policy=None):
    try:
        return max(1, int((policy or load_policy())["giveUpAfter"].get("maxLadderCycles", 3)))
    except (TypeError, ValueError):
        return 3


def guide_hint():
    return HINT


def knowledge_titles():
    """列出当前已入库的攻略标题，供 UI / 日志展示。"""
    out = []
    for d in (USER_GUIDES_DIR, BUNDLE_GUIDES_DIR):
        try:
            for p in sorted(d.glob("*.md")):
                for line in p.read_text(encoding="utf-8").splitlines()[:8]:
                    if line.startswith("title:"):
                        t = line.split(":", 1)[1].strip()
                        if t not in out:
                            out.append(t)
                        break
        except OSError:
            continue
    return out


# 后台玩 MC 的默认提示词：与 mc_controller._draw_schematic 的相对视角图严格一致。
# 示意图已按 bot 朝向旋转（上方=前方 W），并带 STUCK 位移反馈，避免模型把世界坐标
# 当成相对方向、一直按 W 顶墙或在水里"脑补草地"。
MC_AUTO_INSTRUCTION = (
    "你在《我的世界》生存模式控制一个 bot。图片是 bot 周围的状态示意图（非真实 3D 画面），"
    "已按 bot 朝向旋转：上方=前方(W)，下方=后退(S)，左方=左移(A)，右方=右移(D)，"
    "顶部白条指示正前方。左上角是坐标/生命/饥饿，图例：黄色=bot、绿色=草地、"
    "棕色=泥土或树木、蓝色=水、灰色=石头、红色=敌对生物、紫色=其他实体、深色=空气或未探明、"
    "格子右上角的白色小方块=齐头障碍(墙或树干，需跳跃或绕行)。"
    "优先移动到绿色/棕色/灰色陆地，远离蓝色水域(长时间泡水会溺水)和红色怪物；"
    "若四周全是水，用 Space 跳跃上浮"
    "并配合 W/A/S/D 游向岸边。注意右上角的统计：NET=相对锚点净进展、STUCK=未取得净进展的步数、"
    "LADDER=脱困阶梯、UNREACH=1 表示当前方向不可达。"
    "按攻略：判卡看净进展而非原地来回抖动；卡住时先转向/重规划路径，再单次跳跃，最后后退转向，"
    "绝不连续原地瞎跳或一直按 W 顶墙；阶梯用尽就换开阔方向，优先干燥落脚点，避开水域与红色怪物。"
    "只输出合法动作 JSON，把要按的键放进 keys_33ms。"
)

def view_instruction(instruction, kind, provider):
    """保留用户任务，只有自动探索的提示词需要替换图例。"""
    task = instruction
    if instruction == MC_AUTO_INSTRUCTION:
        if kind == "schematic":
            task = task.rsplit("只输出合法动作 JSON", 1)[0]
        else:
            task = "在《我的世界》生存模式向前探索，绕开墙壁、深坑、水域和敌对生物。"
    if kind == "voxel":
        task = "这是机器人第一人称体素简图，缺少实体和界面。 " + task
    elif kind == "offscreen":
        task = "这是机器人的第一人称游戏画面。 " + task
    if provider == "ollama" and kind == "schematic" and instruction == MC_AUTO_INSTRUCTION:
        return MC_AUTO_INSTRUCTION
    return task
