import Foundation

enum VaultAccessError: Error {
    case databaseNotFound
    case databaseCorrupted(String)
    case emptyVault
    /// DB has encrypted items but none of them decrypt with the DEK we got
    /// from unlock. This means the user's PIN / biometric wrapping is out of
    /// sync with the current vault DEK — typically after a cloud restore
    /// that rotated the DEK without clearing quick-unlock. User needs to
    /// unlock the main app with master password (which re-derives the
    /// correct DEK) and re-enable PIN / biometric from Settings.
    case dekMismatch
}

struct VaultAccess {
    struct MatchedCredential {
        let id: String
        let name: String
        let username: String
        let password: String
        let url: String?
        let appIdentifiers: [String]
        /// Raw `otpauth://` URI when the credential carries a TOTP secret.
        /// Stays in memory only as long as the matched-credential struct does.
        let totp: String?
        /// True when the credential's URL or appIdentifiers match the
        /// currently-requested service. The picker surfaces matches on top.
        let isMatch: Bool
    }

    enum AuthMethod {
        case biometric
        case pin
        case masterPassword
    }

    static func availableAuthMethod() -> AuthMethod {
        if KeychainHelper.isBiometricConfigured() {
            return .biometric
        }
        if KeychainHelper.exists(key: KeychainHelper.pinDataKey) {
            return .pin
        }
        return .masterPassword
    }

    enum BiometricUnlockResult {
        case success(Data)
        /// The user cancelled the prompt or Face ID did not match. Trying
        /// again can succeed.
        case retryable
        /// The stored key is older than the 14-day limit (same limit as
        /// `MAX_DEK_AGE_MS` in packages/core/src/biometric/dek-payload.ts).
        /// It has to be turned on again in the main app.
        case expired
        /// No usable key: missing (e.g. a backup restored onto a new phone
        /// brings neither the device-only key nor, since the L3 fix, the
        /// flag), invalidated by a biometry change, or corrupt. Retrying
        /// cannot help.
        case unavailable
    }

    static func unlockWithBiometric() -> BiometricUnlockResult {
        // The biometric DEK keychain item carries its own ACL
        // (.biometryCurrentSet) — SecItemCopyMatching raises the Face ID /
        // Touch ID prompt automatically. No LAContext dance at the API
        // boundary.
        let read = KeychainHelper.readBiometricDEK()
        guard let dekData = read.data else {
            switch read.status {
            case errSecUserCanceled, errSecAuthFailed:
                return .retryable
            default:
                return .unavailable
            }
        }
        guard let json = try? JSONSerialization.jsonObject(with: dekData) as? [String: String],
              let dekBase64 = json["dek"],
              let dek = Data(base64Encoded: dekBase64) else {
            return .unavailable
        }
        if let savedAt = json["savedAt"],
           let savedDate = ISO8601DateFormatter().date(from: savedAt),
           Date().timeIntervalSince(savedDate) > 14 * 24 * 60 * 60 {
            var mutableDek = dek
            mutableDek.resetBytes(in: 0..<mutableDek.count)
            return .expired
        }
        var mutableDekData = dekData
        mutableDekData.resetBytes(in: 0..<mutableDekData.count)
        return .success(dek)
    }

    /// Decrypt vault credentials and return those matching the given app identifier or domain.
    ///
    /// - Parameters:
    ///   - appIdentifier: Optional bundle/app identifier to match against (e.g. "com.github.ios").
    ///   - domain: Optional domain or URL to match against (e.g. "github.com").
    ///   - dek: The 32-byte Data Encryption Key used to decrypt vault items.
    /// - Returns: An array of matching `MatchedCredential` values.
    static func findCredentials(
        appIdentifier: String?,
        domain: String?,
        dek: Data
    ) -> [MatchedCredential] {
        return (try? findCredentialsWithError(
            appIdentifier: appIdentifier,
            domain: domain,
            dek: dek
        )) ?? []
    }

    /// Decrypt and return every credential in the vault, tagging each with
    /// whether it matches the current service identifiers. The picker uses
    /// this to render a full searchable list with matches surfaced first —
    /// so the user can pick or search for any credential after unlock even
    /// when the form doesn't map to a stored item.
    static func listCredentials(
        appIdentifier: String?,
        domain: String?,
        dek: Data
    ) -> [MatchedCredential] {
        return (try? listCredentialsWithError(
            appIdentifier: appIdentifier,
            domain: domain,
            dek: dek
        )) ?? []
    }

