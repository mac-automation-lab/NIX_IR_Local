import SwiftUI

// No workflow in this view needs the focused application, chat text or paths.
struct DashboardSnapshot: Equatable {
    let status: String
    let tools: ToolReport
    let totals: ConfirmedTotals
    let recent: [Entry]
    var projects: [String: InputHistory] = [:]
    var skips = InputHistory.Skips()
}

extension InputHistory {
    var launchSummary: String {
        "압축 전 보호 \(countText(skips.protected))건 · 후보 없음 \(countText(skips.noCandidate))건 · 압축 접수 \(countText(totals.count))건"
    }
}

func fullCount(_ value: Int) -> String {
    return value.formatted(.number.locale(Locale(identifier: "ko_KR")))
}

// Keep up to two decimal places. Round in integer units so the boundary
// between 9,999.99만 and 1억 is deterministic even on older macOS versions.
func countText(_ value: Int) -> String {
    let magnitude = value.magnitude
    guard magnitude >= 10_000 else { return fullCount(value) }
    let units: [(UInt, String)] = [(10_000, "만"), (100_000_000, "억"), (1_000_000_000_000, "조")]
    for (unit, suffix) in units {
        let cents = (magnitude + unit / 200) / (unit / 100)
        if cents >= 1_000_000 && suffix != "조" { continue }
        let fraction = cents % 100
        let decimal: String
        if fraction == 0 { decimal = "" }
        else if fraction.isMultiple(of: 10) { decimal = ".\(fraction / 10)" }
        else { decimal = ".\(fraction / 10)\(fraction % 10)" }
        return (value < 0 ? "−" : "") + fullCount(Int(cents / 100)) + decimal + suffix
    }
    return fullCount(value)
}

func countLabel(_ amount: Int, _ unit: String = "", prefix: String = "") -> some View {
    let exact = prefix + fullCount(amount) + unit
    return Text(verbatim: prefix + countText(amount) + unit).help(exact).accessibilityLabel(exact)
}

func usagePercentage(_ rate: Double) -> String {
    if rate > 0 && rate < 0.000001 { return "<0.0001%" }
    return String(format: rate > 0 && rate < 0.001 ? "%.4f%%" : "%.2f%%", rate * 100)
}

private func percentage(_ ratio: Double) -> String {
    if ratio == 0 { return "0%" }
    if ratio < 0.0001 { return "<0.01%" }
    return String(format: "%.2f%%", ratio * 100)
}

// Keep the window and menu consistent near the A/B goal.
func comparisonAmount(_ rate: Double) -> String {
    rate > -0.20 && rate <= -0.19995 ? "19.99…%" : percentage(abs(rate))
}

private func referenceCredits(_ amount: Double) -> String {
    if amount > 0 && amount < 0.01 { return "<0.01" }
    return amount.formatted(.number.precision(.fractionLength(2)).locale(Locale(identifier: "ko_KR")))
}

// Keep both sets of metrics aligned without adding another menu section
// when a turn contains child work or both independent A/B samples exist.
private func metricRow<Label: View, Total: View, Uncached: View, Credits: View>(
    _ label: Label, _ total: Total, _ uncached: Uncached, _ credits: Credits
) -> some View {
    HStack(spacing: 3) {
        label.frame(maxWidth: .infinity, alignment: .leading)
        total.frame(width: 73, alignment: .trailing)
        uncached.frame(width: 58, alignment: .trailing)
        credits.frame(width: 59, alignment: .trailing)
    }
}

private func metricHeader(_ label: String) -> some View {
    metricRow(Text(label), Text("총 토큰"), Text("비캐시 입력"), Text("환산 크레딧"))
        .foregroundStyle(.secondary)
}

private let creditBasis = "GPT-6.2 Astra 표준 기준의 참고용 환산치입니다. 100만 토큰당 비캐시 입력 200, 캐시 입력 10, 출력 1,000크레딧을 적용합니다. 실제 청구액과 다를 수 있습니다."

private let measurementClock: DateFormatter = {
    let format = DateFormatter()
    format.locale = Locale(identifier: "ko_KR")
    format.dateFormat = "yyyy.MM.dd HH:mm"
    return format
}()

private func measurementTime(_ milliseconds: Int) -> String {
    measurementClock.string(from: Date(timeIntervalSince1970: Double(milliseconds) / 1000))
}

// Keep the same project across refreshes, even if another project was added
// ahead of it. A missing project must never substitute global counters.
@MainActor final class ProjectSelection: ObservableObject {
    @Published private(set) var byProject = false
    @Published private(set) var id: String?

    func index(_ rows: [ProjectRow]) -> Int? {
        guard let id else { return nil }
        return rows.firstIndex { $0.id == id }
    }

