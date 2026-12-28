package com.freeradicals

import android.app.AppOpsManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.util.Log

/**
 * Watches which app is in the foreground and puts the block screen over the
 * ones the user chose, whenever no window is open.
 *
 * Uses UsageStatsManager rather than an AccessibilityService. Accessibility
 * would see the foreground app sooner and more precisely, but Play policy
 * restricts those APIs to accessibility purposes and wellbeing apps have been
 * removed for exactly this pattern. The cost of doing it the compliant way is
 * the poll interval below: the block screen lands a beat after the app opens
 * rather than before its first frame.
 *
 * It launches BlockActivity rather than adding a raw window. An activity gets
 * a real React surface, a keyboard that works, and a back stack the system
 * understands — all of which a hand-managed overlay View has to reinvent.
 * SYSTEM_ALERT_WINDOW is what permits the launch from the background.
 */
class FeedGateService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private var lastBlocked: String? = null
    private var lastSeen: String? = null
    private var lastComplained = 0L
    private var polling = false
    private val deviceGate = DeviceGate(this)

    private val tick = object : Runnable {
        override fun run() {
            evaluate()
            handler.postDelayed(this, POLL_MS)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Promote here rather than in onCreate, and before anything else.
        //
        // Every startForegroundService() call arms its own five-second deadline
        // that only a startForeground() call clears, but onCreate() runs once
        // per service instance. startWatching() is a @ReactMethod, so JS can
        // call it again on resume, after a permission is granted, or on a
        // re-render — and the second call used to find the service already
        // alive, skip onCreate, and never answer its deadline. The system then
        // killed the app with ForegroundServiceDidNotStartInTimeException,
        // which on a loaded device meant the gate died on launch.
        //
        // Calling it on every start request is not a workaround: it is what the
        // contract asks for. A repeat call to startForeground() just refreshes
        // the notification. A null intent (START_STICKY restart) has to be
        // answered too, so this runs before any branch on the intent.
        if (!startAsForeground()) return START_NOT_STICKY

        // Polling begins only once the service is actually foreground, and only
        // once however many times it is started.
        if (!polling) {
            polling = true
            handler.post(tick)
            // Registered from a live process, because ACTION_USER_PRESENT never
            // reaches a manifest-declared receiver on Android 8+.
            deviceGate.register()
        }

        // A window may have just opened; do not wait for the next tick.
        if (intent?.action == ACTION_REFRESH) evaluate()
        return START_STICKY
    }

    /** The entire decision, once a second. */
    private fun evaluate() {
        val foreground = foregroundPackage()
        // Seeing nothing is not the same as seeing something harmless, and the
        // difference is invisible unless the watcher says so. A CI run once
        // polled for 36 seconds against a feed that was plainly on screen and
        // left not one line in the log to say why: usage access was not in
        // force, so the event stream was empty rather than wrong. Say it, at
        // most once every ten seconds, with the permission that decides it.
        if (foreground == null) {
            val now = System.currentTimeMillis()
            if (now - lastComplained > COMPLAIN_MS) {
                lastComplained = now
                Log.w(TAG, "no foreground app visible: usageAccess=${hasUsageAccess()}")
            }
            return
        }
        if (foreground == packageName) {
            // Our own block screen is in front, so forget what we last covered.
            //
            // Without this, `lastBlocked` survives for as long as the gate
            // stays closed, and the dedupe below then grants every app exactly
            // one block per closed period. Leave the block screen a second
            // time — home button, or an app handing you back — and the watcher
            // recognised the launcher it had already covered and returned
            // without covering it again. The phone was simply usable, mid-post,
            // which is the one thing the device gate exists to prevent. It made
            // `moveTaskToBack` in BlockActivity.onBackPressed an effective
            // dismissal too, despite the comment there saying back must never
            // be one.
            //
            // Clearing it here rather than on a timer is what keeps the dedupe
            // honest: it only fires once our screen has actually reached the
            // front, so a block that is still on its way cannot be issued
            // twice, and a user sitting in a blocked app is still covered once
            // rather than once a second.
            lastBlocked = null
            return
        }

        // With the phone-level gate on and closed, every app counts — the
        // launcher included. That is how the home button is answered without
        // this app claiming the launcher role: becoming the default home app
        // would mean shipping a real launcher, and a half-built one leaves the
        // phone with no usable home screen the moment the gate opens. Reusing
        // the watcher costs the same one second everything else here costs.
        val deviceGateClosed = GateState.deviceGateEnabled(this) && !GateState.isOpen(this)
        val watched = deviceGateClosed || foreground in GateState.blockedApps(this)
        // Logged once per app the watcher sees, not once a second: enough to
        // answer "did it see the app, and what did it decide" from a bug report
        // or a CI artifact, without filling the log.
        if (foreground != lastSeen) {
            lastSeen = foreground
            Log.i(TAG, "foreground=$foreground watched=$watched open=${GateState.isOpen(this)} " +
                "watching=${GateState.blockedApps(this).size} apps")
        }
        if (!watched || GateState.isOpen(this)) {
            lastBlocked = null
            return
        }

        // One block screen per visit, not one per second.
        if (lastBlocked == foreground) return
        lastBlocked = foreground
        Log.i(TAG, "blocking $foreground")

        startActivity(
            Intent(this, BlockActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                putExtra(BlockActivity.EXTRA_APP_ID, foreground)
                putExtra(
                    BlockActivity.EXTRA_MODE,
                    if (deviceGateClosed) BlockActivity.MODE_DEVICE else BlockActivity.MODE_APP,
                )
            },
        )
    }

    /**
     * The event stream first, and the aggregate as a backstop.
     *
     * `queryEvents` is the precise answer, but it is not always a complete
     * one: shortly after boot, or after the usage-stats store has been reset,
     * the window can come back empty while the aggregate still knows which app
     * was last in front. Asking only the stream meant a watcher that was
     * running, permitted and polling, and still blocked nothing.
     */
    private fun foregroundPackage(): String? {
        val usage = getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
        val now = System.currentTimeMillis()
        return resumedFromEvents(usage, now) ?: recentlyUsed(usage, now)
    }

    private fun resumedFromEvents(usage: UsageStatsManager, now: Long): String? {
        val events = usage.queryEvents(now - LOOKBACK_MS, now)
        val event = UsageEvents.Event()
        var last: String? = null
        while (events.hasNextEvent()) {
            events.getNextEvent(event)
            if (event.eventType == UsageEvents.Event.ACTIVITY_RESUMED) last = event.packageName
        }
        return last
    }

    /**
     * The most recently used app, and only if it was used just now: a stale
     * entry would block a feed nobody opened, which is worse than missing one.
     */
    private fun recentlyUsed(usage: UsageStatsManager, now: Long): String? =
        usage.queryUsageStats(UsageStatsManager.INTERVAL_BEST, now - FALLBACK_MS, now)
            ?.filter { it.lastTimeUsed >= now - FALLBACK_MS }
            ?.maxByOrNull { it.lastTimeUsed }
            ?.packageName

    private fun hasUsageAccess(): Boolean {
        val ops = getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ops.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), packageName,
            )
        } else {
            @Suppress("DEPRECATION")
            ops.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), packageName,
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    /**
     * Become a foreground service. Returns false if the system refused, in
     * which case the caller must stop rather than carry on.
     */
    private fun startAsForeground(): Boolean {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Feed gate", NotificationManager.IMPORTANCE_MIN).apply {
                    description = "Keeps watch so feeds stay closed until you post."
                },
            )
        }

        val notification: Notification = Notification.Builder(this, CHANNEL)
            .setContentTitle("Free Radicals is watching your feeds")
            .setContentText("Post something to open one.")
            .setSmallIcon(android.R.drawable.ic_lock_idle_lock)
            .setOngoing(true)
            .build()

        // Android 14 requires every foreground service to declare a type.
        //
        // From Android 12 the system can refuse the promotion outright when the
        // start came from the background without an exemption, by throwing a
        // ForegroundServiceStartNotAllowedException — an IllegalStateException,
        // which is why that is what gets caught. Letting it escape crashes the
        // app just as surely as missing the deadline did. Stopping cleanly and
        // saying why in the log leaves something to read in a bug report.
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (e: IllegalStateException) {
            Log.e(TAG, "the system refused to let the watcher run in the foreground", e)
            stopSelf()
            false
        }
    }

    override fun onDestroy() {
        handler.removeCallbacks(tick)
        deviceGate.unregister()
        polling = false
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val TAG = "FreeRadicals"
        private const val POLL_MS = 1_000L
        private const val LOOKBACK_MS = 10_000L
        private const val FALLBACK_MS = 60_000L
        private const val COMPLAIN_MS = 10_000L
        private const val NOTIFICATION_ID = 42
        private const val CHANNEL = "freeradicals.gate"
        private const val ACTION_REFRESH = "com.freeradicals.REFRESH"

        fun start(context: Context) {
            context.startForegroundService(Intent(context, FeedGateService::class.java))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, FeedGateService::class.java))
        }

        /**
         * Nudge the watcher after a state change.
         *
         * startForegroundService rather than startService: a plain startService
         * throws IllegalStateException when the app is in the background and
         * the service is not already running, and a refresh can arrive from a
         * state write at any time. Safe now that onStartCommand answers every
         * start request with startForeground.
         */
        fun refresh(context: Context) {
            context.startForegroundService(
                Intent(context, FeedGateService::class.java).setAction(ACTION_REFRESH),
            )
        }
    }
}
