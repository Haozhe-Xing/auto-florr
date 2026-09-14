// dsh-florr-dashboard — server side of the sidebar dashboard tab.
//
// The actual tab UI lives in lib/client.js (it runs in the Electron renderer and
// calls ctx.betterSidebar.registerTab). The server side is intentionally thin:
// starting the panel + opening the loopback whitelist is handled by the dsh skill's
// `sidebar.sh` (which calls the local dashboard + _allow_loopback.py), so we don't
// duplicate that logic or couple this plugin to the skill's script paths.
//
// A Cordis plugin just needs an exported `apply(ctx)`. Keeping it a no-op is fine —
// the plugin is "loaded" the moment its config entry (from cordis.patch.yml) is merged,
// and the renderer registers the tab.
export function apply(ctx) {
    // intentionally empty: tab registration is client-side
}
