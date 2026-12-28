import AppKit
import CryptoKit
import ServiceManagement

enum Login {
    static var installed: Bool {
        let path = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/NIX-IR Composer.app")
        return Bundle.main.bundleIdentifier == "lab.mac-automation.nix-ir-composer" &&
            Bundle.main.bundleURL.standardizedFileURL.path == path.standardizedFileURL.path
    }
    static var state: String {
        switch SMAppService.mainApp.status {
        case .enabled: return "enabled"
        case .notRegistered: return "disabled"
        case .requiresApproval: return "approval"
        case .notFound: return "unavailable"
        @unknown default: return "unknown"
        }
    }
    static func change(_ enable: Bool) throws {
        guard installed else { throw CocoaError(.fileNoSuchFile) }
        let item = SMAppService.mainApp
        if enable {
            if item.status == .notRegistered || item.status == .notFound { try item.register() }
        } else if item.status == .enabled || item.status == .requiresApproval {
            try item.unregister()
        }
    }
}

// Short-lived challenge. Only a random id and a clock are written here.
// The hook names its response with the digest of the *submitted* body.
// The matching digest of the proposed replacement is never published in advance.
struct Receipt {
    struct Ticket: Codable { let id: String; let issued: Int64 }
    struct Ack: Codable { let id: String; let at: Int64 }
    let ticket: Ticket
    let folder: URL
    let expected: URL
    static func ms() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    private static func valid(_ path: URL, dir: Bool) -> Bool {
        var s = stat()
        guard lstat(path.path, &s) == 0, s.st_uid == getuid(),
              (s.st_mode & 0o077) == 0, (s.st_mode & S_IFMT) == (dir ? S_IFDIR : S_IFREG) else { return false }
        return dir || (s.st_nlink == 1 && s.st_size <= 512)
    }

