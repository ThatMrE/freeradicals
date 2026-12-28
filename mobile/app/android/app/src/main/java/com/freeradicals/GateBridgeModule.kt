package com.freeradicals

import android.app.AppOpsManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Process
import android.provider.Settings
import android.util.Log
import androidx.core.content.edit
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap

/**
 * The native surface, and it is deliberately small.
 *
 * JavaScript decides *whether* the gate is open and writes the answer here as
 * an absolute timestamp. Native code never runs gate logic and never counts
 * down — it compares one number to the wall clock. That is what lets the
 * overlay keep working while the React Native context is asleep or dead.
 */
class GateBridgeModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {

    override fun getName() = "FreeRadicals"

    /** Called from mobile/bridge/nativeMirror.js on every state change. */
    @ReactMethod
    fun setGateState(state: ReadableMap) {
        Log.i(
            "FreeRadicals",
            "gate state: status=${state.getString("status")} " +
                "apps=${state.getArray("blockedApps")?.size() ?: 0}",
        )
        GateState.write(
            context,
            status = state.getString("status") ?: "locked",
            unlockedUntil = state.getDouble("unlockedUntil").toLong(),
            blockedApps = state.getArray("blockedApps")
                ?.toArrayList()
                ?.map { it.toString() }
                ?.toSet()
                ?: emptySet(),
        )
        // A window that just opened should take effect before the next poll.
        FeedGateService.refresh(context)
    }

    /**
     * Neither permission can be granted from an in-app prompt; both live in
     * Settings. The UI reports their real state rather than assuming.
     */
    @ReactMethod
    fun getPermissions(promise: Promise) {
        promise.resolve(
            Arguments.createMap().apply {
                putBoolean("usageAccess", hasUsageAccess())
                putBoolean("overlay", Settings.canDrawOverlays(context))
            },
        )
    }

    /**
     * Put the post on the clipboard, then open somewhere to paste it.
     *
     * A prefilled composer URL is a request, not a guarantee: the networks
     * drop the `text` parameter when the link opens in their app rather than
     * the browser, and some ignore it outright. The clipboard is the half that
     * actually survives the hand-off, so it is written first and unconditionally
     * — if the composer refuses to open, the post is still in hand rather than
     * lost with the block screen.
     *
     * A null url means the network publishes no composer link (Facebook and
     * Instagram), so the share sheet stands in and the user picks.
     *
     * Returns what happened rather than throwing: a failed hand-off must not
     * take the window with it, because the writing was already done.
     */
    @ReactMethod
    fun copyAndCompose(text: String, url: String?, promise: Promise) {
        val copied = runCatching {
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData.newPlainText("Free Radicals post", text))
        }.isSuccess
        if (!copied) Log.w(TAG, "could not reach the clipboard")

