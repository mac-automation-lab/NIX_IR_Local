import SwiftUI

// The status menu receives only numeric feedback and fixed diagnostic labels.
// Nothing in the view needs access to the focused application or its text.
struct DashboardSnapshot: Equatable {
    let status: String
    let tools: ToolReport
    let totals: ConfirmedTotals
    let recent: [Entry]
}

private func countText(_ value: Int) -> String {
    if value >= 10_000_000 {
        return value.formatted(.number.notation(.compactName).locale(Locale(identifier: "ko_KR")))
    }
    return value.formatted(.number.locale(Locale(identifier: "ko_KR")))
}

private struct ModelUsagePanel: View {
    let report: ToolReport
    let tint: Color

    private static let timestamp: DateFormatter = {
        let format = DateFormatter()
        format.locale = Locale(identifier: "ko_KR")
        format.dateFormat = "yyyy.MM.dd HH:mm"
        return format
    }()
    private func tokens(_ amount: Int) -> String {
        amount.formatted(.number.locale(Locale(identifier: "ko_KR")))
    }
    private var placeholder: String {
        switch report {
        case .loading: return "모델 사용량을 불러오는 중입니다."
        case .unavailable: return "모델 사용량을 읽을 수 없습니다."
        case .ready: return "완료된 턴의 사용량을 확인하면 여기에 표시됩니다."
        }
    }
    var body: some View {
        let turn = report.counters?.lastModel
        VStack(spacing: 3) {
            HStack(spacing: 4) {
                Text("모델 실측 · 최근 완료 턴").fontWeight(.semibold)
                Spacer(minLength: 3)
                if let turn {
                    let date = Date(timeIntervalSince1970: Double(turn.at) / 1000)
                    Text(Self.timestamp.string(from: date)).foregroundStyle(.secondary)
                }
            }.font(.system(size: 11))
            if let turn {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(tokens(turn.total)).font(.system(size: 19, weight: .bold, design: .rounded))
                        .foregroundStyle(tint)
                    Text("토큰").fontWeight(.medium)
                    Spacer(minLength: 3)
                    Text(turn.responses.map { "응답 " + tokens($0) + "회" } ?? "응답 수 미확인")
                        .fontWeight(.medium)
                }.font(.system(size: 12))
                HStack(spacing: 4) {
                    Text("입력 " + tokens(turn.input))
                    Spacer(minLength: 3)
                    Text("출력 " + tokens(turn.output))
                }
                HStack(spacing: 4) {
                    Text("캐시 적중 " + (turn.cacheRate.map { String(format: "%.2f%%", $0 * 100) } ?? "—"))
                    Spacer(minLength: 3)
                    Text("비캐시 입력 " + tokens(turn.uncached))
                }.foregroundStyle(.secondary)
            } else {
                Text(placeholder).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
        }
        .font(.system(size: 11)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
        // Asynchronous snapshots should not move menu actions under the cursor.
        .frame(height: 74).padding(.horizontal, 11).padding(.vertical, 7)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .accessibilityElement(children: .combine)
        .help("모든 프로젝트 중 가장 최근에 확인한 완료 턴의 입력과 출력 합계입니다. 입력에는 캐시 적중분이 포함됩니다.")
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
    private var tools: ToolSavings? { data.tools.counters }
    private var total: ToolVolume { tools?.total ?? .zero }
    private var statusColor: Color {
        switch data.status {
        case "Codex 작성란에서 작동 중": return teal
        case "ChatGPT 대기 중", "일시 정지", "설정 꺼짐": return .secondary
        default: return .orange
        }
    }
    private var title: some View {
        HStack(spacing: 7) {
            Image(nsImage: Runner.frames[0]).renderingMode(.template).foregroundStyle(teal)
                .accessibilityHidden(true)
            Text("NIX").font(.system(size: 15, weight: .bold, design: .rounded)).fixedSize()
            Spacer(minLength: 4)
            Circle().fill(statusColor).frame(width: 6, height: 6)
            Text(data.status == "Codex 작성란에서 작동 중" ? "작동 중" : data.status)
                .font(.system(size: 12, weight: .medium)).lineLimit(1).minimumScaleFactor(0.84)
        }
    }
    private var dial: some View {
        ZStack {
            Circle().stroke(Color.primary.opacity(0.085), lineWidth: 8)
            if let ratio = total.ratio {
                Circle().trim(from: 0, to: ratio)
                    .stroke(LinearGradient(colors: [teal, Color.mint], startPoint: .leading, endPoint: .trailing),
                            style: StrokeStyle(lineWidth: 8, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            VStack(spacing: 1) {
                if let ratio = total.ratio {
                    HStack(alignment: .firstTextBaseline, spacing: 1) {
                        Text(String(format: "%.1f", ratio * 100)).font(.system(size: 21, weight: .bold, design: .rounded))
                        Text("%").font(.system(size: 12, weight: .semibold))
                    }.monospacedDigit().lineLimit(1).minimumScaleFactor(0.75)
                } else {
                    Text("—").font(.system(size: 21, weight: .semibold)).foregroundStyle(.secondary)
                }
                Text("본문 절감률").font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
            }.frame(width: 70)
        }.frame(width: 86, height: 86).padding(5)
    }
    private func tokenBar(_ label: String, _ amount: Int, _ color: Color) -> some View {
        HStack(spacing: 8) {
            Text(label).foregroundStyle(.secondary).frame(width: 24, alignment: .leading)
            Meter(ratio: Double(amount) / Double(max(1, total.before)), tint: color)
            Text(total.folds > 0 ? countText(amount) : "—")
                .fontWeight(.medium).monospacedDigit().frame(width: 66, alignment: .trailing)
                .lineLimit(1).minimumScaleFactor(0.7)
        }.font(.system(size: 12))
    }
    private var summary: some View {
        HStack(spacing: 20) {
            dial
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 4) {
                    Text("도구 본문 누적").fontWeight(.semibold)
                    Spacer(minLength: 2)
                    if let tools {
                        if tools.skipped > 0 {
                            Text("\(tools.skipped)건 제외").foregroundStyle(.orange)
                                .help("읽을 수 없는 집계를 제외한 결과입니다.")
                        } else {
                            Text("프로젝트 \(countText(tools.projects))개").foregroundStyle(.secondary)
                        }
                    }
                }.font(.system(size: 12)).lineLimit(1).minimumScaleFactor(0.8)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(tools == nil ? "—" : countText(total.saved)).font(.system(size: 26, weight: .bold, design: .rounded))
                        .monospacedDigit().foregroundStyle(teal).minimumScaleFactor(0.55)
                    Text("토큰 절감 추정").font(.system(size: 12, weight: .semibold)).fixedSize()
                }.lineLimit(1)
                tokenBar("원문", total.before, ink)
                tokenBar("압축", total.after, teal)
            }
        }.accessibilityElement(children: .combine)
            .help("축약된 도구 본문의 토큰 수로 계산합니다. 모델 전체 사용량과 비용은 포함하지 않습니다.")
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
            .frame(height: 22).accessibilityElement(children: .combine)
            .help("\(title) · \(volume.folds)회 · \(volume.before) → \(volume.after)토큰 · \(volume.saved)토큰 절감")
    }
    private var breakdown: some View {
        VStack(spacing: 2) {
            HStack(spacing: 4) {
                switch data.tools {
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
    private var composer: some View {
        let confirmed = data.totals
        return VStack(spacing: 4) {
            HStack(spacing: 4) {
                Text("작성란 · 이번 실행").fontWeight(.semibold)
                Spacer(minLength: 3)
                if let rate = confirmed.ratio {
                    Text("−\(countText(confirmed.saved))토큰 · \(String(format: "%.1f", rate * 100))%")
                        .monospacedDigit().fontWeight(.semibold).foregroundStyle(teal)
                }
            }.font(.system(size: 13))
            HStack(spacing: 4) {
                Text("접수 확인 \(countText(confirmed.count))건")
                if confirmed.count > 0 {
                    Text("· \(countText(confirmed.before)) → \(countText(confirmed.after))토큰").monospacedDigit()
                }
                Spacer(minLength: 3)
                Text("최근 \(data.recent.count)건")
            }.font(.system(size: 11)).foregroundStyle(.secondary)
        }.minimumScaleFactor(0.78).lineLimit(1)
            .help("이번 앱 실행 중 제출이 확인된 작성란의 본문 추정치입니다. 도구 본문 누계와 별도로 표시합니다.")
    }
    private func label(_ entry: Entry) -> (String, Color, String) {
        switch entry.stage {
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
        case "적용할 규칙이 없거나 절감 효과 없음": return "절감 효과 없음"
        case "길이·입력 형식 또는 보호 조건": return "입력 보호"
        case "작성란 또는 전송 상태가 대상 밖입니다": return "대상 외 입력"
        case "로컬 처리기 응답 지연 또는 오류": return "처리 지연·오류"
        case "작성란 변경 또는 시간 초과": return "작성란 변경·지연"
        case "교체 실패": return "교체 실패"
        default: return ""
        }
    }
    private func record(_ entry: Entry) -> some View {
        let (symbol, tint, state) = label(entry)
        return HStack(spacing: 9) {
            Image(systemName: symbol).font(.system(size: 10, weight: .bold))
                .foregroundStyle(tint).frame(width: 19, height: 19)
                .background(tint.opacity(0.12), in: Circle()).accessibilityHidden(true)
            Text(entry.clockText).foregroundStyle(.secondary).monospacedDigit().fixedSize()
            if entry.stage == .confirmed {
                Meter(ratio: Double(entry.before - entry.after) / Double(max(1, entry.before)), tint: teal)
                    .frame(maxWidth: 54)
                Text("\(countText(entry.before)) → \(countText(entry.after))")
                    .monospacedDigit().frame(minWidth: 66, maxWidth: .infinity, alignment: .trailing)
                Text("−" + countText(entry.before - entry.after)).fontWeight(.semibold).monospacedDigit()
                    .foregroundStyle(teal).frame(minWidth: 36, alignment: .trailing)
            } else {
                Text(entry.stage == .unchanged ? reason(entry) :
                     entry.before > entry.after ? "\(countText(entry.before)) → \(countText(entry.after))" : "작성란 확인")
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Text(state).foregroundStyle(tint).fontWeight(.medium).fixedSize()
            }
        }.font(.system(size: 12)).minimumScaleFactor(0.80).lineLimit(1).frame(height: 28)
            .help(entry.summary).accessibilityElement(children: .ignore).accessibilityLabel(entry.summary)
    }
    private var history: some View {
        VStack(alignment: .leading, spacing: 2) {
            composer.padding(.bottom, 5)
            if data.recent.isEmpty {
                HStack(spacing: 9) {
                    Image(systemName: "return").font(.system(size: 13, weight: .medium))
                        .frame(width: 26, height: 21).background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 5))
                    Text("Codex에서 Enter로 보내면 여기에 표시됩니다.")
                        .font(.system(size: 12)).lineLimit(1).minimumScaleFactor(0.88)
                }.foregroundStyle(.secondary).frame(height: 38)
            } else {
                ForEach(data.recent.indices, id: \.self) { i in record(data.recent[i]) }
            }
        }
    }
    var body: some View {
        VStack(spacing: 8) {
            title
            ModelUsagePanel(report: data.tools, tint: ink)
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
    let item = NSMenuItem()
    init(_ data: DashboardSnapshot) {
        current = data
        hosting = NSHostingView(rootView: Dashboard(data: data))
        hosting.setFrameSize(hosting.fittingSize)
        item.view = hosting
    }
    func update(_ data: DashboardSnapshot) {
        guard data != current else { return }
        current = data
        hosting.rootView = Dashboard(data: data)
        hosting.setFrameSize(hosting.fittingSize)
    }
}
