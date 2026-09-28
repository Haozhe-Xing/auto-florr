// dsh-florr-dashboard — client (renderer) side.
//
// Registers a pinned sidebar tab "挂机面板" that renders the florr.io autoplay live
// dashboard (http://127.0.0.1:8787/) inside an <iframe>.
//
// Why an <iframe> with `allow-scripts allow-same-origin`:
//   - the dashboard page detects being inside an iframe (window.self !== window.top) and
//     switches to its compact "侧边栏预览" layout, so it fits the narrow sidebar without
//     any extra CSS here.
//   - `allow-same-origin` keeps the iframe's real origin (127.0.0.1:8787) instead of
//     forcing an opaque origin, so the page's fetch('/api/state') is same-origin.
//
// The tab does NOT need better-sidebar's `browserAllowedLoopback` whitelist: that setting
// only governs the built-in **browser** tab's address bar. This tab mounts its own iframe,
// so the panel renders even with an empty allowlist. (sidebar.sh still writes the allowlist
// because it also documents the manual "browser tab + type the URL" path.)
//
// Liveness probe: the dashboard ships `Access-Control-Allow-Origin: *`, so the PARENT page
// (127.0.0.1:3080) can fetch /api/state cross-origin. We use that to tell "panel not
// running" apart from "panel loaded but blank" — otherwise a dead panel is an unexplained
// white rectangle.
window.__ModuleLoader__.load({
    id: "dsh-florr-dashboard",
    factory: (require) => {
        var module = { exports: {} };
        var exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
        //#region src/client/index.js
        var React = require("react");
        var inject = ["betterSidebar"];
        var DASHBOARD_URL = "http://127.0.0.1:8787/";
        var PROBE_URL = DASHBOARD_URL + "api/state";

        // 面板活着 = true / 死了 = false / 还没探过 = null。
        // 活着时 15s 探一次（省事），死了 5s 探一次（快点恢复）。
        function useReachable(url, nonce) {
            var pair = React.useState(null);
            var up = pair[0];
            var setUp = pair[1];
            React.useEffect(function () {
                var cancelled = false;
                var timer = null;
                function probe() {
                    var okFlag = false;
                    Promise.resolve()
                        .then(function () {
                            return fetch(url + (url.indexOf("?") < 0 ? "?" : "&") + "_=" + Date.now(), { cache: "no-store" });
                        })
                        .then(function (r) {
                            okFlag = !!(r && r.ok);
                        })
                        .catch(function () {
                            okFlag = false;
                        })
                        .then(function () {
                            if (cancelled) return;
                            setUp(okFlag);
                            timer = setTimeout(probe, okFlag ? 15000 : 5000);
                        });
                }
                probe();
                return function () {
                    cancelled = true;
                    if (timer) clearTimeout(timer);
                };
            }, [url, nonce]);
            return [up, setUp];
        }

        var box = {
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "10px",
            padding: "20px",
            boxSizing: "border-box",
            textAlign: "center",
            background: "var(--bg, #f6f7f9)",
            color: "var(--text, #1b1f24)",
            font: "13px/1.7 -apple-system, \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
        };
        var code = {
            background: "rgba(127,127,127,.14)",
            border: "1px solid rgba(127,127,127,.28)",
            borderRadius: "5px",
            padding: "1px 6px",
            fontSize: "12px"
        };

        function apply(ctx) {
            if (!ctx || !ctx.betterSidebar || typeof ctx.betterSidebar.registerTab !== "function") return;
            ctx.betterSidebar.registerTab({
                id: "florr-dashboard",
                title: "挂机面板",
                single: true,
                order: 50,
                component: function () {
                    var noncePair = React.useState(0);
                    var nonce = noncePair[0];
                    var setNonce = noncePair[1];
                    var reach = useReachable(PROBE_URL, nonce);
                    var up = reach[0];
                    var setUp = reach[1];

                    // 明确探到「没在跑」才出提示；首次探测前先渲染 iframe，避免闪一下。
                    if (up === false) {
                        return React.createElement("div", { style: box },
                            React.createElement("div", { style: { fontSize: "14px", fontWeight: 600 } }, "挂机面板没在跑"),
                            React.createElement("div", { style: { color: "var(--dim, #6b7280)", fontSize: "12px" } },
                                "先起面板：",
                                React.createElement("code", { style: code }, "sidebar.sh"),
                                " 或 ",
                                React.createElement("code", { style: code }, "dashboard.sh florr.io"),
                                "，起来后这个 tab 会自动连上（每 5 秒重试）。"),
                            React.createElement("button", {
                                style: {
                                    border: "1px solid rgba(127,127,127,.35)",
                                    background: "transparent",
                                    color: "inherit",
                                    borderRadius: "6px",
                                    padding: "4px 12px",
                                    fontSize: "12px",
                                    cursor: "pointer"
                                },
                                onClick: function () {
                                    setUp(null);
                                    setNonce(nonce + 1);
                                }
                            }, "立即重试"));
                    }

                    return React.createElement("iframe", {
                        src: DASHBOARD_URL,
                        sandbox: "allow-scripts allow-same-origin",
                        style: { width: "100%", height: "100%", border: "0", background: "#fff", display: "block" }
                    });
                }
            });
        }

        var name = "dsh-florr-dashboard";
        //#endregion
        exports.apply = apply;
        exports.inject = inject;
        exports.name = name;
        return module.exports;
    }
});
