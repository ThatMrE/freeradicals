import DeviceActivity
import ManagedSettings

/// Closes the window on time, with nothing else running.
///
/// This is the piece that makes the iOS port honest: the timer does not depend
/// on the app being alive, or on JavaScript, or on the user coming back. iOS
/// wakes this extension at the scheduled end and the shield goes straight back
/// up.
class GateMonitorExtension: DeviceActivityMonitor {

    private let store = ManagedSettingsStore()

    override func intervalDidEnd(for activity: DeviceActivityName) {
        super.intervalDidEnd(for: activity)

        // Keep the user's phone-wide setting; only the window has ended.
        let deviceGate = GateState.load().deviceGate
        GateState(status: "locked", unlockedUntil: 0, deviceGate: deviceGate).save()

        // The same raise the app uses. Re-raising differently from the app is
        // how a window ends with the wrong shield, or none.
        Shield.raise(store, deviceGate: deviceGate)
    }
}
