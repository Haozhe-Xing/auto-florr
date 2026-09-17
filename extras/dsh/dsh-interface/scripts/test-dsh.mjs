// test-dsh.mjs —— dsh 接口工具自测：全部离线、不发网络。
// 覆盖：能力解析、清单校验、cordis.patch.yml 幂等合并、回环白名单合并。

import { copyFileSync, existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as cap from "./dsh-capabilities.mjs";
import * as reg from "./dsh-register-lib.mjs";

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

  console.log(`\n结果：${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
