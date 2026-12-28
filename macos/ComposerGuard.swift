import AppKit
import ApplicationServices
import Carbon.HIToolbox

// All inspection stops at the known composer container. Only geometry, lengths
// and the identity of the focused container survive a check. Never save labels.
final class ComposerGuard {
    private static let risk = "unknown_attachment_risk"
    private static let composing = "ime_composition"
    private static let imeUnknown = "ime_state_unavailable"

    private struct Layout {
        let length: Int
        let children: Int
        let height: CGFloat

        func grew(from old: Layout) -> Bool {
            length == old.length && (children > old.children || height > old.height)
        }
    }

    private var container: AXUIElement?
    private var baseline: Layout?
    func reset() {
        container = nil
        baseline = nil
    }

    // Remember the smaller layout on a suspicious increase. Two successive
    // reads of the same inflated container must not make it trusted again.
    private func accept(_ body: AXUIElement, _ current: Layout) -> Bool {
        if let container, CFEqual(body,container), let baseline, current.grew(from:baseline) { return false }
        container = body
        baseline = current
        return true
    }

    private typealias Attributes = [String:AnyObject]
    // Batch reads keep the event tap bounded. Treat transport errors as
    // failures, not as a missing optional attribute or an empty child list.
    private static func read(_ item: AXUIElement, _ keys: [String]) -> Attributes? {
        var values: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(item, keys as CFArray, [], &values) == .success,
              let values = values as? [AnyObject], keys.count == values.count else { return nil }
        var result = Attributes()
        for (key, value) in zip(keys, values) {
            if value is NSNull { continue }
            if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError {
                var error = AXError.failure
                guard AXValueGetValue(value as! AXValue, .axError, &error),
                      error == .attributeUnsupported || error == .noValue else { return nil }
                continue
            }
            result[key] = value
        }
        return result
    }

    private static func layout(_ attrs: Attributes, length: Int) -> Layout? {
        guard let size = attrs["AXSize"], CFGetTypeID(size) == AXValueGetTypeID(),
              let children = attrs["AXChildren"] as? [AXUIElement], (2...6).contains(children.count) else { return nil }
        var box = CGSize.zero
        guard AXValueGetValue(size as! AXValue,.cgSize,&box), box.height.isFinite, box.height > 0 else { return nil }
        return Layout(length:length,children:children.count,height:box.height)
    }

    // Optional pre-Enter baseline. Called only while the target is active.
    // Do not request AXValue, titles, selections, or any descendant content.
    func sample(_ field: AXUIElement) {
        guard ["AXTextArea","AXTextField"].contains(string(field,"AXRole")),
              classes(field).contains("ProseMirror"),
              let body = element(field,"AXParent"), classes(body).contains(where: { $0.hasPrefix("ComposerLayoutBody-") }),
              let length = attr(field,"AXNumberOfCharacters") as? Int, (0...32768).contains(length),
              let attrs = Self.read(body,["AXSize","AXChildren"]),
              let layout = Self.layout(attrs,length:length) else { return }
        _ = accept(body,layout)
    }

    private static func inputMethodActive() -> Bool {
        guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let ptr = TISGetInputSourceProperty(source,kTISPropertyInputSourceType) else { return true }
        let type = Unmanaged<CFString>.fromOpaque(ptr).takeUnretainedValue()
        return !CFEqual(type,kTISTypeKeyboardLayout)
    }

