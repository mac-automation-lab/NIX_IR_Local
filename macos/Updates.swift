import SwiftUI

// Only a small, typed status crosses the app replacement boundary. Neither
// remote text nor the on-disk record can supply a URL or command to execute.
private struct UpdateStatus: Decodable, Equatable {
    enum State: String, Decodable {
        case checking, current, available, updating, hooks, access, verifying, verified, failed
    }
    let state: State
    var version: String?
    var installed: String?
    var at: Double = Date().timeIntervalSince1970 * 1000
    var stage: String?
    var code: String?
    var pid: Int32?

    static func valid(_ version: String) -> Bool {
        version.range(of: #"\A(?:0|[1-9][0-9]{0,7})(?:\.(?:0|[1-9][0-9]{0,7})){2}\z"#, options: .regularExpression) != nil
    }
    static func decode(_ data: Data) -> Self? {
        guard data.count <= 4096, let item = try? JSONDecoder().decode(Self.self, from: data),
              item.at > 0, item.at <= Date().timeIntervalSince1970 * 1000 + 60000,
              item.version.map(valid) != false, item.installed.map(valid) != false, (item.pid ?? 1) > 0,
              item.state != .available || item.version != nil else { return nil }
        return item
    }
    static func read() -> Self? {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/share/nix-ir/updater/status.json")
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o077 == 0, info.st_nlink == 1, info.st_size > 0, info.st_size <= 4096 else { return nil }
        var bytes = Data(count: Int(info.st_size))
        let size = bytes.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
        guard size == bytes.count else { return nil }
        return decode(bytes)
    }

    var busy: Bool { [.checking, .updating, .hooks, .access, .verifying].contains(state) }
    var interrupted: Bool {
        guard busy else { return false }
        let age = Date().timeIntervalSince1970 * 1000 - at
        guard let pid, pid > 0 else { return age > 10000 }
        return kill(pid, 0) == -1 && errno == ESRCH
    }
    var canResume: Bool { state == .failed && code == "timeout" && version != nil }
    var title: String {
        switch state {
        case .checking: return "업데이트 확인 중"
        case .current: return "최신 버전입니다"
        case .available: return "새 버전이 있습니다"
        case .updating: return ["download": "업데이트 다운로드 중", "prepare": "설치 준비 중",
            "build": "새 버전 빌드 중", "install": "새 버전 설치 중"][stage ?? ""] ?? "업데이트 진행 중"
        case .hooks: return "Codex 훅 승인 필요"
        case .access: return "손쉬운 사용 승인 필요"
        case .verifying: return "설치 결과 확인 중"
        case .verified: return "업데이트 및 검증 완료"
        case .failed: return canResume ? "승인 대기 시간 초과" : "업데이트를 마치지 못했습니다"
        }
    }
    var detail: String {
        switch state {
        case .checking: return "GitHub의 공개 배포 버전을 확인하고 있습니다."
        case .current: return "현재 설치된 버전을 계속 사용하세요."
        case .available: return "설정을 백업하고 설치 후 자동으로 검증합니다. 권한을 다시 요청할 수 있습니다."
        case .updating: return "설치 중 메뉴 막대 앱이 잠시 종료된 후 다시 열립니다."
        case .hooks: return "Codex 설정 → Hooks에서 NIX-IR Local 훅 3개를 검토하세요. 승인하면 설치가 이어집니다."
        case .access: return "개인정보 보호 및 보안에서 NIX-IR Composer만 허용하세요. 이전 권한이 남아 있다면 앱을 다시 등록하세요."
        case .verifying: return "플러그인과 Composer, 로컬 통계가 작동하는지 확인하고 있습니다."
        case .verified: return "설치 검증을 통과했습니다. 기존 대화에만 기록이 없으면 앱 설정 → Hooks에서 NIX-IR Local의 UserPromptSubmit을 껐다 켜세요."
        case .failed:
            switch code {
            case "network": return "GitHub에 연결할 수 없습니다. 네트워크 상태를 확인하세요."
            case "release", "changed": return "배포 정보가 변경되었거나 일치하지 않습니다. 새 버전을 다시 확인하세요."
            case "homebrew": return "Homebrew와 NIX-IR 설치 경로를 확인하세요."
            case "requirements": return "Node.js, Codex, Git과 Swift 컴파일러가 설치되어 있는지 확인하세요."
            case "timeout": return "승인 상태를 확인한 뒤 같은 버전의 설치를 다시 시도하세요."
            case "conflict": return "기존 설정과 충돌했습니다. 변경 내용을 덮어쓰지 말고 설치 백업을 확인하세요."
            case "verification": return "플러그인과 앱의 권한 및 실행 상태를 확인하세요."
            case "interrupted": return "실행이 중단되었습니다. 설치 상태를 다시 확인하세요."
            default: return "설치 환경을 확인한 뒤 다시 시도하세요."
            }
        }
    }
}

@MainActor private struct UpdateCard: View {
    let info: UpdateStatus
    let submit: () -> Void
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 13) {
                Image(nsImage: Skull.template(size: NSSize(width: 28, height: 28)))
                    .renderingMode(.template).foregroundStyle(.teal)
                    .frame(width: 48, height: 48).background(.teal.opacity(0.13), in: RoundedRectangle(cornerRadius: 13))
                VStack(alignment: .leading, spacing: 4) {
                    Text(info.title).font(.system(size: 16, weight: .semibold))
                    HStack(spacing: 6) {
                        Text("NIX-IR Local")
                        if let installed = info.installed, installed != info.version {
                            Text(installed)
                            if info.version != nil { Image(systemName: "arrow.right") }
                        }
                        if let version = info.version { Text(version) }
                    }.font(.system(size: 12).monospacedDigit()).foregroundStyle(.secondary)
                }
                Spacer()
                if info.busy { ProgressView().controlSize(.small) }
                else if info.state == .verified || info.state == .current {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).font(.title2)
                }
            }
            Text(info.detail).font(.system(size: 13)).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            HStack {
                Spacer()
                Button(info.state == .available ? "나중에" : info.busy ? "가리기" : "닫기", action: dismiss)
                if info.state == .available {
                    Button("지금 업데이트", action: submit).buttonStyle(.borderedProminent)
                } else if info.state == .access {
                    Button("시스템 설정 열기", action: submit).buttonStyle(.borderedProminent)
                } else if info.state == .failed {
                    Button(info.canResume ? "설치 재개" : "다시 확인", action: submit).buttonStyle(.borderedProminent)
                }
            }.controlSize(.large)
        }.padding(20).frame(width: 410, height: 206)
    }
}

