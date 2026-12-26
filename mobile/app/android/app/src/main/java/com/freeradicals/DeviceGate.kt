package com.freeradicals

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.util.Log

/**
 * The phone-level gate: write something before the phone is yours again.
 *
 * ## What this can and cannot do, exactly
 *
 * It cannot gate the lock screen itself. No Android app can put anything in
 * front of the keyguard — the PIN, pattern or fingerprint is system UI, and
 * there is no API, permission or role that lets an app precede it. Anyone who
 * tells you otherwise is describing a device-owner kiosk build or a custom ROM.
 *
 * What it can do is take the very next moment. ACTION_USER_PRESENT fires the
 * instant the keyguard is dismissed, before the launcher is usefully in front
 * of anyone, and the gate launches there. In practice: unlock, and the gate is
 * what you are looking at.
 *
 * That leaves one way out — the home button — because only a launcher owns
 * HOME. The app therefore also registers as a launcher, and setting it as the
 * default home app is what turns "the gate is in front" into "the gate is the
 * phone". That step is the user's to take, in Settings, and the gate works
 * without it, just more politely.
 *
 * ## Why the receiver is registered in code
 *
 * ACTION_USER_PRESENT is not on the implicit-broadcast exception list, so a
 * manifest-declared receiver is never called on Android 8 or later. It has to
 * be registered by a running process, which is what the foreground watcher is
 * for. Declaring it in the manifest would look right and never fire.
 */
class DeviceGate(private val context: Context) {

    private var registered = false

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            if (intent.action != Intent.ACTION_USER_PRESENT) return
            onUnlocked()
        }
    }

    fun register() {
        if (registered) return
        registered = true
        context.registerReceiver(receiver, IntentFilter(Intent.ACTION_USER_PRESENT))
        Log.i(TAG, "device gate armed, waiting for an unlock")
    }

    fun unregister() {
        if (!registered) return
        registered = false
        runCatching { context.unregisterReceiver(receiver) }
    }

    private fun onUnlocked() {
        if (!GateState.deviceGateEnabled(context)) return

        // An open window is an open window. Someone who posted two minutes ago
        // and locked their phone in their pocket has already paid; charging them
        // again for picking it back up would make the gate feel like a tax
        // rather than a prompt.
        if (GateState.isOpen(context)) {
            Log.i(TAG, "unlocked with a window still open, letting it through")
            return
        }

        Log.i(TAG, "unlocked with the gate closed, asking for something written")
        context.startActivity(
            Intent(context, BlockActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                putExtra(BlockActivity.EXTRA_MODE, BlockActivity.MODE_DEVICE)
            },
        )
    }

    private companion object {
        const val TAG = "FreeRadicals"
    }
}
