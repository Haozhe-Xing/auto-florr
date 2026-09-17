#!/usr/bin/env node
// dsh.mjs —— dsh 插件接口 CLI（规范面 A/C 的落地入口）。
//
// 子命令：
//   dsh list                                 列出所有已发现插件 + 能力
//   dsh cap [name]                           列出能力，或解析某个能力（返回来源）
//   dsh check <dir>                          校验插件清单 + 预览注册会做什么（不改文件）
//   dsh register <dir> [--dry-run]           注册插件（client-plugin 会写 cordis.patch.yml + 打运行时 API）
//   dsh unregister <id>                      摘除插件注册（Loader 条目）
//   dsh new <type> <name> [--dir ...]        脚手架生成新插件（skill/client-plugin/provider/game）
//   dsh validate                             校验所有已发现插件的清单合规
//   dsh doctor [--runtime] [--json]          整体一致性体检（只读，装好后排静默故障）
//
// 设计要点：
//   - client-plugin 的注册是**幂等**的：cordis.patch.yml 里若已含同样的 `- insert:` 块就原样跳过。
//   - 默认行为尽量安全：任何写操作前自动备份 cordis.patch.yml。
//   - 运行时生效靠 settings.update API（不走它，运行中的 dsh 读不回新白名单）。
//   - doctor 只读：把「清单→实体→条目→进程」四段逐一对齐，专抓不报错的静默故障。

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join } from "node:path";

import * as cap from "./dsh-capabilities.mjs";
import * as reg from "./dsh-register-lib.mjs";
import { scaffold } from "./dsh-scaffold.mjs";
import { runDoctor, formatDoctor } from "./dsh-doctor.mjs";

const HOME = homedir();
const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const arg = argv.find((a, i) => i > 0 && !a.startsWith("--"));
const subArgs = argv.filter((a) => !a.startsWith("--")).slice(1); // 去掉 cmd 后的位置参数
const DRY = flags.has("--dry-run");

/** 取 flag 值，支持 `--name value` 与 `--name=value` 两种写法。 */
function flagVal(name, dflt) {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.split("=", 2)[1];
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return dflt;
}

function readManifest(dir) {
  const p = resolve(dir, "dsh.plugin.json");
  if (!existsSync(p)) {
    console.error(`找不到 ${p}`);
    process.exit(1);
  }
  try {
    return { path: p, m: JSON.parse(readFileSync(p, "utf8")) };
  } catch (e) {
    console.error(`清单解析失败：${e.message}`);
    process.exit(1);
  }
}

function printPatchDiff(before, after) {
  if (before === after) {
    console.log("  cordis.patch.yml: 无变化（已是最新，幂等跳过）");
    return;
  }
  const b = before.split("\n");
  const a = after.split("\n");
  console.log("  cordis.patch.yml 变更预览：");
  // 简单行级 diff（仅展示新增行）
  const added = a.filter((line) => !b.includes(line));
  for (const line of added) console.log(`  + ${line}`);
}

async function cmdList() {
  const mans = cap.listManifests();
  console.log(`发现 ${mans.length} 个插件：`);
  for (const x of mans) {
    const m = x.manifest;
    console.log(
      `  - ${m.name || m.id}  [${m.type || "(native)"}]  v${m.version || "?"}  ${m.provides?.length ? "提供:" + m.provides.join(",") : ""}`
    );
  }
  const caps = cap.listCapabilities();
  const names = Object.keys(caps);
  console.log(`\n已注册能力（${names.length}）：`);
  for (const n of names) console.log(`  - ${n}  ←  ${caps[n].map((c) => c.plugin).join(", ")}`);
}

async function cmdCap(name) {
  if (!name) {
    console.log(JSON.stringify(cap.listCapabilities(), null, 2));
    return;
  }
  const fn = await cap.getCapability(name); // 拿到的可能是符号（如 createRouter）
  if (fn == null) {
    console.error(`能力未找到：${name}`);
    process.exit(1);
  }
  console.log(`能力已解析：${name}  →  typeof=${typeof fn}`);
}

async function cmdCheck(dir) {
  const { m } = readManifest(dir);
  const v = reg.validateManifest(m, dir);
  if (!v.ok) {
    console.error("清单校验失败：\n  " + v.errors.join("\n  "));
    process.exit(1);
  }
  console.log(`✓ ${m.name || m.id} (${m.type}) 清单校验通过`);
  if (m.type === "client-plugin") {
    console.log("注册预览（--dry-run 等价）：");
    const patch = reg.readPatch();
    const le = reg.ensureLoaderEntry(patch, m.install.loaderEntry.id, m.install.loaderEntry);
    const lb = reg.ensureLoopback(patch, m.ui.loopbackWhitelist || []);
    printPatchDiff(patch, le.text);
    if (lb.changed) console.log(`  browserAllowedLoopback: 将追加 ${m.ui.loopbackWhitelist?.join(", ")}`);
    else console.log("  browserAllowedLoopback: 已含，跳过");
  } else if (m.type === "provider") {
    console.log("provider 类型无需改 cordis.patch.yml；运行时靠 getCapability 解析。");
  }
}

