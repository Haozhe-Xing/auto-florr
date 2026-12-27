import AppKit

// Display the active actor's first-person frames without another connection to the game.
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let root = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".dsh/team-game/mc-view")
let frame = root.appendingPathComponent("A.png")
let bounds = NSScreen.main?.visibleFrame ?? NSRect(x: 0,y: 0,width: 1280,height: 800)
let width = min(1120, bounds.width * 0.83, bounds.height * 1.44)
let window = NSWindow(contentRect: NSRect(x:0,y:0,width:width,height:width*9/16),
                      styleMask:[.titled,.closable,.miniaturizable,.resizable], backing:.buffered, defer:false)
let image = NSImageView()
image.imageScaling = .scaleProportionallyUpOrDown
window.contentView = image
window.backgroundColor = .black
window.contentAspectRatio = NSSize(width:16,height:9)
window.isReleasedWhenClosed = false
window.collectionBehavior = [.moveToActiveSpace, .fullScreenPrimary]
var last = Date.distantPast
func update() {
    let attrs = try? FileManager.default.attributesOfItem(atPath:frame.path)
    if let stamp = attrs?[.modificationDate] as? Date, stamp != last,
       let data = try? Data(contentsOf:frame), let picture = NSImage(data:data) {
        image.image = picture
        last = stamp
    }
    let age = Int(-last.timeIntervalSinceNow)
    let state = (try? String(contentsOf:root.appendingPathComponent("A.txt"),encoding:.utf8)) ?? ""
    let time = age>60 ? "等待新画面" : "\(max(0,age)) 秒前更新"
    window.title = "Minecraft   ·   AutoTeam_A   ·   第一人称监看     \(state)     \(time)"
}
class Delegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
let delegate = Delegate()
app.delegate = delegate
window.center()
update()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps:true)
let timer = Timer(timeInterval:0.4,repeats:true) { _ in update() }
RunLoop.main.add(timer, forMode:.common)
app.run()