    // Identity stays opaque. Two workspaces with the same displayed name
    // keep their distinct counters and numbering even when rows reorder.
    static func name(at index: Int, in rows: [ProjectRow]) -> String {
        let row = rows[index]
        guard let label = row.label?.trimmingCharacters(in: .whitespacesAndNewlines),
              !label.isEmpty, label.lowercased() != row.id else {
            return "이름 없는 프로젝트 \(index + 1)"
        }
        let same = rows.filter { $0.label?.trimmingCharacters(in: .whitespacesAndNewlines) == label }
        guard same.count > 1 else { return label }
        let number = same.filter { $0.id < row.id }.count + 1
        return "\(label) (\(number))"
    }

    func select(_ project: Bool, in rows: [ProjectRow]) {
        if project, index(rows) == nil { id = rows.first?.id }
        byProject = project
    }

    func choose(_ value: String?, in rows: [ProjectRow]) {
        guard let value else { byProject = false; return }
        guard rows.contains(where: { $0.id == value }) else { return }
        id = value
        byProject = true
    }

    func advance(_ offset: Int, in rows: [ProjectRow]) {
        guard let i = index(rows) else { return }
        id = rows[(i + offset + rows.count) % rows.count].id
    }

    func report(_ all: ToolReport) -> ToolReport {
        guard byProject, case .ready(let data) = all else { return all }
        guard let rows = data.rows, let i = index(rows) else { return .unavailable }
        return .ready(rows[i].metrics)
    }

    func inputs(_ data: DashboardSnapshot) -> InputHistory {
        var rows = data.tools.counters?.rows ?? []
        var history = InputHistory(recent: data.recent, totals: data.totals, skips: data.skips)
        if byProject {
            guard let i = index(rows) else { return InputHistory() }
            let row = rows[i]
            history = data.projects[row.id] ?? InputHistory()
            rows = [row]
        }
        // Hook-only records (e.g. before a restart) prove a submission, not
        // compression. Never infer a project or a receipt from a nearby time.
        // Suppress one redundant timestamp per Enter in this view only.
        var unmatched = history.recent.filter { $0.stage != .held }
        var times: [(String, Int)] = []
        for row in rows {
            for time in row.submissions ?? [] { times.append((row.id, time)) }
        }
        times.sort { $0.1 > $1.1 }
        for (id, ms) in times.prefix(5) {
            let time = Date(timeIntervalSince1970: Double(ms) / 1000)
            if let match = unmatched.firstIndex(where: {
                ($0.projectID == id || $0.projectID == nil) && (-0.001...2).contains(time.timeIntervalSince($0.time))
            }) {
                unmatched.remove(at: match)
            } else {
                history.recent.append(Entry(stage: .submitted, time: time, note: "작성란 결과 미확인", projectID: id))
            }
        }
        history.recent = Array(history.recent.sorted { $0.time > $1.time }.prefix(5))
        return history
    }
}

extension ToolActivity {
    // Only translate known categories. Never show a raw code or command.
    var reasonLabel: String? {
        let title: String
        switch reason {
        case "command_input_mismatch": title = "명령 입력 형식 불일치"
        case "unsupported_compound": title = "미지원 복합 명령"
        case "unsupported_command": title = "미지원 명령"
        case "short_log": title = "짧은 로그"
        case "no_exact_repeat": title = "반복 없는 로그"
        case "below_threshold": title = "절감 기준 미달"
        case "non_zero_exit": title = "지원 범위 밖 종료 코드"
        case "raw_requested": title = "원문 보호 규칙"
        case "sensitive_detected": title = "민감 정보 보호"
        case "truncated": title = "잘린 출력"
        case "conflicting_output_fields": title = "출력 필드 불일치"
        case "roundtrip_mismatch": title = "원문 복원 불일치"
        case "parse_error": title = "출력 분석 실패"
        case "oversized": title = "출력 크기 초과"
        case "unsafe_output": title = "안전 조건 미충족"
        case "missing_permit": title = "제출 기록 없음"
        case "read_unverified": title = "파일 조회 검증 실패"
        case "read_baseline": title = "첫 파일 조회"
        case "read_reset": title = "파일 조회 기준 초기화"
        default: return nil
        }
        return title
    }
    var skipSummary: String {
        guard let title = reasonLabel else { return "축약된 도구 본문이 없습니다." }
        return title + " " + countText(count) + "건"
    }
}

private struct ModelUsagePanel: View {
    let report: ToolReport
    let tint: Color

