import Foundation
import CryptoKit

struct Result: Decodable {
    let kind: String
    var text: String?
    var before: Int?
    var after: Int?
    var verified: String?
}

// This state machine does not own the key. Only the PID tap can release the
// original Return. Never post or replay a key to confirm composition.
enum DraftGuard {
    static let noCandidate = "no_candidate"
    enum Outcome: Equatable {
        case unchanged(String)
        case changed(String, Int, Int)
        case held
        var forward: Bool { self != .held }
    }
    enum Phase { case initial, settled, beforeWrite, afterWrite }
    static func proof(_ original: String, _ candidate: String) -> String {
        SHA256.hash(data: Data((original + "\0" + candidate).utf8)).map { String(format: "%02x", $0) }.joined()
    }
    static func submit(_ original: String,
                       inspect: (Phase, String) -> String?,
                       transform: () -> Result?,
                       write: (String) -> Bool,
                       matches: (String) -> Bool,
                       wait: (UInt32) -> Void = { usleep($0) }) -> Outcome {
        if let risk = inspect(.initial, original) { return .unchanged(risk) }
        if original.contains("\u{fffc}") || original.contains("\u{200b}") {
            return .unchanged("unknown_attachment_risk")
        }
        if original.unicodeScalars.contains(where: { (0x3131...0x318E).contains($0.value) }) {
            return .unchanged("ime_composition")
        }
        guard (10...32768).contains(original.utf16.count), !original.hasPrefix("/") else {
            return .unchanged("길이·입력 형식 또는 보호 조건")
        }
        // Ongoing or unobservable IME composition already returned above.
        // A second stable sample catches the tail of a just-committed edit.
        wait(12000)
        if let risk = inspect(.settled, original) { return .unchanged(risk) }
        guard let result = transform() else { return .unchanged("로컬 처리기 응답 지연 또는 오류") }
        if result.kind == "pass" { return .unchanged(noCandidate) }
        guard result.kind == "inline", let replacement = result.text, !replacement.isEmpty,
              let before = result.before, let after = result.after, after > 0, before > after else {
            return .unchanged("로컬 처리기 응답 지연 또는 오류")
        }
        // A stale, unsigned, mixed-up or corrupted pipe reply cannot authorize
        // a write. Swift String equality alone allows Unicode normalization.
        guard result.verified == proof(original, replacement) else { return .unchanged("immutable_mismatch") }
        if let risk = inspect(.beforeWrite, original) { return .unchanged(risk) }
        guard write(replacement) else { return matches(original) ? .unchanged("교체 실패") : .held }
        for _ in 0..<8 {
            if matches(replacement) { break }
            wait(4000)
        }
        // Never overwrite another edit in an attempt to roll it back. If
        // readback is ambiguous hold the key, leaving the visible draft intact.
        guard matches(replacement), inspect(.afterWrite, replacement) == nil,
              matches(replacement) else { return .held }
        return .changed(replacement, before, after)
    }

    static func verify() -> Bool {
        let input = "혹시 가능하다면 [링크](https://example.org) 확인해 주세요."
        let output = "가능하면 [링크](https://example.org) 확인해줘."
        let result = Result(kind:"inline", text:output, before:24, after:20, verified:proof(input,output))
        var draft = input, writes = 0, calls = 0, waits = 0
        func attempt(_ block: Phase? = nil, _ reason: String = "", _ response: Result = result,
                     _ corrupt: Bool = false) -> Outcome {
            draft = input; writes = 0; calls = 0; waits = 0
            return submit(input, inspect: { phase, expected in
                if phase == block { return reason }
                return draft.utf8.elementsEqual(expected.utf8) ? nil : "changed"
            }, transform: { calls += 1; return response },
            write: { draft = corrupt ? $0 + "!" : $0; writes += 1; return true },
            matches: { draft.utf8.elementsEqual($0.utf8) }, wait: { _ in waits += 1 })
        }
        for reason in ["selected_text","ime_composition","ime_state_unavailable","unknown_attachment_risk"] {
            for phase in [Phase.initial, .settled, .beforeWrite] {
                let outcome = attempt(phase,reason)
                guard outcome == .unchanged(reason), outcome.forward, draft == input, writes == 0,
                      calls == (phase == .beforeWrite ? 1 : 0), waits == (phase == .initial ? 0 : 1) else { return false }
            }
        }
        var tampered = result
        tampered.text = output.replacingOccurrences(of:"example.org",with:"other.org")
        guard attempt(nil,"",Result(kind:"pass")) == .unchanged(noCandidate), calls == 1, writes == 0,
              attempt(nil,"",Result(kind:"inline")) != .unchanged(noCandidate), writes == 0,
              attempt(nil,"",tampered) == .unchanged("immutable_mismatch"), draft == input, writes == 0,
              attempt() == .changed(output,24,20), writes == 1, waits == 1,
              !attempt(nil,"",result,true).forward, writes == 1,
              !attempt(.afterWrite,"changed").forward, writes == 1 else { return false }
        return true
    }
}
