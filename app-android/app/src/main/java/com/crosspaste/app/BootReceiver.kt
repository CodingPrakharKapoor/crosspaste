package com.crosspaste.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log

/**
 * Starts the clipboard foreground service after the phone finishes booting,
 * and schedules the WorkManager heartbeat that keeps it alive afterwards.
 *
 * Registered in AndroidManifest.xml for BOOT_COMPLETED (+ QUICKBOOT_POWERON
 * so it also fires on devices with a custom bootloader).
 *
 * Note: the app must have been launched at least once after install before
 * the system will deliver BOOT_COMPLETED to it — pairing the device
 * (MainActivity → PairingActivity) satisfies that requirement.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != "android.intent.action.QUICKBOOT_POWERON" &&
            action != "com.htc.intent.action.QUICKBOOT_POWERON") {
            return
        }

        Log.i("cp", "BootReceiver: $action — starting ClipboardForegroundService")

        // Only start if the user has already paired (a shared key exists).
        val prefs = context.getSharedPreferences("crosspaste", Context.MODE_PRIVATE)
        val hasKey = prefs.getString("sharedKey", null) != null
        val hasRoom = prefs.getString("room", null) != null
        if (!hasKey || !hasRoom) {
            Log.i("cp", "BootReceiver: device not paired yet, skipping auto-start")
            return
        }

        // Start the foreground service.
        val serviceIntent = Intent(context, ClipboardForegroundService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(serviceIntent)
            } else {
                context.startService(serviceIntent)
            }
        } catch (e: Exception) {
            // On Android 14+ background FGS start can be restricted in some OEM setups.
            // The HeartbeatWorker scheduled below will retry on the next 15-min cycle.
            Log.e("cp", "BootReceiver: failed to start service", e)
        }

        // Schedule the periodic heartbeat so the service gets restarted
        // if the OS kills it after boot.
        HeartbeatWorker.schedule(context)
    }
}
