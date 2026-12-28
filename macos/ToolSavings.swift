import Foundation
import Darwin
import CryptoKit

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

// This is a subset of the parent turn's inclusive counters. Keep thread
// identities and transcripts out of the dashboard, including project views.
struct ChildUsage: Codable, Equatable, Sendable {
    let threads, turns, input, cached, uncached, output, total: Int
    let responses: Int?
    var referenceCredits: Double {
        AstraTokens(uncached: uncached, cached: cached, output: output).credits
    }
    func fits(_ turn: ModelTurn) -> Bool {
        guard threads > 0, threads <= turns, turns <= total,
              total < turn.total, (0...turn.uncached).contains(uncached),
              (0...turn.cached).contains(cached), (0...turn.output).contains(output),
              input == cached + uncached, total == input + output else { return false }
        guard let responses else { return turn.responses == nil }
        return responses >= turns && responses <= 9_007_199_254_740_991 &&
            (turn.responses.map { responses < $0 } ?? true)
    }
}

// A single observed, completed turn. Cache hits are part of input, and these
// counts must never be added to estimated savings from a different time span.
struct ModelTurn: Codable, Equatable, Sendable {
    let input, cached, uncached, output, total, at: Int
    let responses: Int?
    var children: ChildUsage?
    var valid: Bool {
        let safe = 0...9_007_199_254_740_991
        return [input, cached, uncached, output, total].allSatisfy(safe.contains)
            && input + output == total && cached + uncached == input
            && (1...253_402_300_799_999).contains(at)
            && (responses.map(safe.contains) ?? true)
            && children?.fits(self) != false
    }
    var cacheRate: Double? { input > 0 ? Double(cached) / Double(input) : nil }
    var referenceCredits: Double {
        AstraTokens(uncached: uncached, cached: cached, output: output).credits
    }
}

// GPT-6.2 Astra standard reference only, independent of the user's model,
// plan and billing. Never charge the cached part of input a second time.
struct AstraTokens: Codable, Equatable, Sendable {
    let uncached, cached, output: Int
    var total: Int { uncached + cached + output }
    var valid: Bool {
        [uncached, cached, output].allSatisfy { (0...9_007_199_254_740_991).contains($0) } && total > 0
    }
    // Reference rates per million tokens are 200, 10 and 1,000. Keeping
    // integer units (1/100,000 credit) allows exact threshold comparisons.
    var units: Int { 20 * uncached + cached + 100 * output }
    var credits: Double { Double(units) / 100_000 }
}

struct DevelopmentComparison: Codable, Equatable, Sendable {
    let pairs: Int
    let before, after: AstraTokens
    var valid: Bool { (1...9_007_199_254_740_991).contains(pairs) && before.valid && after.valid }
    func change(_ key: KeyPath<AstraTokens, Int>) -> Double? {
        let base = before[keyPath: key]
        return base > 0 ? Double(after[keyPath: key] - base) / Double(base) : nil
    }
    var meetsGoal: Bool {
        valid && [\AstraTokens.total, \.uncached, \.units].allSatisfy { key in
            let base = before[keyPath: key]
            return base > 0 && 5 * after[keyPath: key] <= 4 * base
        }
    }
}

// The denominator is the native input + output of completed Codex turns.
// The numerator is the text removed in just those turns, not an OFF/ON delta.
struct MatchedUsage: Codable, Equatable, Sendable {
    let turns, total, saved: Int
    var ratio: Double? { total > 0 ? Double(saved) / Double(total) : nil }
    var valid: Bool {
        turns > 0 && total >= turns && saved >= 0 && max(saved, total) <= 9_007_199_254_740_991
    }
}

struct ModelComparison: Codable, Equatable, Sendable {
    let before, after, at, pairs: Int
    var saved: Int { before - after }
    var ratio: Double? { before > 0 ? Double(saved) / Double(before) : nil }
    var valid: Bool {
        pairs == 1 && (1...253_402_300_799_999).contains(at) &&
        min(before, after) > 0 && max(before, after) <= 9_007_199_254_740_991
    }
}

