package app.yaad.plugins

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.UUID

@CapacitorPlugin(name = "SecureClipboard")
class SecureClipboardPlugin : Plugin() {
    @PluginMethod
    fun copy(call: PluginCall) {
        val value = call.getString("value") ?: return call.reject("Missing secret value.")
        if (value.isEmpty() || value.length > 32768) return call.reject("Invalid secret value.")
        activity.runOnUiThread {
            try {
                val clipboard = context.getSystemService(ClipboardManager::class.java)
                val stamp = UUID.randomUUID().toString()
                val clip = ClipData.newPlainText("Ember Secure Space", value)
                clip.description.extras = PersistableBundle().apply {
                    putBoolean("android.content.extra.IS_SENSITIVE", true)
                    putString("app.ember.secure_clip", stamp)
                }
                clipboard.setPrimaryClip(clip)
                Handler(Looper.getMainLooper()).postDelayed({
                    runCatching {
                        if (clipboard.primaryClipDescription?.extras?.getString("app.ember.secure_clip") == stamp) {
                            if (Build.VERSION.SDK_INT >= 28) clipboard.clearPrimaryClip()
                            else clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
                        }
                    }
                }, 30_000)
                call.resolve()
            } catch (_: Exception) { call.reject("Could not copy to the Android clipboard.") }
        }
    }
}
