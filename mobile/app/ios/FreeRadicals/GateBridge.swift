import DeviceActivity
import FamilyControls
import ManagedSettings
import SwiftUI

/// The native module. Mirrors the Android one method for method, because both
/// implement the same contract in mobile/bridge/nativeMirror.js.
///
/// iOS cannot draw over another app — no third-party app can — so enforcement
/// here is Screen Time: FamilyControls for authorization, a user-driven picker
/// for which apps, ManagedSettings to raise the shield, and DeviceActivity to
/// lower and re-raise it on schedule.
@objc(FreeRadicals)
class GateBridge: NSObject {

    private let store = ManagedSettingsStore()
    private let center = DeviceActivityCenter()
    private static let window = DeviceActivityName("freeradicals.window")

    /// Called from mobile/bridge/nativeMirror.js on every state change.
    @objc(setGateState:)
    func setGateState(_ state: NSDictionary) {
        let status = state["status"] as? String ?? "locked"
        let until = state["unlockedUntil"] as? Double ?? 0

        // The phone-wide setting is the user's, not this update's: carry it
        // forward rather than letting every state change reset it to false.
        let next = GateState(status: status,
                             unlockedUntil: until,
                             deviceGate: GateState.load().deviceGate)
        next.save()
        apply(next)
    }

    /// Turn the phone-wide gate on or off.
    ///
    /// Mirrors Android's method of the same name, with one difference the UI has
    /// to say out loud: there is no roomId, because nothing on iOS can send
    /// through Beeper. Android's gate is bought with a message that provably
    /// left; this one is bought with having written.
    @objc(setDeviceGate:roomId:)
    func setDeviceGate(_ enabled: Bool, roomId: NSString?) {
        let current = GateState.load()
        let next = GateState(status: current.status,
                             unlockedUntil: current.unlockedUntil,
                             deviceGate: enabled)
        next.save()
        apply(next)
    }

    /// The phone-wide gate's own state.
    ///
    /// Without this the settings toggle would start at false every launch and
    /// show the gate as off while it was on — inviting someone to "turn it on"
    /// and actually turn it off.
    @objc(getDeviceGate:rejecter:)
    func getDeviceGate(_ resolve: @escaping RCTPromiseResolveBlock,
                       rejecter reject: @escaping RCTPromiseRejectBlock) {
        // roomId is always null: nothing on iOS can send through Beeper. It is
        // returned anyway so one JS shape serves both platforms.
        resolve(["enabled": GateState.load().deviceGate, "roomId": NSNull()])
    }

    /// Raise or lower the shield, and schedule the re-raise.
    private func apply(_ state: GateState) {
        if state.isOpen {
            Shield.lower(store)
            scheduleRelock(at: state.unlockedUntil)
        } else {
            Shield.raise(store, deviceGate: state.deviceGate)
            center.stopMonitoring([Self.window])
        }
    }

    /// The window must close on time whether or not the app ever runs again.
    private func scheduleRelock(at unlockedUntil: Double) {
        let end = Date(timeIntervalSince1970: unlockedUntil / 1000)
        guard end > Date() else { return }

        let calendar = Calendar.current
        let schedule = DeviceActivitySchedule(
            intervalStart: calendar.dateComponents([.hour, .minute, .second], from: Date()),
            intervalEnd: calendar.dateComponents([.hour, .minute, .second], from: end),
            repeats: false
        )
        try? center.startMonitoring(Self.window, during: schedule)
    }

    @objc(isAuthorized:rejecter:)
    func isAuthorized(_ resolve: @escaping RCTPromiseResolveBlock,
                      rejecter reject: @escaping RCTPromiseRejectBlock) {
        resolve(AuthorizationCenter.shared.authorizationStatus == .approved)
    }

    @objc(requestAuthorization:rejecter:)
    func requestAuthorization(_ resolve: @escaping RCTPromiseResolveBlock,
                              rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                try await AuthorizationCenter.shared.requestAuthorization(for: .individual)
                resolve(true)
            } catch {
                // Denial is an ordinary outcome, not an error to throw at JS:
                // the settings screen reports it and offers the button again.
                resolve(false)
            }
        }
    }

    /// iOS never tells the app which apps were chosen — the selection is a set
    /// of opaque tokens. This is why the shared platform registry is only a
    /// *default* to seed the picker with on iOS, and not a list the app applies
    /// itself the way Android does with package names.
    @objc
    func presentAppPicker() {
        DispatchQueue.main.async {
            guard let root = UIApplication.shared.connectedScenes
                .compactMap({ ($0 as? UIWindowScene)?.keyWindow })
                .first?.rootViewController else { return }

            let picker = UIHostingController(rootView: AppPickerView())
            root.present(picker, animated: true)
        }
    }

    @objc
    static func requiresMainQueueSetup() -> Bool { false }
}

/// The system picker, wrapped so UIKit can present it.
struct AppPickerView: View {
    @State private var selection = SelectionStore.load() ?? FamilyActivitySelection()

    var body: some View {
        FamilyActivityPicker(selection: $selection)
            .onChange(of: selection) { _, new in SelectionStore.save(new) }
    }
}