async function cmdRegister(dir) {
  const { path: mpath, m } = readManifest(dir);
  const v = reg.validateManifest(m, dir);
  if (!v.ok) {
    console.error("清单校验失败：\n  " + v.errors.join("\n  "));
    if (!DRY) process.exit(1);
  }
  console.log(`注册 ${m.name || m.id} (${m.type})${DRY ? "  [dry-run]" : ""}`);

  // 1) provider：仅校验 + 解析可达性
  if (m.type === "provider") {
    const fn = await cap.getCapability(m.provides[0]);
    console.log(`  能力解析：${fn != null ? "OK (" + typeof fn + ")" : "未找到（但注册动作不依赖此步）"}`);
    if (DRY) return;
    // provider 无需写文件，仅记录清单已就位
    console.log("  provider 无需改动 cordis.patch.yml；完成。");
    return;
  }

  if (m.type !== "client-plugin") {
    console.log(`  类型 ${m.type} 暂无需注册动作。`);
    return;
  }

  // 2) client-plugin：复制包 + 写 Loader 条目 + 白名单 + 运行时 API
  const srcDir = resolve(dirnameSafe(mpath), ".");
  if (m.install?.copyTo && !DRY) {
    try {
      const dest = reg.copyPackage(srcDir, m.install.copyTo);
      console.log(`  已复制包 → ${dest}`);
    } catch (e) {
      console.error(`  复制包失败：${e.message}（继续，仅写配置）`);
    }
  }

  const patch = reg.readPatch();
  const le = reg.ensureLoaderEntry(patch, m.install.loaderEntry.id, m.install.loaderEntry);
  // 关键：必须在「已加 Loader 条目」的文本(le.text)之上再叠加回环白名单，
  // 不能写成 lb.changed ? lb.text : le.text —— 否则 lb 变动时 le 的 Loader 条目会整个丢失。
  const lb = reg.ensureLoopback(le.text, m.ui.loopbackWhitelist || []);
  const next = lb.text;
  const changed = le.changed || lb.changed;

  if (DRY) {
    printPatchDiff(patch, next);
    console.log("  [dry-run] 不写文件、不打 API。");
    return;
  }

  if (!changed) {
    console.log("  cordis.patch.yml: 无变化（已是最新，幂等跳过）");
  } else {
    const bak = reg.backupPatch();
    reg.writePatch(next);
    console.log(`  已写入 cordis.patch.yml（备份：${bak}）`);
  }

  // 3) 运行时生效：写入 patch 里的**完整**白名单（不是只写本插件的 host）
  //    因为 browserAllowedLoopback 是整串覆盖语义，只写自己会把别人的冲掉。
  const wantHosts = reg.parseLoopbackHosts(next);
  if (wantHosts.length) {
    console.log(`  打运行时 settings.update（完整白名单）+ 自检 probe：`);
    const r = await reg.applyLoopbackRuntime(wantHosts);
    if (!r.results.length) {
      console.log(`    ! ${r.reason || "未连上运行中的 dsh"}（配置已落盘，重启后生效）`);
    }
    for (const o of r.results)
      console.log(`    - ${o.host}: ${o.reachable ? "可达 ✓" : "不可达 ✗"} ${o.error || ""}`);
  }
  console.log("完成。侧边栏 → 🌐 浏览器 tab 输入插件 url 即可。");
}

async function cmdNew() {
  const type = subArgs[0];
  const name = subArgs[1];
  if (!type || !name) {
    console.error("用法：dsh new <type> <name> [--dir <path>] [--title <T>] [--url <U>] [--cap <C>] [--description <D>]");
    console.error("  type ∈ skill | client-plugin | provider | game");
    process.exit(1);
  }
  try {
    const { dir, files } = scaffold(type, name, {
      dir: flagVal("dir"),
      title: flagVal("title"),
      url: flagVal("url"),
      cap: flagVal("cap"),
      description: flagVal("description"),
    });
    console.log(`已生成 ${type} 插件骨架 → ${dir.replace(HOME, "~")}`);
    for (const f of files) console.log("  + " + f.replace(HOME, "~"));
    console.log("\n下一步：");
    if (type === "client-plugin")
      console.log(`  dsh register ${dir.replace(HOME, "~")} --dry-run   # 预览写入 cordis.patch.yml`);
    else if (type === "provider")
      console.log(`  dsh cap ${name.replace(/^dsh-/, "")}   # 验证能力可被 getCapability 解析`);
    else console.log(`  dsh validate   # 校验清单合规`);
  } catch (e) {
    console.error("生成失败：" + e.message);
    process.exit(1);
  }
}

