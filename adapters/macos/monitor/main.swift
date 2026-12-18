import AppKit

// Menu bar front end for `monitor json`. All provider logic lives in the Node CLI; this only renders it.

struct RunError: Error { let message: String }

enum BarStyle: String {
    case full
    case compact
    case icon

    var next: BarStyle {
        switch self {
        case .full: return .compact
        case .compact: return .icon
        case .icon: return .full
        }
    }
}

/// A menu row that expands or collapses the section under it. Clicking a plain menu item closes the menu, so this
/// is a view item: it takes the click itself and the menu stays open while the section's rows show or hide.
final class DisclosureRow: NSView {
    static let height: CGFloat = 22
    private static let arrowX: CGFloat = 9
    private static let textX: CGFloat = 22

    var expanded: Bool { didSet { needsDisplay = true } }
    var label: NSAttributedString { didSet { needsDisplay = true } }
    private let onToggle: () -> Void

    init(label: NSAttributedString, expanded: Bool, width: CGFloat, onToggle: @escaping () -> Void) {
        self.label = label
        self.expanded = expanded
        self.onToggle = onToggle
        super.init(frame: NSRect(x: 0, y: 0, width: DisclosureRow.textX + width + 16, height: DisclosureRow.height))
        autoresizingMask = [.width]
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    static func width(of text: NSAttributedString) -> CGFloat { ceil(text.size().width) }

    override func mouseUp(with event: NSEvent) { onToggle() }

    override func draw(_ dirtyRect: NSRect) {
        let highlighted = enclosingMenuItem?.isHighlighted == true
        if highlighted {
            NSColor.selectedContentBackgroundColor.setFill()
            NSBezierPath(roundedRect: bounds.insetBy(dx: 5, dy: 0), xRadius: 4, yRadius: 4).fill()
        }
        let text = NSMutableAttributedString(attributedString: label)
        let font = text.length > 0 ? text.attribute(.font, at: 0, effectiveRange: nil) as? NSFont : nil
        let arrow = NSMutableAttributedString(string: expanded ? "▾" : "▸", attributes: [.font: font ?? NSFont.menuFont(ofSize: 12), .foregroundColor: NSColor.secondaryLabelColor])
        if highlighted {
            for s in [text, arrow] { s.addAttribute(.foregroundColor, value: NSColor.selectedMenuItemTextColor, range: NSRange(location: 0, length: s.length)) }
        }
        let y = (bounds.height - text.size().height) / 2
        arrow.draw(at: NSPoint(x: DisclosureRow.arrowX, y: y))
        text.draw(at: NSPoint(x: DisclosureRow.textX, y: y))
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .disclosureTriangle }
    override func accessibilityLabel() -> String? { label.string }
    override func accessibilityValue() -> Any? { expanded ? 1 : 0 }
    override func accessibilityPerformPress() -> Bool { onToggle(); return true }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let command: String
    private let refreshSeconds: TimeInterval
    private var snapshot: [String: Any]?
    private var lastError: String?
    private var refreshing = false
    private var lastRefresh: Date?
    private var timer: Timer?
    /// Collapsed dropdown sections ("account:<id>", "ranking"), remembered across launches. Everything starts expanded.
    private var collapsed = Set(UserDefaults.standard.stringArray(forKey: "collapsedSections") ?? [])
    /// Menu bar display style: full pills, compact weekly numbers, or icon only (hover for remaining usage).
    private var barStyle: BarStyle = {
        if let raw = UserDefaults.standard.string(forKey: "barStyle"), let style = BarStyle(rawValue: raw) {
            return style
        }
        if UserDefaults.standard.object(forKey: "compactBar") != nil {
            return UserDefaults.standard.bool(forKey: "compactBar") ? .compact : .full
        }
        return .compact
    }()
    /// Hide the menu bar item whenever Herdr Desktop is the frontmost application (it has its own usage bar).
    private var hideWhenHerdrActive: Bool = {
        if UserDefaults.standard.object(forKey: "hideWhenHerdrActive") != nil {
            return UserDefaults.standard.bool(forKey: "hideWhenHerdrActive")
        }
        return true
    }()
    private var pendingMenuOpen: DispatchWorkItem?
    private var sections: [String: (row: DisclosureRow, item: NSMenuItem, label: NSAttributedString, summary: NSAttributedString, children: [NSMenuItem])] = [:]

    private let mono = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
    private let monoBold = NSFont.monospacedSystemFont(ofSize: 12, weight: .semibold)
    private let titleFont = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)

    override init() {
        let info = Bundle.main.infoDictionary ?? [:]
        let envCommand = ProcessInfo.processInfo.environment["MONITOR_COMMAND"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        command = (envCommand?.isEmpty == false ? envCommand : nil) ?? (info["MonitorCommand"] as? String) ?? NSHomeDirectory() + "/.local/bin/monitor"
        let configured = UserDefaults.standard.double(forKey: "refreshSeconds")
        refreshSeconds = configured >= 60 ? configured : 300
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem.button?.attributedTitle = NSAttributedString(string: "AI …", attributes: [.font: titleFont])
        menu.delegate = self
        menu.autoenablesItems = false
        // No statusItem.menu: an attached menu opens on the first click and swallows a double-click.
        statusItem.button?.target = self
        statusItem.button?.action = #selector(statusClicked)
        statusItem.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        rebuildMenu()
        updateStatusItemVisibility()
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: refreshSeconds, repeats: true) { [weak self] _ in self?.refresh() }
        let ws = NSWorkspace.shared.notificationCenter
        ws.addObserver(self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil)
        ws.addObserver(self, selector: #selector(frontmostAppChanged(_:)), name: NSWorkspace.didActivateApplicationNotification, object: nil)
        ws.addObserver(self, selector: #selector(frontmostAppChanged(_:)), name: NSWorkspace.didHideApplicationNotification, object: nil)
        ws.addObserver(self, selector: #selector(frontmostAppChanged(_:)), name: NSWorkspace.didTerminateApplicationNotification, object: nil)
    }

    @objc private func didWake() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.refresh() }
    }

    private static func isHerdr(_ app: NSRunningApplication?) -> Bool {
        guard let app else { return false }
        if app.bundleIdentifier == "dev.herdr.app" { return true }
        return app.localizedName?.caseInsensitiveCompare("Herdr") == .orderedSame
    }

    private func updateStatusItemVisibility(frontmost: NSRunningApplication? = NSWorkspace.shared.frontmostApplication) {
        let shouldHide = hideWhenHerdrActive && AppDelegate.isHerdr(frontmost)
        let nextVisible = !shouldHide
        if statusItem.isVisible != nextVisible {
            if !nextVisible {
                pendingMenuOpen?.cancel()
                pendingMenuOpen = nil
                menu.cancelTrackingWithoutAnimation()
            }
            statusItem.isVisible = nextVisible
        }
    }

    @objc private func frontmostAppChanged(_ notification: Notification) {
        let activated = notification.name == NSWorkspace.didActivateApplicationNotification
            ? (notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
            : nil
        updateStatusItemVisibility(frontmost: activated ?? NSWorkspace.shared.frontmostApplication)
    }

    func menuWillOpen(_ menu: NSMenu) {
        rebuildMenu()
        if let last = lastRefresh, Date().timeIntervalSince(last) < 60 { return }
        refresh(maxAge: 60)
    }

    // MARK: - Data

    private func refresh(maxAge: Int? = nil, force: Bool = false) {
        guard !refreshing else { return }
        refreshing = true
        rebuildMenu()
        var args = ["json"]
        if force { args.append("--refresh") } else { args += ["--max-age", String(maxAge ?? Int(refreshSeconds) - 10)] }
        let command = self.command
        DispatchQueue.global(qos: .utility).async {
            let result = AppDelegate.run(command, args)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.refreshing = false
                self.lastRefresh = Date()
                switch result {
                case .success(let data):
                    if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        self.snapshot = json
                        self.lastError = nil
                    } else {
                        self.lastError = "could not parse monitor output"
                    }
                case .failure(let err):
                    self.lastError = err.message
                }
                self.updateTitle()
                self.rebuildMenu()
            }
        }
    }

