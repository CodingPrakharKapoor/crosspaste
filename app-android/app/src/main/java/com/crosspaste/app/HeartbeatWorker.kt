package com.crosspaste.app

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * WorkManager periodic worker that checks every 15 minutes whether
 * ClipboardForegroundService is still running. If the OS killed it
 * (common on OPPO/ColorOS, Xiaomi/MIUI, Huawei/EMUI), the worker
 * restarts it — but only if the device is already paired.
 *
 * This is the safety net behind BootReceiver: the receiver starts the
 * service at boot, and this worker keeps it alive afterwards.
 *
 * Schedule it once after pairing (from BootReceiver or MainActivity):
 *   HeartbeatWorker.schedule(context)
 */
class HeartbeatWorker(
    context: Context,
    params: WorkerParameters
) : Worker(context, params) {

    override fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences("crosspaste", Context.MODE_PRIVATE)
        val hasKey = prefs.getString("sharedKey", null) != null
        val hasRoom = prefs.getString("room", null) != null

        if (!hasKey || !hasRoom) {
            Log.i("cp", "HeartbeatWorker: device not paired, skipping")
            return Result.success()
        }

        if (isServiceRunning()) {
            Log.d("cp", "HeartbeatWorker: service already running, nothing to do")
            return Result.success()
        }

        Log.i("cp", "HeartbeatWorker: service NOT running — restarting")
        val intent = Intent(applicationContext, ClipboardForegroundService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                applicationContext.startForegroundService(intent)
            } else {
                applicationContext.startService(intent)
            }
        } catch (e: Exception) {
            Log.e("cp", "HeartbeatWorker: failed to start service", e)
            // Retry with backoff on the next cycle.
            return Result.retry()
        }

        return Result.success()
    }

    /**
     * Checks whether ClipboardForegroundService is currently running.
     * getRunningServices was deprecated in API 26 but still returns the
     * caller's own services, which is exactly what we need.
     */
    private fun isServiceRunning(): Boolean {
        val am = applicationContext.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        @Suppress("DEPRECATION")
        val services = am.getRunningServices(Int.MAX_VALUE) ?: return false
        return services.any {
            it.service.className == ClipboardForegroundService::class.java.name
        }
    }

    companion object {
        private const val WORK_NAME = "crosspaste-heartbeat"

        /**
         * Schedules a 15-minute periodic heartbeat that restarts the
         * foreground service if the OS killed it. Idempotent — calling
         * it multiple times keeps the existing schedule (KEEP policy).
         */
        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<HeartbeatWorker>(
                15, TimeUnit.MINUTES
            )
                .setBackoffCriteria(BackoffPolicy.LINEAR, 1, TimeUnit.MINUTES)
                .build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
            Log.i("cp", "HeartbeatWorker: scheduled 15-min periodic heartbeat")
        }

        /**
         * Cancels the heartbeat. Call this if the user un-pairs or
         * stops the service intentionally.
         */
        fun cancel(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME)
            Log.i("cp", "HeartbeatWorker: cancelled")
        }
    }
}
