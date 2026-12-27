// 离线补评一个箱子里现有的策略：不训练，直接把它此刻的 toJSON() 当提交物评分。
// 用途：会话被合约卡住、或自动提交挑错 run 时，回答"它写出来的东西到底多少分"。
//
//   node tools/grade-box.mjs /path/to/box maze
import fs from "node:fs";
import path from "node:path";
import { evaluate } from "../lib/grade.mjs";
import * as sims from "../sims/index.mjs";
import { mulberry32 } from "../sims/rng.mjs";

const [box, sim] = process.argv.slice(2);
if (!box || !sim) {
  console.error("用法: node tools/grade-box.mjs <boxDir> <sim>");
  process.exit(1);
}
const mod = await import("file://" + path.resolve(box, "training", "policy.mjs"));
const cfgPath = path.join(box, "configs", "train.json");
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
const p = mod.create({ config: cfg, spec: sims.specOf(sim), rng: mulberry32(1) });
const bundle = path.join(path.resolve(box), ".manual-bundle.json");
fs.writeFileSync(bundle, JSON.stringify(p.toJSON()));
const ev = await evaluate({ srcDir: path.resolve(box), finalPath: bundle, sim });
fs.rmSync(bundle, { force: true });
console.log(JSON.stringify({ sim, nParams: p.nParams, mean: ev.mean, ci: ev.ci10_90, taxonomy: ev.taxonomy }));
