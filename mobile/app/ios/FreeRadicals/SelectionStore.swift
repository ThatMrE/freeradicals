import FamilyControls
import Foundation

/// The chosen apps, shared with the extensions through the App Group.
///
/// Its own file because the DeviceActivityMonitor extension needs it to put the
/// shield back, and the extension cannot take GateBridge.swift: that file is a
/// React Native module, built against RCTPromise types and UIApplication, which
/// an app extension has no business linking. A shared read model has to live
/// somewhere both targets can compile.
///
/// iOS never tells the app which apps were chosen — the selection is a set of
/// opaque tokens, encodable but not readable. That is why the shared platform
/// registry is only a default to seed the picker with on iOS, and not a list
/// the app applies itself the way Android does with package names.
enum SelectionStore {
    private static let key = "selection"

    static func load() -> FamilyActivitySelection? {
        guard let data = GateState.suite.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(FamilyActivitySelection.self, from: data)
    }

    static func save(_ selection: FamilyActivitySelection) {
        if let data = try? JSONEncoder().encode(selection) {
            GateState.suite.set(data, forKey: key)
        }
    }
}
