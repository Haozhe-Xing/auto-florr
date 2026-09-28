// dsh-florr-dashboard —— Node 侧（服务端）。
//
// 真正的 tab UI 在 lib/client.js：它跑在渲染进程里，调
// ctx.betterSidebar.registerTab 注册「挂机面板」。服务端这一半刻意做空 ——
// 拉起面板进程 + 开回环白名单由 dsh 技能的 sidebar.sh 负责，这里不重复那套逻辑，
// 也不想让本插件耦合到技能脚本的路径上。
//
// cordis 插件只要导出 apply(ctx) 就算合法；空实现完全没问题 ——
// cordis.patch.yml 里的条目一被合并，插件就算「已加载」，渲染侧随即注册 tab。
export function apply(ctx) {
    // 刻意留空：tab 注册发生在客户端
}