        val intent = if (url != null) {
            Intent(Intent.ACTION_VIEW, Uri.parse(url))
        } else {
            Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
            }
        }
        // The block screen is an activity, but this can also be called with no
        // activity in front, so the task flag is not optional.
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        val opened = runCatching { context.startActivity(intent) }.isSuccess
        if (!opened) Log.w(TAG, "nothing could open ${url ?: "the share sheet"}")

        promise.resolve(
            Arguments.createMap().apply {
                putBoolean("copied", copied)
                putBoolean("opened", opened)
            },
        )
    }

    @ReactMethod
    fun openUsageAccessSettings() {
        open(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
    }

    @ReactMethod
    fun openOverlaySettings() {
        open(
            Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}"),
            ),
        )
    }

    /**
     * Close the block screen. Posting buys a window, and the screen that took
     * the post has no business still being there afterwards: without this the
     * user posts, the gate opens, and they are left staring at the thing they
     * just satisfied.
     */
    @ReactMethod
    fun dismissBlockScreen() {
        // Through the React context: this class has the context it was built
        // with, and `currentActivity` is that context's, not the module's.
        val activity = context.currentActivity
        if (activity is BlockActivity) {
            Log.i("FreeRadicals", "dismissBlockScreen")
            activity.runOnUiThread { activity.finish() }
        }
    }

    @ReactMethod
    fun startWatching() {
        // Both booleans, not just the call: this used to log "startWatching"
        // and then return without a word when a permission was missing, so a
        // watcher that had declined to start looked exactly like one that had
        // started and seen nothing.
        val usage = hasUsageAccess()
        val overlay = Settings.canDrawOverlays(context)
        Log.i("FreeRadicals", "startWatching usageAccess=$usage overlay=$overlay")
        if (!usage || !overlay) {
            Log.w("FreeRadicals", "not watching: a permission is missing")
            return
        }
        FeedGateService.start(context)
    }

    @ReactMethod
    fun stopWatching() {
        FeedGateService.stop(context)
    }

    /* --- the phone-level gate, and Beeper --------------------------------- */

    /**
     * Turn the phone-level gate on or off, and say which Beeper chat a post
     * goes to.
     *
     * Written straight to prefs rather than carried on the usual state mirror:
     * the watcher reads this on an unlock, when no JavaScript is necessarily
     * alive to be asked.
     */
    @ReactMethod
    fun setDeviceGate(enabled: Boolean, beeperRoomId: String?) {
        Log.i("FreeRadicals", "device gate: enabled=$enabled room=${beeperRoomId ?: "none"}")
        GateState.writeDeviceGate(context, enabled, beeperRoomId)
        if (enabled) startWatching() else FeedGateService.refresh(context)
    }

    /**
     * The phone-wide gate's own state.
     *
     * Separate from getBeeperStatus, which answers a different question: whether
     * Beeper can be posted through. The block screen runs in its own activity
     * with no settings around it and needs the room; the settings screen needs
     * the toggle's real value rather than assuming it starts off.
     */
    @ReactMethod
    fun getDeviceGate(promise: Promise) {
        promise.resolve(
            Arguments.createMap().apply {
                putBoolean("enabled", GateState.deviceGateEnabled(context))
                putString("roomId", GateState.beeperRoomId(context))
            },
        )
    }

    /**
     * Whether Beeper can actually be posted through right now.
     *
     * Four separate booleans rather than one: "you cannot post" is useless to
     * someone who then has to guess whether to install Beeper, log into it,
     * or grant a permission. Each failure has a different fix.
     */
    @ReactMethod
    fun getBeeperStatus(promise: Promise) {
        val installed = BeeperBridge.isInstalled(context)
        val canRead = installed && BeeperBridge.hasPermission(context, BeeperBridge.READ_PERMISSION)
        promise.resolve(
            Arguments.createMap().apply {
                putBoolean("installed", installed)
                putBoolean("canRead", canRead)
                putBoolean(
                    "canSend",
                    installed && BeeperBridge.hasPermission(context, BeeperBridge.SEND_PERMISSION),
                )
                // Installed and permitted but showing no chats is the signature
                // of Beeper being installed and not logged in, which no
                // permission prompt will fix.
                putBoolean("hasChats", canRead && BeeperBridge.chats(context, limit = 1).isNotEmpty())
            },
        )
    }

    /**
     * Ask for Beeper's two runtime permissions.
     *
     * No callback is plumbed through: the result arrives in the activity's
     * onRequestPermissionsResult, which this module does not own, and the UI
     * has to re-read getBeeperStatus anyway once the user comes back from the
     * prompt. Resolving with whether a prompt could even be shown is the honest
     * answer to what this method can promise.
     */
    @ReactMethod
    fun requestBeeperPermissions(promise: Promise) {
        val activity = context.currentActivity
        if (activity == null) {
            promise.resolve(false)
            return
        }
        activity.requestPermissions(
            arrayOf(BeeperBridge.READ_PERMISSION, BeeperBridge.SEND_PERMISSION),
            BEEPER_PERMISSION_REQUEST,
        )
        promise.resolve(true)
    }

    @ReactMethod
    fun listBeeperChats(promise: Promise) {
        promise.resolve(
            Arguments.createArray().apply {
                for (chat in BeeperBridge.chats(context)) {
                    pushMap(
                        Arguments.createMap().apply {
                            putString("roomId", chat.roomId)
                            putString("title", chat.title)
                            putString("protocol", chat.protocol)
                            putBoolean("oneToOne", chat.oneToOne)
                        },
                    )
                }
            },
        )
    }

    /**
     * Post through Beeper. This is the thing that buys the window.
     *
     * Resolves with what actually happened rather than throwing, because every
     * failure here is one the user can act on and the screen has to say which.
     * `sent` is true only when Beeper handed back an id; `confirmed` is a
     * separate, weaker claim and may be null for "could not tell".
     *
     * The caller must not treat a null `confirmed` as a failure, and must not
     * describe `sent` as "delivered": Beeper's docs do not say whether an
     * accepted message has left the device.
     */
    /**
     * Random bytes, base64, from the platform CSPRNG.
     *
     * PKCE needs a verifier nobody can guess and the flow needs a `state`, and
     * React Native ships no WebCrypto: there is no `crypto.getRandomValues`
     * to call. Rather than take on a native crypto dependency for two
     * primitives, these come off the bridge this app already has.
     *
     * Math.random() is not an option here and never becomes one. A guessable
     * verifier defeats the entire point of PKCE, which is the only thing
     * standing between an intercepted authorization code and someone else's
     * social account.
     */
    @ReactMethod
    fun randomBytes(length: Int, promise: Promise) {
        val out = ByteArray(length)
        java.security.SecureRandom().nextBytes(out)
        promise.resolve(android.util.Base64.encodeToString(out, android.util.Base64.NO_WRAP))
    }

    /** SHA-256 of a UTF-8 string, base64. The other half of PKCE's S256. */
    @ReactMethod
    fun sha256(text: String, promise: Promise) {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
        promise.resolve(android.util.Base64.encodeToString(digest, android.util.Base64.NO_WRAP))
    }

    /**
     * Read an OAuth credential out of the keystore-backed store.
     *
     * Resolves null when there is nothing stored AND when the encrypted store
     * cannot be opened. Both mean the same thing to the caller — there is no
     * usable connection — and the recovery is identical: ask the user to
     * connect again. What it deliberately does not do is fall back to plain
     * preferences, which would put a social credential in cleartext on exactly
     * the devices where something is already wrong.
     */
    @ReactMethod
    fun secureGet(key: String, promise: Promise) {
        try {
            promise.resolve(SecureStore.get(context, key))
        } catch (err: Exception) {
            // Never log the key's value. The message says which key failed and
            // the exception type, which is enough to debug a broken keystore.
            Log.w(TAG, "secure read failed for $key: ${err.javaClass.simpleName}")
            promise.resolve(null)
        }
    }

    /**
     * Write a credential, and say honestly whether it landed.
     *
     * This one rejects rather than swallowing the error. A failed write that
     * read as success would, with Buffer's single-use refresh tokens, leave
     * the spent token on disk and the live replacement nowhere — an account
     * that can never refresh again and cannot explain why.
     */
    @ReactMethod
    fun secureSet(key: String, value: String, promise: Promise) {
        try {
            SecureStore.set(context, key, value)
            promise.resolve(true)
        } catch (err: Exception) {
            Log.w(TAG, "secure write failed for $key: ${err.javaClass.simpleName}")
            promise.reject("secure_write_failed", "could not store $key")
        }
    }

    /** Forget a credential. Used on disconnect and when a grant is dead. */
    @ReactMethod
    fun secureRemove(key: String, promise: Promise) {
        try {
            SecureStore.remove(context, key)
            promise.resolve(true)
        } catch (err: Exception) {
            Log.w(TAG, "secure remove failed for $key: ${err.javaClass.simpleName}")
            // A credential we cannot delete is worse than one we cannot read,
            // so this is reported rather than hidden.
            promise.reject("secure_remove_failed", "could not remove $key")
        }
    }

    @ReactMethod
    fun postToBeeper(roomId: String, text: String, promise: Promise) {
        when (val result = BeeperBridge.send(context, roomId, text)) {
            is BeeperBridge.Result.Sent -> {
                val confirmed = BeeperBridge.confirm(context, roomId, text)
                Log.i("FreeRadicals", "posted to Beeper, confirmed=$confirmed")
                promise.resolve(
                    Arguments.createMap().apply {
                        putBoolean("sent", true)
                        putString("messageId", result.messageId)
                        if (confirmed == null) putNull("confirmed")
                        else putBoolean("confirmed", confirmed)
                    },
                )
            }
            else -> {
                val (reason, detail) = when (result) {
                    is BeeperBridge.Result.NotInstalled ->
                        "notInstalled" to "Beeper is not installed on this phone"
                    is BeeperBridge.Result.NoPermission ->
                        "noPermission" to "Beeper has not been given permission to send for this app"
                    is BeeperBridge.Result.Refused -> "refused" to result.why
                    is BeeperBridge.Result.Sent -> "sent" to ""
                }
                Log.w("FreeRadicals", "Beeper post failed: $reason ($detail)")
                promise.resolve(
                    Arguments.createMap().apply {
                        putBoolean("sent", false)
                        putString("reason", reason)
                        putString("detail", detail)
                    },
                )
            }
        }
    }

    private fun open(intent: Intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    }

    private companion object {
        const val BEEPER_PERMISSION_REQUEST = 7301
        const val TAG = "FreeRadicals"
    }

    private fun hasUsageAccess(): Boolean {
        val ops = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ops.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName,
            )
        } else {
            @Suppress("DEPRECATION")
            ops.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName,
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }
}

