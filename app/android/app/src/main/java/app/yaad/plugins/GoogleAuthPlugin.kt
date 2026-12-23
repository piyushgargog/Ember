package app.yaad.plugins

import android.app.Activity
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.gms.auth.GoogleAuthUtil
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope

/** Google OAuth access token for Drive appData + Calendar via Play Services AuthorizationClient. */
@CapacitorPlugin(name = "GoogleAuth")
class GoogleAuthPlugin : Plugin() {
    private var pending: PluginCall? = null
    private lateinit var launcher: ActivityResultLauncher<IntentSenderRequest>

    override fun load() {
        launcher = activity.activityResultRegistry.register("yaad_google_auth", ActivityResultContracts.StartIntentSenderForResult()) { result ->
            val call = pending ?: return@register
            pending = null
            onAuth(call, result)
        }
    }
    @PluginMethod
    fun authorize(call: PluginCall) {
        val scopes = call.getArray("scopes").toList<String>().map { Scope(it) }
        val req = AuthorizationRequest.builder().setRequestedScopes(scopes).setOptOutIncludingGrantedScopes(true).build()
        Identity.getAuthorizationClient(activity).authorize(req)
            .addOnSuccessListener { r: AuthorizationResult ->
                if (r.hasResolution()) {
                    if (call.getBoolean("interactive", true) == false) {
                        call.reject("Google sign-in needed")
                        return@addOnSuccessListener
                    }
                    val sender = IntentSenderRequest.Builder(r.pendingIntent!!.intentSender).build()
                    pending = call
                    launcher.launch(sender)
                } else call.resolve(answer(r))
            }
            .addOnFailureListener { e -> call.reject("Google sign-in failed: ${e.message}") }
    }

    private fun answer(r: AuthorizationResult) = JSObject().put("accessToken", r.accessToken).put("granted", JSArray(r.grantedScopes))

    /** Play Services hands out the same token for up to an hour, also when it lacks a permission given since. */
    @PluginMethod
    fun forgetToken(call: PluginCall) {
        val token = call.getString("accessToken") ?: return call.resolve()
        execute {
            runCatching { GoogleAuthUtil.clearToken(context, token) }
            call.resolve()
        }
    }

    private fun onAuth(call: PluginCall, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK) return call.reject("Google sign-in cancelled")
        try {
            val r = Identity.getAuthorizationClient(activity).getAuthorizationResultFromIntent(result.data)
            call.resolve(answer(r))
        } catch (e: Exception) { call.reject("Google sign-in failed: ${e.message}") }
    }

    @PluginMethod
    fun enableBackgroundDrive(call: PluginCall) {
        val account = call.getString("account")
        if (account.isNullOrBlank() || account.length > 254 || !account.contains('@')) {
            call.reject("Connect a Google account first")
            return
        }
        try {
            DriveBackground.configure(context, account)
            call.resolve()
        } catch (_: Exception) { call.reject("Could not schedule background Drive sync") }
    }

    @PluginMethod
    fun readBackgroundDriveFile(call: PluginCall) {
        val account = call.getString("account")
        val id = call.getString("id")
        val modified = call.getString("modified")
        if (account == null || account != DriveBackground.account(context) || id == null || modified == null || !DriveBackground.valid(id, modified)) {
            call.resolve()
            return
        }
        val file = DriveBackground.cacheFile(context, account, id, modified)
        val body = runCatching { file.readText() }.getOrNull()
        call.resolve(if (body == null) JSObject() else JSObject().put("body", body))
    }

    @PluginMethod
    fun stageBackgroundDriveUpload(call: PluginCall) {
        val account = call.getString("account") ?: return call.reject("Missing Drive account")
        val name = call.getString("name") ?: return call.reject("Missing batch name")
        val vault = call.getString("vault") ?: return call.reject("Missing vault identity")
        val body = call.getString("body") ?: return call.reject("Missing encrypted batch")
        try {
            val staged = DriveUploadQueue.stage(context, account, name, vault, body)
            if (staged) DriveBackground.wake(context)
            call.resolve(JSObject().put("staged", staged))
        } catch (_: Exception) { call.reject("Could not queue encrypted Drive upload") }
    }

    @PluginMethod
    fun backgroundDriveReceipt(call: PluginCall) {
        val account = call.getString("account") ?: return call.resolve()
        val name = call.getString("name") ?: return call.resolve()
        try {
            call.resolve(JSObject().put("id", DriveUploadQueue.receipt(context, account, name)))
        } catch (_: Exception) { call.reject("Could not read Drive upload receipt") }
    }

    @PluginMethod
    fun acknowledgeBackgroundDriveUpload(call: PluginCall) {
        val account = call.getString("account") ?: return call.resolve()
        val name = call.getString("name") ?: return call.resolve()
        val id = call.getString("id") ?: return call.resolve()
        try {
            DriveUploadQueue.acknowledge(context, account, name, id)
            call.resolve()
        } catch (_: Exception) { call.reject("Could not finish queued Drive upload") }
    }
}