    private var placeholder: String {
        switch report {
        case .loading: return "모델 사용량을 불러오는 중입니다."
        case .unavailable: return "모델 사용량을 읽을 수 없습니다."
        case .ready: return "완료된 턴의 사용량을 확인하면 여기에 표시됩니다."
        }
    }
    private func childDetails(_ children: ChildUsage) -> String {
        "합계에 포함된 하위 에이전트 \(fullCount(children.threads))개, \(fullCount(children.turns))턴. " +
            (children.responses.map { "응답 " + fullCount($0) + "회. " } ?? "응답 수 미확인. ") +
            "입력 \(fullCount(children.input)), 캐시 적중 \(fullCount(children.cached)), 비캐시 입력 \(fullCount(children.uncached)), " +
            "출력 \(fullCount(children.output)). 총 \(fullCount(children.total))토큰, 환산 \(referenceCredits(children.referenceCredits))크레딧."
    }
    private func turnDetails(_ turn: ModelTurn) -> String {
        "총 \(fullCount(turn.total))토큰. 입력 \(fullCount(turn.input)), 캐시 적중 \(fullCount(turn.cached)), " +
            (turn.cacheRate.map { "적중률 " + usagePercentage($0) + ", " } ?? "") +
            "비캐시 입력 \(fullCount(turn.uncached)), 출력 \(fullCount(turn.output)). " +
            (turn.responses.map { "응답 \(fullCount($0))회. " } ?? "응답 수 미확인. ")
    }
    private func cacheSuffix(_ turn: ModelTurn) -> String {
        guard let rate = turn.cacheRate else { return "" }
        return " (" + usagePercentage(rate) + ")"
    }

    private func combined(_ turn: ModelTurn, _ children: ChildUsage) -> some View {
        let responses = turn.responses.map { "응답 \(countText($0))회" } ?? "응답 수 미확인"
        let childLabel = "하위 \(countText(children.threads))개 · \(countText(children.turns))턴"
        return VStack(spacing: 2) {
            metricHeader("Astra 표준 · 참고용")
            metricRow(Text("합계 · " + responses), Text(countText(turn.total)),
                      Text(countText(turn.uncached)), Text(referenceCredits(turn.referenceCredits)))
                .foregroundStyle(tint).font(.system(size: 12, weight: .bold, design: .rounded))
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("합계, " + turnDetails(turn) + "환산 \(referenceCredits(turn.referenceCredits))크레딧")
            metricRow(Text("↳ " + childLabel), Text(countText(children.total)),
                      Text(countText(children.uncached)), Text(referenceCredits(children.referenceCredits)))
                .fontWeight(.medium)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(childDetails(children))
            HStack(spacing: 3) {
                countLabel(turn.input, prefix: "입력 ")
                Spacer(minLength: 1)
                countLabel(turn.cached, cacheSuffix(turn), prefix: "캐시 ")
                Spacer(minLength: 1)
                countLabel(turn.output, prefix: "출력 ")
            }.foregroundStyle(.secondary).accessibilityHidden(true) // included in turnDetails
        }
    }

    private func header(_ turn: ModelTurn?) -> some View {
        HStack(spacing: 4) {
            Text(turn?.children == nil ? "모델 실측 · 최근 완료 턴" : "최근 완료 턴 · 하위 에이전트 포함")
                .fontWeight(.semibold)
            Spacer(minLength: 3)
            if let turn {
                Text(measurementTime(turn.at)).foregroundStyle(.secondary)
            }
        }.font(.system(size: 11))
    }

    private func totalRow(_ turn: ModelTurn) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            countLabel(turn.total).font(.system(size: 19, weight: .bold, design: .rounded))
                .foregroundStyle(tint)
            Text("토큰").fontWeight(.medium)
            Spacer(minLength: 3)
            if let n = turn.responses { countLabel(n, "회", prefix:"응답 ").fontWeight(.medium) }
            else { Text("응답 수 미확인").fontWeight(.medium) }
        }.font(.system(size: 12))
    }

    @ViewBuilder private func singleTurn(_ turn: ModelTurn) -> some View {
        totalRow(turn)
        HStack(spacing: 4) {
            countLabel(turn.input, prefix: "입력 ")
            Spacer(minLength: 3)
            countLabel(turn.output, prefix: "출력 ")
        }
        HStack(spacing: 4) {
            countLabel(turn.cached, cacheSuffix(turn), prefix: "캐시 적중 ")
                .foregroundStyle(.secondary)
            Spacer(minLength: 3)
            countLabel(turn.uncached, prefix: "비캐시 입력 ").fontWeight(.semibold)
        }
        HStack(spacing: 4) {
            Text("GPT-6.2 Astra 표준 환산 · 참고용").foregroundStyle(.secondary)
            Spacer(minLength: 3)
            Text(referenceCredits(turn.referenceCredits) + " 크레딧").fontWeight(.semibold).foregroundStyle(tint)
        }
    }

    private func helpText(_ turn: ModelTurn?) -> String {
        var text = "선택한 범위에서 가장 최근에 완료된 턴의 입력과 출력 합계입니다. 캐시 적중분은 입력에 포함됩니다. "
        if let turn {
            text += turnDetails(turn)
            if let children = turn.children { text += childDetails(children) + " " }
        }
        return text + creditBasis
    }

    @ViewBuilder private func details(_ turn: ModelTurn?) -> some View {
        if let turn {
            if let children = turn.children {
                combined(turn, children)
            } else {
                singleTurn(turn)
            }
        } else {
            Text(placeholder).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }

    private func panel(_ turn: ModelTurn?) -> some View {
        VStack(spacing: 2) {
            header(turn)
            details(turn)
        }
        .font(.system(size: 11)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
    }

    var body: some View {
        let turn = report.counters?.lastModel
        // Asynchronous snapshots should not move menu actions under the cursor.
        return panel(turn)
            .frame(height: 84).padding(.horizontal, 11).padding(.vertical, 6)
            .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .accessibilityElement(children: .combine)
            .help(helpText(turn))
    }
}

private struct Meter: View {
    let ratio: Double
    let tint: Color
    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.09))
                Capsule().fill(tint).frame(width: proxy.size.width * min(1, max(0, ratio)))
            }
        }.frame(height: 5).accessibilityHidden(true)
    }
}

