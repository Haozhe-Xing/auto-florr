// 脚本研究者：不思考，只按最朴素的顺序把流程走一遍。
// 它的用途是证明 harness 是通的，同时充当"起点 + 没有研究"的对照基线。
import { sh } from "../lib/sh.mjs";

export async function scriptedResearcher({ box, budget, log = () => {} }) {
  const steps = [];
  const go = async (cmd) => {
    const r = await sh(box, cmd, { timeout: 320000 });
    const out = (r.stdout + r.stderr).trim();
    steps.push({ cmd, code: r.code, out: out.slice(0, 400) });
    log(`$ ${cmd}\n${out.slice(0, 600)}`);
    return out;
  };

  await go("ar budget");
  await go("ar check");
  await go("ar run smoke1 --seconds 6 --config configs/smoke.json && ar wait smoke1");
  await go("ar eval smoke1");
  const rest = Math.max(10, Math.floor(budget) - 8);
  await go(`ar run main --seconds ${rest} && ar wait main`);
  await go("ar eval main");
  await go("ar submit main");
  await go("ar finalize");
  return { steps };
}
