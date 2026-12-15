package app.yaad.plugins

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.security.keystore.KeyProperties
import android.security.keystore.KeyProtection
import android.util.Base64
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import com.capacitorjs.plugins.localnotifications.LocalNotification
import com.capacitorjs.plugins.localnotifications.LocalNotificationManager
import com.capacitorjs.plugins.localnotifications.NotificationStorage
import com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher
import com.getcapacitor.CapConfig
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject
import java.security.KeyStore
import java.security.MessageDigest
import java.time.Instant
import java.time.format.DateTimeFormatterBuilder
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.math.abs

@CapacitorPlugin(name = "ReminderPush")
class ReminderPushPlugin : Plugin() {
    @PluginMethod
    fun token(call: PluginCall) {
        if (FirebaseApp.getApps(context).isEmpty()) return call.reject("Firebase is not configured on this build.")
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { call.resolve(JSObject().put("token", it)) }
            .addOnFailureListener { call.reject("Could not get an Android push delivery token.") }
    }

    @PluginMethod
    fun enable(call: PluginCall) {
        if (FirebaseApp.getApps(context).isEmpty()) return call.reject("Firebase is not configured on this build.")
        val encoded = call.getString("key") ?: return call.reject("Missing reminder encryption key.")
        try {
            val live = call.getObject("live")
            if (live != null) {
                val endpoint = live.getString("endpoint") ?: return call.reject("Missing live relay endpoint.")
                val route = live.getString("route") ?: return call.reject("Missing live relay route.")
                val publisher = live.getString("publisher") ?: return call.reject("Missing live relay publisher.")
                val vault = live.getString("vault") ?: return call.reject("Missing live relay vault identity.")
                DriveLiveSignal.configure(context, endpoint, route, publisher, vault)
            } else {
                DriveLiveSignal.clear(context)
            }
            PushAlarms.configure(context, encoded)
            FirebaseMessaging.getInstance().isAutoInitEnabled = true
            call.resolve()
        } catch (_: Exception) {
            call.reject("Android Keystore could not enable encrypted reminders.")
        }
    }

    @PluginMethod
    fun disable(call: PluginCall) {
        try {
            PushAlarms.clear(context)
            DriveLiveSignal.clear(context)
            if (FirebaseApp.getApps(context).isNotEmpty()) FirebaseMessaging.getInstance().isAutoInitEnabled = false
            call.resolve()
        } catch (_: Exception) {
            call.reject("Android could not disable background reminders.")
        }
    }

    @PluginMethod
    fun signalDrive(call: PluginCall) {
        val vault = call.getString("vault") ?: return call.reject("Missing live relay vault identity.")
        DriveLiveSignal.publishInBackground(context, vault)
        call.resolve()
    }

    @PluginMethod
    fun pendingWithoutRecords(call: PluginCall) {
        val known = call.getObject("known") ?: JSObject()
        call.resolve(JSObject().put("ids", JSArray(PushAlarms.pendingWithoutRecords(context, known))))
    }

    @PluginMethod
    fun deliveredTasks(call: PluginCall) {
        val known = call.getObject("known") ?: JSObject()
        call.resolve(JSObject().put("ids", JSArray(PushAlarms.deliveredTasks(context, known))))
    }
}

class ReminderMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        ServerBackground.registerPushToken(applicationContext, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        // Your Ember server: another device changed the vault. Carries no content.
        if (message.data["type"] == "sync") {
            ServerBackground.wake(applicationContext)
            EmberServerPlugin.changed()
            return
        }
        val nonce = message.data["nonce"] ?: return
        val ciphertext = message.data["ciphertext"] ?: return
        try {
            PushAlarms.receive(applicationContext, nonce, ciphertext)
        } catch (_: Exception) {
            Log.w("EmberPush", "Encrypted reminder was rejected")
        }
    }
}

private object PushAlarms {
    private const val KEY_ALIAS = "ember-reminder-push-v1"
    private const val KEY_MARKER = "keyFingerprint"
    private const val NAG_INTERVAL = 15 * 60_000L
    private const val NAG_COUNT = 8
    private val contextData = "ember/reminder-push/v1".toByteArray(Charsets.UTF_8)
    private val ids = Regex("^[a-zA-Z0-9_-]{1,100}$")
    private val formatter = DateTimeFormatterBuilder().appendInstant(3).toFormatter()

    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun state(context: Context) = context.getSharedPreferences("ember-encrypted-push", Context.MODE_PRIVATE)
    private fun decode(value: String) = Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    @Synchronized
    fun configure(context: Context, encoded: String) {
        val bytes = decode(encoded)
        try {
            require(bytes.size == 32)
            val fingerprint = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(bytes), Base64.NO_WRAP)
            if (state(context).getString(KEY_MARKER, null) == fingerprint && keyStore().containsAlias(KEY_ALIAS)) return
            clear(context)
            val protection = KeyProtection.Builder(KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build()
            keyStore().setEntry(KEY_ALIAS, KeyStore.SecretKeyEntry(SecretKeySpec(bytes, "AES")), protection)
            check(state(context).edit().putString(KEY_MARKER, fingerprint).commit())
        } finally { bytes.fill(0) }
    }

    @Synchronized
    fun clear(context: Context) {
        val preferences = state(context)
        for ((id, value) in preferences.all) {
            if (id != KEY_MARKER && value is String) {
                val due = JSONObject(value).optLong("due")
                if (due > 0) cancel(context, id, due)
            }
        }
        keyStore().deleteEntry(KEY_ALIAS)
        check(preferences.edit().clear().commit())
    }

