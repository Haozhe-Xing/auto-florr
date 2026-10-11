#!/usr/bin/env python3
"""静态哨兵：检查 daemon.sh 里非 quoted heredoc 正文中「会炸 shell」的字符。

两类事故（2026-10-02 连续踩到两次，都是**注释里的文字**引爆的）：
  1. 成对反引号 → shell 展开成 JS 模板字符串 → SyntaxError / 吞掉后面几行代码
  2. ${NAME}，而 NAME 在 set -u 下没有定义 → shell 报 unbound variable → cat 失败、
     TMP 落成空文件 → 喂给 ego-browser 的是空脚本 → daemon 起不来（REPL 横幅）

用法: python3 lint-heredoc.py <daemon.sh> ...
"""
import os
import re
import sys

BACKTICK = re.compile("`")
DOLLAR_BRACE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]*)?\}")


def heredoc_bodies(src_lines):
    """yield (start_line_no, body_text) —— 只收非 quoted 的 <<EOF / <<EOF-with-word。"""
    out = []
    i = 0
    while i < len(src_lines):
        m = re.search(r'cat\s*>\s*"\$TMP"\s*<<(\'?|-)\s*(\w+)\s*$', src_lines[i])
        if m:
            endsym = m.group(2)
            j = i + 1
            while j < len(src_lines) and src_lines[j].strip() != endsym:
                j += 1
            if not m.group(1):  # 非 quoted 才算危险
                out.append((i + 1, "\n".join(src_lines[i + 1:j])))
            i = j
        i += 1
    return out


def defined_names(src):
    """文件里被赋过值的名字（含 export / 本地赋值 / ${X:-d} 这种带默认也算用到）。"""
    names = set(re.findall(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=', src, re.M))
    names |= set(re.findall(r'\$\{([A-Za-z_][A-Za-z0-9_]*):-', src))
    return names


def main():
    bad = 0
    for path in sys.argv[1:]:
        src = open(path, "r").read()
        lines = src.split("\n")
        names = defined_names(src)
        bodies = heredoc_bodies(lines)
        print("== %s" % path)
        if not bodies:
            print("   （没找到非 quoted heredoc，跳过）")
            continue
        for start, body in bodies:
            bt = [n for n, l in enumerate(body.split("\n"), start + 1) if "`" in l]
            db = []
            for n, l in enumerate(body.split("\n"), start + 1):
                for name in DOLLAR_BRACE.findall(l):
                    if name not in names:
                        db.append((n, name))
            print("   heredoc 起始第 %d 行，正文 %d 行" % (start, body.count("\n")))
            if bt:
                bad += 1
                print("   ❌ 反引号 %d 处：行 %s" % (len(bt), bt[:8]))
            else:
                print("   ✅ 无反引号")
            if db:
                bad += 1
                print("   ❌ set -u 下未定义变量：%s" % db[:8])
            else:
                print("   ✅ ${...} 全部有定义或有默认值")
    print("----")
    print("结论：%s" % ("❌ 还有 %d 处会炸" % bad if bad else "✅ 干净"))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
