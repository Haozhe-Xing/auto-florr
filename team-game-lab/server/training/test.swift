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
        case "titleBounds":
            guard message.frameInfo.isMainFrame,
                  let width = body["width"] as? CGFloat,
                  let height = body["height"] as? CGFloat else { return }
            owner?.setTitleBounds(width, height)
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
            // 兼容旧版相对增量协议（已弃用，拖动改用 dragStart/dragMove/dragEnd 绝对定位）
            let dx = body["dx"] as? CGFloat ?? 0
            let dy = body["dy"] as? CGFloat ?? 0
            owner?.moveFloat(dx: dx, dy: dy)
        case "dragStart":
            owner?.dragStartFloat()
        case "dragMove":
            owner?.dragMoveFloat()
        case "dragEnd":
            owner?.dragEndFloat()
        case "focusMain":
            owner?.focusMain()
        default: break
        }
    }
}

// WKWebView consumes mouse-down events. Start AppKit dragging before dispatch.
final class MainWindow: NSWindow {
    var dragArea = NSRect.zero
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, !styleMask.contains(.fullScreen),
           let view = contentView, !event.modifierFlags.contains(.control) {
            let p = view.convert(event.locationInWindow, from: nil)
            let top = view.isFlipped ? p.y : view.bounds.height - p.y
            if dragArea.contains(NSPoint(x: p.x, y: top)) {
                if event.clickCount == 2 { performZoom(nil) }
                else { print("drag hit") }
                return
            }
        }
        super.sendEvent(event)
    }
}

class AppDelegate: NSObject, NSApplicationDelegate {
    private var mainWindow: MainWindow!
    private var mainWebView: WKWebView!
    private var floatWindow: NSWindow?
    private let bridge = NativeBridge()
    private let floatBridge = FloatBridge()

    func setTitleBounds(_ width: CGFloat, _ height: CGFloat) {
        mainWindow.dragArea = NSRect(x: 86, y: 3, width: max(0, width - 86),
                                    height: max(0, min(80, height) - 3))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        bridge.owner = self
        floatBridge.owner = self

        let cc = WKUserContentController()
        cc.add(bridge, name: "autoplay")
        let titleScript = """
        (() => {
            const bar = document.querySelector('.topbar')
            const controls = bar?.querySelector('.topbar-right')
            if (!controls) return
            bar.style.paddingLeft = '100px'
            bar.style.webkitUserSelect = 'none'
            const report = () => window.webkit.messageHandlers.autoplay.postMessage({
                action: 'titleBounds', width: controls.getBoundingClientRect().left,
                height: bar.getBoundingClientRect().bottom
            })
            const observer = new ResizeObserver(report)
            observer.observe(bar)
            observer.observe(controls)
            window.addEventListener('resize', report)
            report()
        })()
        """
        cc.addUserScript(WKUserScript(source: titleScript, injectionTime: .atDocumentEnd,
                                      forMainFrameOnly: true))
        let cfg = WKWebViewConfiguration()
        cfg.userContentController = cc

        let rect = NSRect(x: 0, y: 0, width: 1360, height: 900)
        mainWindow = MainWindow(contentRect: rect,
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        mainWindow.title = "AutoPlay"
        mainWindow.titlebarAppearsTransparent = true
        mainWindow.titleVisibility = .hidden
        mainWindow.minSize = NSSize(width: 900, height: 620)
        // 由 ARC 持有强引用；不交给 NSWindow 关闭时自动 release，避免二次释放崩溃
        mainWindow.isReleasedWhenClosed = false

        mainWebView = WKWebView(frame: mainWindow.contentView!.bounds, configuration: cfg)
        mainWebView.autoresizingMask = [.width, .height]
        mainWindow.contentView = mainWebView
        mainWindow.center()
        

        load(BASE_URL + "/", into: mainWebView)
        DispatchQueue.main.asyncAfter(deadline:.now()+3) {
            let win=self.mainWindow!
            let area=win.dragArea
            print("area",area)
            let frame=win.standardWindowButton(.zoomButton)!.convert(win.standardWindowButton(.zoomButton)!.bounds,to:nil)
            print("zoom right",frame.maxX)
            self.mainWebView.evaluateJavaScript("[document.querySelector('.brand').getBoundingClientRect().left, document.querySelector('.topbar-right').getBoundingClientRect().left]") { result,err in
                guard let v=result as? [Double] else {exit(2)}
                print("brand and tools",v)
                guard v[0]>frame.maxX, area.minX>frame.maxX, abs(area.maxX-v[1])<1, area.contains(NSPoint(x:400,y:35)) else {exit(3)}
                win.sendEvent(NSEvent.mouseEvent(with:.leftMouseDown,location:NSPoint(x:400,y:win.frame.height-35),modifierFlags:[],timestamp:0,windowNumber:win.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!)
                exit(0)
            }
        }
    }

    private func load(_ url: String, into webView: WKWebView) {
        guard let u = URL(string: url) else { return }
        webView.load(URLRequest(url: u))
    }

    // MARK: 原生浮窗
    func openFloat() {
        if let fw = floatWindow, fw.isVisible {
            // 若此前点过「回主界面」（浮窗让位为普通层级），重开时恢复置顶
            fw.level = .floating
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
        // 关键：程序化创建的 NSWindow 默认 isReleasedWhenClosed=true，
        // close() 会自动 release 一次，随后 ARC 强引用置 nil 再释放一次 → SIGSEGV。
        fw.isReleasedWhenClosed = false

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
        if let fw = floatWindow {
            // 先摘掉强引用再关闭，双保险防止关闭回调里二次释放
            floatWindow = nil
            dragOffset = nil
            fw.isReleasedWhenClosed = false
            fw.orderOut(nil)
            fw.close()
        }
        notifyMainFloat(false)
    }

    // 拖动：用全局鼠标位置定位窗口，避免拖动中窗口跟着鼠标移动导致 clientX 抖动/回弹
    private var dragOffset: NSPoint?

    func dragStartFloat() {
        guard let fw = floatWindow else { return }
        let m = NSEvent.mouseLocation
        dragOffset = NSPoint(x: m.x - fw.frame.origin.x, y: m.y - fw.frame.origin.y)
    }

    func dragMoveFloat() {
        guard let fw = floatWindow, let off = dragOffset else { return }
        let m = NSEvent.mouseLocation
        fw.setFrameOrigin(NSPoint(x: m.x - off.x, y: m.y - off.y))
    }

    func dragEndFloat() {
        dragOffset = nil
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
        // 主窗可能被关过（浮窗还在时应用不退出），先确保窗口可重新显示
        if mainWindow.isMiniaturized { mainWindow.deminiaturize(nil) }
        // 浮窗 level=.floating 会恒盖在主窗之上：点「回主界面」时让浮窗退出置顶并退到主窗后，
        // 主窗才真正可见可操作；再次点顶栏浮窗按钮会把浮窗重新置顶。
        if let fw = floatWindow {
            fw.level = .normal
            fw.orderBack(nil)
        }
        
        NSApp.activate(ignoringOtherApps: true)
        mainWebView.evaluateJavaScript(
            "window.__nativeFocus && window.__nativeFocus()", completionHandler: nil)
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

app.run()