    private static func run(_ command: String, _ args: [String]) -> Result<Data, RunError> {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: command)
        process.arguments = args
        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        env["PATH"] = ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", env["PATH"] ?? ""].joined(separator: ":")
        env["NO_COLOR"] = "1"
        process.environment = env
        let out = Pipe()
        let err = Pipe()
        process.standardOutput = out
        process.standardError = err
        do { try process.run() } catch { return .failure(RunError(message: "cannot run \(command): \(error.localizedDescription)")) }
        // monitor bounds its own provider calls well under this; a run still going means it is stuck,
        // e.g. on a macOS permission prompt. Stop it so the menu shows an error instead of "AI …" forever.
        let watchdog = DispatchWorkItem { if process.isRunning { process.terminate() } }
        DispatchQueue.global().asyncAfter(deadline: .now() + 180, execute: watchdog)
        // Drain stderr concurrently: reading stdout to the end first would deadlock if the child filled the
        // stderr pipe (64 KB) before closing stdout.
        var errData = Data()
        let stderrDone = DispatchGroup()
        stderrDone.enter()
        DispatchQueue.global(qos: .utility).async {
            errData = err.fileHandleForReading.readDataToEndOfFile()
            stderrDone.leave()
        }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        stderrDone.wait()
        process.waitUntilExit()
        watchdog.cancel()
        if process.terminationReason == .uncaughtSignal {
            return .failure(RunError(message: "monitor did not finish within 3 minutes; if macOS is showing a permission prompt for it, answer it, or re-run install.sh"))
        }
        if process.terminationStatus != 0 {
            let message = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return .failure(RunError(message: message.isEmpty ? "monitor exited \(process.terminationStatus)" : message))
        }
        return .success(data)
    }

    private var accounts: [[String: Any]] { snapshot?["accounts"] as? [[String: Any]] ?? [] }
    private var lanes: [[String: Any]] { snapshot?["lanes"] as? [[String: Any]] ?? [] }

    // MARK: - Rendering

    private func color(for level: String?) -> NSColor {
        switch level {
        case "ok": return .systemGreen
        case "mid": return .systemOrange
        case "low", "out", "error": return .systemRed
        default: return .secondaryLabelColor
        }
    }

    private func level(for pct: Double) -> String {
        pct <= 0.5 ? "out" : pct < 20 ? "low" : pct < 50 ? "mid" : "ok"
    }

    // MARK: - Menu bar pills, one per provider

    /// Text-style skull (U+2620 with the text variation selector) so it takes a colour.
    static let skull = "\u{2620}\u{FE0E}"
    /// Marks a pool near its weekly rollover with capacity left: spend it before it is lost.
    static let expiringMark = "\u{23F3}"

    private struct Gauge { let pct: Double; let level: String; let resetsAt: Date?; let exhausted: Bool; let expiring: Bool }
    private struct CreditReading {
        let text: String
        let level: String
        var coinText: String { text.replacingOccurrences(of: " cr", with: " 🪙") }
        var spokenText: String { text.replacingOccurrences(of: " cr", with: " credits") }
    }
    /// One independently limited pool: its short (5-hour) window and its weekly window.
    private struct PoolReading { let tag: String?; let short: Gauge?; let weekly: Gauge?; let credits: CreditReading? }
    private struct ProviderPill { let label: String; let pools: [PoolReading]; let stale: Bool }
    private typealias BarModel = (pills: [ProviderPill], unavailable: [String], refreshFailed: Bool)

    private let barLabelFont = NSFont.systemFont(ofSize: 10.5, weight: .medium)
    private let barTagFont = NSFont.systemFont(ofSize: 8, weight: .bold)
    private let barNumberFont = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
    private let barTimeFont = NSFont.monospacedDigitSystemFont(ofSize: 8.5, weight: .semibold)
    // The skull glyph is drawn small by the symbol font; a larger size makes it read at a glance.
    private let barSkullFont = NSFont.systemFont(ofSize: 13, weight: .regular)
    private let barMarkFont = NSFont.systemFont(ofSize: 8.5, weight: .regular)

    /// `monitor json` accounts → one pill per provider, from each account's `pills` (pool readings).
    private func barModel() -> BarModel {
        func gauge(_ raw: Any?) -> Gauge? {
            guard let g = raw as? [String: Any], let pct = g["pct"] as? Double else { return nil }
            return Gauge(pct: pct, level: g["level"] as? String ?? level(for: pct),
                         resetsAt: (g["resetsAt"] as? String).flatMap { AppDelegate.iso.date(from: $0) },
                         exhausted: (g["exhausted"] as? Bool) == true, expiring: (g["expiring"] as? Bool) == true)
        }
        func credits(_ raw: Any?) -> CreditReading? {
            guard let c = raw as? [String: Any], let text = c["text"] as? String else { return nil }
            return CreditReading(text: text, level: c["level"] as? String ?? "out")
        }
        var pills: [ProviderPill] = []
        var unavailable: [String] = []
        for account in accounts {
            let label = account["short"] as? String ?? "?"
            let pools = (account["pills"] as? [[String: Any]] ?? []).map {
                PoolReading(tag: $0["tag"] as? String, short: gauge($0["short"]), weekly: gauge($0["weekly"]), credits: credits($0["credits"]))
            }
            if pools.isEmpty { unavailable.append(label); continue }
            pills.append(ProviderPill(label: label, pools: pools, stale: (account["ok"] as? Bool) == false))
        }
        return (pills, unavailable, lastError != nil)
    }

    /// Time until a rollover in the largest whole unit, rounded to the nearest day: "3d", "5h", "40m".
    private func timeLeft(_ date: Date?) -> String {
        guard let date else { return "" }
        let minutes = Int(date.timeIntervalSinceNow / 60)
        if minutes <= 0 { return "now" }
        if minutes >= 1440 { return "\(Int((Double(minutes) / 1440.0).rounded()))d" }
        if minutes >= 60 { return "\(minutes / 60)h" }
        return "\(minutes)m"
    }

    private func width(_ text: String, _ font: NSFont) -> CGFloat {
        ceil(NSAttributedString(string: text, attributes: [.font: font]).size().width)
    }

    /// A piece of text in a pill; the same list is used to measure and to draw.
    private struct Run { let text: String; let font: NSFont; let color: NSColor; let gap: CGFloat; var raise: CGFloat = 0 }

    /// "CP 16·78 3d": label, 5-hour % left, weekly % left, time to the weekly rollover. A pool whose week is
    /// used up shows ☠ and the time until it is back; one near its rollover with capacity left gets ⏳.
    private func runs(for pill: ProviderPill) -> [Run] {
        let muted = labelTint(0.75)
        var out = [Run(text: pill.label, font: barLabelFont, color: .labelColor, gap: 0)]
        for (i, pool) in pill.pools.enumerated() {
            if i > 0 { out.append(Run(text: "\u{2502}", font: barLabelFont, color: labelTint(0.35), gap: 3)) }
            if let tag = pool.tag { out.append(Run(text: tag, font: barTagFont, color: muted, gap: i > 0 ? 3 : 4, raise: -2)) }
            let lead: CGFloat = pool.tag == nil ? 4 : 1
            if let credits = pool.credits {
                out.append(Run(text: credits.coinText, font: barNumberFont, color: levelText(color(for: credits.level)), gap: lead))
                // The included week is used up: say how long until it is back, as the ☠ reading does.
                out.append(Run(text: timeLeft(pool.weekly?.resetsAt), font: barTimeFont, color: muted, gap: 2, raise: -1.5))
                continue
            }
            if let weekly = pool.weekly, weekly.exhausted {
                out.append(Run(text: AppDelegate.skull, font: barSkullFont, color: levelText(color(for: "out")), gap: lead))
                out.append(Run(text: timeLeft(weekly.resetsAt), font: barTimeFont, color: muted, gap: 1, raise: -1.5))
                continue
            }
            if let short = pool.short {
                out.append(Run(text: String(Int(short.pct.rounded(.down))), font: barNumberFont, color: levelText(color(for: short.level)), gap: lead))
            }
            if let weekly = pool.weekly {
                if pool.short != nil { out.append(Run(text: "\u{00B7}", font: barNumberFont, color: muted, gap: 1)) }
                out.append(Run(text: String(Int(weekly.pct.rounded(.down))), font: barNumberFont, color: levelText(color(for: weekly.level)), gap: pool.short == nil ? lead : 1))
                out.append(Run(text: timeLeft(weekly.resetsAt), font: barTimeFont, color: weekly.expiring ? levelText(.systemOrange) : muted, gap: 2, raise: -1.5))
                if weekly.expiring { out.append(Run(text: AppDelegate.expiringMark, font: barMarkFont, color: .labelColor, gap: 1)) }
            }
        }
        if pill.stale { out.append(Run(text: "!", font: barNumberFont, color: .systemRed, gap: 1)) }
        return out
    }

    /// The shrunken bar: one pill with each provider's weekly % left behind a tiny label, "ᶜʷ44 ᶜᴾ91 ᴬᴳ53·100".
    /// No 5-hour numbers or rollover times; ☠ for a week used up, ⏳ for one to spend before its rollover.
    private func compactRuns(_ pills: [ProviderPill]) -> [Run] {
        let muted = labelTint(0.75)
        var out: [Run] = []
        for (i, pill) in pills.enumerated() {
            out.append(Run(text: pill.label, font: barTagFont, color: muted, gap: i > 0 ? 5 : 0, raise: -2))
            for (j, pool) in pill.pools.enumerated() {
                if j > 0 { out.append(Run(text: "\u{00B7}", font: barNumberFont, color: muted, gap: 1)) }
                let lead: CGFloat = j > 0 ? 1 : 2
                if let credits = pool.credits {
                    out.append(Run(text: credits.coinText, font: barNumberFont, color: levelText(color(for: credits.level)), gap: lead))
                    continue
                }
                guard let weekly = pool.weekly else { continue }
                if weekly.exhausted {
                    out.append(Run(text: AppDelegate.skull, font: barSkullFont, color: levelText(color(for: "out")), gap: lead))
                } else {
                    out.append(Run(text: String(Int(weekly.pct.rounded(.down))), font: barNumberFont, color: levelText(color(for: weekly.level)), gap: lead))
                    if weekly.expiring { out.append(Run(text: AppDelegate.expiringMark, font: barMarkFont, color: .labelColor, gap: 1)) }
                }
            }
            if pill.stale { out.append(Run(text: "!", font: barNumberFont, color: .systemRed, gap: 1)) }
        }
        return out
    }

    /// Icon-only bar: a small pill with vertical quota bars (one per provider) and no persistent numbers.
    private func iconBarImage(_ model: BarModel) -> NSImage {
        let height: CGFloat = 22, boxHeight: CGFloat = 18
        let bars: [(pct: CGFloat, level: String)] = model.pills.isEmpty
            ? [(0.6, "ok"), (0.85, "ok"), (0.4, "mid")]
            : model.pills.map { pill in
                var worstPct = 100.0
                var worstLevel = "ok"
                for pool in pill.pools {
                    if let credits = pool.credits {
                        worstPct = min(worstPct, credits.level == "out" ? 8 : 75)
                        if credits.level == "out" { worstLevel = "out" }
                        continue
                    }
                    let candidates = [pool.short, pool.weekly].compactMap { $0 }
                    for g in candidates {
                        if g.exhausted {
                            worstPct = 8
                            worstLevel = "out"
                        } else if g.pct < worstPct {
                            worstPct = g.pct
                            worstLevel = g.level
                        }
                    }
                }
                return (CGFloat(max(12, min(100, worstPct))) / 100.0, pill.stale ? "error" : worstLevel)
            }
        let barW: CGFloat = 3, barGap: CGFloat = 2, inset: CGFloat = 5
        let innerW = CGFloat(bars.count) * barW + CGFloat(max(0, bars.count - 1)) * barGap
        let boxW = max(18, 2 * inset + innerW)
        let failedMark = "\u{26A0}\u{FE0E}"
        let total = boxW + (model.refreshFailed ? 3 + width(failedMark, barLabelFont) : 0)

        let image = NSImage(size: NSSize(width: total, height: height), flipped: false) { _ in
            let box = NSRect(x: 0, y: (height - boxHeight) / 2, width: boxW, height: boxHeight)
            NSColor.labelColor.withAlphaComponent(0.13).setFill()
            NSBezierPath(roundedRect: box, xRadius: 5, yRadius: 5).fill()
            let maxBarH: CGFloat = 11
            let baseY = (height - maxBarH) / 2
            var bx = (boxW - innerW) / 2
            for b in bars {
                let track = NSRect(x: bx, y: baseY, width: barW, height: maxBarH)
                self.labelTint(0.18).setFill()
                NSBezierPath(roundedRect: track, xRadius: 1.2, yRadius: 1.2).fill()
                let fillH = max(2.5, round(maxBarH * b.pct))
                let fill = NSRect(x: bx, y: baseY, width: barW, height: fillH)
                self.levelText(self.color(for: b.level)).setFill()
                NSBezierPath(roundedRect: fill, xRadius: 1.2, yRadius: 1.2).fill()
                bx += barW + barGap
            }
            if model.refreshFailed {
                let text = NSAttributedString(string: failedMark, attributes: [.font: self.barLabelFont, .foregroundColor: NSColor.systemRed])
                let size = text.size()
                text.draw(at: NSPoint(x: boxW + 3, y: (height - size.height) / 2))
            }
            return true
        }
        image.isTemplate = false
        return image
    }

    private func barImage(_ model: BarModel, style: BarStyle = .full) -> NSImage {
        if style == .icon { return iconBarImage(model) }
        let compact = style == .compact
        let height: CGFloat = 22, boxHeight: CGFloat = 18, inset: CGFloat = compact ? 5 : 6, pillGap: CGFloat = 4
        let pillRuns = compact ? (model.pills.isEmpty ? [] : [compactRuns(model.pills)]) : model.pills.map(runs(for:))
        let boxWidths = pillRuns.map { runs in 2 * inset + runs.reduce(0) { $0 + $1.gap + width($1.text, $1.font) } }
        let unavailableText = model.unavailable.map { "\($0) ?" }.joined(separator: "  ")
        // The last refresh failed as a whole: the numbers are from the previous one.
        let failedMark = "\u{26A0}\u{FE0E}"
        var total = boxWidths.reduce(0, +) + CGFloat(max(0, boxWidths.count - 1)) * pillGap
        if !unavailableText.isEmpty { total += (total > 0 ? pillGap : 0) + width(unavailableText, barLabelFont) }
        if model.refreshFailed { total += (total > 0 ? pillGap : 0) + width(failedMark, barLabelFont) }

        let image = NSImage(size: NSSize(width: max(total, 1), height: height), flipped: false) { _ in
            @discardableResult
            func draw(_ string: String, _ font: NSFont, _ color: NSColor, at x: CGFloat, raise: CGFloat = 0) -> CGFloat {
                let text = NSAttributedString(string: string, attributes: [.font: font, .foregroundColor: color])
                let size = text.size()
                text.draw(at: NSPoint(x: x, y: (height - size.height) / 2 + raise))
                return ceil(size.width)
            }
            var x: CGFloat = 0
            for (i, runs) in pillRuns.enumerated() {
                if i > 0 { x += pillGap }
                let box = NSRect(x: x, y: (height - boxHeight) / 2, width: boxWidths[i], height: boxHeight)
                NSColor.labelColor.withAlphaComponent(0.13).setFill()
                NSBezierPath(roundedRect: box, xRadius: 5, yRadius: 5).fill()
                var cx = x + inset
                for run in runs {
                    cx += run.gap
                    cx += draw(run.text, run.font, run.color, at: cx, raise: run.raise)
                }
                x += boxWidths[i]
            }
            if !unavailableText.isEmpty {
                if x > 0 { x += pillGap }
                x += draw(unavailableText, self.barLabelFont, .systemRed, at: x)
            }
            if model.refreshFailed {
                if x > 0 { x += pillGap }
                draw(failedMark, self.barLabelFont, .systemRed, at: x)
            }
            return true
        }
        image.isTemplate = false
        return image
    }

    /// Label colour at reduced opacity, resolved when drawn. (labelColor.withAlphaComponent resolves immediately,
    /// freezing the appearance at build time; secondaryLabelColor gets no vibrancy inside an image.)
    private func labelTint(_ alpha: CGFloat) -> NSColor {
        NSColor(name: nil) { appearance in
            let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return (dark ? NSColor.white : NSColor.black).withAlphaComponent(alpha)
        }
    }

    /// Level colour for numbers, darkened in light mode where bright green is hard to read.
    private func levelText(_ tint: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return dark ? tint : (tint.usingColorSpace(.deviceRGB)?.blended(withFraction: 0.4, of: .black) ?? tint)
        }
    }

    /// Same layout as text, for accessibility and `--dump-menu`: "CW ☠5h · CP 16·78 3d · …".
    private func barSummary(_ model: BarModel) -> String {
        var parts = model.pills.map { pill -> String in
            let pools = pill.pools.map { pool -> String in
                let tag = pool.tag ?? ""
                if let credits = pool.credits { return "\(tag)\(credits.spokenText) \(timeLeft(pool.weekly?.resetsAt))" }
                if let weekly = pool.weekly, weekly.exhausted { return "\(tag)\(AppDelegate.skull)\(timeLeft(weekly.resetsAt))" }
                var values: [String] = []
                if let short = pool.short { values.append(String(Int(short.pct.rounded(.down)))) }
                if let weekly = pool.weekly {
                    values.append("\(Int(weekly.pct.rounded(.down))) \(timeLeft(weekly.resetsAt))" + (weekly.expiring ? AppDelegate.expiringMark : ""))
                }
                return tag + values.joined(separator: "\u{00B7}")
            }
            return "\(pill.label) \(pools.joined(separator: " "))\(pill.stale ? "!" : "")"
        }
        if !model.unavailable.isEmpty { parts.append(model.unavailable.map { "\($0) ?" }.joined(separator: " · ")) }
        if model.refreshFailed { parts.append("refresh failed") }
        return parts.joined(separator: " · ")
    }

    /// Multi-line remaining-usage tooltip so hovering over the menu bar item shows every account's quota and top recommendation.
    private func hoverSummary(_ model: BarModel) -> String {
        var lines = [barSummary(model)]
        for account in accounts {
            let label = account["label"] as? String ?? "?"
            let summary = windowSummary(account).string
            if !summary.isEmpty {
                lines.append("\(label): \(summary)")
            }
        }
        if let top = lanes.first(where: { ($0["redundant"] as? Bool) != true && (($0["status"] as? String) == "available" || ($0["status"] as? String) == "credits") }),
           let topLabel = top["label"] as? String {
            let pts = (top["surplusPts"] as? Int).map { String(format: " (%+d pts)", $0) } ?? ""
            lines.append("Spend next: \(topLabel)\(pts)")
        }
        return lines.joined(separator: "\n")
    }

    private func updateTitle() {
        guard let button = statusItem.button else { return }
        if accounts.isEmpty {
            button.image = nil
            button.attributedTitle = NSAttributedString(string: lastError == nil ? "AI …" : "AI ⚠", attributes: [.font: titleFont])
            return
        }
        let model = barModel()
        if model.pills.isEmpty && model.unavailable.isEmpty {
            // Nothing to draw (no accounts configured, or output from an older monitor without sections).
            button.image = nil
            button.attributedTitle = NSAttributedString(string: model.refreshFailed ? "AI ⚠" : "AI –", attributes: [.font: titleFont])
            button.toolTip = lastError ?? "monitor returned no accounts; run monitor config to check the configuration"
            return
        }
        button.attributedTitle = NSAttributedString(string: "")
        button.image = barImage(model, style: barStyle)
        button.imagePosition = .imageOnly
        button.setAccessibilityLabel("Monitor remaining quota: " + barSummary(model))
        let summary = hoverSummary(model)
        switch barStyle {
        case .icon:
            button.toolTip = summary + "\n\nClick for menu · Double-click for full pills"
        case .compact:
            button.toolTip = summary + "\n\nWeekly % left per account (shrunk). Double-click for icon only; click for the menu."
        case .full:
            button.toolTip = summary + "\n\nOne pill per provider: 5-hour % left · weekly % left, then time to the weekly rollover.\nDouble-click to cycle: Full Pills → Compact Numbers → Icon Only."
        }
    }

    /// `MonitorBar --render-title <png> [--light] [--compact|--icon]`: draw the menu bar pills or icon to a PNG for checking.
    func renderTitle(to path: String, light: Bool, style: BarStyle) {
        if case .success(let data) = AppDelegate.run(command, ["json"]) {
            snapshot = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        }
        let image = barImage(barModel(), style: style)
        let scale: CGFloat = 2
        let appearance = NSAppearance(named: light ? .aqua : .darkAqua)!
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(image.size.width * scale), pixelsHigh: Int(image.size.height * scale),
                                         bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return }
        rep.size = image.size
        appearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
            (light ? NSColor(white: 0.93, alpha: 1) : NSColor(white: 0.16, alpha: 1)).setFill()
            NSRect(origin: .zero, size: image.size).fill()
            image.draw(in: NSRect(origin: .zero, size: image.size))
            NSGraphicsContext.restoreGraphicsState()
        }
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
        print("TITLE: " + barSummary(barModel()))
    }

    private func pad(_ s: String, _ n: Int) -> String {
        s.count >= n ? s : s + String(repeating: " ", count: n - s.count)
    }

    private func bar(_ pct: Double, width: Int = 12) -> String {
        let filled = max(0, min(width, Int((pct / 100 * Double(width)).rounded())))
        return String(repeating: "█", count: filled) + String(repeating: "░", count: width - filled)
    }

    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private func relative(_ date: Date) -> String {
        let mins = Int(date.timeIntervalSinceNow / 60)
        if mins <= 0 { return "now" }
        if mins < 60 { return "\(mins)m" }
        let hours = mins / 60
        if hours < 48 { return "\(hours)h \(String(format: "%02d", mins % 60))m" }
        return "\(hours / 24)d \(hours % 24)h"
    }

    private func clock(_ date: Date) -> String {
        let f = DateFormatter()
        f.dateFormat = Calendar.current.isDateInToday(date) ? "h:mm a" : "EEE h:mm a"
        return f.string(from: date)
    }

    private func infoItem(_ text: NSAttributedString) -> NSMenuItem {
        let item = NSMenuItem(title: text.string, action: #selector(noop), keyEquivalent: "")
        item.attributedTitle = text
        item.target = self
        return item
    }

    private func actionItem(_ title: String, _ action: Selector, _ key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    private func submenuItem(_ title: String, children: [NSMenuItem]) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: title)
        children.forEach(submenu.addItem)
        item.submenu = submenu
        return item
    }

    private func styleItem(_ title: String, _ style: BarStyle) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(selectBarStyle(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = style.rawValue
        item.state = barStyle == style ? .on : .off
        return item
    }

    private func text(_ s: String, _ font: NSFont? = nil, _ color: NSColor = .labelColor) -> NSAttributedString {
        NSAttributedString(string: s, attributes: [.font: font ?? mono, .foregroundColor: color])
    }

    /// Adds a heading that expands or collapses `children`. Collapsed, the heading shows `summary` after the label.
    private func addSection(_ key: String, _ label: NSAttributedString, summary: NSAttributedString, children: [NSMenuItem]) {
        let widest = max(DisclosureRow.width(of: label), DisclosureRow.width(of: joined(label, summary)))
        let row = DisclosureRow(label: label, expanded: true, width: widest) { [weak self] in self?.toggle(key) }
        let item = NSMenuItem(title: label.string, action: nil, keyEquivalent: "")
        item.view = row
        menu.addItem(item)
        children.forEach(menu.addItem)
        sections[key] = (row, item, label, summary, children)
        applySection(key)
    }

    private func joined(_ label: NSAttributedString, _ summary: NSAttributedString) -> NSAttributedString {
        let s = NSMutableAttributedString(attributedString: label)
        if summary.length > 0 { s.append(text("   ")); s.append(summary) }
        return s
    }

    private func applySection(_ key: String) {
        guard let section = sections[key] else { return }
        let isCollapsed = collapsed.contains(key)
        section.children.forEach { $0.isHidden = isCollapsed }
        section.row.expanded = !isCollapsed
        section.row.label = isCollapsed ? joined(section.label, section.summary) : section.label
        section.item.title = (isCollapsed ? "▸ " : "▾ ") + section.row.label.string
    }

    private func toggle(_ key: String) {
        if collapsed.remove(key) == nil { collapsed.insert(key) }
        UserDefaults.standard.set(collapsed.sorted(), forKey: "collapsedSections")
        applySection(key)
    }

    /// One-line account summary for a collapsed heading: "5h 96% · wk 44% · Fable wk 89%".
    private func windowSummary(_ account: [String: Any]) -> NSAttributedString {
        let s = NSMutableAttributedString()
        if account["error"] is String { s.append(text("⚠ ", mono, .systemRed)) }
        if let credits = (account["pills"] as? [[String: Any]])?.compactMap({ $0["credits"] as? [String: Any] }).first,
           let balance = credits["text"] as? String {
            let reading = CreditReading(text: balance, level: credits["level"] as? String ?? "out")
            s.append(text(reading.coinText + " left", mono, color(for: reading.level)))
            let weekly = (account["windows"] as? [[String: Any]] ?? []).first { ($0["kind"] as? String) == "weekly" }
            if let resetsAt = (weekly?["resetsAt"] as? String).flatMap({ AppDelegate.iso.date(from: $0) }) {
                s.append(text(" · wk back in \(timeLeft(resetsAt))", mono, .secondaryLabelColor))
            }
            return s
        }
        for (i, window) in (account["windows"] as? [[String: Any]] ?? []).enumerated() {
            if i > 0 { s.append(text(" · ", mono, .tertiaryLabelColor)) }
            let name = (window["label"] as? String ?? "")
                .replacingOccurrences(of: "5-hour", with: "5h")
                .replacingOccurrences(of: "weekly", with: "wk")
            let pct = window["remainingPct"] as? Double ?? 0
            let dead = (window["exhausted"] as? Bool) == true || window["blockedBy"] is String
            s.append(text(name + " ", mono, .secondaryLabelColor))
            s.append(text(dead ? AppDelegate.skull : "\(Int(pct.rounded(.down)))%", mono, dead ? color(for: "out") : color(for: level(for: pct))))
        }
        return s
    }

    private func compactLaneLabel(_ lane: [String: Any], lanesPerAccount: [String: Int]) -> String {
        let raw = lane["label"] as? String ?? ""
        let accountId = lane["accountId"] as? String ?? ""
        if raw.hasSuffix(" · all models") {
            return (lanesPerAccount[accountId] ?? 0) <= 1
                ? String(raw.dropLast(" · all models".count))
                : String(raw.dropLast(" models".count))
        }
        return raw
    }

    private func compactLaneNote(_ lane: [String: Any]) -> (String, NSColor) {
        let status = lane["status"] as? String
        if (lane["resetAwaitingRefresh"] as? Bool) == true { return ("rollover due", .secondaryLabelColor) }
        if status == "error" { return ("no data", .systemRed) }
        if status == "blocked" {
            if let blockedAt = lane["blockedUntil"] as? String, let date = AppDelegate.iso.date(from: blockedAt) {
                return ("back \(clock(date)) (\(relative(date)))", .secondaryLabelColor)
            }
            return ("exhausted", .secondaryLabelColor)
        }
        let staleSuffix = (lane["stale"] as? Bool) == true ? " · stale" : ""
        if status == "credits" { return ("on credits" + staleSuffix, .secondaryLabelColor) }
        if (lane["expiring"] as? Bool) == true {
            if let expiresAtString = lane["expiresAt"] as? String, let date = AppDelegate.iso.date(from: expiresAtString) {
                return ("\(AppDelegate.expiringMark) spend in \(relative(date))" + staleSuffix, .systemOrange)
            }
            return ("\(AppDelegate.expiringMark) expiring soon" + staleSuffix, .systemOrange)
        }
        if (lane["lowRoom"] as? Bool) == true {
            let availablePct = Int((lane["availableNowPct"] as? Double ?? 0).rounded(.down))
            return ("only \(availablePct)% now · small tasks" + staleSuffix, .systemOrange)
        }
        if let pts = lane["surplusPts"] as? Int {
            if pts >= 15 { return ("spend freely" + staleSuffix, .secondaryLabelColor) }
            if pts <= -10 { return ("using faster than even pace" + staleSuffix, .secondaryLabelColor) }
            return ("on pace" + staleSuffix, .secondaryLabelColor)
        }
        return ("available" + staleSuffix, .secondaryLabelColor)
    }

    private func rebuildMenu() {
        menu.removeAllItems()
        sections = [:]
        var status = refreshing ? "Refreshing…" : "Not loaded yet"
        if let generated = snapshot?["generatedAt"] as? String, let date = AppDelegate.iso.date(from: generated), !refreshing {
            status = "Updated \(clock(date))"
        }
        menu.addItem(infoItem(text("Monitor · \(status)", monoBold, .secondaryLabelColor)))
        if let lastError {
            menu.addItem(infoItem(text("⚠ \(lastError.prefix(120))", mono, .systemRed)))
        }

        var allResetItems: [NSMenuItem] = []
        for account in accounts {
            menu.addItem(.separator())
            let label = account["label"] as? String ?? "?"
            let plan = (account["plan"] as? String).map { "  \($0)" } ?? ""
            let headline = account["headline"] as? [String: Any] ?? [:]
            let heading = NSMutableAttributedString(attributedString: text(label, monoBold, color(for: headline["level"] as? String)))
            heading.append(text(plan, mono, .secondaryLabelColor))
            var rows: [NSMenuItem] = []
            if let error = account["error"] as? String {
                let age = (account["ageMinutes"] as? Int).map { ", showing data from \($0)m ago" } ?? ""
                rows.append(infoItem(text("  ⚠ \(error.prefix(90))\(age)", mono, .systemRed)))
            }
            for window in account["windows"] as? [[String: Any]] ?? [] {
                let pct = window["remainingPct"] as? Double ?? 0
                let blockedBy = window["blockedBy"] as? String
                let dead = (window["exhausted"] as? Bool) == true || blockedBy != nil
                let line = NSMutableAttributedString(attributedString: text("  " + pad(window["label"] as? String ?? "", 20)))
                let amount = dead ? "   " + AppDelegate.skull : String(format: "%3d%%", Int(pct.rounded(.down)))
                line.append(text(bar(blockedBy == nil ? pct : 0) + " " + amount, mono, dead ? color(for: "out") : color(for: level(for: pct))))
                var reset = "  not started"
                if let blockedBy {
                    reset = "  unusable until the \(blockedBy) limit resets"
                } else if (window["resetAwaitingRefresh"] as? Bool) == true {
                    reset = "  rollover due; awaiting provider refresh"
                } else if let r = window["resetsAt"] as? String, let date = AppDelegate.iso.date(from: r) {
                    reset = "  resets \(clock(date)) (\(relative(date)))"
                }
                line.append(text(reset, mono, .secondaryLabelColor))
                rows.append(infoItem(line))
            }
            // The balance is detail: shown whenever it is known, while the pills only switch to it once the week is used up.
            if let credits = account["credits"] as? [String: Any], let balance = credits["text"] as? String {
                let reading = CreditReading(text: balance, level: credits["level"] as? String ?? "out")
                let reset = (credits["resetDate"] as? String).map { " · plan resets " + $0 } ?? ""
                rows.append(infoItem(text("  " + pad("Credit balance", 20) + reading.coinText + " left" + reset, mono, color(for: reading.level))))
                if account["provider"] as? String == "kiro" {
                    for note in account["notes"] as? [String] ?? [] {
                        rows.append(infoItem(text("  " + note, mono, .secondaryLabelColor)))
                    }
                }
            }
            if let bank = account["resetCredits"] as? [String: Any], let count = bank["availableCount"] as? Int, count > 0 {
                let stale = (account["ok"] as? Bool) == false ? " (last reported)" : ""
                rows.append(infoItem(text("  " + pad("Banked resets", 20) + "\(count) available\(stale)", mono, .secondaryLabelColor)))
            }
            // Current quota stays in the main menu; reset history and explanations live under a single footer submenu.
            var accountResetRows: [NSMenuItem] = []
            for detail in account["resetDetails"] as? [String] ?? [] {
                accountResetRows.append(infoItem(text("  " + detail, mono, .secondaryLabelColor)))
            }
            for notice in account["resetAnnouncements"] as? [[String: Any]] ?? [] {
                guard let title = notice["title"] as? String,
                      let at = notice["at"] as? String, let date = AppDelegate.iso.date(from: at),
                      let source = notice["url"] as? String else { continue }
                let item = NSMenuItem(title: "  Announced: \(title) · \(clock(date)) · open source", action: #selector(openResetSource(_:)), keyEquivalent: "")
                item.attributedTitle = text(item.title, mono, .labelColor)
                item.target = self
                item.representedObject = source
                item.toolTip = "Eligibility unverified; not used for pacing. " + source
                accountResetRows.append(item)
                accountResetRows.append(infoItem(text("  Eligibility unverified; not used for pacing", mono, .secondaryLabelColor)))
            }
            if !accountResetRows.isEmpty {
                if !allResetItems.isEmpty { allResetItems.append(.separator()) }
                allResetItems.append(infoItem(text(label, monoBold, .secondaryLabelColor)))
                allResetItems.append(contentsOf: accountResetRows)
            }
            addSection("account:\(account["id"] as? String ?? label)", heading, summary: windowSummary(account), children: rows)
        }

        let visible = lanes.filter { ($0["redundant"] as? Bool) != true }
        if !visible.isEmpty {
            menu.addItem(.separator())
            var lanesPerAccount: [String: Int] = [:]
            for lane in visible {
                let accountId = lane["accountId"] as? String ?? ""
                lanesPerAccount[accountId, default: 0] += 1
            }
            var rows: [NSMenuItem] = []
            var best = NSMutableAttributedString()
            var rank = 0
            for lane in visible {
                let status = lane["status"] as? String
                let available = status == "available"
                // A pool on credits (Codex after its week) is usable, metered against the balance: ranked, no pace.
                let usable = available || status == "credits"
                let line = NSMutableAttributedString()
                if usable {
                    rank += 1
                    line.append(text(" \(rank)  "))
                } else {
                    line.append(text(" ✗  ", mono, .systemRed))
                }
                let shortLabel = compactLaneLabel(lane, lanesPerAccount: lanesPerAccount)
                line.append(text(pad(shortLabel, 28), mono, usable ? .labelColor : .secondaryLabelColor))
                if available, let pts = lane["surplusPts"] as? Int {
                    let ptsColor: NSColor = pts >= 15 ? .systemGreen : pts <= -10 ? .systemOrange : .secondaryLabelColor
                    line.append(text(String(format: "%+4d pts  ", pts), mono, ptsColor))
                } else {
                    line.append(text(String(repeating: " ", count: 10)))
                }
                let (note, noteColor) = compactLaneNote(lane)
                line.append(text(note, mono, noteColor))
                if usable, rank == 1 {
                    best = NSMutableAttributedString(attributedString: text("1  " + shortLabel, mono, .secondaryLabelColor))
                    if available, let pts = lane["surplusPts"] as? Int { best.append(text(String(format: "  %+d pts", pts), mono, .secondaryLabelColor)) }
                }
                let rowItem = infoItem(line)
                let tip = [lane["advice"] as? String, (lane["route"] as? String).map { "Route: \($0)" }]
                    .compactMap { $0 }
                    .filter { !$0.isEmpty }
                    .joined(separator: "\n")
                if !tip.isEmpty { rowItem.toolTip = tip }
                rows.append(rowItem)
            }
            addSection("ranking", text("Where to spend next", monoBold, .secondaryLabelColor), summary: best, children: rows)
        }

        menu.addItem(.separator())
        if !allResetItems.isEmpty {
            menu.addItem(submenuItem("Reset History", children: allResetItems))
        }
        let styleSubmenu = NSMenu()
        styleSubmenu.addItem(styleItem("Full Pills", .full))
        styleSubmenu.addItem(styleItem("Compact Weekly Numbers", .compact))
        styleSubmenu.addItem(styleItem("Icon Only (Hover for Usage)", .icon))
        let styleMenuRow = NSMenuItem(title: "Menu Bar Style", action: nil, keyEquivalent: "")
        styleMenuRow.submenu = styleSubmenu
        menu.addItem(styleMenuRow)
        let hideHerdrItem = NSMenuItem(title: "Hide When Using Herdr", action: #selector(toggleHideWhenHerdrActive), keyEquivalent: "")
        hideHerdrItem.target = self
        hideHerdrItem.state = hideWhenHerdrActive ? .on : .off
        menu.addItem(hideHerdrItem)
        menu.addItem(submenuItem("Display Help", children: [
            infoItem(text("Menu bar: 5-hour % · weekly % + time to rollover")),
            infoItem(text("🪙 Remaining ChatGPT credits after weekly quota")),
            infoItem(text("☠ Used up for the week · ⏳ Spend before rollover")),
            infoItem(text("G: Gemini · C: Claude & GPT-OSS")),
            infoItem(text("Double-click the bar to cycle Full / Compact / Icon")),
        ]))
        menu.addItem(actionItem("Refresh Now", #selector(refreshNow), "r"))
        menu.addItem(actionItem("Open Live View in Terminal", #selector(openWatch), "t"))
        menu.addItem(actionItem("Edit Config…", #selector(openConfig), ","))
        menu.addItem(actionItem("Quit Monitor", #selector(quit), "q"))
    }

    // MARK: - Actions

    @objc private func noop() {}

    @objc private func refreshNow() { refresh(force: true) }

    /// Single click opens the menu once the double-click interval has passed; a double-click cycles the bar style
    /// (Full Pills → Compact Numbers → Icon Only). Right-click opens the menu at once.
    @objc private func statusClicked() {
        pendingMenuOpen?.cancel()
        pendingMenuOpen = nil
        guard let event = NSApp.currentEvent, event.type != .rightMouseUp else { return openMenu() }
        if event.clickCount >= 2 { return cycleBarStyle() }
        let open = DispatchWorkItem { [weak self] in self?.openMenu() }
        pendingMenuOpen = open
        DispatchQueue.main.asyncAfter(deadline: .now() + NSEvent.doubleClickInterval, execute: open)
    }

    private func openMenu() {
        pendingMenuOpen = nil
        statusItem.menu = menu
        statusItem.button?.performClick(nil)  // tracks the menu until it closes
        statusItem.menu = nil
    }

    private func applyBarStyle(_ style: BarStyle) {
        barStyle = style
        UserDefaults.standard.set(style.rawValue, forKey: "barStyle")
        UserDefaults.standard.set(style == .compact, forKey: "compactBar")
        updateTitle()
        rebuildMenu()
    }

    @objc private func cycleBarStyle() {
        applyBarStyle(barStyle.next)
    }

    @objc private func selectBarStyle(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String, let style = BarStyle(rawValue: raw) else { return }
        applyBarStyle(style)
    }

    @objc private func toggleHideWhenHerdrActive() {
        hideWhenHerdrActive.toggle()
        UserDefaults.standard.set(hideWhenHerdrActive, forKey: "hideWhenHerdrActive")
        updateStatusItemVisibility()
        rebuildMenu()
    }

    @objc private func openWatch() {
        let script = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("monitor-watch.command")
        let body = "#!/bin/sh\nclear\nexec '\(command)' watch\n"
        do {
            try body.write(to: script, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)
            NSWorkspace.shared.open(script)
        } catch {
            lastError = "could not open Terminal: \(error.localizedDescription)"
            rebuildMenu()
        }
    }

    @objc private func openResetSource(_ sender: NSMenuItem) {
        guard let source = sender.representedObject as? String,
              let url = URL(string: source), url.scheme == "https" else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func openConfig() {
        let config = URL(fileURLWithPath: NSHomeDirectory() + "/.config/monitor/config.json")
        NSWorkspace.shared.open(config)
    }

    @objc private func quit() { NSApp.terminate(nil) }

    /// `MonitorBar --dump-menu [--collapse all|key,key]`: load once, print the title and the visible menu as text, exit.
    /// For checking output without clicking. `--collapse` replaces the saved collapsed sections for this run only.
    func dumpMenu(collapse: String?) {
        switch AppDelegate.run(command, ["json"]) {
        case .success(let data): snapshot = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        case .failure(let err): lastError = err.message
        }
        if let collapse {
            collapsed = collapse == "all"
                ? Set(accounts.map { "account:\($0["id"] as? String ?? $0["label"] as? String ?? "")" } + ["ranking"])
                : Set(collapse.split(separator: ",").map(String.init))
        }
        updateTitle()
        rebuildMenu()
        print("TITLE: " + barSummary(barModel()))
        for item in menu.items where !item.isHidden { print(item.isSeparatorItem ? "────" : item.title) }
    }
}

if let index = CommandLine.arguments.firstIndex(of: "--render-title"), index + 1 < CommandLine.arguments.count {
    let style: BarStyle = CommandLine.arguments.contains("--icon")
        ? .icon
        : CommandLine.arguments.contains("--compact") ? .compact : .full
    AppDelegate().renderTitle(to: CommandLine.arguments[index + 1], light: CommandLine.arguments.contains("--light"), style: style)
    exit(0)
}

if CommandLine.arguments.contains("--dump-menu") {
    let delegate = AppDelegate()
    let args = CommandLine.arguments
    let collapse = args.firstIndex(of: "--collapse").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
    delegate.dumpMenu(collapse: collapse)
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
