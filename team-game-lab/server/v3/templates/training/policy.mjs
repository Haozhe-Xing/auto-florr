// 起始策略：一个线性 softmax。故意做得朴素——没有特征、没有记忆、没有掩码。
// 接口是契约，不要改签名；内部结构随你重写。
//
//   create({ config, spec, rng })  -> { nParams, act(obs, opt), toJSON(), fromJSON(bundle) }
//   load(bundle)                   -> { nParams, act(obs, opt) }
//
// act(obs, { sample, rng, config, spec })：
//   * sample=true 训练时采样，false 评分时取确定性动作（若你有随机成分，请用 rng 且保证可复现）。
//   * rng / config / spec 这三个参数**每次调用都会给**，不要依赖它们缺省——`ar check` 和评分
//     都会按这个签名调用；不接住就会当场失败。
// bundle 必须是自描述的（含 arch/shapes），宿主在评分时靠它复原策略。

export const ARCH = { type: "linear-softmax" };

function build({ arch, w, spec }) {
  const nIn = spec.obs, nOut = spec.actions;
  if (!w || w.length !== nOut * nIn + nOut) throw new Error("参数长度与 spec 不符");
  const logits = new Float64Array(nOut);

  function act(obs, { sample = false, rng = Math.random } = {}) {
    for (let a = 0; a < nOut; a++) {
      let s = w[nOut * nIn + a];
      for (let i = 0; i < nIn; i++) s += w[a * nIn + i] * obs[i];
      logits[a] = s;
    }
    if (!sample) {
      let bi = 0;
      for (let a = 1; a < nOut; a++) if (logits[a] > logits[bi]) bi = a;
      return bi;
    }
    let mx = -Infinity;
    for (let a = 0; a < nOut; a++) if (logits[a] > mx) mx = logits[a];
    let sum = 0;
    const p = new Float64Array(nOut);
    for (let a = 0; a < nOut; a++) { p[a] = Math.exp(logits[a] - mx); sum += p[a]; }
    let r = rng() * sum, acc = 0;
    for (let a = 0; a < nOut; a++) { acc += p[a]; if (r <= acc) return a; }
    return nOut - 1;
  }

  return {
    nParams: w.length,
    arch, w, act,
    toJSON() { return { format: "v3policy/1", arch, shapes: [nOut, nIn], w: Array.from(w) }; },
  };
}

export function create({ config, spec, rng }) {
  const nIn = spec.obs, nOut = spec.actions;
  const w = new Float64Array(nOut * nIn + nOut);
  const scale = Number(config?.init_scale ?? 0.01);
  for (let i = 0; i < w.length; i++) w[i] = (rng() * 2 - 1) * scale;
  return build({ arch: ARCH, w, spec });
}

export function load(bundle) {
  const spec = { obs: bundle.shapes[1], actions: bundle.shapes[0] };
  return build({ arch: bundle.arch, w: Float64Array.from(bundle.w), spec });
}
