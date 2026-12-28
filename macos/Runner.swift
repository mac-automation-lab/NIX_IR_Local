import AppKit

// Keep the skull still while a compression event lights the eyes.
@MainActor final class Runner {
    static let frames: [NSImage] = [0, 0.25, 0.55, 0.85, 1].map {
        Skull.template(size: NSSize(width: 22, height: 18), intensity: $0)
    }
    static let sidebarIcon = Skull.template(size: NSSize(width: 26, height: 26))

    private weak var button: NSStatusBarButton?
    private var timer: Timer?
    private var index = 0
    var enabled = !UserDefaults.standard.bool(forKey: "disableRunnerMotion") {
        didSet {
            UserDefaults.standard.set(!enabled, forKey: "disableRunnerMotion")
            if !enabled { stop() }
        }
    }

    init(_ button: NSStatusBarButton?) {
        self.button = button
        button?.imagePosition = .imageOnly
        button?.image = Self.frames[0]
    }
    func stop() {
        timer?.invalidate()
        timer = nil
        button?.image = Self.frames[0]
    }
    func run(_ entry: Entry) {
        stop()
        guard enabled, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              entry.stage == .confirmed || entry.stage == .pending else { return }
        // Animate only during a compression event. Faster pulses for a larger reduction.
        let ratio = Double(entry.before - entry.after) / Double(max(1, entry.before))
        let speed = entry.stage == .pending ? 0.14 : max(0.065, 0.125 - ratio * 0.24)
        let sequence = [1, 2, 3, 4, 3, 2, 1, 0]
        index = 0
        let end = ProcessInfo.processInfo.systemUptime + (entry.stage == .pending ? 3 : 2)
        let timer = Timer(timeInterval: speed, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            // Registered exclusively on RunLoop.main below.
            MainActor.assumeIsolated {
                guard ProcessInfo.processInfo.systemUptime < end,
                      !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
                    self.stop()
                    return
                }
                self.button?.image = Self.frames[sequence[self.index % sequence.count]]
                self.index += 1
            }
        }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }
}