    private static func textRange(_ value: AnyObject?) -> CFRange? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var r = CFRange()
        return AXValueGetValue(value as! AXValue,.cfRange,&r) ? r : nil
    }

    // Some editors expose an embedded object only as a run of rich text.
    // Read attributes of the already focused draft only. Plain URLs in the
    // string are handled separately by the local tokenizer.
    private static func richTextRisk(_ value: NSAttributedString) -> String? {
        var reason: String?
        value.enumerateAttributes(in:NSRange(location:0,length:value.length)) { attrs, _, stop in
            for name in attrs.keys {
                let key = name.rawValue.lowercased()
                if key.contains("markedtext") || key.contains("composition") { reason = composing }
                if ["attachment","mention","link","embedded","contextchip"].contains(where:key.contains) {
                    reason = risk
                }
                if reason != nil { stop.pointee = true; return }
            }
        }
        return reason
    }

    private static func richTextRisk(_ field: AXUIElement, length: Int) -> String? {
        guard length > 0 else { return nil }
        var span = CFRange(location:0,length:length)
        guard let param = AXValueCreate(.cfRange,&span) else { return risk }
        var raw: CFTypeRef?
        let status = AXUIElementCopyParameterizedAttributeValue(field,"AXAttributedStringForRange" as CFString,param,&raw)
        if status == .parameterizedAttributeUnsupported || status == .attributeUnsupported { return nil }
        guard status == .success, let text = raw as? NSAttributedString, text.length == length else { return risk }
        return richTextRisk(text)
    }

    private static func selection(_ info: Attributes, length: Int, ime: Bool) -> String? {
        if let reported = info["AXNumberOfCharacters"], reported as? Int != length { return risk }
        guard let caret = textRange(info["AXSelectedTextRange"]) else { return risk }
        if caret.length != 0 { return "selected_text" }
        guard (0...length).contains(caret.location) else { return risk }
        if let raw = info["AXSelectedTextRanges"] {
            guard let list = raw as? [AnyObject], list.count <= 1 else { return risk }
            if let first = list.first {
                guard let other = textRange(first), other.length == 0, other.location == caret.location else { return risk }
            }
        }
        if let value = info["AXMarkedTextRange"] {
            guard let r = textRange(value), r.length == 0 else { return composing }
        }
        if let value = info["AXHasMarkedText"], value as? Bool != false { return composing }
        // Some web views never expose a composing range. A stable value for
        // several milliseconds does not prove that the IME committed its text.
        if ime && info["AXMarkedTextRange"] == nil && info["AXHasMarkedText"] == nil { return imeUnknown }
        return nil
    }

    private struct Node {
        let role: String
        var title = ""
        var metadata = ""
        var interactive = false
        var kids = [Node]()
    }

    private static func tree(_ item: AXUIElement, field: AXUIElement, depth: Int,
                             budget: inout Int, until: Double) -> Node? {
        guard depth <= 7, budget > 0, stamp() < until else { return nil }
        budget -= 1
        let keys = ["AXRole","AXDOMClassList","AXIdentifier","AXChildren","AXURL","AXTitle","AXDescription","AXHelp"]
        guard let info = read(item,keys), let role = info["AXRole"] as? String,
              ["AXTextArea","AXTextField","AXGroup","AXStaticText","AXButton","AXPopUpButton"].contains(role),
              CFEqual(item,field) == ["AXTextArea","AXTextField"].contains(role) else { return nil }
        var node = Node(role:role)
        if let list = info["AXDOMClassList"] {
            guard let css = list as? [String] else { return nil }
            node.metadata = css.joined(separator:" ")
        }
        for key in ["AXIdentifier","AXTitle","AXDescription","AXHelp"] {
            guard let value = info[key] else { continue }
            guard let label = value as? String else { return nil }
            // A named group inside an editor may be an embedded object,
            // even if it looks like a simple text node and has no actions.
            if role == "AXGroup" && depth > 0 && key != "AXIdentifier" && !label.isEmpty { return nil }
            if key == "AXTitle" { node.title = label }
            // Static text may contain plain prose, including the word "file".
            if key == "AXIdentifier" || role != "AXStaticText" { node.metadata += " " + label }
        }
        node.interactive = info["AXURL"] != nil
        if depth > 0 && (role == "AXGroup" || role == "AXStaticText") {
            var actions: CFArray?
            guard stamp() < until, AXUIElementCopyActionNames(item,&actions) == .success,
                  let names = actions as? [String] else { return nil }
            if names.contains("AXPress") || names.contains("AXPick") { node.interactive = true }
        }
        if let raw = info["AXChildren"] {
            guard let peers = raw as? [AXUIElement], peers.count <= budget else { return nil }
            for child in peers {
                guard let next = tree(child,field:field,depth:depth+1,budget:&budget,until:until) else { return nil }
                node.kids.append(next)
            }
        } else if depth == 0 || role == "AXGroup" || CFEqual(item,field) { return nil }
        return node
    }

    private static let add = ["Add files and more","파일 및 기타 추가"]
    private static let send = ["Send","Send message","Send prompt","보내기","메시지 보내기","전송"]
    private static let controls = ["Dictate","Start dictation","Voice mode","Start voice mode","Use voice mode",
        "받아쓰기","받아쓰기 시작","음성 모드","음성 모드 시작","음성 모드 사용","Model","Select model","모델","모델 선택",
        "Permissions","Default permissions","Full access","권한","기본 권한","전체 액세스","Reasoning effort","추론 노력"]
    private static let model = try? NSRegularExpression(
        pattern: #"^GPT-[0-9]+(\.[0-9]+)?(-Codex)?( (Low|Medium|High|Extra High|낮음|중간|높음|매우 높음))?$"#,
        options:.caseInsensitive)
    private static let signals = ["mention","thumbnail","preview","file-chip","filepill","chip","embed","inline-media",
        "context","reference","badge","drag","dropzone","drop-zone","remove","delete","dismiss","close",
        "멘션","미리보기","제거","삭제","닫기","참조","컨텍스트"]
    private static let uploads = ["attach","upload","첨부","업로드"]

    private static func check(_ root: Node, probe: Bool) -> String? {
        guard root.role == "AXGroup", (2...6).contains(root.kids.count) else { return risk }
        var inputs = 0, adds = 0, sends = 0
        func visit(_ node: Node, depth: Int) -> String? {
            let tags = node.metadata.lowercased()
            if tags.contains("composing") || tags.contains("composition") || tags.contains("markedtext") { return composing }
            if node.interactive || signals.contains(where: tags.contains) { return risk }
            // The built-in add button may itself be named an attachment
            // control. Never exempt its children, removal actions or chips.
            let addButton = depth == 1 && node.role == "AXButton" && add.contains(node.title)
            if !addButton && uploads.contains(where: tags.contains) { return risk }
            if depth > 1 && ["file","media","tool","image","pdf","문서","파일","이미지"].contains(where:tags.contains) { return risk }
            if depth == 1 {
                switch node.role {
                case "AXTextArea","AXTextField": inputs += 1
                case "AXButton","AXPopUpButton":
                    if addButton { adds += 1 }
                    else if node.role == "AXButton" && send.contains(node.title) { sends += 1 }
                    else if !controls.contains(node.title) {
                        let full = NSRange(location:0,length:node.title.utf16.count)
                        guard node.role == "AXPopUpButton", full.length <= 64,
                              model?.firstMatch(in:node.title,range:full)?.range == full else { return risk }
                    }
                default: return risk
                }
            } else if depth > 1 && !["AXGroup","AXStaticText"].contains(node.role) { return risk }
            for child in node.kids {
                if let reason = visit(child,depth:depth+1) { return reason }
            }
            return nil
        }
        if let reason = visit(root,depth:0) { return reason }
        guard inputs == 1, adds == 1, sends == 1 || (probe && sends == 0) else { return risk }
        return nil
    }

    func inspect(_ field: AXUIElement, length: Int, probe: Bool, until: Double) -> String? {
        guard (0...32768).contains(length), stamp() < until,
              let body = element(field,"AXParent"), classes(body).contains(where: { $0.hasPrefix("ComposerLayoutBody-") }),
              let attrs = Self.read(body,["AXSize","AXChildren"]),
              let current = Self.layout(attrs,length:length), accept(body,current),
              stamp() < until,
              let info = Self.read(field,["AXSelectedTextRange","AXSelectedTextRanges","AXMarkedTextRange","AXHasMarkedText","AXNumberOfCharacters"])
              else { return Self.risk }
        if let reason = Self.selection(info,length:length,ime:Self.inputMethodActive()) { return reason }
        guard stamp() < until else { return Self.risk }
        if let reason = Self.richTextRisk(field,length:length) { return reason }
        var budget = 180
        guard let root = Self.tree(body,field:field,depth:0,budget:&budget,until:until),
              root.kids.count == current.children, stamp() < until else { return Self.risk }
        return Self.check(root,probe:probe)
    }

    // An offscreen native input client supplies real marked and selected
    // ranges. No window, synthetic system key, clipboard or ChatGPT session.
    @MainActor static func verifyTextView() -> Bool {
        _ = NSApplication.shared
        let view = NSTextView(frame:NSRect(x:0,y:0,width:480,height:120))
        let input = "아까 이야기했던 두 가지 방법을 확인해 줘"
        let end = NSRange(location:NSNotFound,length:0)
        var writes = 0, transforms = 0
        func enter() -> DraftGuard.Outcome {
            DraftGuard.submit(view.string, inspect:{ _, value in
                var info = Attributes()
                for (name, range) in [("AXSelectedTextRange",view.selectedRange()), ("AXMarkedTextRange",view.markedRange())] {
                    var r = CFRange(location:range.location,length:range.length)
                    info[name] = AXValueCreate(.cfRange,&r)
                }
                info["AXHasMarkedText"] = NSNumber(value:view.hasMarkedText())
                return selection(info,length:value.utf16.count,ime:true)
            }, transform:{ transforms += 1; return nil },
               write:{ view.string = $0; writes += 1; return true },
               matches:{ view.string.utf8.elementsEqual($0.utf8) })
        }
        view.string = String(input.dropLast())
        view.setSelectedRange(NSRange(location:view.string.utf16.count,length:0))
        for syllable in ["주","줘"] {
            view.setMarkedText(syllable,selectedRange:NSRange(location:1,length:0),replacementRange:end)
        }
        guard view.hasMarkedText(), enter() == .unchanged(composing), view.hasMarkedText() else { return false }
        view.unmarkText()
        guard view.string.utf8.elementsEqual(input.utf8), !view.hasMarkedText() else { return false }
        view.setSelectedRange(NSRange(location:0,length:2))
        guard enter() == .unchanged("selected_text") else { return false }
        let attachment = NSTextAttachment()
        attachment.image = NSImage(size:NSSize(width:4,height:4))
        view.textStorage?.append(NSAttributedString(attachment:attachment))
        view.setSelectedRange(NSRange(location:view.string.utf16.count,length:0))
        guard enter() == .unchanged(risk), let text = view.textStorage, text.containsAttachments,
              richTextRisk(text) == risk, richTextRisk(NSAttributedString(string:input)) == nil,
              richTextRisk(NSAttributedString(string:input,attributes:[.link:"https://example.org"])) == risk
        else { return false }
        return writes == 0 && transforms == 0 && view.string.utf8.elementsEqual((input + "\u{fffc}").utf8)
    }

    static func verify() -> Bool {
        let text = Node(role:"AXStaticText")
        let send = Node(role:"AXButton",title:"Send")
        let add = Node(role:"AXButton",title:"파일 및 기타 추가",metadata:"attachment-button")
        func body(_ inner: Node, peers: [Node] = [], role: String = "AXTextArea") -> Node {
            Node(role:"AXGroup",kids:[Node(role:role,kids:[Node(role:"AXGroup",kids:[inner])]),add,send] + peers)
        }
        guard check(body(text),probe:false) == nil, check(body(text,role:"AXTextField"),probe:false) == nil,
              check(body(text,peers:[Node(role:"AXPopUpButton",title:"GPT-5.5 High"),
                                      Node(role:"AXButton",title:"Use voice mode")]),probe:false) == nil,
              check(body(text,peers:[Node(role:"AXPopUpButton",title:"report.pdf")]),probe:false) == risk,
              check(body(Node(role:"AXGroup",metadata:"ProseMirror-composition")),probe:false) == composing else { return false }
        for node in [Node(role:"AXImage"), Node(role:"AXButton",title:"X"), Node(role:"AXButton",title:"Remove file"),
                     Node(role:"AXButton",title:"도구"), Node(role:"AXLink"), Node(role:"AXGroup",metadata:"fileChip"),
                     Node(role:"AXGroup",metadata:"Report.PDF"), Node(role:"AXGroup",metadata:"ToolView"),
                     Node(role:"AXGroup",metadata:"drag-preview"), Node(role:"AXGroup",metadata:"컨텍스트"),
                     Node(role:"AXStaticText",interactive:true), Node(role:"AXGroup",metadata:"MentionView")] {
            if check(body(node),probe:false) != risk || check(body(text,peers:[node]),probe:false) != risk { return false }
        }
        var caret = CFRange(location:6,length:0), marked = CFRange(location:4,length:2)
        guard let clean = AXValueCreate(.cfRange,&caret), let span = AXValueCreate(.cfRange,&marked) else { return false }
        let normal: Attributes = ["AXSelectedTextRange":clean]
        var info = normal
        info["AXMarkedTextRange"] = span
        guard selection(normal,length:6,ime:false) == nil, selection(normal,length:6,ime:true) == imeUnknown,
              selection(info,length:6,ime:false) == composing, selection([:],length:6,ime:false) == risk,
              selection(["AXSelectedTextRange":span],length:6,ime:false) == "selected_text" else { return false }
        info["AXHasMarkedText"] = NSNumber(value:false)
        guard selection(info,length:6,ime:true) == composing else { return false }
        info.removeValue(forKey:"AXMarkedTextRange")
        guard selection(info,length:6,ime:true) == nil else { return false }
        info["AXMarkedTextRange"] = clean
        info["AXHasMarkedText"] = NSNumber(value:true)
        guard selection(info,length:6,ime:true) == composing else { return false }
        info.removeValue(forKey:"AXHasMarkedText")
        guard selection(info,length:6,ime:true) == nil else { return false }
        info["AXNumberOfCharacters"] = NSNumber(value:7)
        guard selection(info,length:6,ime:false) == risk else { return false }
        let history = ComposerGuard(), container = AXUIElementCreateApplication(getpid())
        let base = Layout(length:6,children:3,height:48)
        let larger = Layout(length:6,children:3,height:58)
        return history.accept(container,base) && !history.accept(container,larger) && !history.accept(container,larger)
            && !history.accept(container,Layout(length:6,children:4,height:48))
            && history.accept(container,Layout(length:7,children:3,height:58))
    }
}
