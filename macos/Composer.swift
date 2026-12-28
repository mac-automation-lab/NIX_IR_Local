import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ServiceManagement

// Limit AX reads to the focused ChatGPT instance and its Codex composer.
// Never post an Enter, simulate paste, or touch the system clipboard.
private let targetID = "com.openai.codex"
private let userHome = FileManager.default.homeDirectoryForCurrentUser
private let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["NIX_IR_HOME"]
    ?? userHome.appendingPathComponent(".nix-ir").path)
private func flag(_ name: String) -> Bool {
    let url = root.appendingPathComponent(".bindings/\(name).json")
    return (try? Data(contentsOf: url)) == Data("true".utf8)
}
private func active() -> Bool { flag("composer") && flag("compress") }
func stamp() -> Double { ProcessInfo.processInfo.systemUptime }

func attr(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, key as CFString, &v) == .success else { return nil }
    return v
}
func string(_ item: AXUIElement, _ key: String) -> String { attr(item, key) as? String ?? "" }
func element(_ item: AXUIElement, _ key: String) -> AXUIElement? {
    guard let v = attr(item, key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}
func children(_ e: AXUIElement) -> [AXUIElement] { attr(e,"AXChildren") as? [AXUIElement] ?? [] }
func classes(_ e: AXUIElement) -> [String] { attr(e,"AXDOMClassList") as? [String] ?? [] }
private func replace(_ field: AXUIElement, _ text: String) -> Bool {
    AXUIElementSetAttributeValue(field, "AXValue" as CFString, text as CFString) == .success
}
private func equals(_ field: AXUIElement, _ text: String) -> Bool {
    guard let value = attr(field,"AXValue") as? String else { return false }
    return value.utf8.elementsEqual(text.utf8)
}
private func focus(_ app: AXUIElement, pid: pid_t) -> AXUIElement? {
    guard let front = NSWorkspace.shared.frontmostApplication,
          front.bundleIdentifier == targetID, front.processIdentifier == pid,
          let f = element(app,"AXFocusedUIElement"), ["AXTextArea","AXTextField"].contains(string(f,"AXRole")),
          string(f,"AXSubrole") == "", classes(f).contains("ProseMirror"),
          ["AXTitle","AXDescription"].contains(where: { string(f,$0).localizedCaseInsensitiveContains("Codex") }),
          let par = element(f,"AXParent"), classes(par).contains(where: { $0.hasPrefix("ComposerLayoutBody-") }) else { return nil }
    var writable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(f,"AXValue" as CFString,&writable) == .success, writable.boolValue else { return nil }
    return f
}

// Match the window title to a unique chat in the project sidebar. No transcript
// text is traversed. An unavailable or ambiguous match has no phrase memory.
private func project(_ window: AXUIElement, until: Double) -> String {
    let title = string(window,"AXTitle")
    if title.isEmpty { return "" }
    var matches = [String](), budget = 750
    func walk(_ item: AXUIElement, label: String, depth: Int) {
        if depth > 40 || budget < 0 { return }
        budget -= 1
        if stamp() >= until { budget = -1; return }
        let role = string(item,"AXRole")
        if ["AXStaticText","AXTextArea","AXImage","AXMenuBar"].contains(role) { return }
        if role == "AXButton" {
            if !label.isEmpty && string(item,"AXTitle") == title { matches.append(label) }
            return
        }
        if classes(item).contains("thread-scroll-container") { return }
        var group = label
        if role == "AXList" {
            let name = string(item,"AXTitle")
            if name.hasPrefix("Chats in ") { group = String(name.dropFirst(9)) }
            else if name.hasSuffix("의 채팅") { group = String(name.dropLast(4)) }
        }
        for child in children(item) { walk(child, label: group, depth: depth + 1) }
    }
    walk(window, label: "", depth: 0)
    return matches.count == 1 && budget >= 0 ? matches[0] : ""
}

// One JSON line each way over private pipes. A timeout discards the worker,
// so a late reply can never be used for a different submission.
private final class Worker {
    let process = Process()
    let input = Pipe(), output = Pipe()
    var ready = false
    init() {
        guard let node = Bundle.main.object(forInfoDictionaryKey:"NixNode") as? String,
              let script = Bundle.main.url(forResource: "composer", withExtension: "cjs") else { return }
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [script.path]
        process.environment = ["HOME":userHome.path, "NIX_IR_HOME":root.path, "PATH":"/usr/bin:/bin"]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            let inputFD = input.fileHandleForWriting.fileDescriptor
            guard fcntl(inputFD, F_SETFL, O_NONBLOCK) != -1 else { stop(); return }
            let data = try readLine(until: stamp()+5.0)
            ready = (try JSONDecoder().decode([String:Bool].self, from:data))["ready"] == true
        } catch { stop() }
    }
    deinit { stop() }
    func stop() {
        ready = false
        if process.isRunning { process.terminate() }
    }
    private func readLine(until: Double) throws -> Data {
        let fd = output.fileHandleForReading.fileDescriptor
        var buf = Data()
        while buf.count < 262144 {
            var item = pollfd(fd:fd, events:Int16(POLLIN), revents:0)
            let ms = Int32((until - stamp()) * 1000)
            guard ms > 0, poll(&item,1,ms) == 1, item.revents & Int16(POLLIN) != 0 else { break }
            var chunk = [UInt8](repeating:0,count:8192)
            let n = Darwin.read(fd,&chunk,8192)
            guard n > 0 else { break }
            buf.append(contentsOf:chunk.prefix(n))
            if buf.last == 10 { return buf }
        }
        throw CocoaError(.fileReadUnknown)
    }
    func transform(_ text: String, label: String, preview: Bool, until: Double) -> Result? {
        guard ready, process.isRunning, stamp() < until else { return nil }
        do {
            var data = try JSONSerialization.data(withJSONObject:["text":text,"label":label,"preview":preview])
            data.append(10)
            let fd = input.fileHandleForWriting.fileDescriptor
            try data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
                var offset = 0
                while offset < data.count {
                    var item = pollfd(fd:fd,events:Int16(POLLOUT),revents:0)
                    let ms = Int32((until - stamp()) * 1000)
                    guard ms > 0, poll(&item,1,ms) == 1 else { throw CocoaError(.fileWriteUnknown) }
                    let n = Darwin.write(fd,bytes.baseAddress!.advanced(by:offset),data.count-offset)
                    guard n > 0 else { throw CocoaError(.fileWriteUnknown) }
                    offset += n
                }
            }
            return try JSONDecoder().decode(Result.self, from:readLine(until:until))
        } catch { stop(); return nil }
    }
}

