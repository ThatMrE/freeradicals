import ManagedSettings

/// Raising and lowering the shield, in one place.
///
/// The app and the monitor extension both do this, in separate processes, and
/// they must agree exactly — the extension is what re-raises the shield when a
/// window ends with no app and no JavaScript alive. Two copies of the rule is
/// how they drift, and a drift here means a shield that stays down.
///
/// ## The phone-wide gate on iOS, and what it is not
///
/// There is no iOS equivalent of gating the unlock. Nothing may precede the
/// passcode, and `ShieldAction` cannot launch an app — so even a shield that
/// covered everything could not hand someone back to the composer. The closest
/// honest thing is a *broad* shield: every app category and every web category,
/// raised at once, which is what Apple's own guidance points at for "block
/// everything" and is as far as the API goes.
///
/// Two consequences worth stating rather than discovering:
///
/// 1. **It is broad, not total.** Apps the user has put in Screen Time's
///    "Always Allowed" list are not caught by a category shield. Phone and
///    Messages generally stay reachable, which is the right default for a
///    phone, but it does mean "everything" overstates it.
/// 2. **That gap is also the escape hatch.** Because Always Allowed escapes the
///    shield, putting Free Radicals there is what keeps the composer reachable
///    while the gate is up. Without it the gate can shield the only app that
///    lifts it. `.all(except:)` is not used for this: the app never learns its
///    own token (tokens come only from the picker), and developers report
///    exceptions being shielded anyway with a generic "Restricted" screen.
enum Shield {

    /// Shut the gate: broad when the phone-wide gate is on, otherwise just the
    /// apps the user picked.
    static func raise(_ store: ManagedSettingsStore, deviceGate: Bool) {
        if deviceGate {
            store.shield.applicationCategories = .all()
            store.shield.webDomainCategories = .all()
            // Cleared, because a selection left behind would survive the user
            // turning the phone-wide gate off again.
            store.shield.applications = nil
            return
        }

        guard let selection = SelectionStore.load() else { return }
        store.shield.applications = selection.applicationTokens
        store.shield.applicationCategories = .specific(selection.categoryTokens)
        store.shield.webDomainCategories = nil
    }

    /// Open the window. Every field the raise may have set has to be cleared,
    /// not just the one this process happens to remember setting: the other
    /// process may have raised it.
    static func lower(_ store: ManagedSettingsStore) {
        store.shield.applications = nil
        store.shield.applicationCategories = nil
        store.shield.webDomainCategories = nil
    }
}