    init?(root: URL, text: String) {
        let dir = root.appendingPathComponent(".composer",isDirectory:true)
        let ticket = Ticket(id: UUID().uuidString, issued: Self.ms())
        let dest = dir.appendingPathComponent("ticket.json")
        let tmp = dir.appendingPathComponent(ticket.id + ".part")
        do {
            guard Self.valid(root,dir:true) else { return nil }
            if mkdir(dir.path,0o700) != 0 && errno != EEXIST { return nil }
            guard Self.valid(dir,dir:true) else { return nil }
            let bytes = try JSONEncoder().encode(ticket)
            let fd = Darwin.open(tmp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
            guard fd >= 0 else { return nil }
            defer { Darwin.close(fd); unlink(tmp.path) }
            guard bytes.withUnsafeBytes({ Darwin.write(fd,$0.baseAddress!,bytes.count) }) == bytes.count,
                  rename(tmp.path, dest.path) == 0 else { return nil }
        } catch { return nil }
        let hex = SHA256.hash(data: Data((ticket.id + "\n" + text).utf8)).map { String(format:"%02x",$0) }.joined()
        self.folder = dir
        self.ticket = ticket
        self.expected = dir.appendingPathComponent(ticket.id + "." + hex + ".ack")
    }

    func confirmed() -> Bool {
        guard Self.valid(folder, dir:true), Self.valid(expected, dir:false),
              let data = try? Data(contentsOf:expected),
              let ack = try? JSONDecoder().decode(Ack.self,from:data) else { return false }
        return ack.id == ticket.id && ack.at >= ticket.issued && ack.at <= ticket.issued+15000 && ack.at <= Self.ms()+100
    }

    func clear() {
        guard Self.valid(folder,dir:true) else { return }
        let path = folder.appendingPathComponent("ticket.json")
        if Self.valid(path,dir:false), let data = try? Data(contentsOf:path),
           let current = try? JSONDecoder().decode(Ticket.self,from:data), current.id == ticket.id {
            unlink(path.path)
        }
        for file in (try? FileManager.default.contentsOfDirectory(atPath:folder.path)) ?? [] {
            if file.hasPrefix(ticket.id + ".") && file.hasSuffix(".ack") { unlink(folder.appendingPathComponent(file).path) }
        }
    }

    static func sweep(_ root: URL) {
        let dir = root.appendingPathComponent(".composer")
        guard valid(dir,dir:true) else { return }
        for name in (try? FileManager.default.contentsOfDirectory(atPath:dir.path)) ?? [] {
            guard name == "ticket.json" || name.range(of:"^[A-Fa-f0-9-]{36}([.][a-f0-9]{64}[.]ack|[.]part)$", options:.regularExpression) != nil else { continue }
            let path = dir.appendingPathComponent(name)
            if valid(path,dir:false), let date = try? path.resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate,
               Date().timeIntervalSince(date) > 20 { unlink(path.path) }
        }
    }
}

struct Entry: Equatable {
    enum Stage: String {
        case pending = "작성란 압축 · 접수 대기"
        case confirmed = "압축문 접수 확인"
        case unknown = "작성란 압축 · 접수 미확인"
        case unchanged = "원문 유지"
        case submitted = "훅 접수"
        case held = "전송 보류 · 작성란 확인"
    }
    var stage: Stage
    var time = Date()
    var before = 0
    var after = 0
    var note = ""
    var projectID: String?
    var protectedBeforeWorker = false
    var clockText: String { Self.clock.string(from: time) }
    private static let clock: DateFormatter = {
        let clock = DateFormatter()
        clock.dateFormat = "HH:mm:ss"
        return clock
    }()
    var detail: String {
        guard before > after else {
            switch note {
            case "ime_state_unavailable": return "입력 조합 상태 확인 불가"
            case "ime_composition": return "입력 조합 보호"
            case "unknown_attachment_risk": return "첨부 여부 확인 필요"
            case "selected_text": return "선택 영역 보호"
            case "immutable_mismatch": return "원문 일치 검증 실패"
            case DraftGuard.noCandidate: return "안전하게 줄일 압축 후보 없음"
            default: return note
            }
        }
        let pct = String(format:"%.1f", Double(before-after)*100/Double(before))
        return "본문 추정 \(before) → \(after)토큰 · −\(before-after) (\(pct)%)"
    }
    var summary: String {
        clockText + "  " + stage.rawValue + "  ·  " + detail
    }
    static func statusTitle(paused: Bool, last: Entry?, recent: Bool) -> String {
        if paused { return "Ⅱ" }
        guard let last, last.stage == .pending || recent else { return "" }
        return last.badge
    }
    private var badge: String {
        switch stage {
        case .confirmed: return "✓ −\(before-after)"
        case .pending: return "…"
        case .unknown: return "?"
        case .held: return "!"
        case .unchanged, .submitted: return "="
        }
    }
}

// A bounded history per identity. The summary is cumulative for this launch,
// not just the last five entries. No draft, window title, or label is kept.
struct InputHistory: Equatable {
    // Launch-only counters, separate from confirmed token pairs. A protected
    // draft after transformation or a failed write is not an early skip.
    struct Skips: Equatable {
        var protected = 0
        var noCandidate = 0
    }
    var recent: [Entry] = []
    var totals = ConfirmedTotals()
    var skips = Skips()

    mutating func insert(_ entry: Entry) {
        if entry.stage == .unchanged {
            if entry.protectedBeforeWorker { skips.protected += 1 }
            else if entry.note == DraftGuard.noCandidate { skips.noCandidate += 1 }
        }
        recent.insert(entry, at: 0)
        if recent.count > 5 { recent.removeLast() }
    }

    mutating func settle(_ entry: Entry) {
        // Only one receipt can be outstanding. It may have left this list.
        if let i = recent.firstIndex(where: { $0.stage == .pending }) { recent[i] = entry }
        totals.add(entry)
    }
}

final class Feedback {
    let root: URL
    private var all = InputHistory()
    private(set) var projects: [String: InputHistory] = [:]
    var recent: [Entry] { all.recent }
    var totals: ConfirmedTotals { all.totals }
    var skips: InputHistory.Skips { all.skips }
    private var pending: (proof: Receipt, entry: Entry)?
    private var retired: [Receipt] = []
    private var nextSweep: TimeInterval = 0
    var confirmed: Int { totals.count }
    var saved: Int { totals.saved }
    var changed: ((Entry) -> Void)?