struct ToolActivity: Codable, Equatable, Sendable {
    let commands: Int
    let reason: String?
    let count: Int
    var valid: Bool {
        (0...9_007_199_254_740_991).contains(commands) && (0...commands).contains(count)
            && ((commands == 0 && reason == nil) || (count > 0 && reason != nil))
    }
}

struct HookHealth: Codable, Equatable, Sendable {
    let at: Int
    let state: String
    var warning: Bool { state == "missingSubmission" || state == "missingRecovery" || state == "missingResult" }
    var label: String {
        switch state {
        case "missingSubmission": return "입력 훅 기록 없음"
        case "missingRecovery": return "재개 복구 미확인"
        case "missingResult": return "결과 훅 기록 없음"
        case "recovered": return "자동 복구 완료"
        case "protected": return "원문 보호 중"
        case "active": return "도구 결과 수신"
        default: return "연결 확인 필요"
        }
    }
    var clock: String {
        Date(timeIntervalSince1970: Double(at) / 1000).formatted(date:.abbreviated, time:.shortened)
    }
}

struct ProjectRow: Codable, Equatable, Sendable, Identifiable {
    let id: String
    var label: String?
    let metrics: ToolSavings
    var inputKey: String?
    var submissions: [Int]?
    var health: HookHealth?