private func shouldHandle(_ event: CGEvent) -> Bool {
    event.type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == kVK_Return &&
        event.getIntegerValueField(.keyboardEventAutorepeat) == 0 &&
        event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand, .maskSecondaryFn]).isEmpty
}

private final class Composer {
    var worker = Worker()
    let safety = ComposerGuard()
    var pid: pid_t = -1
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var suspended = false
    let feedback = Feedback(root)
    var inputRows: [ProjectRow] = []

    // Only inspect the same window's sidebar on Return. A protected draft
    // never enters the worker just to classify an event.
    private func inputID(_ app: AXUIElement, window: AXUIElement, title: String,
                         label: String?, until: Double) -> String? {
        guard !inputRows.isEmpty, !title.isEmpty else { return nil }
        if let label { return ProjectRow.inputID(label, in: inputRows) }
        guard stamp() < until else { return nil }
        let candidate = project(window, until: until)
        guard !candidate.isEmpty, stamp() < until, let current = element(app,"AXFocusedWindow"),
              CFEqual(current, window), string(current,"AXTitle").utf8.elementsEqual(title.utf8) else { return nil }
        return ProjectRow.inputID(candidate, in: inputRows)
    }
    var pause = false
    var status: String {
        if pause { return "일시 정지" }
        if !AXIsProcessTrusted() { return "손쉬운 사용 권한 필요" }
        if !active() { return "설정 꺼짐" }
        if !worker.ready { return "로컬 처리기 확인 필요" }
        if suspended { return "시간 초과 · 일시 정지 후 재개하세요" }
        if pid == -1 { return "ChatGPT 대기 중" }
        return tap == nil ? "Enter 연결 실패" : "Codex 작성란에서 작동 중"
    }
    func detach() {
        safety.reset()
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(),source,.commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
        source = nil
        tap = nil
        pid = -1
    }
    func refresh() {
        if pause { suspended = false }
        guard !pause, !suspended, AXIsProcessTrusted(), active(),
              let app = NSRunningApplication.runningApplications(withBundleIdentifier:targetID).first(where: {
                  !$0.isTerminated && $0.bundleURL?.lastPathComponent == "ChatGPT.app"
              }) else { detach(); return }
        if !worker.ready || !worker.process.isRunning { detach(); worker = Worker() }
        guard worker.ready else { return }
        if app.processIdentifier == pid && tap != nil { return }
        detach()
        pid = app.processIdentifier
        // A process-specific tap, never a global keyboard listener. The only
        // event that can read the composer is an unmodified physical Return.
        tap = CGEvent.tapCreateForPid(pid:pid,place:.headInsertEventTap,options:.defaultTap,
            eventsOfInterest:CGEventMask(1)<<CGEventType.keyDown.rawValue,callback:{ _,type,event,raw in
                let owner = Unmanaged<Composer>.fromOpaque(raw!).takeUnretainedValue()
                if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { owner.suspended = true }
                guard type == .keyDown, shouldHandle(event) else { return Unmanaged.passUnretained(event) }
                return owner.handle() ? Unmanaged.passUnretained(event) : nil
            },userInfo:Unmanaged.passUnretained(self).toOpaque())
        if let tap {
            source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault,tap,0)
            CFRunLoopAddSource(CFRunLoopGetMain(),source,.commonModes)
            CGEvent.tapEnable(tap:tap,enable:true)
        }
    }
    // Only structural counters, no AXValue or title polling.
    func sampleStructure() {
        guard !pause, !suspended, pid > 0, tap != nil, AXIsProcessTrusted(), active(),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.012)
        if let field = element(app,"AXFocusedUIElement") { safety.sample(field) }
    }
    var diagnostic = "unchanged"
    // The original key continues exactly once. If replacement cannot be
    // confirmed, stop this Return and leave the visible draft for review.
    func handle(probe: Bool = false) -> Bool {
        let start = stamp()
        guard !pause, !suspended, worker.ready, active() else { return true }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app,0.035)
        guard let f = focus(app,pid:pid), let win = element(app,"AXFocusedWindow"),
              let original = attr(f,"AXValue") as? String else {
            if !probe, let input = element(app,"AXFocusedUIElement"),
               ["AXTextArea","AXTextField"].contains(string(input,"AXRole")), classes(input).contains("ProseMirror") {
                let id = element(app,"AXFocusedWindow").flatMap {
                    inputID(app, window: $0, title: string($0,"AXTitle"), label: nil, until: start+0.035)
                }
                feedback.record(Entry(stage:.unchanged,note:"unknown_attachment_risk",projectID:id,protectedBeforeWorker:true))
            }
            return true
        }
        let title = string(win,"AXTitle")
        var label: String?
        var triedWorker = false
        let outcome = DraftGuard.submit(original, inspect: { phase, expected in
            let until = start + (phase == .afterWrite ? 0.38 : phase == .beforeWrite ? 0.28 : 0.14)
            guard !pause, !suspended, stamp() < until,
                  let field = focus(app,pid:pid), CFEqual(field,f),
                  let current = element(app,"AXFocusedWindow"), CFEqual(current,win),
                  string(current,"AXTitle").utf8.elementsEqual(title.utf8) else { return "unknown_attachment_risk" }
            if let reason = safety.inspect(f,length:expected.utf16.count,probe:probe,until:until) { return reason }
            guard active(), equals(f,expected), stamp() < until else { return "작성란 변경 또는 시간 초과" }
            return nil
        }, transform: {
            let group = project(win,until:start+0.145)
            label = group
            triedWorker = true
            return worker.transform(original,label:group,preview:probe,until:start+0.23)
        }, write: { replace(f,$0) }, matches: { equals(f,$0) })
        let id = probe ? nil : inputID(app, window: win, title: title, label: label, until: start+0.060)
        switch outcome {
        case .unchanged(let note):
            if !probe { feedback.record(Entry(stage:.unchanged,note:note,projectID:id,protectedBeforeWorker:!triedWorker)) }
        case .held:
            if !probe { feedback.record(Entry(stage:.held,note:"교체 결과를 확인할 수 없습니다",projectID:id)) }
        case .changed(let replacement, let before, let after):
            if !probe { feedback.record(Entry(stage:.pending,before:before,after:after,projectID:id),replacement:replacement) }
            if probe { diagnostic = "before=\(before) after=\(after) labelMatched=\(label?.isEmpty == false) ms=\(Int((stamp()-start)*1000))" }
        }
        return outcome.forward
    }
}

