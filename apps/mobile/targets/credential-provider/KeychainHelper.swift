import Foundation
import LocalAuthentication
import Security
import os.log

private let keychainLog = OSLog(subsystem: "com.keykeykey.app.credential-provider", category: "keychain")

// Two item shapes live in the shared keychain group:
//
// - **Biometric DEK** is written by `AppGroupPathModule.saveBiometricDEK`
//   with the Bitwarden-style shape — plain-String account "biometric_dek",
//   no service, no generic — protected ONLY by a SecAccessControl of
//   (.biometryCurrentSet, kSecAttrAccessibleWhenUnlockedThisDeviceOnly).
//   kSecAttrAccessible is not set separately: the access control carries
//   the protection class. Read via `readBiometricDEK()`, which raises the
//   Face ID / Touch ID prompt.
//
// - All other items the appex reads (vault_header, pin_data, pin_attempts,
//   biometric_enabled) are written by the main app through
//   expo-secure-store and therefore use its shape:
//     kSecAttrService   = "app:no-auth" (default) or "app:auth"
//     kSecAttrAccount   = Data(key.utf8)
//     kSecAttrGeneric   = Data(key.utf8)
//   A query from the appex must match that shape exactly or
//   SecItemCopyMatching returns errSecItemNotFound. The queries below
//   deliberately omit kSecAttrAccessible, so they match an item whatever
//   its protection class: pin_data, pin_attempts and biometric_enabled are
//   WhenUnlockedThisDeviceOnly, vault_header is WhenUnlocked (see
//   DEVICE_ONLY_OPTIONS in apps/mobile/lib/storage.ts). The protection
//   class does not affect access-group sharing.
//
// The appex is entitled to the shared group only. Its deletes therefore
// cannot reach a legacy copy that pre-shared-group builds of the main app
// left in the main app's bundle-ID group; the main app's `loadPinData`
// purges such a copy instead of copying it forward after a PIN lockout.
struct KeychainHelper {
    static let accessGroup: String = {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "KeychainAccessGroup") as? String else {
            fatalError("KeychainAccessGroup not configured in Info.plist")
        }
        return group
    }()

    private static let serviceNoAuth = "app:no-auth"
    private static let serviceAuth = "app:auth"

    // Keys must match apps/mobile/lib/storage.ts.
    static let vaultHeaderKey = "vault_header"
    static let biometricDEKKey = "biometric_dek"
    static let biometricEnabledFlagKey = "biometric_enabled"
    static let pinDataKey = "pin_data"

    // expo-secure-store shape for non-DEK items.
    private static func secureStoreQuery(key: String, requireAuth: Bool) -> [String: Any] {
        let encodedKey = Data(key.utf8)
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: requireAuth ? serviceAuth : serviceNoAuth,
            kSecAttrGeneric as String: encodedKey,
            kSecAttrAccount as String: encodedKey,
            kSecAttrAccessGroup as String: accessGroup,
        ]
    }

    // Bitwarden-style shape for the biometric DEK only.
    private static func biometricDEKQuery() -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: biometricDEKKey,
            kSecAttrAccessGroup as String: accessGroup,
        ]
    }

    // "Is biometric unlock configured?" probe that never triggers biometry.
    //
    // SecItemCopyMatching on the ACL-protected DEK can't answer this — when
    // `kSecUseAuthenticationUISkip` is set, iOS deliberately OMITS ACL
    // items from the result set (returns errSecItemNotFound) instead of
    // reporting that they exist but require auth. Proven on-device: a
    // follow-up SecItemAdd returned errSecDuplicateItem, i.e. the DEK was
    // there the whole time.
    //
    // The main app mirrors its intent in a plain expo-secure-store flag
    // `biometric_enabled` (written in `lib/storage.ts` via
    // `setBiometricEnabledFlag`). That flag has no auth gate and lives in
    // the same shared access group, so we can read it from the appex to
    // decide whether to surface the biometric unlock path.
    static func isBiometricConfigured() -> Bool {
        guard let data = read(key: biometricEnabledFlagKey, requireAuth: false),
              let value = String(data: data, encoding: .utf8) else {
            return false
        }
        return value == "true"
    }

    // Read the biometric DEK. iOS will present the Face ID / Touch ID
    // prompt automatically because the item carries an
    // accessControl(.biometryCurrentSet). Passing an LAContext only lets us
    // customise the prompt copy; it is not required for the prompt to fire.
    // On failure the OSStatus is returned so the caller can tell a cancelled
    // or failed prompt (worth retrying) from a missing item (not).
    static func readBiometricDEK() -> (data: Data?, status: OSStatus) {
        let context = LAContext()
        context.localizedReason = "Unlock KeyKeyKey"
        var query = biometricDEKQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecUseAuthenticationContext as String] = context
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else {
            os_log("readBiometricDEK status=%d", log: keychainLog, type: .error, Int(status))
            return (nil, status)
        }
        return (result as? Data, status)
    }

    // Existence check for non-DEK keychain items (PIN, vault header).
    static func exists(key: String, requireAuth: Bool = false) -> Bool {
        var query = secureStoreQuery(key: key, requireAuth: requireAuth)
        query[kSecReturnAttributes as String] = true
        query[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUISkip
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    // Read non-DEK keychain items.
    static func read(key: String, requireAuth: Bool = false) -> Data? {
        var query = secureStoreQuery(key: key, requireAuth: requireAuth)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else { return nil }
        return result as? Data
    }

    // Write a non-DEK keychain item (e.g. PIN attempts counter). The
    // appex-owned keys that round-trip back to the main app still use the
    // expo-secure-store shape so both sides agree.
    @discardableResult
    static func write(key: String, data: Data, requireAuth: Bool = false) -> Bool {
        delete(key: key, requireAuth: requireAuth)
        var query = secureStoreQuery(key: key, requireAuth: requireAuth)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    static func delete(key: String, requireAuth: Bool = false) {
        let query = secureStoreQuery(key: key, requireAuth: requireAuth)
        SecItemDelete(query as CFDictionary)
    }
}
