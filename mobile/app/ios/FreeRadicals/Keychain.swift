import Foundation
import Security

/// Where OAuth tokens live on iOS.
///
/// The counterpart to SecureStore.kt. `UserDefaults` is the wrong home for a
/// credential — it is a plist in the app container, included in unencrypted
/// backups — so tokens go in the keychain, which is encrypted by the system
/// and tied to this app.
///
/// ## The accessibility choice matters
///
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`:
///
/// - *AfterFirstUnlock* rather than *WhenUnlocked*, because the DeviceActivity
///   monitor extension can be woken while the phone is locked, and an item
///   that is unreadable then would make the gate fail at exactly the moment it
///   is supposed to act.
/// - *ThisDeviceOnly* so the token is never carried into an iCloud keychain
///   backup and restored onto another device. Someone's social credential
///   should not travel to a new phone silently; reconnecting is cheap, and a
///   token that quietly follows a restore is a credential nobody remembers
///   granting.
enum Keychain {
    /// Namespaces these items so they cannot collide with anything else.
    private static let service = "com.freeradicals.tokens"

    private static func query(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
    }

    /// The stored string, or nil when absent.
    static func get(_ key: String) -> String? {
        var q = query(key)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Store a string, replacing whatever was there.
    ///
    /// SecItemAdd fails with errSecDuplicateItem rather than overwriting, so an
    /// existing item is updated instead. Getting this wrong would mean a
    /// rotated refresh token silently never replacing the spent one.
    @discardableResult
    static func set(_ key: String, _ value: String) -> Bool {
        guard let data = value.data(using: .utf8) else { return false }

        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]

        let updated = SecItemUpdate(query(key) as CFDictionary, attributes as CFDictionary)
        if updated == errSecSuccess { return true }

        if updated == errSecItemNotFound {
            var fresh = query(key)
            fresh.merge(attributes) { current, _ in current }
            return SecItemAdd(fresh as CFDictionary, nil) == errSecSuccess
        }
        return false
    }

    /// Forget a stored string. Absent counts as removed.
    @discardableResult
    static func remove(_ key: String) -> Bool {
        let status = SecItemDelete(query(key) as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