// One watcher for all projects. The child gets EOF on stdin even if the
// app exits without running its quit action. All mutable state and process
// operations are confined to the serial utility queue, away from the tap.
private final class UsageWatcher: @unchecked Sendable {
    enum Event { case ready, updated, disconnected }
    private let notify: @MainActor @Sendable (Event) -> Void
    private let queue = DispatchQueue(label: "nix-ir.usage-watch", qos: .utility)
    private var process: Process?
    private var stopped = false
    private var retryDelay = 2.0
    private var pending = Data()

    init(_ notify: @escaping @MainActor @Sendable (Event) -> Void) {
        self.notify = notify
        queue.async { self.launch() }
    }
    func stop() {
        queue.async {
            self.stopped = true
            try? (self.process?.standardInput as? Pipe)?.fileHandleForWriting.close()
        }
    }
    private func send(_ event: Event) {
        RunLoop.main.perform(inModes: [.common]) { [notify] in
            MainActor.assumeIsolated { notify(event) }
        }
    }
    private func launch() {
        guard !stopped, process == nil,
              let node = Bundle.main.object(forInfoDictionaryKey: "NixNode") as? String, node.hasPrefix("/"),
              let script = Bundle.main.url(forResource: "usage-watch", withExtension: "cjs") else { return }
        let task = Process(), output = Pipe(), started = stamp()
        task.executableURL = URL(fileURLWithPath: node)
        task.currentDirectoryURL = Bundle.main.resourceURL
        task.arguments = [script.path]
        task.environment = ["HOME": userHome.path, "PATH": "/usr/bin:/bin",
                            "NIX_IR_HOME": root.path, "NIX_IR_LOCAL_ONLY": "1"]
        if let home = ProcessInfo.processInfo.environment["CODEX_HOME"], home.hasPrefix("/") {
            task.environment?["CODEX_HOME"] = home
        }
        if ProcessInfo.processInfo.environment["NIX_IR_V3"] == "0" {
            task.environment?["NIX_IR_V3"] = "0"
        }
        task.standardInput = Pipe()
        task.standardOutput = output
        task.standardError = FileHandle.nullDevice
        process = task
        task.terminationHandler = { [weak self] task in
            self?.queue.async { [weak self] in self?.ended(task, started: started) }
        }
        do { try task.run() }
        catch { ended(task, started: started); return }
        output.fileHandleForReading.readabilityHandler = { [weak self, weak task] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil; return }
            self?.queue.async { [weak self, weak task] in
                guard let self, let task, self.process === task, !self.stopped else { return }
                self.receive(bytes)
            }
        }
    }
    private func ended(_ task: Process, started: Double) {
        guard process === task else { return }
        (task.standardOutput as? Pipe)?.fileHandleForReading.readabilityHandler = nil
        process = nil
        pending.removeAll()
        guard !stopped else { return }
        send(.disconnected)
        if stamp() - started >= 60 { retryDelay = 2 }
        queue.asyncAfter(deadline: .now() + retryDelay) { [weak self] in self?.launch() }
        retryDelay = min(60, retryDelay * 2)
    }
    private func receive(_ bytes: Data) {
        // A pipe read can split a line or contain several notifications.
        pending.append(bytes)
        var updated = false
        while let end = pending.firstIndex(of: 10) {
            switch String(decoding: pending[..<end], as: UTF8.self) {
            case "ready": send(.ready)
            case "updated": updated = true
            default: break
            }
            pending.removeSubrange(...end)
        }
        if pending.count > 7 { pending.removeAll() }
        if updated { send(.updated) }
    }
}

