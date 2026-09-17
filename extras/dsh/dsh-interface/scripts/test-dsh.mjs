// test-dsh.mjs —— dsh 接口工具自测：全部离线、不发网络。
// 覆盖：能力解析、清单校验、cordis.patch.yml 幂等合并、回环白名单合并。

import { copyFileSync, existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as cap from "./dsh-capabilities.mjs";
import * as reg from "./dsh-register-lib.mjs";
import * as sc from "./dsh-scaffold.mjs";
import * as doc from "./dsh-doctor.mjs";

let pass = 0,
  fail = 0;
function ok(cond, msg) {
  if (cond) {
    pass++;
    console.log("  ✓ " + msg);
  } else {
    fail++;
    console.log("  ✗ " + msg);
  }
}

const HOME = homedir();
const PATCH = join(HOME, ".dsh/profiles/web/cordis.patch.yml");

async function main() {
  console.log("[1] 能力注册表解析");
  const mans = cap.listManifests();
  ok(mans.some((x) => x.manifest.name === "auto-model"), "发现 auto-model 清单");
  ok(mans.some((x) => x.manifest.name === "dsh-florr-dashboard"), "发现 dsh-florr-dashboard 清单");
  ok(mans.some((x) => x.manifest.name === "dsh-interface"), "发现 dsh-interface 清单");

  const createRouter = await cap.getCapability("model-router");
  ok(typeof createRouter === "function", "getCapability('model-router') 返回函数（createRouter）");
  if (typeof createRouter === "function") {
    const r = createRouter({ providers: { p: { api: "x", model: "m", models: ["m"] } } }, { mode: "quality" });
    ok(typeof r.run === "function" && typeof r.map === "function", "createRouter 产出 run/map 接口");
  }
  ok((await cap.getCapability("nope-not-exist")) === null, "未知能力返回 null（优雅降级）");

  console.log("\n[2] 清单校验 validateManifest");
  ok(reg.validateManifest({ id: "x", type: "provider", provides: ["a"], exports: { a: "s#f" } }).ok, "合法 provider 通过");
  ok(!reg.validateManifest({ id: "x", type: "provider" }).ok, "provider 缺 provides/exports 不通过");
  ok(
    !reg.validateManifest({ id: "x", type: "client-plugin", ui: { tab: {} }, install: {} }).ok,
    "client-plugin 缺 ui.tab.url/inject 不通过"
  );
  ok(!reg.validateManifest({ id: "x", type: "bogus" }).ok, "非法 type 不通过");
  ok(reg.validateManifest({ name: "x", description: "原生插件", version: "1.0.0", entry: { name: "x", inject: [] } }).ok,
    "原生清单无 type 仍合规（type 是扩展字段，可选）");

  console.log("\n[3] cordis.patch.yml 幂等合并（基于真实文件副本）");
  const tmp = join(tmpdir(), "dsh-test-patch-" + Date.now() + ".yml");
  copyFileSync(PATCH, tmp);
  const original = readFileSync(tmp, "utf8");

  // 3a. florr-dashboard 已在真实文件里注册 → 应判定无变化
  const le1 = reg.ensureLoaderEntry(original, "florr-dashboard", { id: "florr-dashboard", name: "dsh-florr-dashboard" });
  ok(le1.changed === false, "已注册的 florr-dashboard：ensureLoaderEntry 幂等（changed=false）");

  // 3b. 一个新插件 → 应追加受管块
  const le2 = reg.ensureLoaderEntry(original, "test-plugin", { id: "test-plugin", name: "dsh-test" });
  ok(le2.changed === true, "未注册的新插件：ensureLoaderEntry 追加块");
  ok(le2.text.includes("# >>> dsh-register: test-plugin >>>"), "新块带 dsh-register 标记");
  ok(le2.text.includes("- id: test-plugin") && le2.text.includes("name: dsh-test"), "新块含正确 id/name");

  // 3c. 对已经追加过的再跑一次 → 再次幂等
  const le3 = reg.ensureLoaderEntry(le2.text, "test-plugin", { id: "test-plugin", name: "dsh-test" });
  ok(le3.changed === false, "重复注册同一新插件：再次幂等");

  // 3d. unregister 摘除
  const rm = reg.removeLoaderEntry(le2.text, "test-plugin", { id: "test-plugin", name: "dsh-test" });
  ok(rm.changed === true, "removeLoaderEntry 摘除新块");
  ok(!rm.text.includes("- id: test-plugin"), "摘除后不再含该条目");

  console.log("\n[4] 回环白名单合并 ensureLoopback");
  const lb1 = reg.ensureLoopback(original, ["127.0.0.1:8787"]);
  ok(lb1.changed === false, "已有 127.0.0.1:8787：ensureLoopback 幂等");
  const lb2 = reg.ensureLoopback(original, ["127.0.0.1:9999"]);
  ok(lb2.changed === true, "新 host 127.0.0.1:9999：追加");
  ok(lb2.text.includes("127.0.0.1:9999"), "白名单含新 host");

  rmSync(tmp);

  console.log("\n[5] 脚手架 dsh new（填空式生成合规插件）");
  const stmp = join(tmpdir(), "dsh-test-scaffold-" + Date.now());
  // 5a client-plugin
  const cp = sc.scaffold("client-plugin", "dsh-testpanel", { dir: stmp + "/cp", url: "http://127.0.0.1:8799/" });
  ok(cp.files.some((f) => f.endsWith("dsh.plugin.json")), "client-plugin: 生成 dsh.plugin.json");
  ok(cp.files.some((f) => f.endsWith("lib/client.js")), "client-plugin: 生成 lib/client.js");
  const cpc = JSON.parse(readFileSync(cp.files.find((f) => f.endsWith("dsh.plugin.json")), "utf8"));
  ok(cpc.type === "client-plugin" && Array.isArray(cpc.entry.inject) && cpc.entry.inject.includes("betterSidebar"),
    "client-plugin: 清单 type/entry.inject 正确");
  const clientJs = readFileSync(cp.files.find((f) => f.endsWith("lib/client.js")), "utf8");
  ok(clientJs.includes("window.__ModuleLoader__.load"), "client-plugin: client.js 用正确入口 __ModuleLoader__.load");
  ok(reg.validateManifest(cpc, cp.dir).ok, "client-plugin: 生成的清单校验通过");
  // 5b provider
  const pr = sc.scaffold("provider", "dsh-testrouter", { dir: stmp + "/pr", cap: "test-cap" });
  const prc = JSON.parse(readFileSync(pr.files.find((f) => f.endsWith("dsh.plugin.json")), "utf8"));
  ok(prc.type === "provider" && prc.provides.includes("test-cap"), "provider: provides 正确");
  ok(reg.validateManifest(prc, pr.dir).ok, "provider: 生成的清单校验通过");
  // 5c game
  const gm = sc.scaffold("game", "dsh-testgame", { dir: stmp + "/gm" });
  const gmc = JSON.parse(readFileSync(gm.files.find((f) => f.endsWith("dsh.plugin.json")), "utf8"));
  ok(gmc.type === "game" && gmc.provides.includes("game-def"), "game: provides game-def");
  // 5d skill
  const sk = sc.scaffold("skill", "dsh-testskill", { dir: stmp + "/sk" });
  const skc = JSON.parse(readFileSync(sk.files.find((f) => f.endsWith("dsh.plugin.json")), "utf8"));
  ok(skc.type === "skill", "skill: type 正确");
  // 5e 冲突保护
  let threw = false;
  try { sc.scaffold("skill", "dsh-testskill2", { dir: stmp + "/sk" }); } catch { threw = true; }
  ok(threw, "冲突保护：目标已含 dsh.plugin.json 时拒绝覆盖");
  rmSync(stmp, { recursive: true, force: true });

  // ── 6. doctor（体检） ────────────────────────────────────────────────
  // 用一个「假 nmDir + 假 patch」跑体检，把历史事故固化成断言。
  const dtmp = join(tmpdir(), "dsh-doctor-test-" + Date.now());
  const fakeNm = join(dtmp, "node_modules");
  mkdirSync(fakeNm, { recursive: true });
  // 装一个「健康」的假插件
  mkdirSync(join(fakeNm, "pkg-ok", "lib"), { recursive: true });
  writeFileSync(join(fakeNm, "pkg-ok", "lib/client.js"), "// ok\n");
  const mkPatch = (name) =>
    [
      `- insert:`,
      `    - id: fake${name}`,
      `      name: ${name}`,
      `- id: some-builtin`,
      `  config:`,
      `    x: 1`,
    ].join("\n") + "\n";

  // 6a 健康：包存在且非空 → 不报故障
  let dr = await doc.runDoctor({ nmDir: fakeNm, patchText: mkPatch("pkg-ok") });
  ok(!dr.checks.some((c) => c.level === "fail"), "doctor: 包实体健康时无故障");

  // 6b 事故复现①：条目在，但包目录被清空 → FAIL（florr-dashboard 那次）
  mkdirSync(join(fakeNm, "pkg-emptied"), { recursive: true });
  dr = await doc.runDoctor({ nmDir: fakeNm, patchText: mkPatch("pkg-emptied") });
  const emptied = dr.checks.find((c) => c.title === "条目 → 包实体");
  ok(
    dr.counts.fail === 1 && emptied.level === "fail",
    "doctor: 包目录被清空 → FAIL（捕获历史事故）"
  );
  ok(emptied.detail.join(" ").includes("空目录"), "doctor: 清空故障指明是空目录");

  // 6c 事故复现②：条目在，包整个没了 → FAIL
  dr = await doc.runDoctor({ nmDir: fakeNm, patchText: mkPatch("pkg-missing") });
  ok(
    dr.counts.fail === 1 && dr.exitCode === 1,
    "doctor: 条目指向不存在的包 → FAIL 且退出码 1"
  );

  // 6d 顶层条目（无显式 name）解析不到包时**不判故障**（多为内置/捆绑插件）
  const topOnly = "- id: some-other-builtin\n  config:\n    y: 2\n";
  dr = await doc.runDoctor({ nmDir: fakeNm, patchText: topOnly });
  ok(dr.counts.fail === 0, "doctor: 顶层内置条目缺失不误报为故障");

  // 6e 解析：insert 子条目 / 顶层条目 / disabled / enable 无效键
  const parsed = doc.parseLoaderEntries(
    [
      "- id: obsidian",
      "  disabled: true",
      "- id: dsh-context-console",
      "  enable: true",
      "- insert:",
      "    - id: florr-dashboard",
      "      name: dsh-florr-dashboard",
    ].join("\n")
  );
  ok(parsed.length === 3, "doctor.parseLoaderEntries: 解析出 3 个条目");
  const flo = parsed.find((e) => e.id === "florr-dashboard");
  ok(flo.nested && flo.name === "dsh-florr-dashboard", "doctor: insert 子条目取到显式 name");
  ok(parsed.find((e) => e.id === "obsidian").disabled === true, "doctor: 顶层 disabled 被识别");
  const ecc = parsed.find((e) => e.id === "dsh-context-console");
  ok(ecc.disabled === false && ecc.badKeys.includes("enable"), "doctor: enable: 记为无效键但不当作禁用");

  // 6f 回环白名单解析
  ok(
    JSON.stringify(doc.parseLoopbackHosts('  browserAllowedLoopback: "a:1, b:2"')) === '["a:1","b:2"]',
    "doctor.parseLoopbackHosts: 逗号分隔解析正确"
  );
  ok(doc.parseLoopbackHosts("# no config").length === 0, "doctor.parseLoopbackHosts: 无配置返回空数组");

  // 6g 渲染回归：字符串 detail 不得被逐字符拆行（曾经把 "4 个…" 渲染成竖排）
  const fmt = doc.formatDoctor({ checks: [{ level: "ok", title: "标题", detail: ["一句话说明"] }], counts: { ok: 1, warn: 0, fail: 0 } });
  ok(fmt.split("\n").length <= 4, "doctor.formatDoctor: 长文本不被逐字符拆行");
  ok(fmt.includes("一句话说明"), "doctor.formatDoctor: detail 完整保留");

  // 6h 无认领的回环 host → WARN（demo-panel 残留那次）
  dr = await doc.runDoctor({ nmDir: fakeNm, patchText: 'browserAllowedLoopback: "127.0.0.1:9999"\n' });
  const lb = dr.checks.find((c) => c.title === "回环白名单");
  ok(lb.level === "warn" && lb.detail.join(" ").includes("127.0.0.1:9999"), "doctor: 无认领的残留 host → WARN");

  // 6i 整体写入不变量：register 打运行时用的是「合并后的完整列表」，
  //    而不是只写自己的 host —— 后者会把别人的冲掉（曾把面板端口 8787 冲成 8799）。
  const merged = reg.ensureLoopback('browserAllowedLoopback: "127.0.0.1:8787"\n', ["127.0.0.1:9000"]).text;
  ok(
    JSON.stringify(reg.parseLoopbackHosts(merged)) === '["127.0.0.1:8787","127.0.0.1:9000"]',
    "register: 运行时写入的是合并后的完整列表（不覆盖他人）"
  );
  ok(
    JSON.stringify(reg.removeLoopback(merged, ["127.0.0.1:9000"]).text.match(/8787/) !== null) &&
      reg.parseLoopbackHosts(reg.removeLoopback(merged, ["127.0.0.1:9000"]).text).length === 1,
    "unregister: 摘除自己后仍保留他人的 host"
  );

  rmSync(dtmp, { recursive: true, force: true });

  console.log(`\n结果：${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
