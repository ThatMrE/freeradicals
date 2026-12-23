import ManagedSettings

/// The buttons on the system shield.
///
/// Separate from ShieldConfiguration, which draws it: an app extension declares
/// one NSExtensionPointIdentifier, and shield *configuration* and shield
/// *action* are two different extension points. One target cannot be both, so
/// this is its own target with its own bundle.
///
/// An extension cannot host a compose box — it is too limited, deliberately —
/// so the primary button defers, which sends the user into Free Radicals where
/// the block screen is waiting. That is the whole flow on iOS: shield, defer,
/// write, publish, shield lowers.
class ShieldActionExtension: ShieldActionDelegate {

    /// The token says which app or category was shielded. Nothing here needs to
    /// know: both buttons mean the same thing whatever was blocked, and the
    /// gate state they act on is per-device, not per-app.
    private func respond(to action: ShieldAction,
                         with completionHandler: @escaping (ShieldActionResponse) -> Void) {
        switch action {
        case .primaryButtonPressed:
            completionHandler(.defer)
        case .secondaryButtonPressed:
            completionHandler(.close)
        @unknown default:
            completionHandler(.close)
        }
    }

    override func handle(action: ShieldAction,
                         for application: ApplicationToken,
                         completionHandler: @escaping (ShieldActionResponse) -> Void) {
        respond(to: action, with: completionHandler)
    }

    override func handle(action: ShieldAction,
                         for webDomain: WebDomainToken,
                         completionHandler: @escaping (ShieldActionResponse) -> Void) {
        respond(to: action, with: completionHandler)
    }

    override func handle(action: ShieldAction,
                         for category: ActivityCategoryToken,
                         completionHandler: @escaping (ShieldActionResponse) -> Void) {
        respond(to: action, with: completionHandler)
    }
}
