import AppKit

// A read-only viewer. Rendering and inventory both come from the same actor.
let home = FileManager.default.homeDirectoryForCurrentUser
let root = home.appendingPathComponent(".dsh/team-game/mc-view")
let canvas = NSSize(width: 1240, height: 676)
struct Item: Decodable {
    let name: String
    let count: Int
    let displayName: String?
}
struct XP: Decodable {
    let level: Int?
    let progress: Double?
}
struct Player: Decodable {
    let playerSlots: [Item?]?
    let hotbarStart, hotbarIndex: Int?
    let health, food: Double?
    let experience: XP?
    let gameMode, cursor: String?
}

func translations() -> [String:String] {
    let assets = home.appendingPathComponent(".minecraft/assets")
    let indexes = (try? FileManager.default.contentsOfDirectory(atPath: assets.appendingPathComponent("indexes").path)) ?? []
    for file in indexes.sorted(by: { $0.localizedStandardCompare($1) == .orderedDescending }) where file.hasSuffix(".json") {
        guard let data = try? Data(contentsOf: assets.appendingPathComponent("indexes/"+file)),
              let index = try? JSONSerialization.jsonObject(with:data) as? [String:Any],
              let objects = index["objects"] as? [String:Any],
              let language = objects["minecraft/lang/zh_cn.json"] as? [String:Any],
              let id = language["hash"] as? String, id.count == 40, id.allSatisfy({ $0.isHexDigit }),
              let text = try? Data(contentsOf: assets.appendingPathComponent("objects/\(id.prefix(2))/\(id)")),
              let names = try? JSONDecoder().decode([String:String].self, from:text) else { continue }
        return names
    }
    return [:]
}
let names = translations()
func localized(_ id: String, _ fallback: String? = nil) -> String {
    names["item.minecraft."+id] ?? names["block.minecraft."+id] ?? fallback ?? id
}
func rgb(_ v: Int) -> NSColor {
    NSColor(srgbRed:CGFloat(v>>16)/255,green:CGFloat((v>>8)&255)/255,blue:CGFloat(v&255)/255,alpha:1)
}
let white = rgb(0xf1f6f7), muted = rgb(0xa6b6c4), green = rgb(0x82e8ba)
let cardFill = rgb(0x1c2732), slot = rgb(0x2a3947), base = rgb(0x101820)

