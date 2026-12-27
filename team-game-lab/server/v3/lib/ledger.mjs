// 预算账本。只由 host 读写，放在 box 之外。
// 规则照 Game Autoresearch Bench：任何一次被启动的 run 都按其申请秒数全额计费，
// 失败不退；排队/被拒的 0 秒。写盘用 tmp+rename，避免半截文件。
import fs from "node:fs";
import path from "node:path";

export function openLedger(file) {
  const load = () => JSON.parse(fs.readFileSync(file, "utf8"));
  let d = load();

  const save = () => {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
    fs.renameSync(tmp, file);
  };

  return {
    get data() { return d; },
    get total() { return d.totalSeconds; },
    get spent() { return d.entries.reduce((s, e) => s + e.seconds, 0); },
    get remaining() { return Math.max(0, d.totalSeconds - this.spent); },
    charge(seconds, reason, extra = {}) {
      const e = { at: new Date().toISOString(), seconds: Math.round(seconds * 10) / 10, reason, ...extra };
      d.entries.push(e);
      save();
      return e;
    },
    /** 早退闸：把预算花完才算做完研究，而不是"聊完就算"。 */
    earlyFinalizeBlock() {
      const rem = this.remaining;
      const minRun = d.minRunSeconds;
      if (rem > 0.1 * d.totalSeconds && rem >= minRun) {
        return `还有 ${rem.toFixed(0)}s 可用（总量 ${d.totalSeconds}s），先把它花掉：至少还能跑一次 ${minRun}s 的实验。`;
      }
      return null;
    },
    setFlag(k, v) { d[k] = v; save(); },
    resolveRun(name, extra = {}) {
      const r = d.runs.find((x) => x.name === name);
      if (!r) return null;
      Object.assign(r, { state: "resolved", ...extra });
      save();
      return r;
    },
    addRun(run) { d.runs.push(run); save(); return run; },
    updateRun(name, patch) {
      const r = d.runs.find((x) => x.name === name);
      if (!r) return null;
      Object.assign(r, patch); save(); return r;
    },
  };
}

export function initLedger(file, { totalSeconds, minRunSeconds, wallSeconds, sim, variant }) {
  const d = {
    schema: 1,
    sim, variant,
    totalSeconds,
    minRunSeconds,
    wallSeconds,
    startedAt: new Date().toISOString(),
    entries: [],
    runs: [],
    submission: null,
    submittedAt: null,
    finalizedAt: null,
    autoSubmitted: false,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  return openLedger(file);
}
