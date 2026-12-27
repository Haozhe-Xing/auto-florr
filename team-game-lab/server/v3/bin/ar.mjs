#!/usr/bin/env node
// ar：箱子里的客户端。它不碰账本，只把请求丢进 .ar/requests 并等 .ar/replies。
// 这样账本、runs、私有种子全都留在 host 侧，研究者够不到。
import fs from "node:fs";
import path from "node:path";

const box = process.cwd();
const qdir = path.join(box, ".ar", "requests");
const rdir = path.join(box, ".ar", "replies");
const argv = process.argv.slice(2);

if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
  console.log(`用法：ar <命令> [参数]
  budget / status / check
  run NAME --seconds S [--config configs/smoke.json]
  wait [NAME] [--timeout S] / log NAME [--tail N] / stop NAME
  eval NAME / submit [NAME] / finalize`);
  process.exit(0);
}

const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
fs.writeFileSync(path.join(qdir, `${id}.json`), JSON.stringify({ id, argv, cwd: box }));

// 同步轮询：这个进程除了等回复什么都不做
const deadline = Date.now() + 1000 * 60 * 30;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (Date.now() < deadline) {
  const rep = path.join(rdir, `${id}.json`);
  if (fs.existsSync(rep)) {
    let r;
    try { r = JSON.parse(fs.readFileSync(rep, "utf8")); } catch { sleep(30); continue; }
    fs.rmSync(rep, { force: true });
    if (r.out) process.stdout.write(r.out.endsWith("\n") ? r.out : r.out + "\n");
    if (r.err) process.stderr.write(r.err.endsWith("\n") ? r.err : r.err + "\n");
    process.exit(r.code ?? 0);
  }
  sleep(50);
}
console.error("ar: 宿主 {超时}");
process.exit(2);
