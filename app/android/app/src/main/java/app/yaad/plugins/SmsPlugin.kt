package app.yaad.plugins

import android.Manifest
import android.net.Uri
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/** Reads the SMS inbox (only messages that look like they come from banks/payment apps). */
@CapacitorPlugin(name = "Sms", permissions = [Permission(strings = [Manifest.permission.READ_SMS], alias = "sms")])
class SmsPlugin : Plugin() {
    @PluginMethod
    fun requestPermission(call: PluginCall) {
        if (getPermissionState("sms") == PermissionState.GRANTED) return call.resolve(JSObject().put("granted", true))
        requestPermissionForAlias("sms", call, "permCb")
    }

    @PermissionCallback
    private fun permCb(call: PluginCall) { call.resolve(JSObject().put("granted", getPermissionState("sms") == PermissionState.GRANTED)) }

    @PluginMethod
    fun inbox(call: PluginCall) {
        if (getPermissionState("sms") != PermissionState.GRANTED) return call.reject("SMS permission not granted")
        val since = call.getLong("since") ?: 0L
        val limit = call.getInt("limit") ?: 500
        val out = JSArray()
        val bank = Regex("^[A-Z]{2}-[A-Z0-9]{3,9}(-[A-Z])?$|^[A-Z]{6}$", RegexOption.IGNORE_CASE)
        context.contentResolver.query(Uri.parse("content://sms/inbox"), arrayOf("_id", "address", "body", "date"), "date > ?", arrayOf(since.toString()), "date DESC")?.use { c ->
            while (c.moveToNext() && out.length() < limit) {
                val addr = c.getString(1) ?: continue
                if (!bank.matches(addr)) continue // skip personal numbers entirely
                out.put(JSObject().put("id", c.getString(0)).put("address", addr).put("body", c.getString(2) ?: "").put("date", c.getLong(3)))
            }
        }
        call.resolve(JSObject().put("messages", out))
    }
}
