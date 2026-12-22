import Foundation

// The dashboard gets counters from the same bundled processor as the composer.
// No project path, file content or chat text is needed by the view.
struct ToolVolume: Codable, Equatable, Sendable {
    let before, after, saved, folds: Int
    static let zero = ToolVolume(before: 0, after: 0, saved: 0, folds: 0)
    var ratio: Double? { before > 0 ? Double(saved) / Double(before) : nil }
    var valid: Bool {
        [before, after, saved, folds].allSatisfy { (0...9_007_199_254_740_991).contains($0) }
            && before - after == saved && (folds == 0 ? before == 0 : saved >= folds)
    }
}

// A single observed, completed turn. Cache hits are part of input, and these
// counts must never be added to estimated savings from a different time span.
struct ModelTurn: Codable, Equatable, Sendable {
    let input, cached, uncached, output, total, at: Int
    let responses: Int?
    var valid: Bool {
        let safe = 0...9_007_199_254_740_991
        return [input, cached, uncached, output, total].allSatisfy(safe.contains)
            && input + output == total && cached + uncached == input
            && (1...253_402_300_799_999).contains(at)
            && (responses.map(safe.contains) ?? true)
    }
    var cacheRate: Double? { input > 0 ? Double(cached) / Double(input) : nil }
}

struct ToolSavings: Codable, Equatable, Sendable {
    let projects, skipped, before, after, saved, folds: Int
    let logs, duplicate, changed, auto, manual: ToolVolume
    var lastModel: ModelTurn?
    var total: ToolVolume { ToolVolume(before: before, after: after, saved: saved, folds: folds) }

    static func decode(_ data: Data) -> ToolSavings? {
        guard data.count <= 4096, let s = try? JSONDecoder().decode(Self.self, from: data),
              s.projects >= 0, s.skipped >= 0, s.projects > 0 || s.folds == 0, s.lastModel?.valid != false,
              [s.total, s.logs, s.duplicate, s.changed, s.auto, s.manual].allSatisfy(\.valid) else { return nil }
        // The same reductions are grouped by type and by channel. Never sum
        // both views, or count unclassified pre-2.1 savings as automatic.
        for key in [\ToolVolume.before, \.after, \.saved, \.folds] {
            let amount = s.total[keyPath: key]
            guard s.logs[keyPath: key] + s.duplicate[keyPath: key] + s.changed[keyPath: key] == amount,
                  s.auto[keyPath: key] + s.manual[keyPath: key] <= amount else { return nil }
        }
        return s
    }

    // Called from a utility queue, never from the event tap or the UI.
    // This short-lived process has no connection to the prompt worker.
    static func read(_ root: URL) -> ToolSavings? {
        guard let node = Bundle.main.object(forInfoDictionaryKey: "NixNode") as? String,
              node.hasPrefix("/"), let script = Bundle.main.url(forResource: "auto", withExtension: "cjs")
        else { return nil }
        let task = Process(), output = Pipe(), finished = DispatchSemaphore(value: 0)
        task.executableURL = URL(fileURLWithPath: node)
        task.currentDirectoryURL = Bundle.main.resourceURL
        task.arguments = [script.path, "dashboard"]
        task.environment = ["HOME": FileManager.default.homeDirectoryForCurrentUser.path,
                            "PATH": "/usr/bin:/bin", "NIX_IR_HOME": root.path, "NIX_IR_LOCAL_ONLY": "1"]
        task.standardInput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        task.standardOutput = output
        task.terminationHandler = { _ in finished.signal() }
        do {
            try task.run()
            // A counter report fits comfortably in a pipe buffer. A stalled
            // worker or excessive output must never block another refresh.
            guard finished.wait(timeout: .now() + 5) == .success else {
                if task.isRunning { task.terminate() }
                return nil
            }
            guard task.terminationStatus == 0,
                  let bytes = try output.fileHandleForReading.read(upToCount: 4097) else { return nil }
            return decode(bytes)
        } catch { return nil }
    }
}

enum ToolReport: Equatable, Sendable {
    case loading, unavailable, ready(ToolSavings)

    var counters: ToolSavings? {
        if case .ready(let data) = self { return data }
        return nil
    }
}