    static func inputID(_ label: String, in rows: [ProjectRow]) -> String? {
        let value = label.trimmingCharacters(in: .whitespacesAndNewlines)
            .precomposedStringWithCanonicalMapping.lowercased()
        guard !value.isEmpty, value.utf8.count <= 256 else { return nil }
        let key = SHA256.hash(data: Data(value.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
        let candidates = rows.filter { $0.inputKey == key }
        return candidates.count == 1 ? candidates[0].id : nil
    }
}

// Historical records mix ordinary usage and tests. They are display-only and
// never participate in project selection, input history or current totals.
struct HistoricalMetrics: Codable, Equatable, Sendable {
    let projects, skipped, folds, saved: Int
    let matched: MatchedUsage?
    let rows: [ProjectRow]
}

struct ToolSavings: Codable, Equatable, Sendable {
    let projects, skipped, before, after, saved, folds: Int
    let logs, duplicate, changed, auto, manual: ToolVolume
    var lastModel: ModelTurn?
    var rows: [ProjectRow]?
    var matched: MatchedUsage?
    var comparison: ModelComparison?
    var development: DevelopmentComparison?
    var development312: DevelopmentComparison?
    var release: DevelopmentComparison?
    var history311: HistoricalMetrics?
    var activity: ToolActivity?
    var total: ToolVolume { ToolVolume(before: before, after: after, saved: saved, folds: folds) }

    // Up to 512 live rows plus 512 independent historical rows.
    private static let byteLimit = 2 * 1024 * 1024
    private static func valid(_ s: ToolSavings) -> Bool {
        guard s.matched?.valid != false, s.comparison?.valid != false,
              s.development?.valid != false, s.development312?.valid != false, s.release?.valid != false,
              s.activity?.valid != false, s.activity == nil || s.folds == 0,
              (s.matched?.saved ?? 0) <= s.auto.saved,
              s.projects >= 0, s.skipped >= 0, s.projects > 0 || s.folds == 0, s.lastModel?.valid != false,
              [s.total, s.logs, s.duplicate, s.changed, s.auto, s.manual].allSatisfy(\.valid) else { return false }
        // The same reductions are grouped by type and by channel. Never sum
        // both views, or count unclassified pre-2.1 savings as automatic.
        for key in [\ToolVolume.before, \.after, \.saved, \.folds] {
            let amount = s.total[keyPath: key]
            guard s.logs[keyPath: key] + s.duplicate[keyPath: key] + s.changed[keyPath: key] == amount,
                  s.auto[keyPath: key] + s.manual[keyPath: key] <= amount else { return false }
        }
        return true
    }

    static func decode(_ data: Data) -> ToolSavings? {
        guard data.count <= byteLimit, let s = try? JSONDecoder().decode(Self.self, from: data),
              valid(s) else { return nil }
        guard validRows(s.rows ?? [], projects:s.projects) else { return nil }
        if let h = s.history311 {
            guard [h.projects, h.skipped, h.folds, h.saved].allSatisfy({ (0...9_007_199_254_740_991).contains($0) }),
                  h.saved >= h.folds, h.folds > 0 || h.saved == 0, h.projects > 0 || h.folds == 0,
                  h.matched?.valid != false, (h.matched?.saved ?? 0) <= h.saved,
                  validRows(h.rows, projects:h.projects),
                  h.rows.allSatisfy({ $0.submissions == nil && $0.metrics.activity == nil }) else { return nil }
        }
        return s
    }

    private static func validRows(_ rows: [ProjectRow], projects: Int) -> Bool {
        guard rows.count <= min(projects, 512), Set(rows.map(\.id)).count == rows.count else { return false }
        for row in rows {
            guard row.id.range(of: "^[a-f0-9]{12}$", options: .regularExpression) != nil,
                  row.id.utf8.count == 12, row.metrics.projects == 1,
                  row.metrics.rows == nil, row.metrics.comparison == nil,
                  row.metrics.history311 == nil, row.metrics.development312 == nil,
                  row.metrics.development == nil, row.metrics.release == nil,
                  valid(row.metrics) else { return false }
            if let label = row.label, label.count > 48 || label.contains("/") ||
                label.rangeOfCharacter(from: .controlCharacters) != nil { return false }
            if let key = row.inputKey, key.utf8.count != 32 ||
                key.range(of: "^[a-f0-9]{32}$", options: .regularExpression) == nil { return false }
            if let times = row.submissions, times.count > 5 ||
                !times.allSatisfy({ (1...253_402_300_799_999).contains($0) }) { return false }
        }
        return true
    }

    // Called from a utility queue, never from the event tap or the UI.
    // This short-lived process has no connection to the prompt worker.
    static func read(_ root: URL) -> ToolSavings? {
        readPayload(root, arguments: []).flatMap(decode)
    }

    static func readPayload(_ root: URL, arguments: [String]) -> Data? {
        guard let node = Bundle.main.object(forInfoDictionaryKey: "NixNode") as? String,
              node.hasPrefix("/"), let script = Bundle.main.url(forResource: "dashboard", withExtension: "cjs")
        else { return nil }
        let task = Process(), output = Pipe(), finished = DispatchSemaphore(value: 0)
        task.executableURL = URL(fileURLWithPath: node)
        task.currentDirectoryURL = Bundle.main.resourceURL
        task.arguments = [script.path] + arguments
        task.environment = ["HOME": FileManager.default.homeDirectoryForCurrentUser.path,
                            "PATH": "/usr/bin:/bin", "NIX_IR_HOME": root.path, "NIX_IR_LOCAL_ONLY": "1"]
        if let home = ProcessInfo.processInfo.environment["CODEX_HOME"], home.hasPrefix("/") {
            task.environment?["CODEX_HOME"] = home
        }
        task.standardInput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        task.standardOutput = output
        task.terminationHandler = { _ in finished.signal() }
        do {
            try task.run()
            // Drain while the worker runs. Project rows can exceed the pipe
            // capacity; waiting for process exit before reading would deadlock.
            let deadline = DispatchTime.now() + 5
            let fd = output.fileHandleForReading.fileDescriptor
            var bytes = Data(), buf = [UInt8](repeating: 0, count: 16384)
            defer { if task.isRunning { task.terminate() } }
            while true {
                var item = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                guard DispatchTime.now() < deadline else { return nil }
                let n = Darwin.poll(&item, 1, 100)
                if n == 0 || (n < 0 && errno == EINTR) { continue }
                guard n > 0 else { return nil }
                let count = Darwin.read(fd, &buf, buf.count)
                if count == 0 { break }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 && bytes.count + count <= byteLimit else { return nil }
                bytes.append(contentsOf: buf.prefix(count))
            }
            guard finished.wait(timeout: deadline) == .success, task.terminationStatus == 0 else { return nil }
            return bytes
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
