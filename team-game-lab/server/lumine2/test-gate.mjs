// 门禁零 token 单测：node test-gate.mjs
import { evaluateReady, makeStableGate, DEFAULT_READY } from "./gate.mjs";

let pass = 0, fail = 0;
const ok = (n, c, e = "") => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, e)); };

const playing = { text: "Score 120 | Ammo 30", canvas: 1, hash: "a1", prevHash: "b2" };
const loading = { text: "正在炒蛋…", canvas: 1, hash: "a1", prevHash: "b2" };
const menu = { text: "Play Now", canvas: 0, hash: "a1", prevHash: "b2" };

ok("playing passes", evaluateReady(playing).ready);
ok("loading rejected", !evaluateReady(loading).ready && evaluateReady(loading).reason.includes("loading-text"));
ok("no canvas rejected", !evaluateReady(menu).ready);
ok("static frame rejected", !evaluateReady({ ...playing, hash: "a1", prevHash: "a1" }).ready);
ok("textHas enforced", !evaluateReady(playing, { textHas: ["WASD|ammo"] }).ready === false);
ok("textHas mismatch rejected", !evaluateReady(playing, { textHas: ["Boss"] }).ready);
ok("disabled always passes", evaluateReady(loading, { enabled: false }).ready);

const st = makeStableGate({ stableFrames: 2 });
ok("streak 1 not enough", !st(playing).ready);
ok("streak 2 passes", st({ ...playing, hash: "b2", prevHash: "a1" }).ready);
ok("streak reset on loading", !st(loading).ready);
ok("streak rebuild needs 2 again", !st({ ...playing, hash: "c3", prevHash: "b2" }).ready);
ok("streak rebuilds", st({ ...playing, hash: "d4", prevHash: "c3" }).ready);

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