/**
 * The shared read model: written by JavaScript, read by the watcher, which
 * runs when no JavaScript is alive.
 */
object GateState {
    private const val PREFS = "freeradicals.gate"

    fun write(context: Context, status: String, unlockedUntil: Long, blockedApps: Set<String>) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit {
            putString("status", status)
            putLong("unlockedUntil", unlockedUntil)
            putStringSet("blockedApps", blockedApps)
        }
    }

    /**
     * The phone-level gate's own settings, kept apart from the per-app ones.
     *
     * These are written once from the settings screen rather than on every
     * state change, because the watcher reads them on an unlock — a moment when
     * no JavaScript is necessarily alive to be asked.
     */
    fun writeDeviceGate(context: Context, enabled: Boolean, beeperRoomId: String?) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit {
            putBoolean("deviceGate", enabled)
            putString("beeperRoomId", beeperRoomId)
        }
    }

    fun deviceGateEnabled(context: Context): Boolean =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("deviceGate", false)

    fun beeperRoomId(context: Context): String? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("beeperRoomId", null)

    fun isOpen(context: Context): Boolean =
        System.currentTimeMillis() <
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong("unlockedUntil", 0L)

    fun blockedApps(context: Context): Set<String> =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getStringSet("blockedApps", emptySet()) ?: emptySet()
}