    static func listCredentialsWithError(
        appIdentifier: String?,
        domain: String?,
        dek: Data
    ) throws -> [MatchedCredential] {
        let items: [EncryptedItem]
        do {
            items = try readCredentials()
        } catch DatabaseError.notFound {
            throw VaultAccessError.databaseNotFound
        } catch DatabaseError.openFailed(let msg) {
            throw VaultAccessError.databaseCorrupted("open: \(msg)")
        } catch DatabaseError.queryFailed(let msg) {
            throw VaultAccessError.databaseCorrupted("query: \(msg)")
        } catch {
            throw VaultAccessError.databaseCorrupted(error.localizedDescription)
        }

        let crypto = CryptoBridge()
        var out: [MatchedCredential] = []
        // Track decrypt attempts to distinguish "empty vault" from
        // "DEK doesn't match any encrypted item" (stale PIN/biometric after
        // cloud restore).
        var decryptAttempts = 0
        var decryptFailures = 0

        for item in items {
            guard let encryptedData = Data(base64Encoded: item.encryptedDataBase64) else {
                continue
            }
            decryptAttempts += 1
            guard var decryptedData = try? crypto.decrypt(encryptedData, key: dek) else {
                decryptFailures += 1
                continue
            }
            defer { decryptedData.resetBytes(in: 0..<decryptedData.count) }

            guard let json = try? JSONSerialization.jsonObject(with: decryptedData) as? [String: Any],
                  let name = json["name"] as? String,
                  let username = json["username"] as? String,
                  let password = json["password"] as? String else {
                continue
            }

            let url = json["url"] as? String
            let credAppIdentifiers = json["appIdentifiers"] as? [String] ?? []
            let totp = json["totp"] as? String

            var isMatch = false
            if let appIdentifier = appIdentifier,
               matchesByAppIdentifier(credential: credAppIdentifiers, query: appIdentifier) {
                isMatch = true
            }
            if !isMatch, let domain = domain,
               matchesByDomain(credentialURL: url, queryDomain: domain) {
                isMatch = true
            }

            out.append(MatchedCredential(
                id: item.id,
                name: name,
                username: username,
                password: password,
                url: url,
                appIdentifiers: credAppIdentifiers,
                totp: totp,
                isMatch: isMatch
            ))
        }

        // If the DB had encrypted items and every one of them failed to
        // decrypt, the DEK we got from the keychain (PIN-unwrapped or
        // biometric-unwrapped) doesn't match the DEK the vault was encrypted
        // with. Surface a dedicated error so the UI can tell the user to
        // re-enable quick-unlock, instead of a silent "Your vault is empty".
        if decryptAttempts > 0 && decryptFailures == decryptAttempts {
            throw VaultAccessError.dekMismatch
        }

        // Matches first, then alphabetical within each group.
        return out.sorted { a, b in
            if a.isMatch != b.isMatch { return a.isMatch && !b.isMatch }
            let aKey = a.name.lowercased()
            let bKey = b.name.lowercased()
            if aKey != bKey { return aKey < bKey }
            return a.username.lowercased() < b.username.lowercased()
        }
    }

    /// Decrypt vault credentials and return those matching the given app identifier or domain.
    /// Unlike `findCredentials`, this variant throws detailed errors for UI reporting.
    ///
    /// - Parameters:
    ///   - appIdentifier: Optional bundle/app identifier to match against.
    ///   - domain: Optional domain or URL to match against.
    ///   - dek: The 32-byte Data Encryption Key.
    /// - Returns: An array of matching `MatchedCredential` values.
    /// - Throws: `VaultAccessError` if the database is missing, corrupted, or empty.
    static func findCredentialsWithError(
        appIdentifier: String?,
        domain: String?,
        dek: Data
    ) throws -> [MatchedCredential] {
        let items: [EncryptedItem]
        do {
            items = try readCredentials()
        } catch DatabaseError.notFound {
            throw VaultAccessError.databaseNotFound
        } catch {
            throw VaultAccessError.databaseCorrupted(error.localizedDescription)
        }

        guard !items.isEmpty else {
            throw VaultAccessError.emptyVault
        }

        let crypto = CryptoBridge()
        var matched: [MatchedCredential] = []

        for item in items {
            guard let encryptedData = Data(base64Encoded: item.encryptedDataBase64) else {
                continue
            }

            guard var decryptedData = try? crypto.decrypt(encryptedData, key: dek) else {
                continue
            }

            defer {
                decryptedData.resetBytes(in: 0..<decryptedData.count)
            }

            guard let json = try? JSONSerialization.jsonObject(with: decryptedData) as? [String: Any],
                  let name = json["name"] as? String,
                  let username = json["username"] as? String,
                  let password = json["password"] as? String else {
                continue
            }

            let url = json["url"] as? String
            let credAppIdentifiers = json["appIdentifiers"] as? [String] ?? []
            let totp = json["totp"] as? String

            var isMatch = false

            if let appIdentifier = appIdentifier {
                isMatch = matchesByAppIdentifier(
                    credential: credAppIdentifiers,
                    query: appIdentifier
                )
            }

            if !isMatch, let domain = domain {
                isMatch = matchesByDomain(credentialURL: url, queryDomain: domain)
            }

            if isMatch {
                // Note: MatchedCredential.password is a Swift String, which is immutable
                // and cannot be zeroed. Passwords remain in memory until the struct is
                // deallocated. This is acceptable for Phase 2 since the extension process
                // terminates shortly after use. Phase 3 should consider using Data instead
                // of String for password fields to enable explicit zeroing.
                matched.append(MatchedCredential(
                    id: item.id,
                    name: name,
                    username: username,
                    password: password,
                    url: url,
                    appIdentifiers: credAppIdentifiers,
                    totp: totp,
                    isMatch: true
                ))
            }
        }

        return matched
    }

    // TODO: Implement when SQLite write access is available
    static func associateAppIdentifier(credentialId: String, appIdentifier: String, dek: Data) -> Bool {
        return false
    }
}
