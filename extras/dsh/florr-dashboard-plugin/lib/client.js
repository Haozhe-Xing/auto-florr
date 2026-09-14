// dsh-florr-dashboard — client (renderer) side.
//
// Registers a pinned sidebar tab "挂机面板" that renders the florr.io autoplay live
// dashboard (http://127.0.0.1:8787/) inside an <iframe>.
//
// Why an <iframe> with `allow-scripts allow-same-origin`:
//   - the dashboard page detects being inside an iframe (window.self !== window.top) and
//     automatically switches to its compact "侧边栏预览" layout, so it fits the narrow
//     sidebar without any extra CSS here.
//   - `allow-same-origin` keeps the iframe's real origin (127.0.0.1:8787) instead of
//     forcing an opaque origin, so the page's fetch('/api/state') is same-origin and needs
//     no CORS dance. (The dashboard still ships the CORS header as a belt-and-braces.)
//   - the loopback address must still be in better-sidebar's browserAllowedLoopback
//     whitelist, which sidebar.sh sets.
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

        function apply(ctx) {
            if (!ctx || !ctx.betterSidebar || typeof ctx.betterSidebar.registerTab !== "function") return;
            ctx.betterSidebar.registerTab({
                id: "florr-dashboard",
                title: "挂机面板",
                single: true,
                order: 50,
                component: function (props) {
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
