import Foundation

/// The gate state, as native code sees it.
///
/// Written by JavaScript through `GateBridge`, read by the app and by both
/// Screen Time extensions — which run in their own processes, when no
/// JavaScript is alive. The App Group is what makes that sharing possible.
///
/// An open window is an absolute timestamp rather than a duration, so a reader
/// needs no clock of its own and no coordination: compare and act.
struct GateState: Codable {
    let status: String        // "locked" | "pending" | "unlocked"
    let unlockedUntil: Double // epoch milliseconds; 0 whenever the feed is shut
    let deviceGate: Bool      // whether the phone-wide gate is on

    var isOpen: Bool { Date().timeIntervalSince1970 * 1000 < unlockedUntil }

    init(status: String, unlockedUntil: Double, deviceGate: Bool = false) {
        self.status = status
        self.unlockedUntil = unlockedUntil
        self.deviceGate = deviceGate
    }

    /// Written by hand because Swift's synthesized decoder does **not** fall
    /// back on a property's default value: a payload without `deviceGate` would
    /// throw keyNotFound, `load()`'s `try?` would swallow it, and a state
    /// written by an older build would come back as a fresh locked gate —
    /// silently dropping a window the user had already paid for.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = try c.decode(String.self, forKey: .status)
        unlockedUntil = try c.decode(Double.self, forKey: .unlockedUntil)
        deviceGate = try c.decodeIfPresent(Bool.self, forKey: .deviceGate) ?? false
    }

    private enum CodingKeys: String, CodingKey {
        case status, unlockedUntil, deviceGate
    }

    static let appGroup = "group.com.freeradicals"
    static let key = "gate"

    static var suite: UserDefaults {
        UserDefaults(suiteName: appGroup) ?? .standard
    }

    static func load() -> GateState {
        guard let data = suite.data(forKey: key),
              let state = try? JSONDecoder().decode(GateState.self, from: data)
        else { return GateState(status: "locked", unlockedUntil: 0, deviceGate: false) }
        return state
    }

    func save() {
        if let data = try? JSONEncoder().encode(self) {
            Self.suite.set(data, forKey: Self.key)
        }
    }
}
