// ocr-text.swift — macOS Vision 专用文字识别（离线、支持简体中文）
// 用法: ocr-text <图片路径...>
// 输出: 每行一个 JSON: {"file":..., "items":[{"text":..,"conf":..,"box":{"x","y","w","h"}}]}
// box 是归一化坐标（左下原点，Vision 惯例），y 已翻转为「顶部为 0」以对齐常见图像坐标系。
import Foundation
import Vision
import AppKit

func run(_ path: String) -> String {
    guard let img = NSImage(contentsOfFile: path),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return "{\"file\":\"\(path)\",\"error\":\"no_image\"}"
    }
    let env = ProcessInfo.processInfo.environment
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = (env["OCR_LEVEL"] == "fast") ? .fast : .accurate
    req.usesLanguageCorrection = (env["OCR_CORRECT"] == "0") ? false : true
    if let langs = env["OCR_LANGS"], !langs.isEmpty {
        req.recognitionLanguages = langs.split(separator: ",").map { String($0) }
    } else {
        req.recognitionLanguages = ["zh-Hans", "en-US"]
    }
    if let mh = env["OCR_MIN_H"], let v = Float(mh) { req.minimumTextHeight = v }
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do {
        try handler.perform([req])
    } catch {
        return "{\"file\":\"\(path)\",\"error\":\"\(error)\"}"
    }
    var items: [[String: Any]] = []
    if let obs = req.results {
        for o in obs {
            guard let c = o.topCandidates(1).first else { continue }
            let b = o.boundingBox
            items.append([
                "text": c.string,
                "conf": c.confidence,
                "x": b.origin.x,
                "y": 1.0 - (b.origin.y + b.height),
                "w": b.width,
                "h": b.height
            ])
        }
    }
    let obj: [String: Any] = ["file": path, "items": items]
    guard let d = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return "{}" }
    return String(data: d, encoding: .utf8) ?? "{}"
}

let args = Array(CommandLine.arguments.dropFirst())
if args.isEmpty {
    FileHandle.standardError.write("usage: ocr-text <image...>\n".data(using: .utf8)!)
    exit(2)
}
for p in args {
    print(run(p))
}
