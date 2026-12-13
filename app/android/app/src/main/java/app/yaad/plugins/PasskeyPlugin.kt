package app.yaad.plugins

import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** WebAuthn passkeys (with PRF) through Android Credential Manager. */
@CapacitorPlugin(name = "Passkey")
class PasskeyPlugin : Plugin() {
    private val scope = CoroutineScope(Dispatchers.Main)

    @PluginMethod
    fun create(call: PluginCall) {
        val json = call.getString("requestJson") ?: return call.reject("requestJson required")
        scope.launch {
            try {
                val res = CredentialManager.create(context).createCredential(activity, CreatePublicKeyCredentialRequest(json)) as CreatePublicKeyCredentialResponse
                call.resolve(JSObject().put("responseJson", res.registrationResponseJson))
            } catch (e: Exception) { call.reject("Passkey create failed: ${e.message}") }
        }
    }

    @PluginMethod
    fun get(call: PluginCall) {
        val json = call.getString("requestJson") ?: return call.reject("requestJson required")
        scope.launch {
            try {
                val res = CredentialManager.create(context).getCredential(activity, GetCredentialRequest(listOf(GetPublicKeyCredentialOption(json))))
                val cred = res.credential as? PublicKeyCredential ?: return@launch call.reject("Not a passkey")
                call.resolve(JSObject().put("responseJson", cred.authenticationResponseJson))
            } catch (e: Exception) { call.reject("Passkey failed: ${e.message}") }
        }
    }
}
