#!/bin/sh
# 逻辑层不许认识任何具体游戏。
# 允许认识游戏的只有三处：templates/briefs/<sim>.md（规则说明，等价 GAB 的 task/brief.md）、
# sims/ 本身（环境实现）、lib/grade.mjs 的私有种子表（等价 benchmark.json 的声明）。
set -e
cd "$(dirname "$0")"

fail=0
bad() { echo "✗ $1"; fail=1; }
NAMES="lights coord harvest maze duel sorting"

# 1) 说明、协议、模板：不许出现任何游戏名（研究者读到的通用文字必须与游戏无关）
for f in templates/instructions.md templates/NOTES.md \
         templates/training/policy.mjs templates/training/train.mjs \
         templates/configs/train.json templates/configs/smoke.json \
         researcher/llm.mjs researcher/scripted.mjs; do
  for g in $NAMES; do
    if grep -q "$g" "$f" 2>/dev/null; then bad "$f 里出现了游戏名 $g"; fi
  done
done

# 2) 逻辑层不得按游戏分支
if grep -rn "sim ===" lib/ researcher/ templates/training/ 2>/dev/null; then bad "逻辑层出现按游戏分支"; fi

# 3) 私有种子基数只许在评分器里
n=$(grep -rl "90000" --include='*.mjs' --include='*.md' --include='*.json' . 2>/dev/null \
    | grep -v '^./lib/grade.mjs$' | grep -v '^./gate.mjs$' | grep -v '^./sessions/' | grep -v '^./FINDINGS' | wc -l | tr -d ' ')
[ "$n" = "0" ] || bad "私有种子基数出现在评分器之外（$n 个文件）"

# 4) 模板里不许出现评分内部（oracle/regret 换算/私有种子取名）
if grep -rn "privateSeeds\|REGRET_MAX" templates/ 2>/dev/null | grep -v briefs; then bad "模板泄漏了评分内部"; fi

[ $fail = 0 ] && echo "PASS  逻辑层与具体游戏解耦"
exit $fail
