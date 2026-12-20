package com.dubox.player

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat

class AppLockerService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private var lastForegroundPkg = ""

    companion object {
        private const val CHANNEL_ID = "dubox_app_locker"
        private var tempUnlockedPkg: String? = null

        fun markTemporarilyUnlocked(pkg: String) {
            tempUnlockedPkg = pkg
        }

        fun ensureRunning(context: Context) {
            val locked = PatternPrefs.getLockedPackages(context)
            if (locked.isEmpty()) return
            val intent = Intent(context, AppLockerService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            checkForegroundApp()
            handler.postDelayed(this, 350L)
        }
    }

    override fun onCreate() {
        super.onCreate()
        startForegroundNotification()
        handler.post(pollRunnable)
    }

    override fun onDestroy() {
        handler.removeCallbacks(pollRunnable)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startForegroundNotification() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val chan = NotificationChannel(
                CHANNEL_ID,
                "Dubox App Lock",
                NotificationManager.IMPORTANCE_LOW
            )
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(chan)
        }
        val notif: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Dubox App Lock")
            .setContentText("Protection active")
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setOngoing(true)
            .build()
        startForeground(101, notif)
    }

    private fun checkForegroundApp() {
        val usm = getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return
        val now = System.currentTimeMillis()
        val events = usm.queryEvents(now - 2500L, now) ?: return
        val ev = UsageEvents.Event()
        var currentPkg = ""
        while (events.hasNextEvent()) {
            events.getNextEvent(ev)
            if (ev.eventType == UsageEvents.Event.ACTIVITY_RESUMED) {
                currentPkg = ev.packageName ?: ""
            }
        }
        if (currentPkg.isBlank() || currentPkg == packageName) return

        if (currentPkg != lastForegroundPkg) {
            if (tempUnlockedPkg != currentPkg) {
                tempUnlockedPkg = null
            }
            lastForegroundPkg = currentPkg
        }

        val locked = PatternPrefs.getLockedPackages(this)
        if (locked.contains(currentPkg) && tempUnlockedPkg != currentPkg) {
            val label = try {
                val ai = packageManager.getApplicationInfo(currentPkg, 0)
                packageManager.getApplicationLabel(ai).toString()
            } catch (_: Exception) {
                currentPkg
            }
            val lockIntent = Intent(this, LockOverlayActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                putExtra("target_package", currentPkg)
                putExtra("app_label", label)
            }
            startActivity(lockIntent)
        }
    }
}
