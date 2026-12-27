// 网关客户端（v3 自用）。显式给 max_tokens —— 写代码不是写摘要，220 token 不够。
import fs from "node:fs";
import http from "node:http";

const KEY = (() => {
  try {
    const m = fs.readFileSync("__HOME__/.dsh/florr-autoplay.env", "utf8").match(/^LOCAL_API_KEY=(.+)$/m);
    return m ? m[1].trim() : "";
  } catch { return ""; }
})();

export const MODEL = process.env.V3_MODEL || "qwen3.8-flash-next";

export function chat({ messages, max_tokens = 2600, temperature = 0.2, timeout = 300000, retries = 4 }) {
  return new Promise((resolve, reject) => {
    const fire = (n) => {
      const payload = Buffer.from(JSON.stringify({ model: MODEL, messages, max_tokens, temperature }), "utf8");
      const t0 = Date.now();
      const req = http.request({
        host: "127.0.0.1", port: 3000, path: "/v1/chat/completions", method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
          ...(KEY ? { Authorization: "Bearer " + KEY } : {}),
        },
      }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            const msg = `HTTP ${res.statusCode}: ${d.slice(0, 200)}`;
            if (res.statusCode >= 500 && n < retries) return void setTimeout(() => fire(n + 1), 5000 * (n + 1));
            return reject(Object.assign(new Error(msg), { status: res.statusCode }));
          }
          try {
            const j = JSON.parse(d);
            resolve({ text: j?.choices?.[0]?.message?.content ?? "", usage: j?.usage ?? null, ms: Date.now() - t0 });
          } catch {
            if (n < retries) return void setTimeout(() => fire(n + 1), 1500);
            reject(new Error("bad json: " + d.slice(0, 200)));
          }
        });
      });
      req.on("error", (e) => {
        if (n < retries) return void setTimeout(() => fire(n + 1), 4000 * (n + 1));
        reject(e);
      });
      req.setTimeout(timeout, () => req.destroy(new Error("gateway timeout")));
      req.write(payload);
      req.end();
    };
    fire(0);
  });
}

/** 从模型输出里抠 JSON。写代码时正文可能带引号，所以先试 ```json 围栏，再试首尾花括号。 */
export function parseJSON(text) {
  const s = String(text ?? "").trim();
  const tries = [];
  const f = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (f) tries.push(f[1].trim());
  tries.push(s);
  const m = s.match(/\{[\s\S]*\}/);
  if (m) tries.push(m[0]);
  for (const t of tries) {
    for (const cand of [t, t.replace(/,\s*([}\]])/g, "$1")]) {
      try { return JSON.parse(cand); } catch {}
    }
  }
  return null;
}
