#!/bin/zsh
# 可审计的不变式：v2 的逻辑层里不能出现任何"具体游戏"的痕迹。
# 允许出现的只有机制词汇（keys/pointer/canvas/grid…）。
set -u
cd "$(dirname "$0")" || exit 1
FAIL=0

echo "== 1) 逻辑层不得硬编码 URL =="
HITS=$(grep -nE "https?://" lib/*.mjs run.mjs 2>/dev/null | grep -v "^\s*//" | grep -v "new URL" || true)
if [ -n "$HITS" ]; then echo "$HITS"; FAIL=1; else echo "  OK（0 处）"; fi

echo "== 2) 逻辑层不得出现游戏名/站点名 =="
NAMES="play2048|tictactoe|playsnake|minesweeper|mouseaccuracy|jstris|tetr\.io|sudoku|helpfulgames|lights\.html|runner\.html|mine\.html|target\.html|2048"
HITS=$(grep -nEi "$NAMES" lib/*.mjs run.mjs 2>/dev/null | grep -vE "^[^:]+:[0-9]+: *([*/]|//)" || true)
if [ -n "$HITS" ]; then echo "$HITS"; FAIL=1; else echo "  OK（0 处）"; fi

echo "== 3) 逻辑层不得按游戏身份分支 =="
HITS=$(grep -nE "if *\(.*(game|host|url) *===" lib/*.mjs run.mjs 2>/dev/null || true)
if [ -n "$HITS" ]; then echo "$HITS"; FAIL=1; else echo "  OK（0 处）"; fi

echo "== 4) 体裁先验不得出现游戏名 =="
HITS=$(grep -nEi "$NAMES|2048|贪吃蛇|扫雷|井字" strategy/generic/*.md 2>/dev/null || true)
if [ -n "$HITS" ]; then echo "$HITS"; FAIL=1; else echo "  OK（0 处）"; fi

echo "== 5) 适配器目录必须不存在（v1 的按游戏手写适配器） =="
if [ -d games ]; then echo "  发现 games/ 目录"; FAIL=1; else echo "  OK（无 games/）"; fi

if [ $FAIL -eq 0 ]; then echo "\nPASS：逻辑层与体裁先验均与具体游戏无关"; else echo "\nFAIL：存在游戏专用代码"; fi
exit $FAIL
