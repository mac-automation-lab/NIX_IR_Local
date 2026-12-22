import SwiftUI

// Render the production view with deterministic, synthetic values only.
// This mode never starts a worker, an event tap, or an accessibility prompt.
@MainActor func renderDashboardExamples(_ directory: URL) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let clock = Calendar.current.date(from: DateComponents(year: 2026, month: 1, day: 1, hour: 14, minute: 32, second: 18))!
    let confirmed = [
        Entry(stage: .confirmed, time: clock, before: 54, after: 44),
        Entry(stage: .unchanged, time: clock.addingTimeInterval(-82), note: "적용할 규칙이 없거나 절감 효과 없음"),
        Entry(stage: .confirmed, time: clock.addingTimeInterval(-153), before: 102, after: 76),
        Entry(stage: .confirmed, time: clock.addingTimeInterval(-198), before: 86, after: 72),
        Entry(stage: .confirmed, time: clock.addingTimeInterval(-343), before: 32, after: 28)
    ]
    let pending = [
        Entry(stage: .pending, time: clock, before: 18, after: 15),
        Entry(stage: .held, time: clock.addingTimeInterval(-19), note: "교체 결과를 확인할 수 없습니다"),
        Entry(stage: .unknown, time: clock.addingTimeInterval(-93), before: 89, after: 75),
        Entry(stage: .unchanged, time: clock.addingTimeInterval(-165), note: "작성란 변경 또는 시간 초과"),
        Entry(stage: .confirmed, time: clock.addingTimeInterval(-213), before: 32768, after: 13942)
    ]
    var totals = ConfirmedTotals()
    precondition(totals.ratio == nil)
    confirmed.forEach { totals.add($0) }
    precondition(totals.before == 274 && totals.after == 220 && totals.saved == 54)
    precondition(totals.count == 4 && totals.ratio == 54.0 / 274.0)
    var mixed = ConfirmedTotals()
    pending.forEach { mixed.add($0) }
    precondition(mixed.count == 1 && mixed.saved == 18826)
    var counters = ToolSavings(projects: 7, skipped: 0, before: 17_280, after: 4_140, saved: 13_140, folds: 28,
        logs: ToolVolume(before: 8_050, after: 2_006, saved: 6_044, folds: 14),
        duplicate: ToolVolume(before: 5_640, after: 410, saved: 5_230, folds: 8),
        changed: ToolVolume(before: 3_590, after: 1_724, saved: 1_866, folds: 6),
        auto: ToolVolume(before: 16_200, after: 3_888, saved: 12_312, folds: 26),
        manual: ToolVolume(before: 1_080, after: 252, saved: 828, folds: 2))
    let legacy = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(legacy) == counters)
    let at = Int(clock.timeIntervalSince1970 * 1000)
    counters.lastModel = ModelTurn(input: 2_336_451, cached: 2_286_172, uncached: 50_279, output: 1_041,
                                   total: 2_337_492, at: at, responses: 16)
    let bytes = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(bytes) == counters)
    precondition(counters.lastModel?.cacheRate == 2_286_172.0 / 2_336_451.0)
    for value in ["2337492", "50279"] {
        let mismatch = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: value, with: "9999")
        precondition(ToolSavings.decode(Data(mismatch.utf8)) == nil)
    }
    let unknownCount = ModelTurn(input: 0, cached: 0, uncached: 0, output: 0, total: 0, at: at, responses: nil)
    precondition(unknownCount.valid && unknownCount.cacheRate == nil)
    precondition(!ModelTurn(input: .max, cached: .max, uncached: 0, output: .max,
                            total: 2, at: at, responses: -1).valid)
    let invalid = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: "13140", with: "9999")
    precondition(ToolSavings.decode(Data(invalid.utf8)) == nil && ToolSavings.decode(Data("{}".utf8)) == nil)
    let noSavings = ToolSavings(projects: 0, skipped: 0, before: 0, after: 0, saved: 0, folds: 0,
        logs: .zero, duplicate: .zero, changed: .zero, auto: .zero, manual: .zero)
    let sample = DashboardSnapshot(status: "Codex 작성란에서 작동 중", tools: .ready(counters), totals: totals, recent: confirmed)
    let other = DashboardSnapshot(status: "시간 초과 · 일시 정지 후 재개하세요", tools: .unavailable, totals: mixed, recent: pending)
    let empty = DashboardSnapshot(status: "ChatGPT 대기 중", tools: .ready(noSavings), totals: ConfirmedTotals(), recent: [])
    let loading = DashboardSnapshot(status: sample.status, tools: .loading, totals: totals, recent: confirmed)
    let report = MenuReport(empty)
    let menu = NSMenu()
    menu.addItem(report.item)
    let emptyHeight = report.item.view!.frame.height
    report.update(sample)
    precondition(report.item.view!.frame.height > emptyHeight && report.item.view!.frame.width == Dashboard.width)
    let fullHeight = report.item.view!.frame.height
    report.update(loading)
    precondition(report.item.view!.frame.height == fullHeight && fullHeight < 540)
    report.update(other)
    precondition(report.item.view!.frame.height == fullHeight)
    precondition(Runner.frames.count == 5 && Runner.frames.allSatisfy { $0.isTemplate && $0.size.width == 22 })
    for (name, data, dark) in [("light",sample,false), ("dark",sample,true), ("empty",empty,false), ("mixed",other,true)] {
        let panel = Dashboard(data: data)
            .padding(.vertical, 9)
            .background(dark ? Color(white: 0.16) : Color(white: 0.985))
            .clipShape(RoundedRectangle(cornerRadius: 19, style: .continuous))
            .environment(\.colorScheme, dark ? .dark : .light)
        let renderer = ImageRenderer(content: panel)
        renderer.scale = 2
        guard let image = renderer.cgImage, image.width == Int(Dashboard.width) * 2,
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try png.write(to: directory.appendingPathComponent("nix-\(name).png"), options: .atomic)
    }
    print("Dashboard validation, loading, empty and live layouts, four previews and runner frames OK · \(fullHeight) pt")
}