class Dashboard: NSView {
    override var isFlipped: Bool { true }
    var image: NSImage?
    var player: Player?
    var timestamp = Date.distantPast
    var position = ""
    var hovered: Int?
    var cells = [Int:NSRect]()
    var scale: CGFloat { min(bounds.width/canvas.width,bounds.height/canvas.height) }
    var tracking: NSTrackingArea?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking = tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect:.zero,options:[.mouseMoved,.mouseEnteredAndExited,.activeInKeyWindow,.inVisibleRect],owner:self)
        addTrackingArea(area)
        tracking = area
    }
    override func mouseMoved(with event: NSEvent) {
        let p = convert(event.locationInWindow, from:nil)
        let id = cells.first { $0.value.contains(NSPoint(x:p.x/scale,y:p.y/scale)) }?.key
        if id != hovered { hovered = id; needsDisplay = true }
    }
    override func mouseExited(with event: NSEvent) { hovered = nil; needsDisplay = true }

    func refresh() {
        let path = root.appendingPathComponent("A.png")
        let attrs = try? FileManager.default.attributesOfItem(atPath:path.path)
        if let date = attrs?[.modificationDate] as? Date, date != timestamp,
           let bytes = try? Data(contentsOf:path), let picture = NSImage(data:bytes) {
            image = picture
            timestamp = date
            position = (try? String(contentsOf:root.appendingPathComponent("A.txt"), encoding:.utf8)) ?? ""
            player = (try? Data(contentsOf:root.appendingPathComponent("A.json"))).flatMap {
                try? JSONDecoder().decode(Player.self,from:$0)
            }
            needsDisplay = true
        }
        let age = max(0,Int(-timestamp.timeIntervalSinceNow))
        let status = age > 45 ? "等待新画面 · 上次快照" : "\(age) 秒前更新"
        window?.title = "Minecraft   ·   AutoTeam_A     \(position)     \(status)"
    }
    func box(_ rect:NSRect, _ color:NSColor, _ r:CGFloat = 8) {
        color.setFill()
        NSBezierPath(roundedRect:rect,xRadius:r,yRadius:r).fill()
    }
    func label(_ text:String, _ x:CGFloat, _ y:CGFloat, _ w:CGFloat, _ size:CGFloat = 14,
               _ color:NSColor = white, _ align:NSTextAlignment = .left, bold:Bool = false) {
        let style = NSMutableParagraphStyle()
        style.alignment = align
        style.lineBreakMode = .byTruncatingTail
        let font = NSFont.systemFont(ofSize:size,weight:bold ? .semibold : .regular)
        (text as NSString).draw(in:NSRect(x:x,y:y,width:w,height:size+9),
            withAttributes:[.font:font,.foregroundColor:color,.paragraphStyle:style])
    }
    func item(_ index:Int) -> Item? {
        guard let slots = player?.playerSlots, slots.indices.contains(index) else { return nil }
        return slots[index]
    }
    func cell(_ index:Int,_ x:CGFloat,_ y:CGFloat,_ edge:CGFloat,_ key:String="",selected:Bool=false) {
        let rect = NSRect(x:x,y:y,width:edge,height:edge)
        cells[index] = rect
        let active = hovered == index || selected
        box(rect,active ? green : slot,6)
        if active { box(rect.insetBy(dx:2,dy:2),rgb(0x20473f),5) }
        if !key.isEmpty { label(key,x+6,y+4,24,11,selected ? green : muted) }
        if let stack = item(index) {
            let title = localized(stack.name,stack.displayName)
            let compact = edge < 50
            label(compact ? String(title.prefix(2)) : title,x+2,y+(compact ? 3 : edge/2-9),edge-4,compact ? 12 : 14,white,.center,bold:true)
            label("×\(stack.count)",x+2,y+edge-18,edge-7,11,green,.right)
        } else if edge >= 50 {
            label("–",x,y+edge/2-11,edge,16,rgb(0x8395a6),.center)
        }
    }
    func meter(_ name:String,_ value:Double?,_ y:CGFloat,_ color:NSColor) {
        label(name,876,y,70,15,white,.left,bold:true)
        label(value.map { String(format:"%g / 20",$0) } ?? "—",1100,y,96,14,color,.right,bold:true)
        for i in 0..<10 {
            let r = NSRect(x:876+CGFloat(i)*32.5,y:y+27,width:28,height:8)
            box(r,slot,3)
            let fill = min(1,max(0,(value ?? 0)/2-Double(i)))
            if fill>0 { box(NSRect(x:r.minX,y:r.minY,width:r.width*fill,height:r.height),color,3) }
        }
    }
    override func draw(_ dirtyRect:NSRect) {
        base.setFill()
        bounds.fill()
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        let t = NSAffineTransform()
        t.scale(by:scale)
        t.concat()
        cells.removeAll()
        let scene = NSRect(x:20,y:20,width:816,height:459)
        box(scene,cardFill)
        if let image = image {
            NSGraphicsContext.current?.imageInterpolation = .none
            image.draw(in:scene,from:.zero,operation:.copy,fraction:1,respectFlipped:true,hints:nil)
        } else { label("等待第一人称画面",20,235,816,18,muted,.center) }

        let start = player?.hotbarStart ?? 36
        let ready = (player?.playerSlots?.count ?? 0) >= start+9 && start >= 27
        let selected = player?.hotbarIndex
        let held = selected.flatMap { item(start+$0) }
        box(NSRect(x:20,y:493,width:816,height:163),cardFill)
        label("快捷栏",40,507,120,17,white,.left,bold:true)
        let hand = held.map { localized($0.name,$0.displayName)+" ×\($0.count)" } ?? "空手"
        label(ready && selected != nil ? "主手  ·  "+hand : "等待同步",174,508,638,15,green,.right)
        for i in 0..<9 { cell(start+i,40+CGFloat(i)*87,541,79,String(i+1),selected:selected==i) }
        let target = player?.cursor.map { localized($0) } ?? "—"
        label("准星指向   "+target,40,628,370,13,muted)
        label(position,410,628,403,13,muted,.right)

        box(NSRect(x:852,y:20,width:368,height:216),cardFill)
        label("角色状态",876,38,140,18,white,.left,bold:true)
        let modes = ["survival":"生存","creative":"创造","adventure":"冒险","spectator":"旁观"]
        label(player?.gameMode.map { modes[$0] ?? $0 } ?? "等待同步",1030,40,166,14,green,.right)
        meter("生命",player?.health,78,rgb(0xff8787))
        meter("饥饿",player?.food,127,rgb(0xf4be71))
        let xp = player?.experience
        label("经验   "+(xp?.level.map { "\($0) 级" } ?? "—"),876,175,180,15,white,.left,bold:true)
        label(xp?.progress.map { String(format:"%.0f%%",$0*100) } ?? "—",1080,176,116,14,green,.right)
        let bar = NSRect(x:876,y:202,width:320,height:8)
        box(bar,slot,4)
        if let ratio=xp?.progress, ratio>0 { box(NSRect(x:876,y:202,width:320*min(1,ratio),height:8),green,4) }

        box(NSRect(x:852,y:250,width:368,height:406),cardFill)
        label("主背包",876,269,150,18,white,.left,bold:true)
        let used = (start-27..<start).filter { item($0) != nil }.count
        label(ready ? "已用  \(used) / 27" : "等待同步",1030,271,166,14,muted,.right)
        for i in 0..<27 { cell(start-27+i,876+CGFloat(i%9)*36,307+CGFloat(i/9)*36,32) }
        label("装备与副手",876,438,320,17,white,.left,bold:true)
        for (i,id) in [5,6,7,8,45].enumerated() {
            let x = 876+CGFloat(i)*65
            cell(id,x,474,59)
            label(["头部","胸部","腿部","脚部","副手"][i],x,541,59,13,muted,.center)
        }
        box(NSRect(x:872,y:580,width:328,height:56),base)
        if let index = hovered, let stack = item(index) {
            label(localized(stack.name,stack.displayName)+"  ×\(stack.count)",882,588,308,14,green,.center,bold:true)
            label(stack.name,882,609,308,12,muted,.center)
        } else {
            let empty = used==0 && (start..<start+9).allSatisfy { item($0)==nil }
            label(ready ? (empty ? "背包和快捷栏为空" : "悬停查看物品名称和数量") : "等待背包数据",882,597,308,14,muted,.center)
        }
    }
}

class Delegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication) -> Bool { true }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = Delegate()
app.delegate = delegate
let screen = NSScreen.main?.visibleFrame ?? NSRect(x:0,y:0,width:1280,height:800)
let ratio = min(1.15,screen.width*0.94/canvas.width,screen.height*0.88/canvas.height)
let rect = NSRect(x:0,y:0,width:canvas.width*ratio,height:canvas.height*ratio)
let window = NSWindow(contentRect:rect,styleMask:[.titled,.closable,.miniaturizable,.resizable],
                      backing:.buffered,defer:false)
let dashboard = Dashboard(frame:rect)
window.contentView = dashboard
window.contentAspectRatio = canvas
window.contentMinSize = NSSize(width:868,height:473.2)
window.acceptsMouseMovedEvents = true
window.isReleasedWhenClosed = false
window.collectionBehavior = [.moveToActiveSpace,.fullScreenPrimary]
window.center()
dashboard.refresh()
if CommandLine.arguments.count==3 && CommandLine.arguments[1]=="--preview" {
    let bitmap = dashboard.bitmapImageRepForCachingDisplay(in:dashboard.bounds)!
    dashboard.cacheDisplay(in:dashboard.bounds,to:bitmap)
    try bitmap.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:CommandLine.arguments[2]))
    exit(0)
}
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps:true)
let timer = Timer(timeInterval:0.4,repeats:true) { _ in dashboard.refresh() }
RunLoop.main.add(timer,forMode:.common)
app.run()
