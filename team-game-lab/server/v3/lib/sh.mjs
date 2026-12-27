// 研究者能用的"终端"。不是真沙箱（同 uid），但把越界和联网的路封在命令层：
// 白名单首词 + 拒绝跳出工作区 + 拒绝网络工具。
import path from "node:path";
import { spawn } from "node:child_process";

const ALLOW = new Set([
  "ls", "cat", "head", "tail", "wc", "sed", "grep", "rg", "find", "sort", "uniq", "tr",
  "python3", "node", "mkdir", "touch", "cp", "mv", "rm", "echo", "printf", "date", "diff",
  "file", "cmp", "du", "tree", "ar", "true", "test",
]);
const DENY = new Set(["curl", "wget", "nc", "netcat", "ssh", "scp", "git", "npm", "npx", "pip", "pip3", "brew", "open", "osascript"]);

function tokens(cmd) {
  const out = [];
  let cur = "", q = null;
  for (const ch of cmd) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export function inspect(box, cmd) {
  if (/[`$]\(/.test(cmd)) return "不允许命令替换 $( ) 与反引号";
  const parts = cmd.split(/;|&&|\|\|/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return "空命令";
  for (const part of parts) {
    const t = tokens(part);
    const head = t[0];
    if (DENY.has(head)) return `不允许的命令：${head}（这个箱子不联网、不装东西）`;
    if (!ALLOW.has(head)) return `未知命令 ${head}；可用：${[...ALLOW].join(" ")}`;
    if (head === "cd") return "不支持 cd；所有路径都相对工作目录";
    for (const tok of t.slice(1)) {
      if (tok === ".." || tok.startsWith("../")) return `不允许跳出工作区：${tok}`;
      if (path.isAbsolute(tok) && !path.resolve(tok).startsWith(box)) {
        // /dev/null 之类给重定向用的就放过
        if (!tok.startsWith("/dev/")) return `不允许访问工作区外的绝对路径：${tok}`;
      }
    }
  }
  return null;
}

export function sh(box, cmd, { timeout = 120000 } = {}) {
  const bad = inspect(box, cmd);
  if (bad) return Promise.resolve({ code: 126, stdout: "", stderr: bad });
  return new Promise((resolve) => {
    const p = spawn("/bin/sh", ["-c", cmd], {
      cwd: box,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: path.join(box, "bin") + ":" + process.env.PATH, HOME: box },
    });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, stdout, stderr }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ code: 127, stdout, stderr: String(e) }); });
  });
}

/** 把输出裁到 ~10KB：留头留尾，中间砍掉（照 GAB 的 10,000 bytes 规则）。 */
export function clip(text, limit = 10000) {
  const s = String(text ?? "");
  if (s.length <= limit) return s;
  const half = Math.floor(limit / 2);
  return s.slice(0, half) + `\n…（中间省略 ${s.length - limit} 字符）…\n` + s.slice(s.length - half);
}
