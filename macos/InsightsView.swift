import SwiftUI

private func num(_ n: Int) -> String { n.formatted(.number.locale(Locale(identifier: "ko_KR"))) }
private func pct(_ n: Double?) -> String {
    guard let n else { return "—" }
    return String(format: n > 0 && n < 0.001 ? "%.4f%%" : "%.2f%%", n * 100)
}
private func signedChange(_ rate: Double?) -> String {
    guard let rate else { return "—" }
    return (rate == 0 ? "" : rate < 0 ? "−" : "+") + comparisonAmount(rate)
}
private func credits(_ n: Double) -> String {
    n.formatted(.number.precision(.fractionLength(2...5)).locale(Locale(identifier: "ko_KR")))
}
private func timeLabel(_ at: Int) -> String {
    Date(timeIntervalSince1970: Double(at) / 1000).formatted(.dateTime.month().day().hour().minute().second()
        .locale(Locale(identifier: "ko_KR")))
}

private struct Palette {
    let dark: Bool
    private func color(_ value: Int) -> Color {
        Color(red: Double(value >> 16) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }
    var paper: Color { color(dark ? 0x17191e : 0xf6f7fa) }
    var side: Color { color(dark ? 0x1c1f25 : 0xeff1f5) }
    var panel: Color { color(dark ? 0x22252c : 0xffffff) }
    var text: Color { color(dark ? 0xf1f3f7 : 0x1c2435) }
    var soft: Color { color(dark ? 0xa4afc1 : 0x606c80) }
    var line: Color { text.opacity(dark ? 0.105 : 0.09) }
    var green: Color { color(dark ? 0x44dbb5 : 0x00876e) }
    var teal: Color { color(dark ? 0x38ceae : 0x19b599) }
    var blue: Color { color(dark ? 0x87b7ff : 0x4478dd) }
    var purple: Color { color(dark ? 0xc0a6fa : 0x8965d7) }
    var amber: Color { color(dark ? 0xffbc71 : 0xbb6108) }
}

private struct Panel: ViewModifier {
    let ink: Palette
    func body(content: Content) -> some View {
        content.padding(19).frame(maxWidth: .infinity, alignment: .leading)
            .background(ink.panel, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).strokeBorder(ink.line))
    }
}
private struct Hover: ButtonStyle {
    let color: Color
    @State private var hover = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(color.opacity(configuration.isPressed ? 0.14 : hover ? 0.07 : 0),
            in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle()).onHover { hover = $0 }
    }
}
private struct Slice: Identifiable {
    var id: String { label }
    let label: String
    let color: Color
    let amount: ToolVolume
}

