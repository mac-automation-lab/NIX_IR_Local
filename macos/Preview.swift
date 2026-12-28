import SwiftUI

// Optional interactive verification on a Mac with a window server. Only the
// synthetic menu receives local events. Nothing is posted to other apps.
@MainActor private func checkTabControls(_ report: MenuReport, _ rows: [ProjectRow]) throws {
    guard let view = report.item.view else { throw CocoaError(.coderInvalidValue) }
    let window = NSWindow(contentRect: view.bounds, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = view
    window.alphaValue = 0
    window.ignoresMouseEvents = true
    window.setFrameOrigin(NSPoint(x: -30000, y: -30000))
    window.orderFront(nil)
    defer { window.orderOut(nil) }
    window.display()
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
    func click(_ x: CGFloat, _ y: CGFloat) throws {
        let point = NSPoint(x: x, y: view.bounds.height - y)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)
            else { throw CocoaError(.coderInvalidValue) }
            window.sendEvent(event)
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    try click(214, 23)
    guard report.selection.byProject, report.selection.id == rows[0].id else { throw CocoaError(.coderInvalidValue) }
    try click(316, 66)
    guard report.selection.id == rows[1].id else { throw CocoaError(.coderInvalidValue) }
    try click(40, 66)
    guard report.selection.id == rows[0].id else { throw CocoaError(.coderInvalidValue) }
    try click(134, 23)
    guard !report.selection.byProject else { throw CocoaError(.coderInvalidValue) }
    print("Offscreen menu clicks OK · all → project → next → previous → all")
}

// Render the production view with deterministic, synthetic values only.
// This mode never starts a worker, an event tap, or an accessibility prompt.
@MainActor func renderDashboardExamples(_ directory: URL) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    for (amount, expected) in [(0,"0"), (9_999,"9,999"), (10_000,"1만"), (10_050,"1.01만"),
                               (12_345,"1.23만"), (120_000,"12만"), (1_234_000,"123.4만"),
                               (99_999_949,"9,999.99만"), (99_999_950,"1억"), (100_000_000,"1억"),
                               (235_995_000,"2.36억"), (1_000_000_000_000,"1조")] {
        precondition(countText(amount) == expected)
    }
    precondition(fullCount(235_995_000) == "235,995,000")
    precondition(usagePercentage(1 / 1e9) == "<0.0001%" && usagePercentage(0) == "0.00%")
    let clock = Calendar.current.date(from: DateComponents(year: 2026, month: 1, day: 1, hour: 14, minute: 32, second: 18))!
    let confirmed = [
        Entry(stage: .confirmed, time: clock, before: 54, after: 44),
        Entry(stage: .unchanged, time: clock.addingTimeInterval(-82), note: DraftGuard.noCandidate),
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
    var counters = ToolSavings(projects: 2, skipped: 0, before: 17_280, after: 4_140, saved: 13_140, folds: 28,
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
    precondition(counters.lastModel?.referenceCredits == 33.95852)
    for value in ["2337492", "50279"] {
        let mismatch = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: value, with: "9999")
        precondition(ToolSavings.decode(Data(mismatch.utf8)) == nil)
    }
    let unknownCount = ModelTurn(input: 0, cached: 0, uncached: 0, output: 0, total: 0, at: at, responses: nil)
    precondition(unknownCount.valid && unknownCount.cacheRate == nil)
    precondition(!ModelTurn(input: .max, cached: .max, uncached: 0, output: .max,
                            total: 2, at: at, responses: -1).valid)
    let children = ChildUsage(threads: 2, turns: 3, input: 486_000, cached: 473_000, uncached: 13_000,
                              output: 420, total: 486_420, responses: 5)
    counters.lastModel?.children = children
    let combined = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(combined) == counters && children.referenceCredits == 7.75)
    precondition(counters.lastModel?.referenceCredits == 33.95852)
    let childFields = try JSONDecoder().decode([String: Int].self, from: JSONEncoder().encode(children))
    let errors: [(String, Int?)] = [("threads", 4), ("responses", 16), ("responses", nil),
                                   ("cached", 0), ("output", 9999), ("total", 486000)]
    for (key, value) in errors {
        var fields = childFields
        fields[key] = value
        var invalid = counters
        invalid.lastModel?.children = try JSONDecoder().decode(ChildUsage.self, from: JSONEncoder().encode(fields))
        let malformed = try JSONEncoder().encode(invalid)
        precondition(ToolSavings.decode(malformed) == nil)
    }
    let invalid = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: "13140", with: "9999")
    precondition(ToolSavings.decode(Data(invalid.utf8)) == nil && ToolSavings.decode(Data("{}".utf8)) == nil)
    let first = ToolSavings(projects: 1, skipped: 0, before: 7500, after: 1540, saved: 5960, folds: 13,
        logs: ToolVolume(before: 3100, after: 670, saved: 2430, folds: 6),
        duplicate: ToolVolume(before: 3000, after: 210, saved: 2790, folds: 5),
        changed: ToolVolume(before: 1400, after: 660, saved: 740, folds: 2),
        auto: ToolVolume(before: 7500, after: 1540, saved: 5960, folds: 13), manual: .zero,
        lastModel: counters.lastModel, matched: MatchedUsage(turns: 9, total: 204_000_000, saved: 5489))
    let second = ToolSavings(projects: 1, skipped: 0, before: 9780, after: 2600, saved: 7180, folds: 15,
        logs: ToolVolume(before: 4950, after: 1336, saved: 3614, folds: 8),
        duplicate: ToolVolume(before: 2640, after: 200, saved: 2440, folds: 3),
        changed: ToolVolume(before: 2190, after: 1064, saved: 1126, folds: 4),
        auto: ToolVolume(before: 8700, after: 2348, saved: 6352, folds: 13), manual: counters.manual,
        matched: MatchedUsage(turns: 5, total: 1_032_105, saved: 3569))
    let rows = [
        ProjectRow(id: "fc2803b164ef", label: "project-a", metrics: first, health: HookHealth(at: 1798416117000, state: "recovered")),
        ProjectRow(id: "26ed569c4441", label: nil, metrics: second, health: HookHealth(at: 1798417294000, state: "missingSubmission"))
    ]
    precondition(ProjectSelection.name(at: 0, in: rows) == "project-a")
    precondition(ProjectSelection.name(at: 1, in: rows) == "이름 없는 프로젝트 2")
    var keyed = rows
    keyed[0].inputKey = "0e3ffbf31db2e5b45f9fe42abf9ae60d"
    keyed[0].label = "별칭"
    precondition(ProjectRow.inputID("  PROJECT-A ", in: keyed) == rows[0].id)
    precondition(ProjectRow.inputID("별칭", in: keyed) == nil)
    keyed[1].inputKey = keyed[0].inputKey
    precondition(ProjectRow.inputID("project-a", in: keyed) == nil)
    var named = rows
    named[1].label = named[1].id
    precondition(ProjectSelection.name(at: 1, in: named) == "이름 없는 프로젝트 2")
    let longLabel = "프로젝트별 도구 처리와 화면 표시를 확인하는 긴 이름"
    named[1].label = longLabel
    precondition(ProjectSelection.name(at: 1, in: named) == longLabel)
    named[0].label = longLabel
    precondition(ProjectSelection.name(at: 0, in: named) == longLabel + " (2)")
    precondition(ProjectSelection.name(at: 1, in: Array(named.reversed())) == longLabel + " (2)")
    precondition(ProjectSelection.name(at: 1, in: named) == longLabel + " (1)")
    counters.rows = rows
    counters.matched = MatchedUsage(turns: 14, total: 205_032_105, saved: 9058)
    counters.comparison = ModelComparison(before: 138_250, after: 121_660, at: at, pairs: 1)
    let encoded = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(encoded) == counters)
    precondition(counters.matched?.ratio == 9058.0 / 205_032_105.0)
    precondition(counters.comparison?.saved == 16_590 && counters.comparison?.ratio == 0.12)
    let increase = ModelComparison(before: 100, after: 109, at: at, pairs: 1)
    precondition(increase.valid && increase.saved == -9 && increase.ratio == -0.09)
    let fallback = counters
    let base = AstraTokens(uncached: 10_000, cached: 50_000, output: 500)
    let development = DevelopmentComparison(pairs: 4, before: base,
        after: AstraTokens(uncached: 7_600, cached: 37_000, output: 350))
    precondition(development.valid && development.meetsGoal)
    precondition(development.before.credits == 3 && development.after.credits == 2.24)
    precondition(development.change(\.total) == -15_550.0 / 60_500)
    precondition(development.change(\.uncached) == -0.24)
    precondition(development.change(\.units) == -76_000.0 / 300_000)
    let boundary = DevelopmentComparison(pairs: 1, before: base,
        after: AstraTokens(uncached: 8_000, cached: 40_000, output: 400))
    precondition(boundary.meetsGoal)
    let nearMiss = DevelopmentComparison(pairs: 1, before: base,
        after: AstraTokens(uncached: 8_000, cached: 39_901, output: 401))
    precondition(nearMiss.change(\.total)! < -0.20 && !nearMiss.meetsGoal)
    let noBase = DevelopmentComparison(pairs: 1, before: AstraTokens(uncached: 0, cached: 500, output: 30),
        after: AstraTokens(uncached: 0, cached: 200, output: 15))
    precondition(noBase.valid && noBase.change(\.uncached) == nil && !noBase.meetsGoal)
    precondition(!AstraTokens(uncached: 0, cached: 0, output: 0).valid)
    precondition(!AstraTokens(uncached: .max, cached: .max, output: .max).valid)
    precondition(!AstraTokens(uncached: -1, cached: 10, output: 1).valid)
    precondition(!DevelopmentComparison(pairs: 0, before: base, after: base).valid)
    counters.development = development
    let withDevelopment = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(withDevelopment) == counters)
    var misplaced = counters
    var projectData = first
    projectData.development = development
    misplaced.rows = [ProjectRow(id: rows[0].id, metrics: projectData)]
    let malformed = try JSONEncoder().encode(misplaced)
    precondition(ToolSavings.decode(malformed) == nil)
    let devOnly = counters
    let github = DevelopmentComparison(pairs: 2, before: base,
        after: AstraTokens(uncached: 11_250, cached: 31_000, output: 440))
    counters.release = github
    let withBoth = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(withBoth) == counters)
    projectData.development = nil
    projectData.release = github
    misplaced.rows = [ProjectRow(id: rows[0].id, metrics: projectData)]
    let scopedRelease = try JSONEncoder().encode(misplaced)
    precondition(ToolSavings.decode(scopedRelease) == nil)
    let archiveRow = ProjectRow(id:"deadcafe1111", label:"project-archive", metrics:second)
    func archive(_ row: ProjectRow) -> HistoricalMetrics {
        HistoricalMetrics(projects:1, skipped:0, folds:second.folds, saved:second.saved,
                          matched:second.matched, rows:[row])
    }
    counters.development312 = DevelopmentComparison(pairs:3, before:base,
        after:AstraTokens(uncached:8_500,cached:34_000,output:360))
    counters.history311 = archive(archiveRow)
    let current = try JSONEncoder().encode(counters)
    precondition(ToolSavings.decode(current) == counters && counters.development312?.meetsGoal == false)
    var rejected = counters
    rejected.development312 = DevelopmentComparison(pairs:0, before:base, after:base)
    let invalidTest = try JSONEncoder().encode(rejected)
    precondition(ToolSavings.decode(invalidTest) == nil)
    rejected = counters
    var invalidProject = first
    invalidProject.history311 = counters.history311
    rejected.rows?[0] = ProjectRow(id:rows[0].id, metrics:invalidProject)
    let nested = try JSONEncoder().encode(rejected)
    precondition(ToolSavings.decode(nested) == nil)
    var invalidRow = archiveRow
    invalidRow.submissions = [at]
    rejected = counters
    rejected.history311 = archive(invalidRow)
    let archivedSubmissions = try JSONEncoder().encode(rejected)
    precondition(ToolSavings.decode(archivedSubmissions) == nil)
    var nestedTest = first
    nestedTest.development312 = counters.development312
    rejected.history311 = archive(ProjectRow(id:rows[0].id, metrics:nestedTest))
    let archivedBenchmark = try JSONEncoder().encode(rejected)
    precondition(ToolSavings.decode(archivedBenchmark) == nil)
    var sharedID = counters
    sharedID.history311 = archive(ProjectRow(id:rows[0].id, label:"project-a", metrics:second))
    let overlap = try JSONEncoder().encode(sharedID)
    let decoded = ToolSavings.decode(overlap)
    precondition(decoded?.history311?.rows.first?.metrics == second && decoded?.rows?.first?.metrics == first)
    var releaseOnly = fallback
    releaseOnly.release = nearMiss
    releaseOnly.lastModel = ModelTurn(input: 2_336_451, cached: 1_286_172, uncached: 1_050_279,
        output: 1_041, total: 2_337_492, at: at, responses: nil,
        children: ChildUsage(threads: 1, turns: 1, input: 486_000, cached: 473_000, uncached: 13_000,
                             output: 420, total: 486_420, responses: nil))
    let withRelease = try JSONEncoder().encode(releaseOnly)
    precondition(ToolSavings.decode(withRelease) == releaseOnly)
    var increased = counters
    increased.development312 = nil
    increased.development = DevelopmentComparison(pairs: 4, before: base,
        after: AstraTokens(uncached: 21_000, cached: 20_000, output: 400))
    precondition(increased.development?.meetsGoal == false && increased.development?.change(\.uncached) == 1.1)
    let noSavings = ToolSavings(projects: 0, skipped: 0, before: 0, after: 0, saved: 0, folds: 0,
        logs: .zero, duplicate: .zero, changed: .zero, auto: .zero, manual: .zero)
    let unsupported = ToolActivity(commands: 12, reason: "unsupported_command", count: 9)
    precondition(unsupported.skipSummary == "미지원 명령 9건")
    var recorded = ToolSavings(projects: 1, skipped: 0, before: 0, after: 0, saved: 0, folds: 0,
        logs: .zero, duplicate: .zero, changed: .zero, auto: .zero, manual: .zero,
        lastModel: ModelTurn(input: 95_000, cached: 80_000, uncached: 15_000, output: 5_000,
                             total: 100_000, at: at, responses: 8),
        matched: MatchedUsage(turns: 1, total: 100_000, saved: 0))
    recorded.activity = unsupported
    precondition(recorded.total.ratio == nil && recorded.matched?.ratio == 0)
    var noFolds = recorded
    noFolds.rows = [ProjectRow(id: rows[1].id, label: "project-b", metrics: recorded)]
    let checked = try JSONEncoder().encode(noFolds)
    precondition(ToolSavings.decode(checked) == noFolds)
    var projectA = InputHistory(), projectB = InputHistory()
    for (i, reason) in ["ime_state_unavailable","ime_composition","unknown_attachment_risk"].enumerated() {
        projectA.insert(Entry(stage:.unchanged, time:clock.addingTimeInterval(-500 + Double(i)*31),
                              note:reason, projectID:rows[0].id, protectedBeforeWorker:true))
    }
    var latest = confirmed
    for i in latest.indices.reversed() {
        let isA = i == 0 || i == 2
        latest[i].projectID = rows[isA ? 0 : 1].id
        if isA { projectA.insert(latest[i]); projectA.totals.add(latest[i]) }
        else { projectB.insert(latest[i]); projectB.totals.add(latest[i]) }
    }
    let coverage = ActivityDetail.Channel(commands:10, reasons:["command_input_mismatch":1, "unsupported_compound":3,
                                                               "read_baseline":2, "short_log":2, "raw_requested":1])
    precondition(coverage.valid && coverage.targeted == 5 && coverage.folded == 1)
    let skips = InputHistory.Skips(protected:3, noCandidate:1)
    precondition(projectA.skips == InputHistory.Skips(protected:3))
    precondition(projectB.skips == InputHistory.Skips(noCandidate:1))
    let sample = DashboardSnapshot(status: "Codex 작성란에서 작동 중", tools: .ready(counters), totals: totals,
                                   recent:latest, projects:[rows[0].id:projectA, rows[1].id:projectB], skips:skips)
    let dev = DashboardSnapshot(status: sample.status, tools: .ready(devOnly), totals: totals, recent: confirmed, skips: skips)
    let release = DashboardSnapshot(status: sample.status, tools: .ready(releaseOnly), totals: totals, recent: confirmed, skips: skips)
    let mixedGoal = DashboardSnapshot(status: sample.status, tools: .ready(increased), totals: totals, recent: confirmed, skips: skips)
    let duplicate = DashboardSnapshot(status: sample.status, tools: .ready(fallback), totals: totals, recent: confirmed, skips: skips)
    let zero = DashboardSnapshot(status: sample.status, tools: .ready(noFolds), totals: totals, recent: confirmed, skips: skips)
    let other = DashboardSnapshot(status: "시간 초과 · 일시 정지 후 재개하세요", tools: .unavailable, totals: mixed, recent: pending)
    let empty = DashboardSnapshot(status: "ChatGPT 대기 중", tools: .ready(noSavings), totals: ConfirmedTotals(), recent: [])
    let loading = DashboardSnapshot(status: sample.status, tools: .loading, totals: totals, recent: confirmed, skips: skips)
    let report = MenuReport(empty)
    let menu = NSMenu()
    menu.addItem(report.item)
    let emptyHeight = report.item.view!.frame.height
    report.update(sample)
    precondition(report.item.view!.frame.height > emptyHeight && report.item.view!.frame.width == Dashboard.width)
    let fullHeight = report.item.view!.frame.height
    let choice = report.selection
    precondition(choice.report(sample.tools) == .ready(counters))
    precondition(choice.inputs(sample) == InputHistory(recent:latest, totals:totals, skips:skips))
    var stamped = counters
    stamped.rows?[0].submissions = [at + 210, at - 100000]
    stamped.rows?[1].submissions = [at + 6000]
    func snapshot(_ tools: ToolSavings) -> DashboardSnapshot {
        DashboardSnapshot(status: sample.status, tools: .ready(tools), totals: totals,
                          recent: latest, projects: sample.projects, skips: sample.skips)
    }
    let withHooks = snapshot(stamped)
    let merged = choice.inputs(withHooks)
    precondition(merged.recent.count == 5 && merged.totals == totals && merged.skips == skips &&
                 merged.recent.filter { $0.stage == .submitted }.count == 2)
    report.update(dev)
    precondition(report.item.view!.frame.height == fullHeight && choice.report(dev.tools).counters?.release == nil)
    report.update(release)
    precondition(report.item.view!.frame.height == fullHeight && choice.report(release.tools).counters?.development == nil)
    report.update(duplicate)
    precondition(report.item.view!.frame.height == fullHeight && choice.report(duplicate.tools).counters?.development == nil)
    report.update(mixedGoal)
    precondition(report.item.view!.frame.height == fullHeight)
    report.update(sample)
    choice.select(true, in: rows)
    precondition(choice.report(sample.tools) == .ready(first))
    precondition(choice.inputs(sample) == projectA && projectA.recent.count == 5 && projectA.totals.saved == 36)
    precondition(choice.inputs(withHooks).recent.filter { $0.stage == .submitted }.count == 1)
    choice.advance(1, in: rows)
    precondition(choice.report(sample.tools) == .ready(second))
    precondition(choice.inputs(sample) == projectB && projectB.recent.count == 3 && projectB.totals.saved == 18)
    precondition(choice.inputs(withHooks).recent.first?.projectID == rows[1].id)
    precondition(choice.inputs(zero) == InputHistory() && choice.inputs(other) == InputHistory())
    report.update(zero)
    precondition(choice.report(zero.tools) == .ready(recorded))
    precondition(report.item.view!.frame.height == fullHeight)
    var reordered = counters
    reordered.rows = Array(rows.reversed())
    report.update(DashboardSnapshot(status: sample.status, tools: .ready(reordered), totals: totals, recent: confirmed, skips: skips))
    precondition(choice.report(.ready(reordered)) == .ready(second))
    precondition(choice.inputs(snapshot(reordered)) == projectB)
    var missing = counters
    missing.rows = [rows[0]]
    precondition(choice.report(.ready(missing)) == .unavailable)
    precondition(choice.inputs(snapshot(missing)) == InputHistory())
    precondition(comparisonAmount(-0.19999) == "19.99…%" && comparisonAmount(-0.2) == "20.00%")
    precondition(choice.report(empty.tools) == .unavailable)
    choice.advance(1, in: rows)
    precondition(choice.report(sample.tools) == .ready(first))
    choice.select(false, in: rows)
    precondition(choice.report(sample.tools) == .ready(counters))
    report.update(loading)
    precondition(report.item.view!.frame.height == fullHeight && fullHeight < 580)
    report.update(other)
    precondition(report.item.view!.frame.height == fullHeight)
    if ProcessInfo.processInfo.environment["NIX_IR_VERIFY_MENU_CLICKS"] == "1" {
        report.update(sample)
        try checkTabControls(report, rows)
    }
    precondition(Runner.frames.count == 5 && Runner.frames.allSatisfy { $0.isTemplate && $0.size == NSSize(width: 22, height: 18) })
    precondition(Runner.sidebarIcon.isTemplate && Runner.sidebarIcon.size == NSSize(width: 26, height: 26))
    let pulses = Runner.frames.compactMap { $0.tiffRepresentation }
    precondition(Set(pulses).count == Runner.frames.count)
    for (name, data, dark, project) in [
        ("light", sample, false, false), ("dark", sample, true, false),
        ("development", dev, false, false), ("release", release, true, false),
        ("increased", mixedGoal, true, false), ("duplicate", duplicate, false, false),
        ("project", sample, false, true), ("project-dark", sample, true, true),
        ("zero", zero, false, true),
        ("empty", empty, false, false), ("mixed", other, true, false)
    ] {
        let selection = ProjectSelection()
        selection.select(project, in: data.tools.counters?.rows ?? [])
        let panel = Dashboard(data: data, selection: selection)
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
    try renderInsights(sample,clock,directory)
    print("Dashboard development/release A/B, Astra reference, child usage, project switching and eleven previews OK · \(fullHeight) pt")
}

