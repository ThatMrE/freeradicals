import ManagedSettings

/// The buttons on the system shield.
///
/// Separate from ShieldConfiguration, which draws it: an app extension declares
/// one NSExtensionPointIdentifier, and shield *configuration* and shield
/// *action* are two different extension points. One target cannot be both, so
/// this is its own target with its own bundle.
///
/// An extension cannot host a compose box — it is too limited, deliberately —
/// so the primary button defers.
///
/// What `.defer` does *not* do is open this app. A shield's button cannot
/// launch an app at all; the response only tells the system how to treat the
/// action it was given. So the real iOS flow has a manual step Android does
/// not: shield, defer, the user opens Free Radicals themselves, writes,
/// publishes, and the shield lowers. An earlier version of this comment said
/// deferring "sends the user into Free Radicals", which was wishful.
///
/// Unverified on hardware, like everything else in this port: the claim above
/// comes from Apple's own API semantics and developer reports, not from a
/// device here.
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