@MainActor struct InsightsView: View {
    @ObservedObject var state: InsightsState
    @ObservedObject var selection: ProjectSelection
    @Environment(\.colorScheme) private var scheme
    @State private var period = 7
    @State private var metric = 0
    @State private var channel = 0
    @State private var highlighted: String?
    @State private var query = ""
    @State private var sortBySavings = false
    @State private var sortByCommands = true
    private var ink: Palette { Palette(dark: scheme == .dark) }
    private var rows: [ProjectRow] { state.rows }
    private var data: ToolSavings? { selection.report(state.snapshot.tools).counters }
    private var detail: ActivityDetail? { state.scopedDetail }
    private var name: String {
        if state.page == .tests { return "전체 · 별도 시험" }
        if selection.byProject, let i = selection.index(rows) { return ProjectSelection.name(at: i, in: rows) }
        return selection.byProject ? "프로젝트 선택 필요" : "전체 프로젝트"
    }
    private func cut(_ s: ToolSavings) -> [Slice] {
        [Slice(label:"중복 조회", color:ink.teal, amount:s.duplicate),
         Slice(label:"반복 로그", color:ink.blue, amount:s.logs),
         Slice(label:"변경 구간", color:ink.purple, amount:s.changed)]
    }
    private var divider: some View { Rectangle().fill(ink.line).frame(height: 1) }
    private func sideLink(_ title: String, symbol: String, chosen: Bool, project: Bool = false,
                          action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol).frame(width: 17).font(.system(size: 14, weight: .medium))
                    .foregroundStyle(chosen ? ink.green : ink.soft)
                Text(verbatim: title).fontWeight(chosen ? .semibold : .regular)
                    .truncationMode(.middle).lineLimit(1)
                Spacer(minLength: 0)
                if chosen && project { Image(systemName: "checkmark").font(.caption.bold()) }
            }.padding(.horizontal, 11).frame(height: 36)
                .foregroundStyle(chosen ? ink.green : ink.text)
                .background(chosen ? ink.green.opacity(0.115) : .clear, in: RoundedRectangle(cornerRadius: 9))
        }.buttonStyle(Hover(color: ink.text)).help(title)
            .accessibilityAddTraits(chosen ? .isSelected : [])
    }
    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 9) {
                Image(nsImage: Runner.frames[0]).resizable().interpolation(.none).renderingMode(.template)
                    .scaledToFit().foregroundStyle(ink.green).frame(width: 29, height: 26)
                Text("NIX").font(.system(size: 21, weight: .bold, design: .rounded))
                Text("LOCAL").font(.system(size: 10, weight: .bold)).tracking(1.1).foregroundStyle(ink.soft)
            }.padding(.leading, 9).padding(.bottom, 20)
            ForEach(InsightsPage.allCases, id:\.self) { section in
                sideLink(section.rawValue, symbol: section.symbol, chosen: state.page == section) {
                    state.page = section
                }
            }
            divider.padding(.vertical, 13)
            HStack {
                Text("프로젝트").fontWeight(.semibold)
                Spacer()
                Text(num(rows.count)).monospacedDigit()
            }.font(.system(size: 12)).foregroundStyle(ink.soft).padding(.horizontal, 11).padding(.bottom, 7)
            if rows.count > 6 {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(ink.soft)
                    TextField("프로젝트 검색", text: $query).textFieldStyle(.plain)
                    if !query.isEmpty { Button { query = "" } label: { Image(systemName:"xmark.circle.fill") }.buttonStyle(.plain) }
                }.padding(8).background(ink.line,in:RoundedRectangle(cornerRadius:7))
            }
            sideLink("전체 프로젝트", symbol:"square.stack.3d.up", chosen: !selection.byProject || state.page == .tests, project:true) {
                state.choose(nil)
            }
            ScrollView {
                LazyVStack(spacing: 3) {
                    ForEach(rows.indices, id:\.self) { i in
                        let label = ProjectSelection.name(at:i, in:rows)
                        let id = rows[i].id
                        if query.isEmpty || label.localizedCaseInsensitiveContains(query) {
                            sideLink(label, symbol:"folder", chosen:state.page != .tests && state.scope == id, project:true) {
                                state.choose(id)
                            }
                        }
                    }
                }
            }
            divider.padding(.vertical, 10)
            HStack(spacing: 7) {
                Circle().fill(state.connected ? ink.teal : ink.amber).frame(width: 7,height: 7)
                Text(state.connected ? "자동 동기화 연결됨" : "자동 동기화 대기 중").fontWeight(.medium)
            }.padding(.horizontal, 9).font(.system(size: 12))
            Text(state.snapshot.status).font(.system(size: 11)).foregroundStyle(ink.soft)
                .padding(.leading, 9).padding(.top, 3).lineLimit(2)
        }.padding(.horizontal, 14).padding(.top, 45).padding(.bottom, 19)
            .frame(width: 207).background(ink.side)
    }
    private var heading: some View {
        HStack(alignment:.center,spacing:12) {
            VStack(alignment:.leading, spacing: 5) {
                Text(verbatim: name).font(.system(size: 12,weight:.medium)).foregroundStyle(ink.soft)
                    .lineLimit(1).truncationMode(.middle)
                Text(state.page == .overview ? "자동 축약 현황" : state.page.rawValue).font(.system(size: 25,weight:.bold))
            }
            Spacer(minLength: 8)
            if let at = state.refreshed {
                Text("업데이트 " + at.formatted(.dateTime.hour().minute().second().locale(Locale(identifier:"ko_KR"))))
                    .font(.system(size: 12)).monospacedDigit().foregroundStyle(ink.soft)
            }
            Button(action: state.reload) {
                Image(systemName: "arrow.clockwise").font(.system(size:14,weight:.medium))
                    .frame(width:33,height:33).background(ink.panel,in:RoundedRectangle(cornerRadius:9))
                    .overlay(RoundedRectangle(cornerRadius:9).strokeBorder(ink.line))
            }.buttonStyle(Hover(color:ink.text)).accessibilityLabel("새로고침").help("새로고침 (⌘R)")
        }.padding(.horizontal, 24).padding(.top, 31).padding(.bottom, 19)
    }
    private func title(_ text: String, target: InsightsPage? = nil) -> some View {
        HStack {
            Text(text).font(.system(size: 15, weight: .semibold))
            Spacer(minLength: 6)
            if let target {
                Button { state.page = target } label: {
                    HStack(spacing: 4) { Text("상세"); Image(systemName:"chevron.right").font(.system(size:10,weight:.semibold)) }
                        .foregroundStyle(ink.soft).font(.system(size: 12)).padding(4)
                }.buttonStyle(Hover(color: ink.text)).accessibilityLabel(target.rawValue + " 상세")
            }
        }
    }
    private func note(_ text: String) -> some View {
        Text(text).font(.system(size:12)).foregroundStyle(ink.soft).lineSpacing(3)
            .fixedSize(horizontal:false, vertical:true).frame(maxWidth:.infinity, alignment:.leading)
    }
    private func metricCard(_ title: String, _ value: String, _ caption: String, _ icon: String, _ tint: Color) -> some View {
        VStack(alignment:.leading,spacing: 9) {
            HStack(spacing: 7) {
                Image(systemName:icon).foregroundStyle(tint).font(.system(size:13,weight:.semibold))
                Text(title).foregroundStyle(ink.soft).fontWeight(.medium)
            }
            Text(verbatim:value).font(.system(size:26,weight:.bold,design:.rounded)).monospacedDigit()
                .minimumScaleFactor(0.60).textSelection(.enabled)
            Text(verbatim:caption).font(.system(size:12)).foregroundStyle(ink.soft).minimumScaleFactor(0.75)
        }.lineLimit(1).modifier(Panel(ink:ink))
    }
    private func automatic(_ s: ToolSavings) -> some View {
        let channel = detail.flatMap { $0.matches(s) ? $0.auto : nil }
        return HStack(spacing:22) {
            VStack(alignment:.leading,spacing:11) {
                Label("확인한 명령 결과 · 누적",systemImage:"bolt.fill")
                    .font(.system(size:13,weight:.medium)).foregroundStyle(ink.soft)
                if let c = channel, let rate = c.coverage {
                    HStack(alignment:.firstTextBaseline,spacing:6) {
                        Text(num(c.commands)+"건 중")
                        Text(num(c.folded)+"건").foregroundStyle(ink.green)
                        Text("축약")
                    }.font(.system(size:24,weight:.bold,design:.rounded)).monospacedDigit()
                        .lineLimit(1).minimumScaleFactor(0.59)
                    GeometryReader { g in
                        Capsule().fill(ink.line).overlay(alignment:.leading) {
                            Capsule().fill(ink.teal).frame(width:g.size.width * CGFloat(rate))
                        }
                    }.frame(height:8).accessibilityHidden(true)
                    HStack {
                        Text("적용률 "+pct(rate)).foregroundStyle(ink.green)
                        Spacer()
                        Text("원문 유지 "+num(c.kept)+"건").foregroundStyle(ink.soft)
                    }.font(.system(size:12,weight:.medium)).lineLimit(1).minimumScaleFactor(0.75)
                } else if channel != nil {
                    Text("아직 처리한 명령이 없습니다").font(.system(size:18,weight:.semibold))
                    note("Codex에서 실행한 명령의 결과가 NIX에 전달되면 집계가 시작됩니다.")
                } else {
                    note(state.pending ? "처리 내역을 불러오는 중입니다." : "같은 범위의 명령 수를 확인할 수 없습니다. 새로고침해 주세요.")
                }
            }.frame(maxWidth:.infinity,alignment:.leading)
            Rectangle().fill(ink.line).frame(width:1,height:94)
            VStack(alignment:.leading,spacing:10) {
                title("자동으로 줄인 본문 · 추정",target:.tools)
                HStack(alignment:.firstTextBaseline,spacing:6) {
                    Text(num(s.auto.saved)).font(.system(size:28,weight:.bold,design:.rounded)).monospacedDigit()
                        .foregroundStyle(ink.green).textSelection(.enabled)
                    Text("토큰").fontWeight(.medium).foregroundStyle(ink.soft)
                }.lineLimit(1).minimumScaleFactor(0.65)
                note(s.auto.folds == 0 ? "자동으로 축약한 결과가 없습니다." :
                    "축약한 "+num(s.auto.folds)+"건만 합산  ·  "+num(s.auto.before)+" → "+num(s.auto.after)+" 토큰")
            }.frame(maxWidth:.infinity,alignment:.leading)
        }.modifier(Panel(ink:ink))
    }

    private func guidance(_ reason: String?) -> String {
        switch reason {
        case "unsupported_command":
            return "명령 형식을 인식하지 못했습니다. 파일 전체보다 필요한 줄이나 함수만 조회해 보세요."
        case "raw_requested":
            return "원문 보호 문구가 있는 요청은 해당 작업의 출력 전체를 유지할 수 있습니다."
        case "sensitive_detected":
            return "민감 정보로 판단한 입력이나 출력은 보호를 위해 그대로 둡니다."
        case "read_baseline", "read_reset":
            return "처음 읽는 파일은 그대로 보여 줍니다. 같은 작업에서 다시 읽을 때 비교합니다."
        case "short_log", "no_exact_repeat", "below_threshold":
            return "출력이 짧거나 반복이 적어서 줄일 수 있는 내용이 적습니다."
        case "truncated", "oversized":
            return "출력이 너무 길거나 잘렸습니다. 필요한 줄이나 오류 구간만 조회해 보세요."
        default: return "원문을 안전하게 복원할 수 있는 결과만 줄입니다."
        }
    }
    private var skipPanel: some View {
        VStack(alignment:.leading,spacing:12) {
            title("왜 원문을 유지했나요?",target:.tools)
            if let c = detail?.auto, let first = c.ranked.first {
                ForEach(Array(c.ranked.prefix(3)),id:\.self) { code in
                    let n = c.reasons[code] ?? 0
                    let row = ToolActivity(commands:c.commands,reason:code,count:n)
                    HStack(spacing:9) {
                        Text(row.reasonLabel ?? "기타").frame(width:117,alignment:.leading)
                        GeometryReader { g in
                            Capsule().fill(ink.line).overlay(alignment:.leading) {
                                Capsule().fill(code == first ? ink.blue : ink.blue.opacity(0.55))
                                    .frame(width:g.size.width * CGFloat(n) / CGFloat(max(1,c.kept)))
                            }
                        }.frame(height:7)
                        Text(num(n)+"건").monospacedDigit().frame(minWidth:50,alignment:.trailing)
                    }.font(.system(size:12,weight:.medium)).lineLimit(1).minimumScaleFactor(0.7)
                }
                note(guidance(first))
            } else if let c = detail?.auto {
                note(c.commands == 0 ? "검사한 도구 결과가 없어 유지 사유도 없습니다." : "확인한 명령을 모두 자동 축약했습니다.")
            } else { note(state.pending ? "사유를 불러오고 있습니다." : "원문 유지 사유를 읽을 수 없습니다.") }
            Spacer(minLength:0)
        }.frame(maxWidth:.infinity,alignment:.leading).modifier(Panel(ink:ink))
    }
    private func pairedLine(_ label:String, _ value:String) -> some View {
        HStack(spacing:5) {
            Text(label).foregroundStyle(ink.soft)
            Spacer(minLength:4)
            Text(value).fontWeight(.semibold).monospacedDigit()
        }.lineLimit(1).minimumScaleFactor(0.74)
    }
    private func modelPanel(_ s: ToolSavings) -> some View {
        VStack(alignment:.leading,spacing:11) {
            title("모델 사용량",target:.model)
            if let m = s.matched {
                pairedLine("완료 "+num(m.turns)+"턴 합계",num(m.total)+" 토큰")
                pairedLine("같은 턴에서 줄인 본문",num(m.saved)+" 토큰")
                pairedLine("사용량 대비 비중",pct(m.ratio))
            } else { note("모델 사용량과 연결된 완료 기록이 없습니다.") }
            divider
            note("완료된 작업에 연결된 본문만 비교합니다. 비용 변화는 같은 작업의 켜기·끄기 시험이 필요합니다.")
        }.frame(maxWidth:.infinity,alignment:.leading).modifier(Panel(ink:ink))
    }
    private func tableLine(_ name:String, _ count:String, _ folds:String, _ saved:String, _ why:String, heading:Bool = false) -> some View {
        HStack(spacing:8) {
            Text(verbatim:name).truncationMode(.middle).frame(maxWidth:.infinity,alignment:.leading).help(name)
            Text(count).frame(width:75,alignment:.trailing)
            Text(folds).frame(width:65,alignment:.trailing)
            Text(saved).frame(width:104,alignment:.trailing).foregroundStyle(heading ? ink.soft : ink.green)
            Text(why).frame(width:157,alignment:.leading).padding(.leading,12).foregroundStyle(ink.soft)
            Image(systemName:"chevron.right").font(.caption2).foregroundStyle(ink.soft).opacity(heading ? 0 : 1)
        }.font(.system(size:heading ? 12 : 13,weight:heading ? .regular : .medium))
            .lineLimit(1).minimumScaleFactor(0.68).monospacedDigit().foregroundStyle(heading ? ink.soft : ink.text)
            .frame(height:heading ? 30 : 35).padding(.horizontal,4).contentShape(Rectangle())
    }
    private var projectActivity: some View {
        VStack(alignment:.leading,spacing:3) {
            HStack {
                title("프로젝트별 자동 축약")
                Picker("정렬",selection:$sortByCommands) {
                    Text("처리 건수순").tag(true); Text("줄인 토큰순").tag(false)
                }.labelsHidden().fixedSize().controlSize(.small)
            }.padding(.bottom,5)
            tableLine("프로젝트","처리 명령","축약","줄인 토큰 추정","주요 원문 유지 사유",heading:true)
            divider
            let ordered = rows.indices.sorted { a, b in
                let x = sortByCommands ? (detail?.summary(rows[a])?.commands ?? -1) : rows[a].metrics.auto.saved
                let y = sortByCommands ? (detail?.summary(rows[b])?.commands ?? -1) : rows[b].metrics.auto.saved
                return x == y ? a < b : x > y
            }
            ForEach(ordered,id:\.self) { i in
                let row = rows[i]
                let entry = detail?.summary(row)
                Button { state.choose(row.id) } label: {
                    tableLine(ProjectSelection.name(at:i,in:rows),entry.map { num($0.commands) } ?? "—",
                        num(row.metrics.auto.folds),num(row.metrics.auto.saved),
                        entry?.explanation ?? (state.pending ? "집계 중" : "사유 확인 불가"))
                }.buttonStyle(Hover(color:ink.green))
            }
            if rows.isEmpty { note("아직 집계된 프로젝트가 없습니다.").padding(.top,10) }
            if let n = data?.projects, n > rows.count {
                note("개별 표시 가능한 프로젝트 \(rows.count)개를 보여줍니다. 전체는 \(n)개 기준입니다.")
            }
        }.modifier(Panel(ink:ink))
    }

    private func totals(_ s: ToolSavings) -> some View {
        VStack(alignment:.leading,spacing:12) {
            title("완료된 작업만 비교")
            if let m = s.matched {
                HStack(spacing:12) {
                    field("① 모델 사용량 · "+num(m.turns)+"턴",num(m.total)+" 토큰")
                    field("② 같은 턴의 본문 축약 추정",num(m.saved)+" 토큰",ink.green)
                    field("사용량 대비 비중 · ② ÷ ①",pct(m.ratio))
                }
                divider
                let other = s.auto.saved - m.saved
                note("자동으로 줄인 "+num(s.auto.saved)+"토큰 중 완료 턴과 연결된 "+num(m.saved)+"토큰을 비교합니다." +
                    (other > 0 ? " 나머지 "+num(other)+"토큰은 진행 중이거나 완료 기록과 연결되지 않았습니다." : ""))
                note("모델 사용량에는 캐시된 대화 문맥과 출력도 포함됩니다. 이 비중으로 실제 요금이나 전체 토큰 절감률을 측정할 수 없습니다.")
            } else { note("모델 사용량과 연결된 완료 기록이 없습니다.") }
        }.modifier(Panel(ink:ink))
    }

    private var days: [ActivityDetail.Day] {
        let iso = DateFormatter()
        iso.locale = Locale(identifier:"en_US_POSIX")
        iso.calendar = Calendar(identifier:.gregorian)
        iso.dateFormat = "yyyy-MM-dd"
        let now = state.refreshed ?? Date()
        let lower = iso.string(from: Calendar.current.date(byAdding:.day, value:1-period, to:now) ?? now)
        let upper = iso.string(from: now)
        return (detail?.daily ?? []).filter { $0.date >= lower && $0.date <= upper }
    }
    private func measure(_ row: ActivityDetail.Day) -> Int {
        metric == 0 ? row.saved : metric == 1 ? row.folds : row.commands
    }
    private var unit: String { ["토큰","회","건"][metric] }
    private var barColor: Color { [ink.teal,ink.purple,ink.blue][metric] }
    private var trend: some View {
        VStack(alignment:.leading, spacing: 11) {
            HStack {
                Text("도구 활동 추이").font(.system(size:15,weight:.semibold))
                Spacer(minLength:5)
                Picker("기간",selection:$period) {
                    Text("7일").tag(7); Text("31일").tag(31)
                }.labelsHidden().pickerStyle(.segmented).frame(width:103).controlSize(.small)
            }
            HStack {
                Picker("측정값",selection:$metric) {
                    Text("절감 추정").tag(0); Text("축약 횟수").tag(1); Text("처리 명령").tag(2)
                }.labelsHidden().fixedSize().controlSize(.small)
                Spacer(minLength: 4)
                let item = days.first { $0.id == highlighted }
                let total = days.reduce(0) { $0 + measure($1) }
                Text(detail == nil ? "합계  —" : (item.map { String($0.date.suffix(5)) } ?? "합계") + "  " + num(item.map(measure) ?? total) + unit)
                    .monospacedDigit().font(.system(size:12,weight:.semibold)).lineLimit(1).minimumScaleFactor(0.7)
            }
            if detail == nil || days.isEmpty {
                Text(detail == nil ? (state.pending ? "집계를 불러오는 중" : "일별 집계를 읽을 수 없습니다") : "이 기간에 기록된 도구 활동이 없습니다")
                    .foregroundStyle(ink.soft).frame(maxWidth:.infinity,maxHeight:.infinity)
            } else {
                DailyBars(days: days, ending: state.refreshed ?? Date(), period: period,
                          measure: measure, unit: unit, color: barColor, ink: ink, highlighted: $highlighted)
            }
        }.frame(height: 197).modifier(Panel(ink:ink))
    }
    private func distribution(_ s: ToolSavings) -> some View {
        let slices = cut(s)
        return VStack(alignment:.leading,spacing:8) {
            title("줄인 토큰 · 유형별 누적")
            HStack(spacing:16) {
                ZStack {
                    Circle().stroke(ink.line,lineWidth:12)
                    if s.saved > 0 {
                        ForEach(slices.indices,id:\.self) { i in
                            let from = CGFloat(slices[..<i].reduce(0) { $0 + $1.amount.saved }) / CGFloat(s.saved)
                            let span = CGFloat(slices[i].amount.saved) / CGFloat(s.saved)
                            Circle().trim(from:from,to:from+max(0,span-min(span*0.15,0.006)))
                                .stroke(slices[i].color,lineWidth:12).rotationEffect(.degrees(-90))
                        }
                    }
                    VStack(spacing:2) {
                        Text(num(s.saved)).font(.system(size:20,weight:.bold,design:.rounded)).minimumScaleFactor(0.5)
                        Text("토큰").font(.system(size:11)).foregroundStyle(ink.soft)
                    }.lineLimit(1).padding(12)
                }.aspectRatio(1, contentMode:.fit).frame(maxWidth:118)
                VStack(spacing:14) {
                    ForEach(slices) { slice in
                        HStack(spacing:7) {
                            Circle().fill(slice.color).frame(width:8,height:8)
                            Text(slice.label).foregroundStyle(ink.soft)
                            Spacer(minLength:4)
                            Text(num(slice.amount.saved)).monospacedDigit().fontWeight(.semibold)
                        }.font(.system(size:12)).lineLimit(1).minimumScaleFactor(0.72)
                    }
                }.frame(maxWidth:.infinity)
            }.frame(maxHeight:.infinity).padding(.horizontal,5)
            Text("축약된 본문 " + num(s.before) + " → " + num(s.after) + " 토큰")
                .font(.system(size:12)).foregroundStyle(ink.soft).lineLimit(1).minimumScaleFactor(0.75)
        }.frame(height:197).modifier(Panel(ink:ink))
    }
    private func field(_ name: String, _ value: String, _ color: Color? = nil) -> some View {
        VStack(alignment:.leading,spacing:6) {
            Text(name).font(.system(size:12)).foregroundStyle(ink.soft)
            Text(verbatim:value).font(.system(size:17,weight:.semibold,design:.rounded))
                .monospacedDigit().foregroundStyle(color ?? ink.text).textSelection(.enabled)
        }.frame(maxWidth:.infinity,alignment:.leading).lineLimit(1).minimumScaleFactor(0.65)
    }
    private func latest(_ s: ToolSavings) -> some View {
        VStack(alignment:.leading,spacing:15) {
            HStack(spacing:10) {
                Text("최근 완료 작업").font(.system(size:15,weight:.semibold))
                if let m = s.lastModel { Text(timeLabel(m.at)).foregroundStyle(ink.soft).font(.caption) }
                Spacer()
            }
            if let m = s.lastModel {
                HStack(spacing:10) {
                    field("전체 토큰",num(m.total))
                    field("비캐시 입력",num(m.uncached),ink.blue)
                    field("캐시 적중률",pct(m.cacheRate),ink.green)
                    field("모델 응답",m.responses.map { num($0)+"회" } ?? "—")
                    field("환산 크레딧",credits(m.referenceCredits))
                }
                divider
                HStack {
                    field("전체 입력",num(m.input)); field("캐시 입력",num(m.cached)); field("출력",num(m.output))
                }
                if let c = m.children {
                    divider
                    Text("합계에 포함된 하위 에이전트").fontWeight(.semibold)
                    HStack {
                        field("에이전트",num(c.threads)+"개"); field("완료 턴",num(c.turns))
                        field("전체 토큰",num(c.total)); field("비캐시 입력",num(c.uncached))
                        field("환산 크레딧",credits(c.referenceCredits))
                    }
                }
                note("환산 크레딧은 GPT-6.2 Astra 표준 단가를 적용한 참고값입니다. 실제 청구액과 다를 수 있습니다.")
            } else { note("사용량이 확인된 작업이 끝나면 여기에 표시됩니다.") }
        }.modifier(Panel(ink:ink))
    }
    private func line(_ label: String, _ a: String, _ b: String, _ c: String, _ d: String,
                      heading: Bool = false, tint: Color? = nil) -> some View {
        HStack(spacing:10) {
            Text(verbatim:label).truncationMode(.middle).frame(maxWidth:.infinity,alignment:.leading).help(label)
            Text(verbatim:a).frame(width:76,alignment:.trailing)
            Text(verbatim:b).frame(width:113,alignment:.trailing)
            Text(verbatim:c).frame(width:110,alignment:.trailing)
            Text(verbatim:d).frame(width:105,alignment:.trailing).foregroundStyle(tint ?? (heading ? ink.soft : ink.text))
        }.lineLimit(1).minimumScaleFactor(0.68).monospacedDigit().foregroundStyle(heading ? ink.soft : ink.text)
            .font(.system(size:heading ? 12 : 13,weight:heading ? .regular : .medium))
            .padding(.horizontal,6).frame(height:heading ? 29 : 34)
    }
    private var projectTable: some View {
        VStack(alignment:.leading, spacing:3) {
            HStack {
                title("프로젝트별 누적 사용량")
                Picker("정렬",selection:$sortBySavings) {
                    Text("사용량순").tag(false); Text("절감량순").tag(true)
                }.labelsHidden().controlSize(.small).fixedSize()
            }.padding(.bottom,5)
            line("프로젝트","완료 턴","모델 토큰","줄인 본문","비중",heading:true)
            divider
            let key: KeyPath<MatchedUsage, Int> = sortBySavings ? \.saved : \.total
            let sorted = rows.indices.sorted {
                (rows[$0].metrics.matched?[keyPath:key] ?? -1) > (rows[$1].metrics.matched?[keyPath:key] ?? -1)
            }
            ForEach(sorted,id:\.self) { i in
                let m = rows[i].metrics.matched
                let id = rows[i].id
                Button { state.choose(id) } label: {
                    line(ProjectSelection.name(at:i,in:rows),m.map { num($0.turns) } ?? "—",
                         m.map { num($0.total) } ?? "—",m.map { num($0.saved) } ?? "—",pct(m?.ratio),tint:ink.green)
                }.buttonStyle(Hover(color:ink.green))
            }
            if rows.isEmpty { note("아직 집계된 프로젝트가 없습니다.").padding(.top,10) }
            if let n = data?.projects, n > rows.count {
                note("개별 표시 가능한 프로젝트 \(rows.count)개를 보여줍니다. 전체 합계는 \(n)개 기준입니다.")
            }
        }.modifier(Panel(ink:ink))
    }
    private func activityRows(_ s: ToolSavings) -> some View {
        VStack(alignment:.leading,spacing:4) {
            title("줄인 도구 본문 · 자동과 수동 합계").padding(.bottom,6)
            line("분류","축약 횟수","축약 전","축약 후","절감 추정",heading:true)
            divider
            ForEach(cut(s)) { item in
                line(item.label,num(item.amount.folds),num(item.amount.before),num(item.amount.after),
                     num(item.amount.saved),tint:item.color)
            }
            divider
            line("자동",num(s.auto.folds),num(s.auto.before),num(s.auto.after),num(s.auto.saved),tint:ink.green)
            line("수동",num(s.manual.folds),num(s.manual.before),num(s.manual.after),num(s.manual.saved),tint:ink.green)
            note("유형과 실행 방식은 같은 본문을 나눈 두 기준입니다. 구버전의 미분류 건은 자동·수동에서 제외합니다.").padding(.top,6)
        }.modifier(Panel(ink:ink))
    }
    private var reasons: some View {
        VStack(alignment:.leading,spacing:13) {
            HStack {
                title("원문 유지 사유 · 누적")
                Picker("처리 방식",selection:$channel) {
                    Text("자동").tag(0); Text("수동").tag(1)
                }.pickerStyle(.segmented).labelsHidden().frame(width:116)
            }
            if let detail {
                let source = channel == 0 ? detail.auto : detail.manual
                let ranked = source.ranked
                let total = source.kept
                note("처리한 명령 " + num(source.commands) + "건 중 " + num(total) + "건은 원문을 유지했습니다. 비율은 원문 유지 건수 기준입니다.")
                ForEach(ranked,id:\.self) { code in
                    let n = source.reasons[code] ?? 0
                    let row = ToolActivity(commands:source.commands,reason:code,count:n)
                    HStack(spacing:14) {
                        Text(row.reasonLabel ?? "기타").frame(width:158,alignment:.leading)
                        GeometryReader { g in
                            Capsule().fill(ink.line).overlay(alignment:.leading) {
                                Capsule().fill(ink.blue).frame(width:g.size.width * CGFloat(n) / CGFloat(max(total,1)))
                            }
                        }.frame(height:8)
                        Text(num(n) + "건").monospacedDigit().frame(width:90,alignment:.trailing)
                        Text(pct(Double(n)/Double(max(total,1)))).foregroundStyle(ink.soft)
                            .monospacedDigit().frame(width:90,alignment:.trailing)
                    }
                }
            } else { note(state.pending ? "처리 내역을 확인하는 중입니다." : "이 범위의 처리 내역을 읽을 수 없습니다.") }
        }.modifier(Panel(ink:ink))
    }
    private var dailyList: some View {
        VStack(alignment:.leading,spacing:4) {
            title("일별 상세 · 최근 \(period)일").padding(.bottom,5)
            line("활동 날짜","명령","축약 횟수","축약 전","절감 추정",heading:true)
            divider
            ForEach(Array(days.reversed())) { d in
                line(d.date,num(d.commands),num(d.folds),num(d.before),num(d.saved),tint:ink.green)
            }
            if detail == nil { note(state.pending ? "집계를 불러오는 중입니다." : "일별 집계를 읽을 수 없습니다.") }
            else if days.isEmpty { note("선택 기간에 표시할 활동 기록이 없습니다.") }
        }.modifier(Panel(ink:ink))
    }
    private func inputDetail(_ e: Entry) -> String {
        switch e.note {
        case "ime_composition": return "입력 조합 보호"
        case "unknown_attachment_risk": return "첨부 보호"
        case "selected_text": return "선택 영역 보호"
        default: return e.detail
        }
    }
    private var input: some View {
        let h = selection.inputs(state.snapshot)
        return VStack(spacing:15) {
            HStack(spacing:13) {
                metricCard("압축 확인",num(h.totals.count)+"건","이번 실행","checkmark.circle",ink.green)
                metricCard("작성란 절감 추정",num(h.totals.saved),"토큰","keyboard",ink.blue)
                metricCard("작성란 절감률",pct(h.totals.ratio),"압축문 접수 확인 기준","percent",ink.purple)
            }
            VStack(alignment:.leading,spacing:15) {
                title("최근 입력 · 최대 5건")
                ForEach(h.recent.indices,id:\.self) { i in
                    let e = h.recent[i]
                    divider
                    HStack(spacing:14) {
                        Text(e.clockText).monospacedDigit().foregroundStyle(ink.soft)
                        Text(e.stage.rawValue).foregroundStyle(e.stage == .confirmed ? ink.green : ink.text).fontWeight(.semibold)
                        Spacer(minLength:4)
                        Text(inputDetail(e)).foregroundStyle(ink.soft).multilineTextAlignment(.trailing)
                    }
                }
                if h.recent.isEmpty { note("이 범위의 입력 기록이 없습니다.") }
            }.modifier(Panel(ink:ink))
            note("이번 실행에서 압축문 접수가 확인된 입력만 집계합니다. 훅 접수는 입력 시각만 확인한 기록입니다. 작성란 원문은 표시하지 않습니다.")
        }
    }
    private func comparison(_ name: String, _ test: DevelopmentComparison) -> some View {
        let keys: [KeyPath<AstraTokens,Int>] = [\.total, \.uncached, \.units]
        return VStack(spacing:6) {
            HStack {
                title(name + "  ·  " + num(test.pairs) + "쌍")
                Text(test.meetsGoal ? "20% 목표 달성" : "20% 목표 미달").foregroundStyle(test.meetsGoal ? ink.green : ink.amber)
            }
            line("지표","","끄기","켜기","변화율",heading:true)
            divider
            ForEach(keys.indices,id:\.self) { i in
                let key = keys[i]
                let delta = test.change(key)
                line(["전체 토큰","비캐시 입력","환산 크레딧"][i],"",
                     i == 2 ? credits(test.before.credits) : num(test.before[keyPath:key]),
                     i == 2 ? credits(test.after.credits) : num(test.after[keyPath:key]),
                     signedChange(delta),tint:(delta ?? 0) > 0 ? ink.amber : ink.green)
            }
        }.modifier(Panel(ink:ink))
    }
    @ViewBuilder private var tests: some View {
        let global = state.snapshot.tools.counters
        if let t = global?.release { comparison("GitHub 릴리스",t) }
        if let t = global?.development { comparison("개발 작업",t) }
        if let t = global?.comparison {
            VStack(spacing:10) {
                title("중복 조회 시험")
                line("지표","","끄기","켜기","변화율",heading:true)
                line("전체 토큰","",num(t.before),num(t.after),
                     signedChange(t.ratio.map { -$0 }),tint:t.saved >= 0 ? ink.green : ink.amber)
            }.modifier(Panel(ink:ink))
        }
        if global?.release == nil && global?.development == nil && global?.comparison == nil {
            note("저장된 A/B 시험 결과가 없습니다.").modifier(Panel(ink:ink))
        }
        note("별도 시험에서 최적화를 켜고 끈 결과입니다. 음수는 감소를 뜻합니다. 세 지표가 각각 20% 이상 줄어야 목표를 달성합니다. 이 결과는 개별 프로젝트의 실제 절감률과 다를 수 있습니다.")
    }
    @ViewBuilder private var content: some View {
        if case .unavailable = state.snapshot.tools {
            note("로컬 통계를 읽을 수 없습니다. 잠시 후 새로고침하세요.").modifier(Panel(ink:ink))
        } else if state.page == .tests { tests }
        else if let s = data {
            if s.skipped > 0 { note("읽을 수 없는 프로젝트 \(s.skipped)개를 집계에서 제외했습니다.") }
            if state.page == .overview || state.page == .tools, let detail,
               detail.skipped > 0 || detail.projects != s.projects {
                note("일별 추이와 미축약 사유는 상세 기록을 읽은 프로젝트 \(detail.projects)개 기준입니다.")
            }
            switch state.page {
            case .overview:
                automatic(s)
                HStack(alignment:.top,spacing:13) { skipPanel; modelPanel(s) }.fixedSize(horizontal:false,vertical:true)
                if selection.byProject { activityRows(s) } else { projectActivity }
            case .model:
                totals(s)
                latest(s)
                if !selection.byProject { projectTable }
            case .tools:
                note("자동·수동 합계입니다. 기간을 바꾸면 도구 활동 추이와 일별 상세만 바뀝니다.")
                HStack(spacing:13) { trend; distribution(s) }
                reasons
                activityRows(s)
                dailyList
            case .input: input
            case .tests: EmptyView()
            }
        } else if case .loading = state.snapshot.tools {
            ProgressView("통계 불러오는 중").frame(maxWidth:.infinity)
        } else { note("선택한 프로젝트의 기록을 찾을 수 없습니다. 왼쪽에서 프로젝트를 다시 선택하세요.") }
    }
    var body: some View {
        HStack(spacing:0) {
            sidebar
            Rectangle().fill(ink.line).frame(width:1)
            VStack(spacing:0) {
                heading
                ScrollView {
                    VStack(alignment:.leading,spacing:15) { content }
                        .padding(.horizontal,24).padding(.bottom,24).frame(maxWidth:.infinity,alignment:.leading)
                }.id(state.page.rawValue + (state.scope ?? ""))
            }.background(ink.paper)
        }.frame(maxWidth:.infinity,maxHeight:.infinity)
            .font(.system(size:13)).foregroundStyle(ink.text).tint(ink.green)
            .onReceive(selection.objectWillChange) { _ in highlighted = nil }
    }
}