@MainActor final class ComposerUpdates: NSObject {
    private let standalone: Bool
    private var panel: NSPanel?
    private var info: UpdateStatus?
    private var task: Process?
    private var timer: Timer?
    private var nextCheck: Date = .distantPast
    private var previousApps: Set<pid_t>?
    private var quiet = false
    private let defaults = UserDefaults.standard
    private static let disabledKey = "disableUpdateChecks"
    private static let announcedKey = "announcedUpdateVersion"
    var automatic: Bool { !defaults.bool(forKey: Self.disabledKey) }
    var availableVersion: String? { info?.state == .available ? info?.version : nil }
    var menuTitle: String {
        if let info, info.busy || info.canResume { return info.title + "…" }
        return "업데이트 확인…"
    }

    init(standalone: Bool = false) {
        self.standalone = standalone
        super.init()
    }
    // This path exercises the panel without reading a real update receipt,
    // starting a network check, registering event taps or showing a window.
    static func verify() -> Bool {
        let valid = Data(#"{"state":"available","installed":"3.25.3","version":"3.26.0","at":1234}"#.utf8)
        let bad = Data(#"{"state":"available","version":"3.26.0;cmd","at":1234}"#.utf8)
        let missing = Data(#"{"state":"available","at":1234}"#.utf8)
        let controller = ComposerUpdates()
        controller.info = UpdateStatus.decode(valid)
        guard controller.availableVersion == "3.26.0", UpdateStatus.decode(bad) == nil,
              UpdateStatus(state: .checking, at: 1234).interrupted,
              !UpdateStatus(state: .verified, at: 1234).interrupted,
              UpdateStatus.decode(missing) == nil, UpdateStatus.decode(Data(repeating: 32, count: 4097)) == nil else { return false }
        let busy: [UpdateStatus.State] = [.checking, .updating, .hooks, .access, .verifying]
        for state in busy + [.current, .available, .verified, .failed] {
            let row = UpdateStatus(state: state, version: "3.26.0", installed: "3.25.3", code: "timeout")
            controller.info = row
            let view = NSHostingView(rootView: UpdateCard(info: row, submit: {}, dismiss: {}))
            guard row.busy == busy.contains(state), row.canResume == (state == .failed),
                  (controller.availableVersion != nil) == (state == .available),
                  !row.title.isEmpty, !row.detail.isEmpty, view.fittingSize.width == 410 else { return false }
        }
        return true
    }
    private func installedApps() -> Set<pid_t> {
        let app = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/NIX-IR Composer.app")
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
        return Set(running.filter {
            $0.processIdentifier != getpid() && !$0.isTerminated && $0.isFinishedLaunching &&
                $0.bundleURL?.standardizedFileURL.path == app.standardizedFileURL.path
        }.map(\.processIdentifier))
    }
    func start() {
        guard standalone || Login.installed else { return }
        let prior = UpdateStatus.read()
        if let prior, prior.busy, !prior.interrupted {
            if standalone && prior.state != .checking { previousApps = installedApps() }
            apply(prior)
            if panel?.isVisible != true { show() }
        } else if standalone {
            launch("check")
        } else {
            if let prior, prior.state == .available || prior.canResume ||
                (prior.state == .verified && Date().timeIntervalSince1970 * 1000 - prior.at < 5000) { apply(prior) }
            schedule()
        }
    }
    func toggleAutomatic() {
        defaults.set(automatic, forKey: Self.disabledKey)
        nextCheck = .distantPast
        schedule()
    }
    func select() {
        if info?.busy == true || info?.canResume == true { show() }
        else { launch("check") }
    }
    func install(_ version: String) {
        guard availableVersion == version else { select(); return }
        launch("install", version)
    }
    private func submit() {
        guard let info else { return }
        if info.state == .access {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(url)
            }
        } else if (info.state == .available || info.canResume), let target = info.version {
            launch("install", target)
        } else if !info.busy { launch("check") }
    }

    private func launch(_ command: String, _ target: String? = nil) {
        guard standalone || Login.installed else { return }
        guard task == nil else {
            if quiet && command != "daily" {
                quiet = false
                apply(UpdateStatus(state: .checking))
                show()
            }
            return
        }
        quiet = command == "daily"
        if standalone, target != nil { previousApps = installedApps() }
        if !quiet {
            apply(UpdateStatus(state: target == nil ? .checking : .updating, version: target, installed: info?.installed))
            show()
        }
        let worker = Process()
        guard let node = Bundle.main.object(forInfoDictionaryKey: "NixNode") as? String, node.hasPrefix("/"),
              let file = Bundle.main.url(forResource: "updater", withExtension: "mjs") else {
            apply(UpdateStatus(state: .failed, code: "requirements"))
            return
        }
        worker.executableURL = URL(fileURLWithPath: node)
        worker.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        worker.arguments = [file.path, command] + (target.map { [$0] } ?? [])
        let bin = (node as NSString).deletingLastPathComponent
        let user = NSUserName()
        worker.environment = ["HOME": FileManager.default.homeDirectoryForCurrentUser.path,
            "PATH": "\(bin):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "USER": user, "LOGNAME": user, "TMPDIR": NSTemporaryDirectory(), "LANG": "en_US.UTF-8"]
        worker.standardInput = FileHandle.nullDevice
        worker.standardOutput = FileHandle.nullDevice
        worker.standardError = FileHandle.nullDevice
        worker.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { self?.finished(process) }
        }
        task = worker
        do { try worker.run() }
        catch { task = nil; apply(UpdateStatus(state: .failed, code: "requirements")) }
    }
    private func finished(_ process: Process) {
        guard process === task else { return }
        task = nil
        if let result = UpdateStatus.read(), result.state == .failed || result.busy || process.terminationStatus == 0 {
            apply(result)
        } else { apply(UpdateStatus(state: .failed, code: "interrupted")) }
    }
    private func schedule() {
        timer?.invalidate()
        let busy = info?.busy == true
        guard busy || (automatic && !standalone && Login.installed) else { return }
        let delay = busy ? 1 : max(5, nextCheck.timeIntervalSinceNow)
        timer = Timer.scheduledTimer(timeInterval: delay, target: self, selector: #selector(poll), userInfo: nil, repeats: false)
        timer?.tolerance = busy ? 0.15 : min(60, delay * 0.1)
    }
    @objc private func poll() {
        guard task == nil else { return }
        if info?.busy == true {
            if let current = UpdateStatus.read() { apply(current) }
            else { apply(UpdateStatus(state: .failed, code: "interrupted")) }
        } else if automatic && !standalone {
            nextCheck = Date().addingTimeInterval(3600)
            launch("daily")
        }
    }
    private func apply(_ result: UpdateStatus) {
        // The bootstrap process has no status item. Once the new app can
        // display progress itself, retire only this temporary UI.
        if let previousApps, !installedApps().isSubset(of: previousApps) {
            dismiss()
            return
        }
        var result = result
        // A detached worker may have published its terminal state and exited
        // between the first read and the liveness check. Re-read before failing.
        if result.interrupted {
            if let final = UpdateStatus.read(), !final.interrupted { result = final }
            else { result = UpdateStatus(state: .failed, code: "interrupted") }
        }
        let old = info
        info = result
        schedule()
        guard result != old else { return }
        if result.busy && result.state != .checking { nextCheck = Date().addingTimeInterval(3600) }
        if panel?.isVisible == true { show() }
        else if result.state == .available, let version = result.version, automatic,
                defaults.string(forKey: Self.announcedKey) != version { show() }
        else if !quiet && old?.state != result.state && [.hooks, .access, .verified, .failed].contains(result.state) {
            show()
        }
    }

    private func show() {
        guard let info else { return }
        if let version = availableVersion { defaults.set(version, forKey: Self.announcedKey) }
        let p = panel ?? NSPanel(contentRect: NSRect(x: 0, y: 0, width: 410, height: 206),
            styleMask: [.titled, .nonactivatingPanel, .fullSizeContentView], backing: .buffered, defer: false)
        p.title = "NIX 업데이트"
        p.titleVisibility = .hidden
        p.titlebarAppearsTransparent = true
        p.hidesOnDeactivate = false
        p.isReleasedWhenClosed = false
        p.level = .floating
        p.contentView = NSHostingView(rootView: UpdateCard(info: info,
            submit: { [weak self] in if self?.info == info { self?.submit() } },
            dismiss: { [weak self] in self?.dismiss() }))
        if panel == nil {
            let area = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 480, height: 480)
            p.setFrameTopLeftPoint(NSPoint(x: area.maxX - 16, y: area.maxY - 14))
            panel = p
        }
        p.orderFrontRegardless()
    }
    private func dismiss() {
        panel?.orderOut(nil)
        if standalone { NSApplication.shared.terminate(nil) }
    }
}