    @Synchronized
    fun pendingWithoutRecords(context: Context, known: JSObject): List<Int> {
        val now = System.currentTimeMillis()
        return state(context).all.flatMap { (id, value) ->
            if (id == KEY_MARKER || value !is String) return@flatMap emptyList()
            val saved = JSONObject(value)
            val due = saved.optLong("due")
            val at = saved.optLong("ringAt")
            if (due <= 0 || at + NAG_COUNT * NAG_INTERVAL < now || known.optLong(id) >= saved.optLong("updatedAt")) {
                emptyList()
            } else {
                (0 until NAG_COUNT).map { alarmId(id, due, it) }
            }
        }
    }

    @Synchronized
    fun deliveredTasks(context: Context, known: JSObject): List<String> {
        val now = System.currentTimeMillis()
        return state(context).all.mapNotNull { (id, value) ->
            if (id == KEY_MARKER || value !is String) return@mapNotNull null
            val saved = JSONObject(value)
            val at = saved.optLong("ringAt")
            id.takeIf { at in (now - 5 * 60_000L)..now && known.optLong(id) == saved.optLong("updatedAt") }
        }
    }

    @Synchronized
    fun receive(context: Context, nonce: String, ciphertext: String) {
        if (nonce.length != 16 || ciphertext.length !in 23..3500) return
        val key = keyStore().getKey(KEY_ALIAS, null) as? SecretKey ?: return
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, decode(nonce)))
        cipher.updateAAD(contextData)
        val clear = cipher.doFinal(decode(ciphertext))
        val packet = try { JSONObject(String(clear, Charsets.UTF_8)) } finally { clear.fill(0) }
        val now = System.currentTimeMillis()
        if (packet.getInt("v") == 2) {
            val updatedAt = packet.getLong("updatedAt")
            if (updatedAt in (now - 10 * 60_000L)..(now + 2 * 60_000L)) DriveBackground.wakeFromPush(context, updatedAt)
            return
        }
        val id = packet.getString("id")
        if (packet.getInt("v") != 1 || !ids.matches(id)) return
        val updated = packet.getLong("updatedAt")
        if (updated !in (now - 24 * 60 * 60_000L)..(now + 5 * 60_000L)) return
        val due = packet.optLong("due")
        val at = packet.optLong("ringAt")
        if (at > 0 && (due <= 0 || at < due)) return
        val preferences = state(context)
        val previous = preferences.getString(id, null)?.let { JSONObject(it) }
        if (previous != null && previous.optLong("updatedAt") >= updated) return
        val oldDue = previous?.optLong("due") ?: 0
        if (oldDue > 0) cancel(context, id, oldDue)
        if (due > 0 && due != oldDue) cancel(context, id, due)
        if (at > 0) schedule(context, id, due, at, now)
        val saved = JSONObject().put("due", due).put("ringAt", at).put("updatedAt", updated)
        check(preferences.edit().putString(id, saved.toString()).commit())
    }

    private fun alarmId(id: String, due: Long, repeat: Int): Int {
        var hash = 7
        for (char in "task:$id:$due:$repeat") hash = hash * 31 + char.code
        return (abs(hash.toLong()) % 1_999_999_000L).toInt()
    }

    private fun schedule(context: Context, id: String, due: Long, at: Long, now: Long) {
        val notifications = (0 until NAG_COUNT).mapNotNull { repeat ->
            val trigger = at + repeat * NAG_INTERVAL
            if (trigger <= now && (repeat != 0 || now - trigger > 5 * 60_000L)) return@mapNotNull null
            val alert = JSObject().put("key", "task:$id:$due").put("recId", id)
                .put("title", "Ember reminder").put("body", "Task").put("at", at)
            val notification = JSObject().put("id", alarmId(id, due, repeat)).put("title", "Ember reminder")
                .put("body", "Open Ember to view your task.").put("channelId", "reminders")
                .put("actionTypeId", "ALERT").put("extra", JSObject().put("alert", alert))
            if (trigger > now) {
                notification.put("schedule", JSObject().put("at", formatter.format(Instant.ofEpochMilli(trigger))).put("allowWhileIdle", true))
            }
            LocalNotification.buildNotificationFromJSObject(notification)
        }
        if (notifications.isNotEmpty()) {
            val storage = NotificationStorage(context)
            val manager = LocalNotificationManager(storage, null, context, CapConfig.loadDefault(context))
            if (manager.schedule(null, notifications) == null) throw IllegalStateException("Reminder notifications unavailable")
            storage.appendNotifications(notifications)
            Log.i("EmberPush", "Encrypted reminder scheduled")
        }
    }

    private fun cancel(context: Context, id: String, due: Long) {
        val alarms = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val notifications = NotificationManagerCompat.from(context)
        val storage = NotificationStorage(context)
        val flags = PendingIntent.FLAG_NO_CREATE or if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        for (repeat in 0 until NAG_COUNT) {
            val notificationId = alarmId(id, due, repeat)
            val intent = Intent(context, TimedNotificationPublisher::class.java)
            PendingIntent.getBroadcast(context, notificationId, intent, flags)?.let { pending -> alarms.cancel(pending); pending.cancel() }
            notifications.cancel(notificationId)
            storage.deleteNotification(notificationId.toString())
        }
    }
}