private struct DailyBars: View {
    let days: [ActivityDetail.Day]
    let ending: Date
    let period: Int
    let measure: (ActivityDetail.Day) -> Int
    let unit: String
    let color: Color
    let ink: Palette
    @Binding var highlighted: String?
    private var dates: [String] {
        let f = DateFormatter()
        f.locale = Locale(identifier:"en_US_POSIX")
        f.calendar = Calendar(identifier:.gregorian)
        f.dateFormat = "yyyy-MM-dd"
        return (1...period).compactMap { day in
            f.calendar.date(byAdding:.day,value:day-period,to:ending).map(f.string)
        }
    }
    var body: some View {
        let points = dates
        let largest = days.map(measure).max() ?? 0
        GeometryReader { geo in
            let height = max(10,geo.size.height-23)
            let width = geo.size.width / CGFloat(period)
            ZStack(alignment:.topLeading) {
                ForEach(0..<4,id:\.self) { tick in
                    Rectangle().fill(ink.line).frame(height:1).offset(y:height*CGFloat(tick)/3)
                }
                HStack(alignment:.bottom,spacing:0) {
                    ForEach(points.indices,id:\.self) { i in
                        let date = points[i]
                        let value = days.first { $0.date == date }.map(measure)
                        let bar = height * CGFloat(value ?? 0) / CGFloat(max(largest,1))
                        let label = String(date.suffix(5)).replacingOccurrences(of:"-",with:"/")
                        VStack(spacing:5) {
                            ZStack(alignment:.bottom) {
                                Color.clear
                                if value != nil {
                                    RoundedRectangle(cornerRadius: min(5,width/5),style:.continuous)
                                        .fill((value == 0 ? ink.soft.opacity(0.4) : color)
                                            .opacity(highlighted == nil || highlighted == date ? 1 : 0.55))
                                        .frame(width:min(33,width*0.65),height:max(2,bar))
                                }
                            }.frame(height:height)
                            Text(period == 7 || i%6 == 0 ? label : " ")
                                .font(.system(size:10)).monospacedDigit().foregroundStyle(ink.soft)
                                .fixedSize().frame(width:width,height:16)
                        }.frame(width:width).contentShape(Rectangle())
                            .onHover { inside in
                                if inside { highlighted = date } else if highlighted == date { highlighted = nil }
                            }
                            .help(date+"  "+(value.map { num($0)+unit } ?? "기록 없음"))
                            .accessibilityElement(children:.ignore)
                            .accessibilityLabel(date+"  "+(value.map { num($0)+unit } ?? "기록 없음"))
                    }
                }
            }
        }
    }
}