// A real hosting view also exercises clipped/scrollable content and native
// controls, which ImageRenderer alone cannot render for this window.
@MainActor private func renderInsights(_ data: DashboardSnapshot, _ clock: Date, _ directory: URL) throws {
    let selection = ProjectSelection()
    var demo = data.tools.counters!
    demo.rows?[1].label = "project-b"
    let snapshot = DashboardSnapshot(status:data.status, tools:.ready(demo), totals:data.totals,
                                     recent:data.recent, projects:data.projects, skips:data.skips)
    let model = InsightsState(root:nil,data:snapshot,selection:selection,reload:{})
    model.connected = true
    model.refreshed = clock
    let rows = model.rows
    precondition(!rows.contains { $0.id == demo.history311?.rows.first?.id })
    precondition(model.snapshot.tools.counters?.matched?.total == 205_032_105)
    model.page = .history
    model.choose(rows[0].id)
    precondition(model.page == .overview && selection.report(data.tools).counters?.history311 == nil)
    precondition(selection.inputs(data).totals.saved == 36)
    model.page = .tests
    model.choose(rows[1].id)
    precondition(model.page == .overview && selection.report(data.tools).counters?.development312 == nil)
    precondition(selection.report(data.tools).counters?.matched?.turns == 5)
    model.choose(nil)
    precondition(selection.report(data.tools).counters?.matched?.turns == 14)
    let f = DateFormatter()
    f.locale = Locale(identifier:"en_US_POSIX")
    f.calendar = Calendar(identifier:.gregorian)
    f.dateFormat = "yyyy-MM-dd"
    let values = [1120, 2030, 1340, 2840, 1680, 2400, 1730]
    let days = values.enumerated().map { i, saved in
        ActivityDetail.Day(date:f.string(from:f.calendar.date(byAdding:.day,value:i-6,to:clock)!),
            commands: 14, folds:4, saved:saved, before:saved+590+(i == 6 ? 10 : 0), after:590+(i == 6 ? 10 : 0))
    }
    let detail = ActivityDetail(auto:.init(commands:96,reasons:["unsupported_command":40,"sensitive_detected":18,"read_baseline":12]),
        manual:.init(commands:2,reasons:[:]), daily:days, skipped:0, projects:2, breakdown:[
            rows[0].id: .init(commands:63,folds:13,saved:5960,reason:"unsupported_command",count:40),
            rows[1].id: .init(commands:33,folds:13,saved:6352,reason:"sensitive_detected",count:12)])
    precondition(detail.auto.folded == 26 && detail.auto.kept == 70 && detail.auto.coverage == 26.0/96)
    precondition(detail.matches(demo) && detail.summary(rows[0])?.commands == 63)
    precondition(detail.summary(rows[1])?.explanation == "민감 정보 보호 12건")
    precondition(ActivityDetail.Channel(commands:0,reasons:[:]).coverage == nil)
    precondition(ActivityDetail.Channel(commands:4,reasons:["read_baseline":4]).coverage == 0)
    precondition(ActivityDetail.Breakdown(commands:0,folds:0,saved:0,reason:nil,count:0).valid)
    precondition(ActivityDetail.Breakdown(commands:3,folds:3,saved:60,reason:nil,count:0).valid)
    precondition(!ActivityDetail.Breakdown(commands:1,folds:1,saved:12,reason:"short_log",count:1).valid)
    var badScope = detail
    badScope.breakdown[rows[0].id] = .init(commands:63,folds:13,saved:5959,reason:"unsupported_command",count:40)
    precondition(badScope.summary(rows[0]) == nil)
    badScope.breakdown[rows[1].id] = .init(commands:33,folds:13,saved:6352,reason:"unknown",count:12)
    let badBytes = try JSONEncoder().encode(badScope)
    precondition(ActivityDetail.decode(badBytes) == nil)
    let encoded = try JSONEncoder().encode(detail)
    precondition(ActivityDetail.decode(encoded) == detail)
    let invalid = String(decoding:encoded,as:UTF8.self).replacingOccurrences(of:"read_baseline",with:"unknown_reason")
    precondition(ActivityDetail.decode(Data(invalid.utf8)) == nil)
    model.detail = detail
    model.choose(rows[0].id)
    precondition(model.scopedDetail == nil)
    model.choose(nil)
    precondition(model.scopedDetail == detail)
    model.detail = ActivityDetail(auto:detail.auto,manual:detail.manual,daily:[],skipped:2,projects:0)
    precondition(model.scopedDetail == nil)
    model.detail = detail
    let rect = NSRect(x:0,y:0,width:1140,height:810)
    let window = NSWindow(contentRect:rect,styleMask:.borderless,backing:.buffered,defer:false)
    window.isReleasedWhenClosed = false
    window.ignoresMouseEvents = true
    window.alphaValue = 0
    window.setFrameOrigin(NSPoint(x:-30000,y:-30000))
    defer { window.orderOut(nil) }
    for page in InsightsPage.allCases {
        model.page = page
        let dark = page != .model && page != .input
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        let view = NSHostingView(rootView: InsightsView(state:model,selection:selection))
        view.sizingOptions = []
        window.contentView = view
        window.setContentSize(page == .model ? NSSize(width:920,height:680) : rect.size)
        window.orderFront(nil)
        window.display()
        RunLoop.current.run(until:Date(timeIntervalSinceNow:0.12))
        view.layoutSubtreeIfNeeded()
        guard let image = view.bitmapImageRepForCachingDisplay(in:view.bounds) else { throw CocoaError(.coderInvalidValue) }
        view.cacheDisplay(in:view.bounds,to:image)
        guard let png = image.representation(using:.png,properties:[:]), png.count > 12000 else { throw CocoaError(.coderInvalidValue) }
        let suffix = page == .overview ? "dashboard" : "dashboard-" + page.symbol
        try png.write(to:directory.appendingPathComponent("nix-" + suffix + ".png"),options:.atomic)
    }
    print("Dashboard window OK · six pages, compact counts, scoped usage, separate V3.12 tests and history")
}
