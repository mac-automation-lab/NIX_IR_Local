import SwiftUI

// Only aggregate counters cross this boundary. A new scope has no data until
// its own response arrives, even when a slower read is still pending.
struct ActivityDetail: Codable, Equatable, Sendable {
    struct Channel: Codable, Equatable, Sendable {
        let commands: Int
        let reasons: [String: Int]
        var kept: Int { reasons.values.reduce(0,+) }
        var folded: Int { commands - kept }
        // Same conservative definition as coverage() in optimize/metrics.ts.
        var targeted: Int {
            ["short_log","no_exact_repeat","below_threshold","read_baseline","roundtrip_mismatch"]
                .reduce(folded) { $0 + (reasons[$1] ?? 0) }
        }
        var ranked: [String] {
            reasons.keys.sorted {
                let a = reasons[$0] ?? 0, b = reasons[$1] ?? 0
                return a == b ? $0 < $1 : a > b
            }
        }
        var coverage: Double? { commands > 0 ? Double(folded) / Double(commands) : nil }
        var valid: Bool {
            guard (0...9_007_199_254_740_991).contains(commands), reasons.count <= 32 else { return false }
            return reasons.allSatisfy { key, n in
                n > 0 && n <= commands && ToolActivity(commands: commands, reason: key, count: n).reasonLabel != nil
            } && kept <= commands
        }
    }
    struct Breakdown: Codable, Equatable, Sendable {
        let commands, folds, saved: Int
        let reason: String?
        let count: Int
        var top: ToolActivity { ToolActivity(commands:commands, reason:reason, count:count) }
        var valid: Bool {
            guard (0...9_007_199_254_740_991).contains(commands), (0...commands).contains(folds),
                  (folds...9_007_199_254_740_991).contains(saved), folds > 0 || saved == 0 else { return false }
            if commands == folds { return reason == nil && count == 0 }
            return (1...(commands - folds)).contains(count) && top.reasonLabel != nil
        }
        var explanation: String {
            if commands == 0 { return "도구 기록 없음" }
            return reason == nil ? "모두 축약" : top.skipSummary
        }
    }
    struct Day: Codable, Equatable, Identifiable, Sendable {
        let date: String
        let commands, folds, saved, before, after: Int
        var id: String { date }
        var valid: Bool {
            (1...9_007_199_254_740_991).contains(commands) && folds <= commands &&
            ToolVolume(before: before, after: after, saved: saved, folds: folds).valid &&
            date.range(of: #"^\d{4}-\d\d-\d\d$"#, options: .regularExpression) != nil
        }
    }
    let auto, manual: Channel
    let daily: [Day]
    let skipped, projects: Int
    var breakdown: [String:Breakdown] = [:]
    // Summary and details are independent reads. Never mix two snapshots
    // across a new fold or combine totals for a different set of profiles.
    func matches(_ s: ToolSavings) -> Bool {
        projects == s.projects && auto.folded == s.auto.folds
    }
    func summary(_ row: ProjectRow) -> Breakdown? {
        guard let item = breakdown[row.id], item.folds == row.metrics.auto.folds,
              item.saved == row.metrics.auto.saved else { return nil }
        return item
    }
    static func decode(_ bytes: Data) -> Self? {
        guard let d = try? JSONDecoder().decode(Self.self, from: bytes),
              d.auto.valid, d.manual.valid, d.projects >= 0, d.skipped >= 0,
              d.breakdown.count <= min(512, d.projects),
              d.breakdown.allSatisfy({ key, item in
                  key.utf8.count == 12 && key.range(of: "^[a-f0-9]{12}$", options:.regularExpression) != nil && item.valid
              }),
              d.daily.count <= 31, d.daily.allSatisfy(\.valid),
              zip(d.daily, d.daily.dropFirst()).allSatisfy({ $0.date < $1.date }) else { return nil }
        return d
    }
    static func read(_ root: URL, id: String?) -> Self? {
        let args = ["--details"] + (id.map { [$0] } ?? [])
        return ToolSavings.readPayload(root, arguments: args).flatMap(decode)
    }
}

enum InsightsPage: String, CaseIterable {
    case overview = "한눈에 보기", model = "모델 사용량", tools = "축약 상세", input = "작성란 입력", tests = "별도 A/B 시험"
    case history = "이전 누적 기록"
    var global: Bool { self == .tests || self == .history }
    var symbol: String {
        switch self {
        case .overview: return "square.grid.2x2"
        case .model: return "cpu"
        case .tools: return "arrow.down.right.and.arrow.up.left"
        case .input: return "keyboard"
        case .tests: return "chart.bar.xaxis"
        case .history: return "clock.arrow.circlepath"
        }
    }
}

@MainActor final class InsightsState: ObservableObject {
    @Published var snapshot: DashboardSnapshot
    @Published var connected = false
    @Published var page = InsightsPage.overview
    @Published var detail: ActivityDetail?
    @Published var pending = false
    @Published var refreshed: Date?
    let selection: ProjectSelection
    let reload: () -> Void
    private let root: URL?
    private var currentID: String?
    private var ticket = 0
    private let queue = DispatchQueue(label: "nix-ir.activity", qos: .utility)
    private var scheduled: DispatchWorkItem?

