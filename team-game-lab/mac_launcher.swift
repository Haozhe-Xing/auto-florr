// AutoPlay 原生 macOS 启动器：NSWindow + WKWebView，零 Chrome 依赖。
// 负责：主窗口加载本地 webui_server、原生置顶浮窗、与主页面 JS 双向通信、退出时通知后端。
import Cocoa
import WebKit

let BASE_URL = "http://127.0.0.1:8791"

// 主页面 -> 原生：开/关浮窗
class NativeBridge: NSObject, WKScriptMessageHandler {
    weak var owner: AppDelegate?
    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        switch action {
        case "floatOpen":  owner?.openFloat()
        case "floatClose": owner?.closeFloat()
        case "focusMain":  owner?.focusMain()
        default: break
        }
    }
}

// 浮窗页面 -> 原生：关闭 / 拖动
class FloatBridge: NSObject, WKScriptMessageHandler {
    weak var owner: AppDelegate?
    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        switch action {
        case "close":
            owner?.closeFloat()
        case "move":
            let dx = body["dx"] as? CGFloat ?? 0
            let dy = body["dy"] as? CGFloat ?? 0
            owner?.moveFloat(dx: dx, dy: dy)
        case "focusMain":
            owner?.focusMain()
        default: break
        }
    }
}

class AppDelegate: NSObject, NSApplicationDelegate {
    private var mainWindow: NSWindow!
    private var mainWebView: WKWebView!
    private var floatWindow: NSWindow?
    private let bridge = NativeBridge()
    private let floatBridge = FloatBridge()

    func applicationDidFinishLaunching(_ notification: Notification) {
        bridge.owner = self
        floatBridge.owner = self

        let cc = WKUserContentController()
        cc.add(bridge, name: "autoplay")
        let cfg = WKWebViewConfiguration()
        cfg.userContentController = cc

        let rect = NSRect(x: 0, y: 0, width: 1360, height: 900)
        mainWindow = NSWindow(contentRect: rect,
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        mainWindow.title = "AutoPlay"
        mainWindow.titlebarAppearsTransparent = true
        mainWindow.titleVisibility = .hidden
        mainWindow.minSize = NSSize(width: 900, height: 620)

        mainWebView = WKWebView(frame: mainWindow.contentView!.bounds, configuration: cfg)
        mainWebView.autoresizingMask = [.width, .height]
        mainWindow.contentView = mainWebView
        mainWindow.center()
        mainWindow.makeKeyAndOrderFront(nil)

        load(BASE_URL + "/", into: mainWebView)
    }

    private func load(_ url: String, into webView: WKWebView) {
        guard let u = URL(string: url) else { return }
        webView.load(URLRequest(url: u))
    }

    // MARK: 原生浮窗
    func openFloat() {
        if let fw = floatWindow, fw.isVisible {
            fw.makeKeyAndOrderFront(nil)
            return
        }
        let rect = NSRect(x: 80, y: 80, width: 320, height: 360)
        let fw = NSWindow(contentRect: rect,
                          styleMask: [.borderless],
                          backing: .buffered, defer: false)
        fw.level = .floating
        fw.isMovableByWindowBackground = false
        fw.backgroundColor = .clear
        fw.isOpaque = false
        fw.hasShadow = true

        let fcc = WKUserContentController()
        fcc.add(floatBridge, name: "autofloat")
        let fcfg = WKWebViewConfiguration()
        fcfg.userContentController = fcc
        let wv = WKWebView(frame: fw.contentRect(forFrameRect: fw.frame), configuration: fcfg)
        wv.autoresizingMask = [.width, .height]
        wv.setValue(false, forKey: "drawsBackground")
        fw.contentView = wv

        load(BASE_URL + "/float.html", into: wv)
        fw.makeKeyAndOrderFront(nil)
        floatWindow = fw
        notifyMainFloat(true)
    }

    func closeFloat() {
        floatWindow?.close()
        floatWindow = nil
        notifyMainFloat(false)
    }

    func moveFloat(dx: CGFloat, dy: CGFloat) {
        guard let fw = floatWindow else { return }
        var f = fw.frame
        // WKWebView 坐标原点在左上，NSWindow 在左下：dy 取反
        f.origin.x += dx
        f.origin.y -= dy
        fw.setFrame(f, display: true)
    }

    func focusMain() {
        mainWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // 通知主页面浮窗开关状态，保持按钮高亮同步
    private func notifyMainFloat(_ open: Bool) {
        let js = "window.__nativeFloat && window.__nativeFloat(\(open ? "true" : "false"))"
        mainWebView.evaluateJavaScript(js, completionHandler: nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // 关窗即停服务：POST /api/shutdown，短超时避免卡住退出
        if let u = URL(string: BASE_URL + "/api/shutdown") {
            var req = URLRequest(url: u)
            req.httpMethod = "POST"
            let sem = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: req) { _, _, _ in sem.signal() }.resume()
            _ = sem.wait(timeout: .now() + 1.0)
        }
        return .terminateNow
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
