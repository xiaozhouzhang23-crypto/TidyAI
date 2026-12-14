// TidyAI 本地图片识别工具
// 使用 macOS 内置 Vision 框架，纯本地运行、不联网、不上传任何图片。
// 用法: image-classify <图片路径1> <图片路径2> ...
// 输出: 每行一个 JSON: {"file":"文件名","labels":[{"id":"dog","score":0.93}, ...]}
// 识别失败的图片输出 {"file":"...","error":"..."}，程序用 stdin 传路径以支持大量文件。

import Foundation
import Vision
import AppKit

func classify(_ path: String) -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    let name = url.lastPathComponent
    guard let image = NSImage(contentsOf: url),
          let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return ["file": name, "error": "无法读取图片"]
    }
    let request = VNClassifyImageRequest()
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do {
        try handler.perform([request])
        let labels: [[String: Any]] = (request.results ?? []).prefix(12).map { obs in
            return ["id": obs.identifier, "score": Double(obs.confidence)]
        }
        return ["file": name, "labels": labels]
    } catch {
        return ["file": name, "error": "识别失败: \(error.localizedDescription)"]
    }
}

let args = CommandLine.arguments
var paths: [String] = []
if args.count > 1 {
    // 优先用命令行参数；若第一个参数是 --stdin 则从标准输入逐行读
    if args[1] == "--stdin" {
        while let line = readLine() {
            let p = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if !p.isEmpty { paths.append(p) }
        }
    } else {
        paths = Array(args.dropFirst())
    }
} else {
    while let line = readLine() {
        let p = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if !p.isEmpty { paths.append(p) }
    }
}

for p in paths {
    let result = classify(p)
    if let data = try? JSONSerialization.data(withJSONObject: result, options: []),
       let s = String(data: data, encoding: .utf8) {
        print(s)
        fflush(stdout)
    }
}
