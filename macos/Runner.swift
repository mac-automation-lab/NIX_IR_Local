import AppKit

// Original 22 × 16 monochrome rabbit. Render each template once so AppKit
// handles light/dark menu bars, highlighted states, and Retina scaling.
final class Runner {
    private static let poses = [
        [
            "         ##   ##",
            "         ##   ##",
            "         ###  ##",
            "          ##  ##",
            "          ######",
            "         ########",
            "        ####### ##",
            "       ############",
            "      #############",
            "     ############",
            " ##  ##########",
            " ##############",
            "  ## ##########",
            "     ####### ##",
            "     ####### ###",
            "      ###### ###"
        ],
        [
            "",
            "",
            "",
            "       ###   ###",
            "        ###  ###",
            "         ### ###",
            "          ######",
            "       ##########",
            "      ######### ##",
            "  ##  #############",
            "  #################",
            "   ##############",
            "     ##########",
            "     ##########",
            "     ####### ###",
            "      ###### ####"
        ],
        [
            "",
            "",
            "       ###",
            "        ###   ###",
            "         ### ###",
            "          #######",
            "         #########",
            "       ######### ##",
            "      ##############",
            " ##  ###############",
            " #################",
            "  ##############",
            "    ######### ###",
            "    #######    ###",
            "   ####         ###",
            "  ###"
        ],
        [
            "",
            "",
            "        ####   ###",
            "          ### ###",
            "           #######",
            "       ############",
            " ##   ########### ##",
            " ####################",
            "  ###################",
            "   ################",
            "  #### ######## ####",
            " ####          ######",
            "###               ###"
        ],
        [
            "",
            "",
            "",
            "        ###   ###",
            "         ###  ###",
            "          #######",
            "    ##############",
            "## ############# ##",
            "####################",
            "  ##################",
            "   ###############",
            "    ########### ##",
            "     #####      ###",
            "      ######     ##",
            "        ####      ##",
            "                  ##"
        ]
    ]
    static let frames = poses.map { rows -> NSImage in
        let image = NSImage(size: NSSize(width: 22, height: 16), flipped: true) { _ in
            NSColor.black.setFill()
            for (y, row) in rows.enumerated() {
                for (x, cell) in row.enumerated() where cell == "#" {
                    NSRect(x: x, y: y, width: 1, height: 1).fill()
                }
            }
            return true
        }
        image.isTemplate = true
        return image
    }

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
        button?.imagePosition = .imageLeading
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
        // Animate only during a compression event. Faster hops for a larger reduction.
        let ratio = Double(entry.before - entry.after) / Double(max(1, entry.before))
        let speed = entry.stage == .pending ? 0.14 : max(0.065, 0.125 - ratio * 0.24)
        let sequence = [1, 2, 3, 4, 1]
        index = 0
        let end = ProcessInfo.processInfo.systemUptime + (entry.stage == .pending ? 3 : 2)
        let timer = Timer(timeInterval: speed, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            guard ProcessInfo.processInfo.systemUptime < end,
                  !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
                self.stop()
                return
            }
            self.button?.image = Self.frames[sequence[self.index % sequence.count]]
            self.index += 1
        }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }
}