    init(_ root: URL) { self.root = root }
    func settle(now: Int64 = Receipt.ms(), finish: Bool = false) {
        for old in retired { old.clear() }
        retired.removeAll()
        if let proof = pending?.proof {
            let ok = proof.confirmed()
            if ok || now >= proof.ticket.issued+15000 || finish {
                proof.clear()
                resolve(ok, notify: !finish)
            }
        }
        if Date.timeIntervalSinceReferenceDate >= nextSweep {
            Receipt.sweep(root)
            nextSweep = Date.timeIntervalSinceReferenceDate + 30
        }
    }
    private func resolve(_ ok: Bool, notify: Bool) {
        guard var entry = pending?.entry else { return }
        pending = nil
        let latest = recent.first?.stage == .pending
        entry.stage = ok ? .confirmed : .unknown
        all.settle(entry)
        if let id = entry.projectID { projects[id]?.settle(entry) }
        if notify && latest { changed?(entry) }
    }

    func record(_ input: Entry, replacement: String? = nil) {
        var entry = input
        if let text = replacement {
            if let old = pending?.proof {
                resolve(old.confirmed(), notify: false)
                retired.append(old)
            }
            if let proof = Receipt(root: root, text: text) { pending = (proof, entry) }
            else { entry.stage = .unknown }
        }
        all.insert(entry)
        if let id = entry.projectID { projects[id, default: InputHistory()].insert(entry) }
        changed?(entry)
    }
}

// Sum token counts before dividing. Unchanged, pending, and unverified
// replacements have no confirmed token pair and never enter the rate.
struct ConfirmedTotals: Equatable {
    private(set) var count = 0
    private(set) var before = 0
    private(set) var after = 0
    var saved: Int { before - after }
    var ratio: Double? { before == 0 ? nil : Double(saved) / Double(before) }
    mutating func add(_ entry: Entry) {
        guard entry.stage == .confirmed, entry.before > entry.after, entry.after > 0 else { return }
        count += 1
        before += entry.before
        after += entry.after
    }
}

// Nonactivating, transient status view. No system notification permission,
// chat contents, application activation or keyboard focus changes.
@MainActor final class Banner {
    private let panel = NSPanel(contentRect:NSRect(x:0,y:0,width:330,height:74),
                                styleMask:[.borderless,.nonactivatingPanel], backing:.buffered,defer:false)
    private let title = NSTextField(labelWithString:"")
    private let detail = NSTextField(labelWithString:"")
    private var hide: DispatchWorkItem?
    init() {
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces,.fullScreenAuxiliary,.transient]
        let box = NSVisualEffectView(frame:NSRect(x:0,y:0,width:330,height:74))
        box.material = .popover
        box.state = .active
        box.wantsLayer = true
        box.layer?.cornerRadius = 15
        box.layer?.masksToBounds = true
        title.font = .systemFont(ofSize:14,weight:.semibold)
        detail.font = .monospacedDigitSystemFont(ofSize:12,weight:.regular)
        detail.textColor = .secondaryLabelColor
        title.frame = NSRect(x:18,y:39,width:296,height:20)
        detail.frame = NSRect(x:18,y:15,width:296,height:18)
        box.addSubview(title)
        box.addSubview(detail)
        panel.contentView = box
    }
    func dismiss() { hide?.cancel(); panel.orderOut(nil) }
    func show(_ entry: Entry) {
        guard let screen = NSScreen.main else { return }
        hide?.cancel()
        title.stringValue = "NIX   " + entry.stage.rawValue
        title.textColor = entry.stage == .confirmed ? .systemGreen : .labelColor
        detail.stringValue = entry.detail
        panel.setFrameTopLeftPoint(NSPoint(x:screen.visibleFrame.maxX-346,y:screen.visibleFrame.maxY-14))
        panel.orderFrontRegardless()
        let task = DispatchWorkItem { [weak self] in self?.panel.orderOut(nil) }
        hide = task
        DispatchQueue.main.asyncAfter(deadline:.now()+3,execute:task)
    }
}