async function cmdValidate() {
  const mans = cap.listManifests();
  let fail = 0;
  console.log(`校验 ${mans.length} 个已发现插件的 dsh.plugin.json：`);
  for (const x of mans) {
    const m = x.manifest;
    const v = reg.validateManifest(m, x.dir);
    if (!v.ok) fail++;
    console.log(
      `  ${v.ok ? "✓" : "✗"} ${m.name || m.id || "(无名)"}  [${m.type || "(native)"}]` +
        (v.ok ? "" : "  —— " + v.errors.join("; "))
    );
  }
  console.log(fail ? `\n${fail} 个不合规` : "\n全部合规 ✓");
  if (fail) process.exit(1);
}

/**
 * 体检：把「清单 → node_modules 实体 → cordis.patch.yml 启用条目 → 运行中进程」
 * 四段逐一对齐。只读，不改任何文件。
 * 退出码：有 FAIL 时为 1（可当 CI/脚本断言用）。
 */
async function cmdDoctor() {
  const wantRuntime = flags.has("--runtime");
  const asJson = flags.has("--json");
  const result = await runDoctor({ runtime: wantRuntime });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log("dsh 体检（只读）：");
    console.log(formatDoctor(result));
    if (!wantRuntime) {
      console.log("\n提示：加 --runtime 可顺带比对运行中进程的白名单（需 dsh 在跑）。");
    }
  }
  if (result.exitCode) process.exit(result.exitCode);
}

async function cmdUnregister(id) {
  if (!id) {
    console.error("用法：dsh unregister <id>");
    process.exit(1);
  }
  // 找插件的 loaderEntry
  const mans = cap.listManifests();
  const hit = mans.find((x) => (x.manifest.name || x.manifest.id) === id);
  if (!hit) {
    console.error(`未找到插件：${id}`);
    process.exit(1);
  }
  const entry = hit.manifest.install?.loaderEntry || { id, name: hit.manifest.name };
  const hosts = hit.manifest.ui?.loopbackWhitelist || [];
  const patch = reg.readPatch();
  const rm = reg.removeLoaderEntry(patch, entry.id, entry);
  let finalText = rm.text;
  let lbChanged = false;
  if (hosts.length) {
    const lb = reg.removeLoopback(finalText, hosts);
    finalText = lb.text;
    lbChanged = lb.changed;
  }
  const changed = rm.changed || lbChanged;
  if (DRY) {
    printPatchDiff(patch, finalText);
    console.log("  [dry-run] 不写文件。");
    return;
  }
  if (changed) {
    const bak = reg.backupPatch();
    reg.writePatch(finalText);
    console.log(
      `  已摘除 ${id} 的 Loader 条目${hosts.length ? " + 回环白名单 " + hosts.join(",") : ""}（备份：${bak}）。`
    );
  } else {
    console.log("  cordis.patch.yml 里没有该插件的注册块 / 回环白名单（已摘除或本就无）。");
  }

  // 同步运行态：期望值 = 文件里剩下的**完整**白名单。
  // 这一步同时回收「文件已清、进程还留着」的残留（demo-panel 那次就是这种半清状态）。
  const want = reg.parseLoopbackHosts(finalText);
  const r = await reg.applyLoopbackRuntime(want, { probe: false });
  if (r.synced) {
    console.log(`  运行态白名单已同步为：${want.join(", ") || "（空）"}`);
  } else {
    console.log(`  ! 运行态未同步：${r.reason}（文件已落盘，重启 dsh 后自动生效）`);
  }
}

function dirnameSafe(p) {
  return p.replace(/\/dsh\.plugin\.json$/, "");
}

async function main() {
  switch (cmd) {
    case "list":
      await cmdList();
      break;
    case "cap":
    case "resolve":
      await cmdCap(arg);
      break;
    case "check":
      if (!arg) return console.error("用法：dsh check <dir>");
      await cmdCheck(arg);
      break;
    case "register":
      if (!arg) return console.error("用法：dsh register <dir> [--dry-run]");
      await cmdRegister(arg);
      break;
    case "unregister":
      await cmdUnregister(arg);
      break;
    case "new":
      await cmdNew();
      break;
    case "validate":
      await cmdValidate();
      break;
    case "doctor":
      await cmdDoctor();
      break;
    default:
      console.log(`dsh 接口 CLI
  dsh list                                  列出插件 + 能力
  dsh cap [name]                            列出能力 / 解析某个能力
  dsh check <dir>                           校验清单 + 预览注册
  dsh register <dir> [--dry-run]            注册插件
  dsh unregister <id>                       摘除注册
  dsh new <type> <name> [--dir ...]         脚手架生成新插件（skill/client-plugin/provider/game）
  dsh validate                              校验所有已发现插件的清单
  dsh doctor [--runtime] [--json]           整体一致性体检（选项 --runtime 需 dsh 在跑）`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
