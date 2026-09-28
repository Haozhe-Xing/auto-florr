// test-tab.mjs —— dsh-florr-dashboard（侧边栏「挂机面板」tab）的离线回归。
//
// 钉的是两条**静默**性质 —— 破了不报错，只会让 tab 悄悄消失，或者更糟：让 dsh 直接起不来。
//
//   ① tab 契约：client.js 必须以 florr-dashboard 这个 id 注册、挂的是 127.0.0.1:8787
//      的 iframe（sandbox 必须带 allow-same-origin，否则面板里 fetch('/api/state')
//      落到不透明源，整页白屏）。registerTab 的字段名拼错不会报错，只是 tab 不出现。
//
//   ② 安装器幂等 + 旧块迁移：同一个 Loader 条目 id 出现两次 → 'duplicate loader
//      entry id' → **dsh 起不来**（launchd 还会反复重试）。早先手工装过一版用的是
//      另一套受管标记，所以安装器必须是「迁移」而不是「再插一条」。
//      这条用一个临时副本验证，不动真身 ~/.dsh。
//
// 纯离线：不连 dsh、不起面板。
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(HERE, p), "utf8");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? "  →  " + extra : ""}`);
  }
}

// ── ① 包结构与 tab 契约 ──────────────────────────────────────────
console.log("包结构");
const pkg = JSON.parse(read("package.json"));
check("包名是 dsh-florr-dashboard", pkg.name === "dsh-florr-dashboard");
check("声明了 dsh.bundle.patch（否则条目不会自动注册）", pkg.dsh?.bundle?.patch === "./cordis.patch.yml");
check("导出了 ./client（渲染侧入口）", pkg.exports?.["./client"] === "./lib/client.js");

const client = read("lib/client.js");
check("以 florr-dashboard 注册 tab", /id:\s*"florr-dashboard"/.test(client));
check("tab 标题是「挂机面板」", /title:\s*"挂机面板"/.test(client));
check("注册的是 betterSidebar 的 registerTab", /betterSidebar\.registerTab/.test(client));
check("依赖声明了 betterSidebar 服务", /inject\s*=\s*\[\s*"betterSidebar"\s*\]/.test(client));
check("iframe 指向 127.0.0.1:8787", /127\.0\.0\.1:8787/.test(client));
check("sandbox 带 allow-same-origin（不然面板 fetch 走不透明源 → 白屏）",
  /sandbox:\s*"allow-scripts allow-same-origin"/.test(client));
check("面板没起时给提示而不是白屏（探 /api/state）", /\/api\/state/.test(client));
check("betterSidebar 缺失时不炸（早退）", /typeof ctx\.betterSidebar\.registerTab !== "function"\)\s*return/.test(client));

const patch = read("cordis.patch.yml");
check("补丁里 insert 的 id 是 florr-dashboard（不是包名）", /id:\s*florr-dashboard/.test(patch));
check("补丁里 insert 的 name 是包名", /name:\s*dsh-florr-dashboard/.test(patch));

// ── ② 安装器：幂等 + 旧块迁移 ────────────────────────────────────
// 早先手工装过一版的标记长这样；见到必须迁移，绝不能再插一条同 id 的。
const OLD = `# >>> florr-dashboard tab (managed by install.sh) >>>
# 手工装的旧块
- insert:
    - id: florr-dashboard
      name: dsh-florr-dashboard
# <<< florr-dashboard tab <<<
`;
const NEW_BEGIN = "# >>> dsh-florr-dashboard (managed) >>>";

console.log("\n安装器：旧块迁移 + 幂等");
const dir = mkdtempSync(join(tmpdir(), "florr-tab-"));
const patchCopy = join(dir, "cordis.patch.yml");
writeFileSync(patchCopy, "- id: something-else\n  enable: true\n\n" + OLD);

// 驱动脚本放临时目录：不往仓库里写东西。把 install.py 的 PATCH 指到副本。
const driver = join(dir, "drive.py");
writeFileSync(driver, `
import sys, json, shutil
sys.path.insert(0, ${JSON.stringify(HERE)})
import install as I
I.PATCH = __import__("pathlib").Path(${JSON.stringify(patchCopy)})
I.insert_entry()
I.insert_entry()      # 第二次必须是 no-op
txt = I.PATCH.read_text(encoding="utf-8")
print(json.dumps({
    "oldGone": not I.has_old_block(txt),
    "newHere": I.entry_registered(txt),
    "idCount": sum(1 for l in txt.splitlines()
                   if l.strip().lstrip("-").strip() == "id: florr-dashboard"),
}))
`);

let py = "python3";
try {
  execFileSync(py, ["-c", "pass"], { stdio: "ignore" });
} catch {
  py = "/opt/homebrew/bin/python3";
}

let res = null;
try {
  const out = execFileSync(py, [driver], { encoding: "utf8" });
  res = JSON.parse(out.trim().split("\n").pop());
} catch (e) {
  check("安装器能跑（临时副本）", false, String(e.message || e).split("\n")[0]);
}

if (res) {
  check("旧标记块被摘掉（不是再插一条 → 不会 duplicate id）", res.oldGone === true);
  check("迁移成了新的受管标记", res.newHere === true);
  check("florr-dashboard 这个 id 全文只剩 1 处", res.idCount === 1, `实际 ${res.idCount} 处`);
}

// 迁移后的 YAML 必须还能解析 —— 改坏了 dsh 起不来，而且是在 launchd 里反复重试。
// 闸门跑 node 时不带 NODE_PATH，所以这里自己去 dsh 的安装目录里找 js-yaml
// （dsh 自己就用它解析这个文件，用它校验最贴近真实行为）。
let yaml = null;
try {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  for (const p of [
    "/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules",
    "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules",
  ]) {
    try {
      yaml = req(join(p, "js-yaml"));
      break;
    } catch {
      /* 下一个候选 */
    }
  }
} catch {
  /* 下面统一处理 */
}

if (yaml) {
  const docs = yaml.load(readFileSync(patchCopy, "utf8"));
  const entries = (Array.isArray(docs) ? docs : []).filter((e) => e && e.insert).flatMap((e) => e.insert);
  check("迁移后的补丁仍是合法 YAML", Array.isArray(docs));
  check("解析出的 florr-dashboard 条目恰好 1 条",
    entries.filter((x) => x && x.id === "florr-dashboard").length === 1);
} else {
  console.log("  · 没找到 js-yaml，跳过 YAML 解析断言（上面的 idCount 已覆盖 duplicate 风险）");
}

console.log(`\n结果: test-tab ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
