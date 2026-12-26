import AppKit
import ScreenCaptureKit
import AVFoundation

final class Capture: NSObject, NSApplicationDelegate, SCContentSharingPickerObserver, SCRecordingOutputDelegate, SCStreamDelegate {
    var badge: NSStatusItem?
    func status(_ text: String) {
        DispatchQueue.main.async {
            self.badge?.button?.title = text
            try? text.write(to: self.file.deletingLastPathComponent().appendingPathComponent("VanillaCapture-status.txt"), atomically: true, encoding: .utf8)
        }
    }
    let picker = SCContentSharingPicker.shared
    var stream: SCStream?
    var output: SCRecordingOutput?
    let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Movies/Minecraft-\(Int(Date().timeIntervalSince1970)).mp4")
    func applicationDidFinishLaunching(_ notification: Notification) {
        badge = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        status("等待选择 Minecraft")
        var cfg = SCContentSharingPickerConfiguration()
        cfg.allowedPickerModes = [.singleWindow]
        cfg.allowsChangingSelectedContent = false
        picker.defaultConfiguration = cfg
        picker.add(self)
        picker.isActive = true
        NSApp.activate(ignoringOtherApps: true)
        picker.present(using: .window)
    }
    func fail(_ reason: String) {
        DispatchQueue.main.async {
            self.status(reason)
            let alert = NSAlert()
            alert.messageText = "录制未完成"
            alert.informativeText = reason
            alert.runModal()
            NSApp.terminate(nil)
        }
    }
    func contentSharingPickerStartDidFailWithError(_ error: Error) { fail(error.localizedDescription) }
    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        status("已取消共享")
        DispatchQueue.main.async { NSApp.terminate(nil) }
    }
    func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        guard filter.style == .window, filter.includedWindows.count == 1,
              let title = filter.includedWindows.first?.title, title.lowercased().contains("minecraft") else {
            fail("请重新打开录制工具，选择 Minecraft 游戏窗口。")
            return
        }
        Task { @MainActor in
            guard self.stream == nil else { return }
            do {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                let c = SCStreamConfiguration()
                c.width = 1920
                c.height = 1080
                c.preservesAspectRatio = true
                c.minimumFrameInterval = CMTime(value: 1, timescale: 30)
                c.showsCursor = false
                c.capturesAudio = false
                c.captureMicrophone = false
                c.ignoreShadowsSingleWindow = true
                let s = SCStream(filter: filter, configuration: c, delegate: self)
                self.stream = s
                let o = SCRecordingOutputConfiguration()
                o.outputURL = file
                o.outputFileType = .mp4
                o.videoCodecType = .h264
                let rec = SCRecordingOutput(configuration: o, delegate: self)
                output = rec
                try s.addRecordingOutput(rec)
                try await s.startCapture()
                status("🔴 录制中 60s")
                try await Task.sleep(nanoseconds: 60_000_000_000)
                try await s.stopCapture()
            } catch { fail(error.localizedDescription) }
        }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { fail(error.localizedDescription) }
    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) { fail(error.localizedDescription) }
    func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) {
        DispatchQueue.main.async {
            self.status("已保存 " + self.file.lastPathComponent)
            NSWorkspace.shared.activateFileViewerSelecting([self.file])
            NSApp.terminate(nil)
        }
    }
}
let app = NSApplication.shared
let capture = Capture()
app.setActivationPolicy(.regular)
app.delegate = capture
app.run()
