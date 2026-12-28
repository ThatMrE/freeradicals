package com.freeradicals

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Where OAuth tokens live on Android.
 *
 * docs/CONNECTING-ACCOUNTS.md put it plainly: "An access token for a social
 * account is a credential with real reach, and `chrome.storage.local` is not a
 * keychain." The same is true of ordinary SharedPreferences, which is a
 * plaintext XML file under /data/data — unreadable by other apps on a healthy
 * device, and perfectly readable from a backup, an ADB pull on a rooted phone,
 * or anyone holding the unlocked handset.
 *
 * EncryptedSharedPreferences encrypts both keys and values with a master key
 * held in the Android keystore, which is hardware-backed where the device has a
 * secure element. The token is then not recoverable from the file alone.
 *
 * ## Failing closed
 *
 * If the encrypted store cannot be opened, this does NOT fall back to plain
 * preferences. A silent downgrade would put someone's social credentials in
 * cleartext precisely on the devices where something is already wrong, and
 * nobody would be told. A read fails instead, the connection reads as absent,
 * and the user is asked to connect again — which is recoverable, where a
 * leaked token is not.
 */
object SecureStore {
    private const val FILE = "freeradicals.tokens"

    @Volatile
    private var prefs: SharedPreferences? = null

    /**
     * Opened once and cached.
     *
     * Building the master key touches the keystore, which is slow enough that
     * doing it per read would be felt in the UI.
     */
    @Synchronized
    private fun prefs(context: Context): SharedPreferences {
        prefs?.let { return it }

        val key = MasterKey.Builder(context.applicationContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()

        val opened = EncryptedSharedPreferences.create(
            context.applicationContext,
            FILE,
            key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
        prefs = opened
        return opened
    }

    fun get(context: Context, key: String): String? = prefs(context).getString(key, null)

    fun set(context: Context, key: String, value: String) {
        // commit(), not apply(): the caller is told the write happened before
        // it uses the token. With a rotating single-use refresh token, an
        // apply() still queued when the process dies would leave the spent
        // token on disk and the live one nowhere.
        prefs(context).edit().putString(key, value).commit()
    }

    fun remove(context: Context, key: String) {
        prefs(context).edit().remove(key).commit()
    }
}