    init(root: URL?, data: DashboardSnapshot, selection: ProjectSelection, reload: @escaping () -> Void) {
        self.root = root
        self.snapshot = data
        self.selection = selection
        self.reload = reload
    }
    var rows: [ProjectRow] { snapshot.tools.counters?.rows ?? [] }
    var scope: String? {
        guard selection.byProject, let i = selection.index(rows) else { return nil }
        return rows[i].id
    }
    var scopedDetail: ActivityDetail? {
        guard currentID == scope, let detail else { return nil }
        if selection.byProject {
            guard scope != nil, detail.projects == 1, detail.skipped == 0 else { return nil }
        } else if detail.projects == 0 && (detail.skipped > 0 || (snapshot.tools.counters?.projects ?? 0) > 0) {
            return nil
        }
        return detail
    }
    func update(_ data: DashboardSnapshot, connected: Bool, readDetails: Bool) {
        if data != snapshot { snapshot = data }
        if self.connected != connected { self.connected = connected }
        if readDetails, data.tools.counters != nil { refreshed = Date() }
        if readDetails || currentID != scope { requestDetails() }
    }
    func choose(_ id: String?) {
        selection.choose(id, in: rows)
        if page.global { page = .overview }
        if currentID != scope { requestDetails() }
    }
    func requestDetails() {
        guard let root else { return } // synthetic previews never touch a live profile
        cancelRead()
        let id = scope
        if currentID != id { detail = nil }
        currentID = id
        guard !selection.byProject || id != nil else { detail = nil; return }
        pending = true
        let generation = ticket
        // A plain DispatchWorkItem inherits MainActor isolation from this
        // method and traps when libdispatch invokes it on the utility queue.
        let work = DispatchWorkItem { @Sendable [weak self] in
            let result = ActivityDetail.read(root, id: id)
            DispatchQueue.main.async { [weak self] in
                guard let self, generation == self.ticket, self.scope == id else { return }
                self.pending = false
                self.detail = result
            }
        }
        scheduled = work
        queue.async(execute: work)
    }
    func cancelRead() {
        ticket += 1
        scheduled?.cancel()
        scheduled = nil
        pending = false
    }
}

// Accessory apps have no standard application menu to route Cmd-W/Cmd-R.
private final class ReportWindow: NSWindow {
    var reload: (() -> Void)?
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command {
            switch event.charactersIgnoringModifiers {
            case "w": performClose(nil); return true
            case "r": reload?(); return true
            case "m": performMiniaturize(nil); return true
            default: break
            }
        }
        return super.performKeyEquivalent(with: event)
    }
}

@MainActor final class InsightsWindow: NSObject, NSWindowDelegate {
    private let panel: ReportWindow
    private let state: InsightsState
    var isVisible: Bool { panel.isVisible && !panel.isMiniaturized }
    init(root: URL, data: DashboardSnapshot, selection: ProjectSelection, persistFrame: Bool = true, reload: @escaping () -> Void) {
        state = InsightsState(root: root, data: data, selection: selection, reload: reload)
        let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1200, height: 800)
        let size = NSSize(width: min(1150, screen.width - 36), height: min(810, screen.height - 44))
        panel = ReportWindow(contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        super.init()
        panel.title = "NIX 대시보드"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.fullScreenPrimary, .moveToActiveSpace]
        panel.reload = reload
        panel.delegate = self
        panel.minSize = NSSize(width: 920, height: 560)
        let content = NSHostingView(rootView: InsightsView(state: state, selection: selection).ignoresSafeArea())
        content.sizingOptions = []
        panel.contentView = content
        panel.center()
        if persistFrame { panel.setFrameAutosaveName("NIX-IR Insights") }
    }
    func show(_ data: DashboardSnapshot, connected: Bool) {
        if panel.isMiniaturized { panel.deminiaturize(nil) }
        state.update(data, connected: connected, readDetails: false)
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
    }
    func refresh(_ data: DashboardSnapshot, connected: Bool, readDetails: Bool = false) {
        guard isVisible else { return }
        state.update(data, connected: connected, readDetails: readDetails)
    }
    func windowDidDeminiaturize(_ notification: Notification) { state.reload() }
    func windowWillClose(_ notification: Notification) { state.cancelRead() }
}

// Rendering a snapshot with a nil root skips the background read entirely.
// Drive the real window, worker and main-queue delivery without taking focus.
extension InsightsWindow {
    static func verifyRefresh(root: URL) -> Bool {
        guard let data = ToolSavings.read(root), let rows = data.rows, !rows.isEmpty else { return false }
        let snapshot = DashboardSnapshot(status: "", tools: .ready(data), totals: ConfirmedTotals(), recent: [])
        let window = InsightsWindow(root: root, data: snapshot, selection: ProjectSelection(),
                                    persistFrame: false, reload: {})
        let state = window.state
        window.panel.alphaValue = 0
        window.panel.ignoresMouseEvents = true
        window.panel.orderFront(nil)
        defer { if window.isVisible { window.panel.close() } }

        func settled(_ id: String?, projects: Int) -> Bool {
            let limit = stamp() + 12
            while state.pending && stamp() < limit {
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.025))
            }
            guard !state.pending, state.scope == id, let detail = state.scopedDetail,
                  detail.projects == projects else { return false }
            return id == nil ? detail.matches(data) : detail.breakdown.isEmpty
        }
        window.refresh(snapshot, connected: true, readDetails: true)
        guard state.pending, settled(nil, projects: data.projects) else { return false }
        state.page = .tools
        state.choose(rows[0].id)
        guard state.pending, settled(rows[0].id, projects: 1) else { return false }
        // Immediately supersede one request and then cancel another on close.
        window.refresh(snapshot, connected: true, readDetails: true)
        state.choose(nil)
        guard settled(nil, projects: data.projects) else { return false }
        // Recreate the metric cards after their original text views have left
        // the hierarchy. External accessibility traversal is tested separately.
        for page in [InsightsPage.overview, .model, .tools, .overview] {
            state.page = page
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.025))
            window.panel.contentView?.layoutSubtreeIfNeeded()
            guard window.isVisible, state.page == page, state.scope == nil else { return false }
        }
        window.refresh(snapshot, connected: true, readDetails: true)
        guard state.pending else { return false }
        window.panel.close()
        return !state.pending
    }
}