@MainActor private final class Menu: NSObject, NSMenuDelegate, NSApplicationDelegate {
    let composer: Composer
    let item = NSStatusBar.system.statusItem(withLength:NSStatusItem.variableLength)
    let menu = NSMenu()
    let banner = Banner()
    private let shortcut = PauseShortcut()
    private let updates = ComposerUpdates()
    private let runner: Runner
    private lazy var report = MenuReport(snapshot)
    private var window: InsightsWindow?
    private var isOpen = false
    private var tools = ToolReport.loading
    private var loadingTools = false
    private var reloadTools = false
    private var watcher: UsageWatcher?
    private var watcherReady = false
    private var nextToolRefresh = 0.0
    private var snapshot: DashboardSnapshot {
        return DashboardSnapshot(status: composer.status, tools: tools, totals: composer.feedback.totals,
                                 recent: composer.feedback.recent, projects: composer.feedback.projects, skips: composer.feedback.skips)
    }
    private func loadTools(settled: Bool = false) {
        // A settlement may land after an in-flight read took its snapshot.
        // Coalesce these events, but never enqueue retries for timer ticks.
        if loadingTools {
            if settled { reloadTools = true }
            return
        }
        loadingTools = true
        reloadTools = false
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let value = ToolSavings.read(root).map(ToolReport.ready) ?? .unavailable
            // NSMenu tracks mouse events in its own run-loop mode.
            RunLoop.main.perform(inModes: [.common]) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.tools = value
                    self.composer.inputRows = value.counters?.rows ?? []
                    self.loadingTools = false
                    self.nextToolRefresh = stamp() + 5
                    if self.isOpen { self.report.update(self.snapshot) }
                    self.window?.refresh(self.snapshot, connected: self.watcherReady, readDetails: true)
                    if self.reloadTools { self.loadTools() }
                }
            }
        }
    }
    private var badgeUntil = 0.0
    var showBanner = !UserDefaults.standard.bool(forKey:"hideFeedback")
    init(_ service: Composer) {
        composer = service
        runner = Runner(item.button)
        super.init()
        item.button?.setAccessibilityLabel("NIX-IR Composer")
        NSApplication.shared.delegate = self
        menu.delegate = self
        item.menu = menu
        DispatchQueue.main.async { [weak self] in self?.updates.start() }
        composer.feedback.changed = { [weak self] entry in
            // Never display a window or change focus inside the event tap.
            DispatchQueue.main.async {
                guard let self, !self.composer.pause else { return }
                self.badgeUntil = stamp()+4
                self.runner.run(entry)
                self.display()
                if !self.isOpen && self.showBanner && NSWorkspace.shared.frontmostApplication?.bundleIdentifier == targetID {
                    self.banner.show(entry)
                }
            }
        }
        refresh()
        watcher = UsageWatcher { [weak self] event in
            guard let self else { return }
            switch event {
            case .ready: self.watcherReady = true
            case .disconnected: self.watcherReady = false
            case .updated: self.loadTools(settled: true); return
            }
            self.display()
        }
        loadTools()
        let timer = Timer(timeInterval:0.4,target:self,selector:#selector(tick),userInfo:nil,repeats:true)
        timer.tolerance = 0.08
        RunLoop.main.add(timer,forMode:.common)
    }
    private var nextRefresh = 0.0
    @objc func tick() {
        composer.sampleStructure()
        composer.feedback.settle()
        if isOpen { report.update(snapshot) }
        if window?.isVisible == true { window?.refresh(snapshot, connected: watcherReady) }
        if isOpen || window?.isVisible == true {
            if stamp() >= nextToolRefresh { loadTools() }
        }
        if badgeUntil > 0 && stamp() >= badgeUntil { badgeUntil = 0; display() }
        if stamp() >= nextRefresh { refresh() }
    }
    @objc func refresh() {
        nextRefresh = stamp()+2
        if !shortcut.isRegistered { shortcut.register { [weak self] in self?.toggle() } }
        composer.refresh()
        display()
    }
    private func display() {
        let last = composer.feedback.recent.first
        let sync = watcherReady ? "사용량 자동 동기화 연결됨" : "사용량 자동 동기화 대기 중"
        item.button?.toolTip = "NIX-IR Composer · " + composer.status + " · " + shortcut.status + " · " + sync
            + (last.map { "\n" + $0.summary } ?? "")
        let badge = Entry.statusTitle(paused: composer.pause, last: last, recent: badgeUntil > stamp())
        item.button?.title = badge
        item.button?.imagePosition = badge.isEmpty ? .imageOnly : .imageLeading
        item.button?.setAccessibilityValue(composer.status)
    }
    func menuWillOpen(_ menu: NSMenu) {
        isOpen = true
        banner.dismiss()
        loadTools()
    }
    func menuDidClose(_ menu: NSMenu) { isOpen = false }
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        report.update(snapshot)
        func action(_ name: String, _ symbol: String, _ selector: Selector?, _ key: String = "") -> NSMenuItem {
            let entry = menu.addItem(withTitle:name,action:selector,keyEquivalent:key)
            entry.image = NSImage(systemSymbolName:symbol, accessibilityDescription:nil)
            entry.target = self
            return entry
        }
        // Keep the window action reachable on smaller displays.
        _ = action("대시보드 열기", "macwindow", #selector(openDashboard), "d")
        if Login.installed {
            _ = action(updates.menuTitle, "arrow.triangle.2.circlepath", #selector(updateComposer))
            if let target = updates.availableVersion {
                action("지금 업데이트 · " + target, "arrow.down.circle.fill", #selector(installVersion(_:))).representedObject = target
            }
        }
        menu.addItem(.separator())
        menu.addItem(report.item)
        menu.addItem(.separator())
        if !AXIsProcessTrusted() {
            _ = action("손쉬운 사용 설정 열기", "hand.raised", #selector(permission))
        }
        _ = action((composer.pause ? "재개" : "일시 정지") + "    " + shortcut.status, composer.pause ? "play" : "pause", #selector(toggle))
        let settings = NSMenu(title:"설정")
        action("설정", "gearshape", nil).submenu = settings
        let visibility = settings.addItem(withTitle:"채팅할 때 결과 표시",action:#selector(toggleBanner),keyEquivalent:"")
        visibility.target = self
        visibility.state = showBanner ? .on : .off
        let motion = settings.addItem(withTitle:"압축할 때 해골 눈빛 애니메이션",action:#selector(toggleMotion),keyEquivalent:"")
        motion.target = self
        motion.state = runner.enabled ? .on : .off
        if Login.installed {
            let checks = settings.addItem(withTitle:"매일 새 버전 확인 및 알림", action:#selector(toggleUpdates),keyEquivalent:"")
            checks.target = self
            checks.state = updates.automatic ? .on : .off
        }
        let login = settings.addItem(withTitle:Login.state == "approval" ? "로그인 시 열기 · 시스템 승인 필요" : "로그인 시 열기",
                                 action:#selector(toggleLogin),keyEquivalent:"")
        login.target = self
        if !Login.installed { login.target = nil; login.action = nil }
        login.state = Login.state == "enabled" ? .on : .off
        menu.addItem(.separator())
        _ = action("NIX-IR Composer 종료","power",#selector(quit),"q")
    }
    @objc func openDashboard() {
        if window == nil {
            window = InsightsWindow(root: root, data: snapshot, selection: report.selection) { [weak self] in
                self?.loadTools(settled: true)
            }
        }
        window?.show(snapshot, connected: watcherReady)
        loadTools(settled: true)
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openDashboard()
        return false
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    @objc func updateComposer() { updates.select() }
    @objc func installVersion(_ sender: NSMenuItem) {
        if let version = sender.representedObject as? String { updates.install(version) }
    }
    @objc func toggleUpdates() { updates.toggleAutomatic() }
    @objc func toggleMotion() { runner.enabled.toggle() }
    @objc func toggleBanner() {
        showBanner.toggle()
        UserDefaults.standard.set(!showBanner,forKey:"hideFeedback")
        if !showBanner { banner.dismiss() }
    }
    @objc func toggleLogin() {
        do {
            try Login.change(Login.state != "enabled")
            if ["approval","unavailable"].contains(Login.state) { SMAppService.openSystemSettingsLoginItems() }
        } catch { SMAppService.openSystemSettingsLoginItems() }
    }
    @objc func toggle() {
        composer.pause.toggle()
        badgeUntil = 0
        runner.stop(); banner.dismiss(); refresh()
        if isOpen { menuNeedsUpdate(menu) }
    }
    @objc func permission() {
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt":true] as CFDictionary)
        if let url = URL(string:"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }
    @objc func quit() {
        watcher?.stop()
        shortcut.unregister()
        composer.feedback.settle(finish:true)
        composer.detach(); composer.worker.stop(); NSApplication.shared.terminate(nil)
    }
}

// Exercise the bundled Node hook against the native receipt verifier, without
// touching the user's preferences, active submission or model.
private func verifyFeedback(_ original: String, _ replacement: String, _ before: Int, _ after: Int) throws -> Bool {
    guard let node = Bundle.main.object(forInfoDictionaryKey:"NixNode") as? String,
          let script = Bundle.main.url(forResource:"auto",withExtension:"cjs"),
          before > after, after > 0 else { return false }
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString,isDirectory:true)
    try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    defer { try? fm.removeItem(at:dir) }
    let settings = dir.appendingPathComponent(".bindings")
    let workspace = dir.appendingPathComponent("work")
    try fm.createDirectory(at:workspace,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    try fm.createDirectory(at:settings,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    for name in ["all","composer","compress"] {
        guard fm.createFile(atPath:settings.appendingPathComponent(name+".json").path,
            contents:Data("true".utf8),attributes:[.posixPermissions:0o600]) else { return false }
    }
    func submit(_ text: String) throws -> Bool {
        let p = Process(), input = Pipe(), output = Pipe()
        let data = try JSONSerialization.data(withJSONObject:[
            "hook_event_name":"UserPromptSubmit","cwd":workspace.path,"prompt":text
        ])
        p.currentDirectoryURL = workspace
        p.environment = ["HOME":dir.path,"NIX_IR_HOME":dir.path,"NIX_IR_LOCAL_ONLY":"1","PATH":"/usr/bin:/bin"]
        p.executableURL = URL(fileURLWithPath:node)
        p.arguments = [script.path,"hook"]
        p.standardInput = input
        p.standardOutput = output
        try p.run()
        try input.fileHandleForWriting.write(contentsOf:data)
        try input.fileHandleForWriting.close()
        let response = output.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return p.terminationStatus == 0 && response.isEmpty
    }
    let f = Feedback(dir)
    let a = "aaaaaaaaaaaa", b = "bbbbbbbbbbbb"
    let entry = Entry(stage:.pending,before:before,after:after,projectID:a)
    f.record(entry,replacement:replacement)
    guard try submit(original) else { return false }
    f.settle()
    guard f.recent.first?.stage == .pending, f.confirmed == 0, try submit(replacement) else { return false }
    f.settle()
    guard f.recent.first?.stage == .confirmed, f.saved == before-after, f.confirmed == 1,
          try fm.contentsOfDirectory(atPath:dir.appendingPathComponent(".composer").path).isEmpty else { return false }
    guard Entry.statusTitle(paused: false, last: nil, recent: false).isEmpty,
          Entry.statusTitle(paused: false, last: f.recent.first, recent: false).isEmpty,
          Entry.statusTitle(paused: false, last: entry, recent: false) == "…",
          Entry.statusTitle(paused: true, last: entry, recent: true) == "Ⅱ",
          Entry.statusTitle(paused: false, last: f.recent.first, recent: true) == "✓ −\(before-after)"
    else { return false }
    print("Skull-only idle and compact status badges OK", f.recent[0].summary)
    f.record(entry,replacement:replacement)
    f.record(Entry(stage:.unchanged, note:"ime_composition", projectID:b, protectedBeforeWorker:true))
    guard try submit(replacement) else { return false }
    f.settle()
    guard f.recent[0].stage == .unchanged, f.recent[1].stage == .confirmed,
          f.projects[a]?.totals == f.totals, f.projects[b]?.totals.count == 0 else { return false }
    f.record(entry,replacement:replacement)
    f.record(entry,replacement:replacement)
    guard f.recent[1].stage == .unknown else { return false }
    f.settle(now:Receipt.ms()+16000)
    guard f.recent.first?.stage == .unknown else { return false }
    let previous = f.projects[a]
    let unavailable = Entry(stage:.unchanged, note:"ime_state_unavailable", projectID:b, protectedBeforeWorker:true)
    guard unavailable.detail == "입력 조합 상태 확인 불가" else { return false }
    f.record(unavailable)
    f.record(Entry(stage:.unchanged, note:DraftGuard.noCandidate, projectID:b))
    // A new IME risk discovered at the pre-write check must not inflate the early skip count.
    f.record(Entry(stage:.unchanged, note:"ime_composition", projectID:b))
    for _ in 0..<6 {
        f.record(Entry(stage:.unchanged, note:"unknown_attachment_risk", projectID:b, protectedBeforeWorker:true))
    }
    guard f.projects[a] == previous, f.projects[a]?.recent.first?.stage == .unknown,
          f.skips == InputHistory.Skips(protected:8, noCandidate:1), f.projects[b]?.skips == f.skips,
          f.projects[a]?.skips == InputHistory.Skips(), f.projects[b]?.totals.count == 0,
          f.projects[b]?.recent.count == 5, f.projects[b]?.recent.allSatisfy({$0.note == "unknown_attachment_risk"}) == true
          else { return false }
    // Expiring from the global top five cannot cancel a valid receipt.
    let delayed = Feedback(dir)
    delayed.record(entry,replacement:replacement)
    for _ in 0..<6 { delayed.record(Entry(stage:.unchanged,projectID:b)) }
    guard try submit(replacement) else { return false }
    delayed.settle()
    delayed.settle()
    guard delayed.projects[a]?.recent.first?.stage == .confirmed,
          delayed.projects[a]?.totals.count == 1, delayed.confirmed == 1,
          delayed.recent.allSatisfy({$0.projectID == b}), delayed.projects[b]?.totals.count == 0 else { return false }
    print("Isolated input history, delayed receipt and project totals OK")
    return f.recent.count == 5 && f.saved == 2*(before-after) && f.confirmed == 2 &&
        f.totals.before == before*2 && f.totals.after == after*2 &&
        f.totals.ratio == Double(before-after) / Double(before)
}

@MainActor private func verify(_ engine: Composer) -> Bool {
    guard engine.worker.ready else { print("Worker unavailable"); return false }
    guard ComposerGuard.verify(), ComposerGuard.verifyTextView(), DraftGuard.verify(), PauseShortcut.verify() else {
        print("Composer safety check failed"); return false
    }
    print("AX risk, IME, selection, structural growth, Enter and pause/resume checks OK")
    print("Offscreen NSTextView marked Korean syllable, selection and image preserved without writes")
    let sample = "그럼 아까 이야기했던 개선사항들을 전부 반영해서 기존에 구현해놓은 로그인 기능은 그대로 유지하고 회원가입 페이지를 수정해줘. 그리고 수정 완료되면 테스트까지 진행해서 문제가 없는지 확인하고 README도 업데이트해줘."
    guard let reduced = engine.worker.transform(sample,label:"",preview:true,until:stamp()+2),
          let expected = reduced.text, expected != sample, expected.contains("로그인 기능은 그대로 유지") else {
        print("Worker did not produce a shorter result in isolated verification settings"); return false
    }
    let key = CGEvent(keyboardEventSource:nil,virtualKey:CGKeyCode(kVK_Return),keyDown:true)!
    key.flags = []
    guard shouldHandle(key) else { return false }
    for modifier: CGEventFlags in [.maskShift,.maskCommand,.maskControl,.maskAlternate] {
        key.flags = modifier
        guard !shouldHandle(key) else { return false }
    }
    print("Local worker and Enter modifier checks OK")
    let chat = "그러면 아까 이야기했던 두 가지 방법 중에서 어떤 게 더 좋을까?"
    guard let result = engine.worker.transform(chat,label:"",preview:true,until:stamp()+2),
          result.text == "그럼 아까 말한 두 방법 중 뭐가 나을까?", result.before == 18, result.after == 15,
          engine.worker.transform("이거 안 사용할 수 있는 건가요?",label:"",preview:true,until:stamp()+2)?.kind == "pass" else {
        print("Korean chat verification failed"); return false
    }
    print("Korean follow-up 18 → 15 and negation guard OK")
    let frozen = "[링크](https://example.org/a_(b)) @src/a.ts #42 src/a.ts:42:10 `행복`"
    let mixed = chat + "\r\n" + frozen
    guard let checked = engine.worker.transform(mixed,label:"",preview:true,until:stamp()+2),
          let body = checked.text,
          checked.verified == DraftGuard.proof(mixed,body),
          body.utf8.elementsEqual(("그럼 아까 말한 두 방법 중 뭐가 나을까?\r\n" + frozen).utf8),
          engine.worker.transform(chat + "\ntest@example.org",label:"",preview:true,until:stamp()+2)?.kind == "pass" else {
        print("Protected worker verification failed"); return false
    }
    print("Protected mixed draft and immutable check OK",checked.before ?? 0,"→",checked.after ?? 0)
    guard (try? verifyFeedback(sample,expected,reduced.before ?? 0,reduced.after ?? 0)) == true else {
        print("Submission verification failed"); return false
    }
    print("Exact match, mismatch, timeout, counters and cleanup OK")
    guard ToolSavings.read(root) != nil else { print("Dashboard worker unavailable"); return false }
    print("Bundled dashboard counters OK")
    if !CommandLine.arguments.contains("--draft") { return true }
    engine.refresh()
    print(engine.status)
    guard engine.pid > 0, engine.status == "Codex 작성란에서 작동 중" else { return false }
    let app = AXUIElementCreateApplication(engine.pid)
    guard let f = focus(app,pid:engine.pid), let empty = attr(f,"AXValue") as? String, ["","\n"].contains(empty),
          engine.safety.inspect(f,length:empty.utf16.count,probe:true,until:stamp()+0.2) == nil,
          children(f).allSatisfy({classes($0).contains("placeholder") || children($0).isEmpty}) else {
        print("Skipped: focus an empty Codex composer"); return false
    }
    // Draft verification does not post a keyboard event or invoke a model.
    guard equals(f,empty), replace(f,sample) else { return false }
    usleep(85000)
    let ok = equals(f,sample) && engine.handle(probe:true)
    usleep(80000)
    let matched = equals(f,expected)
    if let current = focus(app,pid:engine.pid), CFEqual(current,f),
       engine.safety.inspect(f,length:(matched ? expected : sample).utf16.count,probe:true,until:stamp()+0.2) == nil,
       equals(f,matched ? expected : sample) { _ = replace(f,empty) }
    usleep(80000)
    let restored = equals(f,empty)
    print("AX draft match=\(matched) restored=\(restored) \(engine.diagnostic)")
    return ok && matched && restored
}

@main
private enum NixApplication {
    @MainActor static func main() {
        signal(SIGPIPE,SIG_IGN)
        if CommandLine.arguments.dropFirst().first == "--dashboard" {
            guard let counts = ToolSavings.read(root), let data = try? JSONEncoder().encode(counts) else {
                print("NIX-IR 도구 집계를 불러올 수 없습니다."); exit(1)
            }
            print(String(decoding: data, as: UTF8.self))
            exit(0)
        }
        if CommandLine.arguments.dropFirst().first == "--render-menu" {
            let args = CommandLine.arguments
            guard args.count == 3 else { exit(2) }
            _ = NSApplication.shared
            do { try renderDashboardExamples(URL(fileURLWithPath:args[2],isDirectory:true)) }
            catch { print(error); exit(1) }
            exit(0)
        }
        if CommandLine.arguments.dropFirst().first == "--login" {
            let args = CommandLine.arguments
            guard Login.installed, args.count == 3, ["status","on","off"].contains(args[2]) else {
                print("설치된 NIX-IR Composer에서 --login on|off|status를 사용하세요."); exit(2)
            }
            let mode = args[2]
            do {
                if mode != "status" { try Login.change(mode == "on") }
            } catch {
                let problem = error as NSError
                print(problem.domain, problem.code, problem.localizedDescription)
                exit(1)
            }
            let state = Login.state
            print("login=" + state)
            exit(mode == "status" || state == (mode == "on" ? "enabled" : "disabled") ? 0 : 1)
        }
        if CommandLine.arguments.dropFirst().first == "--verify-refresh" {
            _ = NSApplication.shared
            let ok = InsightsWindow.verifyRefresh(root: root)
            print(ok ? "Dashboard window refresh, project switch and close OK" : "Dashboard refresh failed")
            exit(ok ? 0 : 1)
        }
        if CommandLine.arguments.dropFirst().first == "--verify-updates" {
            _ = NSApplication.shared
            let ok = ComposerUpdates.verify()
            print(ok ? "Composer update UI and status validation OK" : "Composer update UI verification failed")
            exit(ok ? 0 : 1)
        }
        if CommandLine.arguments.contains("--verify") {
            let engine = Composer()
            let ok = verify(engine)
            engine.detach()
            engine.worker.stop()
            exit(ok ? 0 : 1)
        }
        if CommandLine.arguments.contains("--status") {
            let id = Bundle.main.bundleIdentifier ?? ""
            let apps = NSRunningApplication.runningApplications(withBundleIdentifier:id).filter {
                $0.processIdentifier != ProcessInfo.processInfo.processIdentifier &&
                    $0.bundleURL?.standardizedFileURL.path == Bundle.main.bundleURL.standardizedFileURL.path
            }
            guard let running = apps.first else { print("NIX-IR Composer 실행 안 됨"); exit(1) }
            guard let bar = element(AXUIElementCreateApplication(running.processIdentifier),"AXExtrasMenuBar"),
                  let item = children(bar).first else { print("실행 중 · 메뉴 막대의 해골 아이콘에서 상태 확인"); exit(0) }
            print(string(item,"AXHelp"))
            exit(0)
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        if CommandLine.arguments.dropFirst().first == "--update-center" {
            let updates = ComposerUpdates(standalone: true)
            DispatchQueue.main.async { updates.start() }
            withExtendedLifetime(updates) { application.run() }
            return
        }
        if CommandLine.arguments.contains("--request-access") && !AXIsProcessTrusted() {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt":true] as CFDictionary)
        }
        let menu = Menu(Composer())
        if CommandLine.arguments.contains("--open-dashboard") {
            DispatchQueue.main.async { menu.openDashboard() }
        }
        withExtendedLifetime(menu) { application.run() }
    }
}
