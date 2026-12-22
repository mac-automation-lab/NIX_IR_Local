import Carbon.HIToolbox
import Foundation

// A single registered shortcut stays live even when the ChatGPT tap is
// detached. No keyboard monitor or synthesized system key events are needed.
final class PauseShortcut {
    static let keys = "⌃⌥⌘P"
    private static let id = EventHotKeyID(signature: 0x4E495849, id: 1) // NIXI
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private var action: (() -> Void)?
    private var pressed = false
    private var error: OSStatus = noErr
    var isRegistered: Bool { hotKey != nil && handler != nil }
    var status: String {
        if isRegistered { return Self.keys }
        if error == eventHotKeyExistsErr { return Self.keys + " 단축키 충돌 · 메뉴로 전환" }
        if error != noErr { return Self.keys + " 등록 실패 (\(error)) · 메뉴로 전환" }
        return Self.keys + " 미등록"
    }

    @discardableResult func register(_ toggle: @escaping () -> Void) -> Bool {
        precondition(Thread.isMainThread)
        if isRegistered { action = toggle; return true }
        error = RegisterEventHotKey(UInt32(kVK_ANSI_P), UInt32(controlKey | optionKey | cmdKey),
            Self.id, GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &hotKey)
        guard error == noErr, hotKey != nil, installHandler(toggle) else {
            unregister()
            return false
        }
        return true
    }

    func unregister() {
        precondition(Thread.isMainThread)
        if let hotKey { UnregisterEventHotKey(hotKey) }
        if let handler { RemoveEventHandler(handler) }
        hotKey = nil
        handler = nil
        action = nil
        pressed = false
    }
    deinit { unregister() }

    private func installHandler(_ toggle: @escaping () -> Void) -> Bool {
        let events = [kEventHotKeyPressed, kEventHotKeyReleased].map {
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32($0))
        }
        error = InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let event, let context, Thread.isMainThread else { return OSStatus(eventNotHandledErr) }
            return Unmanaged<PauseShortcut>.fromOpaque(context).takeUnretainedValue().receive(event)
        }, events.count, events, Unmanaged.passUnretained(self).toOpaque(), &handler)
        guard error == noErr, handler != nil else { return false }
        action = toggle
        return true
    }

    private func receive(_ event: EventRef) -> OSStatus {
        var key = EventHotKeyID()
        guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
            nil, MemoryLayout<EventHotKeyID>.size, nil, &key) == noErr,
            key.signature == Self.id.signature, key.id == Self.id.id else { return OSStatus(eventNotHandledErr) }
        // One action per press, including when holding P generates repeats.
        if GetEventKind(event) == UInt32(kEventHotKeyReleased) { pressed = false }
        else if !pressed { pressed = true; action?() }
        return noErr
    }

    // Only used for diagnostics. A running Composer already owns this chord.
    static func probe() -> Bool {
        let shortcut = PauseShortcut()
        defer { shortcut.unregister() }
        return shortcut.register {}
    }

    // Dispatch to this process only. Verification can run alongside another
    // installed Composer and must never change the user's pause state.
    static func verify() -> Bool {
        precondition(Thread.isMainThread)
        let shortcut = PauseShortcut()
        defer { shortcut.unregister() }
        var changes = 0
        guard shortcut.installHandler({ changes += 1 }) else { return false }
        func simulate(_ kind: Int, _ id: EventHotKeyID = Self.id) -> Bool {
            var key = id, created: EventRef?
            guard CreateEvent(nil, OSType(kEventClassKeyboard), UInt32(kind), GetCurrentEventTime(),
                              0, &created) == noErr, let event = created else { return false }
            defer { ReleaseEvent(event) }
            guard SetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    MemoryLayout<EventHotKeyID>.size, &key) == noErr else { return false }
            let result = SendEventToEventTargetWithOptions(event, GetApplicationEventTarget(),
                                                           OptionBits(kEventTargetDontPropagate))
            return result == (id.id == Self.id.id ? noErr : OSStatus(eventNotHandledErr))
        }
        return simulate(kEventHotKeyPressed, EventHotKeyID(signature: id.signature, id: 2)) && changes == 0 &&
            simulate(kEventHotKeyPressed) && changes == 1 && simulate(kEventHotKeyPressed) && changes == 1 &&
            simulate(kEventHotKeyReleased) && changes == 1 && simulate(kEventHotKeyPressed) && changes == 2 &&
            simulate(kEventHotKeyReleased) && changes == 2
    }
}