struct Dashboard: View {
    let data: DashboardSnapshot
    @ObservedObject var selection: ProjectSelection
    static let width: CGFloat = 356
    @Environment(\.colorScheme) private var scheme
    private var teal: Color {
        scheme == .dark ? Color(red: 0.24, green: 0.88, blue: 0.70) : Color(red: 0.0, green: 0.48, blue: 0.38)
    }
    private var ink: Color {
        scheme == .dark ? Color(red: 0.49, green: 0.69, blue: 0.96) : Color(red: 0.24, green: 0.44, blue: 0.77)
    }
    private var plum: Color {
        scheme == .dark ? Color(red: 0.75, green: 0.64, blue: 0.98) : Color(red: 0.52, green: 0.35, blue: 0.77)
    }
    private var rows: [ProjectRow] { data.tools.counters?.rows ?? [] }
    private var report: ToolReport { selection.report(data.tools) }
    private var tools: ToolSavings? { report.counters }
    private var total: ToolVolume { tools?.total ?? .zero }
    private var statusColor: Color {
        switch data.status {
        case "Codex 작성란에서 작동 중": return teal
        case "ChatGPT 대기 중", "일시 정지", "설정 꺼짐": return .secondary
        default: return .orange
        }
    }
    private var statusText: String {
        switch data.status {
        case "Codex 작성란에서 작동 중": return "작동 중"
        case "ChatGPT 대기 중": return "연결 대기"
        case "손쉬운 사용 권한 필요": return "권한 필요"
        case "로컬 처리기 확인 필요": return "처리기 확인"
        case "시간 초과 · 일시 정지 후 재개하세요": return "시간 초과"
        case "Enter 연결 실패": return "연결 실패"
        default: return data.status
        }
    }
    private var title: some View {
        HStack(spacing: 7) {
            Image(nsImage: Runner.frames[0]).renderingMode(.template).foregroundStyle(teal)
                .accessibilityHidden(true)
            Text("NIX").font(.system(size: 15, weight: .bold, design: .rounded)).fixedSize()
            Spacer(minLength: 4)
            HStack(spacing: 1) {
                tab("전체", project: false)
                tab("프로젝트별", project: true)
            }
            .padding(2)
            .background(.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
            .fixedSize()
            Spacer(minLength: 4)
            Circle().fill(statusColor).frame(width: 6, height: 6)
            Text(statusText)
                .font(.system(size: 12, weight: .medium)).lineLimit(1).minimumScaleFactor(0.84)
                .help(data.status).accessibilityLabel(data.status)
        }
    }
    private func tab(_ title: String, project: Bool) -> some View {
        let selected = selection.byProject == project
        return Button {
            selection.select(project, in: rows)
        } label: {
            Text(title).font(.system(size: 12, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? Color.primary : Color.secondary)
                .frame(width: 70, height: 23)
                .background(selected ? Color(nsColor: .controlBackgroundColor) : .clear,
                            in: RoundedRectangle(cornerRadius: 6))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
    private func arrow(_ step: Int) -> some View {
        Button {
            selection.advance(step, in: rows)
        } label: {
            Image(systemName: step < 0 ? "chevron.left" : "chevron.right")
                .font(.system(size: 12, weight: .semibold))
                .frame(width: 29, height: 28)
                .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(rows.count < 2)
        .accessibilityLabel(step < 0 ? "이전 프로젝트" : "다음 프로젝트")
    }
    private var projectPicker: some View {
        HStack(spacing: 10) {
            if let index = selection.index(rows) {
                let name = ProjectSelection.name(at: index, in: rows)
                arrow(-1)
                VStack(spacing: 2) {
                    Text(verbatim: name).font(.system(size: 13, weight: .semibold))
                        .lineLimit(1).truncationMode(.middle).help(name)
                    Text("\(index + 1) / \(rows.count)")
                        .foregroundStyle(.secondary).font(.system(size: 10, design: .monospaced))
                }.frame(minWidth: 0, maxWidth: .infinity)
                arrow(1)
            } else if !rows.isEmpty {
                Button("프로젝트 다시 선택") { selection.select(true, in: rows) }
            } else {
                Text("표시할 프로젝트가 없습니다.").foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
            }
        }
    }
    @ViewBuilder private func changeLabel(_ title: String, _ rate: Double?) -> some View {
        if let rate {
            let sign = rate == 0 ? "" : (rate < 0 ? "−" : "+")
            let tint: Color = rate == 0 ? .primary : (rate < 0 ? teal : .orange)
            let amount = comparisonAmount(rate)
            let change = rate == 0 ? "변화 없음" : amount + (rate < 0 ? " 감소" : " 증가")
            Text(sign + amount).fontWeight(.bold).foregroundStyle(tint)
                .accessibilityLabel(title + " " + change)
        } else {
            Text("—").foregroundStyle(.secondary).accessibilityLabel(title + " 기준값 0")
        }
    }

    private func benchmark(_ name: String, _ result: DevelopmentComparison) -> some View {
        let label = HStack(spacing: 3) {
            Text(name).fontWeight(.semibold)
            countLabel(result.pairs, "쌍").foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Text(result.meetsGoal ? "달성" : "미달")
                .fontWeight(.semibold).foregroundStyle(result.meetsGoal ? teal : Color.orange)
                .accessibilityLabel(result.meetsGoal ? "20% 절감 목표 달성" : "20% 절감 목표 미달")
        }
        return metricRow(label, changeLabel("총 토큰", result.change(\.total)),
                         changeLabel("비캐시 입력", result.change(\.uncached)),
                         changeLabel("환산 크레딧", result.change(\.units)))
            .accessibilityElement(children: .combine)
            .help(name + " A/B 합계입니다. OFF 대비 ON의 변화이며 −는 감소, +는 증가, —는 기준값이 0인 항목입니다. 세 항목 모두 20% 이상 줄어야 목표를 달성합니다. " + creditBasis)
    }

    private var benchmarks: some View {
        VStack(spacing: 3) {
            metricHeader("별도 A/B · 20% 목표")
            if let current = tools?.development312 {
                benchmark("V3.12 개발", current)
                Text("검증 결과는 실제 사용량 합계에서 제외됩니다.")
                    .foregroundStyle(.secondary).frame(maxWidth:.infinity, alignment:.leading)
            } else {
                if let development = tools?.development { benchmark("이전 개발", development) }
                if let release = tools?.release { benchmark("이전 릴리스", release) }
            }
        }
    }

    // Use the OFF run as the baseline only for a real paired measurement.
    // Reductions in tool text have a different denominator and a separate row.
    private var comparison: some View {
        VStack(spacing: 3) {
            if let pair = tools?.comparison, let rate = pair.ratio {
                let color = pair.saved < 0 ? Color.orange : teal
                HStack(spacing: 4) {
                    Text("이전 A/B · 중복 조회").fontWeight(.semibold)
                    Spacer(minLength: 3)
                    Text(countText(abs(pair.saved)) + "토큰 " + (pair.saved < 0 ? "증가" : "절감"))
                    Text(percentage(abs(rate))).font(.system(size: 15, weight: .bold, design: .rounded))
                        .foregroundStyle(color)
                }
                HStack(spacing: 4) {
                    Text("OFF " + countText(pair.before) + " → ON " + countText(pair.after))
                    Spacer(minLength: 3)
                    Text(measurementTime(pair.at))
                }.foregroundStyle(.secondary)
            } else {
                HStack {
                    Text("별도 A/B 시험").fontWeight(.semibold)
                    Spacer()
                    Text("—").foregroundStyle(.secondary)
                }
                Text("같은 작업의 OFF·ON 비교 결과가 있으면 표시됩니다.")
                    .foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .combine)
        .help((tools?.comparison.map { "OFF \(fullCount($0.before)) → ON \(fullCount($0.after))토큰. " } ?? "") +
              "합성 파일을 두 번 조회한 별도 모델 실측입니다. 절감률은 OFF와 ON의 총 토큰 차이를 OFF 총 토큰으로 나눕니다.")
    }
    private var matched: some View {
        VStack(spacing: 3) {
            if let usage = tools?.matched, let ratio = usage.ratio {
                HStack {
                    countLabel(usage.turns, "턴", prefix: "실제 사용량 · 완료 ").fontWeight(.semibold)
                    Spacer(minLength: 3)
                    countLabel(usage.total, " 토큰")
                        .font(.system(size: 14, weight: .bold, design: .rounded)).foregroundStyle(ink)
                }
                HStack(spacing: 4) {
                    Text("줄인 본문 추정")
                    countLabel(usage.saved, "토큰").fontWeight(.semibold)
                    Spacer(minLength: 3)
                    Text("사용량 대비 비중").foregroundStyle(.secondary)
                    Text(usagePercentage(ratio)).fontWeight(.bold).foregroundStyle(plum)
                }
            } else {
                Text("실제 사용량 대비 자동 축약").fontWeight(.semibold)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("같은 턴의 모델 사용량과 자동 축약 기록이 필요합니다.")
                    .foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .combine)
        .help((tools?.matched.map { "모델 \(fullCount($0.total))토큰, 줄인 본문 \(fullCount($0.saved))토큰. " } ?? "") +
            "같은 완료 턴에서 자동으로 줄인 도구 본문 추정치를 실제 모델 사용량으로 나눈 비중입니다. 모델의 순절감률은 별도 A/B 시험에서 확인하세요.")
    }
    @ViewBuilder private var comparisonOrPicker: some View {
        if selection.byProject { projectPicker }
        else if tools?.development312 != nil || tools?.development != nil || tools?.release != nil { benchmarks }
        else { comparison }
    }
    private var measurements: some View {
        VStack(spacing: 3) {
            comparisonOrPicker.frame(height: 49)
            Divider()
            matched.frame(height: 34)
        }
        .font(.system(size: 11)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
        .padding(.horizontal, 11).padding(.vertical, 6)
        .background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 11))
    }
    private var dial: some View {
        ZStack {
            Circle().stroke(Color.primary.opacity(0.085), lineWidth: 7)
            if let ratio = total.ratio {
                Circle().trim(from: 0, to: ratio)
                    .stroke(LinearGradient(colors: [teal, Color.mint], startPoint: .leading, endPoint: .trailing),
                            style: StrokeStyle(lineWidth: 7, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            VStack(spacing: 1) {
                if let ratio = total.ratio {
                    HStack(alignment: .firstTextBaseline, spacing: 1) {
                        Text(ratio > 0 && ratio < 0.001 ? "<0.1" : String(format: "%.1f", ratio * 100)).font(.system(size: 18, weight: .bold, design: .rounded))
                        Text("%").font(.system(size: 12, weight: .semibold))
                    }.monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
                    Text("본문 감소율").font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
                } else if let tools {
                    if tools.activity?.commands == 0 || tools.projects == 0 {
                        Image(systemName: "tray").font(.system(size: 17))
                        Text("기록 없음").font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
                    } else {
                        Text("0회").font(.system(size: 18, weight: .semibold, design: .rounded))
                        Text("본문 축약").font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
                    }
                } else {
                    Text("—").font(.system(size: 21, weight: .semibold)).foregroundStyle(.secondary)
                    Text("본문 감소율").font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
                }
            }.frame(width: 60)
        }.frame(width: 74, height: 74).padding(4)
    }
    private func tokenBar(_ label: String, _ amount: Int, _ color: Color) -> some View {
        HStack(spacing: 8) {
            Text(label).foregroundStyle(.secondary).frame(width: 24, alignment: .leading)
            Meter(ratio: Double(amount) / Double(max(1, total.before)), tint: color)
            Text(total.folds > 0 ? countText(amount) : "—")
                .accessibilityLabel(total.folds > 0 ? fullCount(amount) : "—")
                .fontWeight(.medium).monospacedDigit().frame(width: 66, alignment: .trailing)
                .lineLimit(1).minimumScaleFactor(0.7)
        }.font(.system(size: 12))
    }
    private var savingsHeading: some View {
        let amount: String = tools == nil ? "—" : countText(total.saved)
        let exact: String = tools == nil ? "—" : fullCount(total.saved)
        return HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(verbatim: amount).font(.system(size: 23, weight: .bold, design: .rounded))
                .accessibilityLabel(exact)
                .monospacedDigit().foregroundStyle(teal).minimumScaleFactor(0.55)
            Text("토큰 절감 추정").font(.system(size: 12, weight: .semibold)).fixedSize()
        }.lineLimit(1)
    }
    private var summaryHeader: some View {
        HStack(spacing: 4) {
            Text("축약한 결과만 합산").fontWeight(.semibold)
            Spacer(minLength: 2)
            if let tools {
                if tools.skipped > 0 {
                    Text("\(tools.skipped)건 제외").foregroundStyle(.orange)
                        .help("읽을 수 없는 집계를 제외한 결과입니다.")
                } else if !selection.byProject {
                    Text("프로젝트 \(countText(tools.projects))개").foregroundStyle(.secondary)
                }
            }
        }.font(.system(size: 12)).lineLimit(1).minimumScaleFactor(0.8)
    }
    @ViewBuilder private var summaryBars: some View {
        if let tools, total.folds == 0 {
            Group {
                if let activity = tools.activity, activity.commands > 0 {
                    Text("자동 축약 0/\(countText(activity.commands))건").fontWeight(.medium)
                    Text(activity.skipSummary).foregroundStyle(.secondary)
                } else if tools.activity != nil || tools.projects == 0 {
                    Text("아직 처리한 명령이 없습니다.")
                    Text("명령이 실행되면 집계합니다.").foregroundStyle(.secondary)
                } else {
                    Text("축약된 도구 본문이 없습니다.")
                    Text("첫 축약 후 절감률을 표시합니다.").foregroundStyle(.secondary)
                }
            }.font(.system(size: 12)).lineLimit(1).minimumScaleFactor(0.75)
        } else {
            tokenBar("원문", total.before, ink)
            tokenBar("압축", total.after, teal)
        }
    }
    private var summaryHelp: String {
        var text = ""
        if tools != nil {
            text = "원문 \(fullCount(total.before)) → 압축 \(fullCount(total.after))토큰, \(fullCount(total.saved))토큰 절감 추정. "
        }
        return text + "축약된 도구 본문의 토큰 수로 계산합니다. 모델 전체 사용량과 비용은 포함하지 않습니다."
    }
    private var summary: some View {
        HStack(spacing: 20) {
            dial
            VStack(alignment: .leading, spacing: 4) {
                summaryHeader
                savingsHeading
                summaryBars
            }
        }.accessibilityElement(children: .combine)
            .help(summaryHelp)
    }
    private func category(_ title: String, _ symbol: String, _ volume: ToolVolume, _ tint: Color) -> some View {
        HStack(spacing: 7) {
            Image(systemName: symbol).foregroundStyle(tint).frame(width: 17).accessibilityHidden(true)
            Text(title).frame(width: 60, alignment: .leading)
            Text(tools == nil ? "—" : countText(volume.folds) + "회")
                .foregroundStyle(.secondary).frame(width: 49, alignment: .trailing)
            Meter(ratio: Double(volume.saved) / Double(max(1, total.saved)), tint: tint)
                .padding(.leading, 4)
            Text(tools == nil ? "—" : countText(volume.saved))
                .fontWeight(.semibold).frame(width: 71, alignment: .trailing)
        }.font(.system(size: 12)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.76)
            .frame(height: 18).accessibilityElement(children: .combine)
            .help("\(title) · \(fullCount(volume.folds))회 · \(fullCount(volume.before)) → \(fullCount(volume.after))토큰 · \(fullCount(volume.saved))토큰 절감")
    }
    private var breakdown: some View {
        VStack(spacing: 1) {
            HStack(spacing: 4) {
                switch report {
                case .loading:
                    Text("도구 집계 불러오는 중")
                case .unavailable:
                    Text("도구 집계를 읽을 수 없습니다").foregroundStyle(.orange)
                case .ready(let counters):
                    Text("자동 \(countText(counters.auto.folds))회 · 수동 \(countText(counters.manual.folds))회")
                    let legacy = counters.folds - counters.auto.folds - counters.manual.folds
                    if legacy > 0 { Text("· 이전 \(countText(legacy))회") }
                }
                Spacer(minLength: 2)
                Text("절감 토큰")
            }.font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                .padding(.bottom, 3)
            category("반복 로그", "text.alignleft", tools?.logs ?? .zero, ink)
            category("중복 조회", "doc.on.doc", tools?.duplicate ?? .zero, teal)
            category("변경 구간", "text.badge.checkmark", tools?.changed ?? .zero, plum)
        }
    }
    private var inputTitle: String {
        guard selection.byProject else { return "전체 입력 현황" }
        guard let index = selection.index(rows) else { return "프로젝트 입력 현황" }
        return ProjectSelection.name(at: index, in: rows) + " 입력 현황"
    }
    private func inputHeading(_ inputs: InputHistory) -> some View {
        let confirmed = inputs.totals
        return HStack(spacing: 4) {
            Text(verbatim: inputTitle).fontWeight(.semibold).truncationMode(.middle).help(inputTitle)
            Spacer(minLength: 3)
            if let rate = confirmed.ratio {
                Text("−\(countText(confirmed.saved))토큰 · \(String(format: "%.1f", rate * 100))%")
                    .monospacedDigit().fontWeight(.semibold).foregroundStyle(teal)
            }
        }.font(.system(size: 13))
    }
    private func composer(_ inputs: InputHistory) -> some View {
        let confirmed = inputs.totals
        return VStack(spacing: 4) {
            inputHeading(inputs)
            HStack(spacing: 4) {
                Text(verbatim:"이번 실행 · " + inputs.launchSummary).monospacedDigit()
                Spacer(minLength: 3)
                Text("최근 \(inputs.recent.count)건")
            }.font(.system(size: 11)).foregroundStyle(.secondary)
        }.minimumScaleFactor(0.78).lineLimit(1)
            .help("보호된 입력은 사전 처리 전에 건너뜁니다. 후보 없음은 처리기가 안전한 압축문을 반환하지 않은 경우입니다. 압축문 접수가 확인된 건만 절감량에 합산합니다. \(fullCount(confirmed.before)) → \(fullCount(confirmed.after))토큰")
    }
    private func label(_ entry: Entry) -> (String, Color, String) {
        switch entry.stage {
        case .submitted: return ("tray.and.arrow.down", ink, "훅 접수")
        case .confirmed: return ("arrow.down.right", teal, "접수 확인")
        case .pending: return ("clock", ink, "접수 대기")
        case .unknown: return ("questionmark", .orange, "접수 미확인")
        case .held: return ("exclamationmark", .red, "전송 보류")
        case .unchanged: return ("equal", .secondary, "원문 유지")
        }
    }
    private func reason(_ entry: Entry) -> String {
        // Keep the full reason in the tooltip and VoiceOver label.
        switch entry.note {
        case DraftGuard.noCandidate: return "압축 후보 없음"
        case "적용할 규칙이 없거나 절감 효과 없음": return "절감 효과 없음"
        case "길이·입력 형식 또는 보호 조건": return "입력 보호"
        case "작성란 또는 전송 상태가 대상 밖입니다": return "대상 외 입력"
        case "로컬 처리기 응답 지연 또는 오류": return "처리 지연·오류"
        case "작성란 변경 또는 시간 초과": return "작성란 변경·지연"
        case "교체 실패": return "교체 실패"
        default: return entry.detail
        }
    }
    private func recordDetail(_ entry: Entry) -> String {
        if entry.stage == .submitted { return entry.note }
        if entry.stage == .unchanged { return reason(entry) }
        guard entry.before > entry.after else { return "작성란 확인" }
        return "\(countText(entry.before)) → \(countText(entry.after))"
    }
    @ViewBuilder private func confirmedValues(_ entry: Entry) -> some View {
        let saved = entry.before - entry.after
        Meter(ratio: Double(saved) / Double(max(1, entry.before)), tint: teal)
            .frame(maxWidth: 54)
        Text("\(countText(entry.before)) → \(countText(entry.after))")
            .monospacedDigit().frame(minWidth: 66, maxWidth: .infinity, alignment: .trailing)
        Text("−" + countText(saved)).fontWeight(.semibold).monospacedDigit()
            .foregroundStyle(teal).frame(minWidth: 36, alignment: .trailing)
    }
    private func record(_ entry: Entry) -> some View {
        let (symbol, tint, state) = label(entry)
        return HStack(spacing: 9) {
            Image(systemName: symbol).font(.system(size: 10, weight: .bold))
                .foregroundStyle(tint).frame(width: 19, height: 19)
                .background(tint.opacity(0.12), in: Circle()).accessibilityHidden(true)
            Text(entry.clockText).foregroundStyle(.secondary).monospacedDigit().fixedSize()
            if entry.stage == .confirmed {
                confirmedValues(entry)
            } else {
                Text(verbatim: recordDetail(entry)).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Text(state).foregroundStyle(tint).fontWeight(.medium).fixedSize()
            }
        }.font(.system(size: 12)).minimumScaleFactor(0.80).lineLimit(1).frame(height: 21)
            .help(entry.summary).accessibilityElement(children: .ignore).accessibilityLabel(entry.summary)
    }
    private var history: some View {
        let inputs = selection.inputs(data)
        return VStack(alignment: .leading, spacing: 0) {
            composer(inputs).padding(.bottom, 3)
            if inputs.recent.isEmpty {
                HStack(spacing: 9) {
                    Image(systemName: "return").font(.system(size: 13, weight: .medium))
                        .frame(width: 26, height: 21).background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 5))
                    Text(selection.byProject ? "이 프로젝트에서 확인된 입력이 없습니다." : "Codex에서 Enter로 보내면 여기에 표시됩니다.")
                        .font(.system(size: 12)).lineLimit(1).minimumScaleFactor(0.88)
                }.foregroundStyle(.secondary).frame(height: 38)
            } else {
                ForEach(inputs.recent.indices, id: \.self) { i in record(inputs.recent[i]) }
            }
        }
        // NSMenu does not resize its hosting view on tab/arrow clicks.
        // Reserve the largest history in this snapshot across all tabs.
        .frame(minHeight: historyHeight, alignment: .top)
    }
    private var historyHeight: CGFloat {
        let n = min(5, max(data.recent.count, data.projects.values.map { $0.recent.count }.max() ?? 0))
        let hasHooks = rows.contains { !($0.submissions ?? []).isEmpty }
        return 38 + max(38, CGFloat(hasHooks ? 5 : n) * 21)
    }
    var body: some View {
        VStack(spacing: 6) {
            title
            measurements
            ModelUsagePanel(report: report, tint: ink)
            summary
            breakdown
            Divider()
            history
        }
        .padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 4)
        .frame(width: Self.width)
        .fixedSize(horizontal: false, vertical: true)
        .environment(\.isEnabled, true)
    }
}

// Keep native menu keyboard navigation, accessibility and all action items.
// Reuse the hosting view while the menu is tracking so acknowledgements that
// arrive while it is open can update a pending row in place.
@MainActor
final class MenuReport {
    private let hosting: NSHostingView<Dashboard>
    private var current: DashboardSnapshot
    let selection = ProjectSelection()
    let item = NSMenuItem()
    init(_ data: DashboardSnapshot) {
        current = data
        hosting = NSHostingView(rootView: Dashboard(data: data, selection: selection))
        hosting.setFrameSize(hosting.fittingSize)
        item.view = hosting
    }
    func update(_ data: DashboardSnapshot) {
        guard data != current else { return }
        current = data
        hosting.rootView = Dashboard(data: data, selection: selection)
        hosting.setFrameSize(hosting.fittingSize)
    }
}
