package app.yaad.plugins

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Fingerprint unlock. The PIN is encrypted with an AES key inside the Android Keystore
 * (hardware-backed) that can only be used after a strong biometric check. Re-enrolling a
 * fingerprint invalidates the key.
 */
@CapacitorPlugin(name = "Biometric")
class BiometricPlugin : Plugin() {
    private val alias = "yaad_bio_key"
    private fun prefs() = context.getSharedPreferences("yaad_bio", Context.MODE_PRIVATE)

    @PluginMethod
    fun available(call: PluginCall) {
        val r = BiometricManager.from(context).canAuthenticate(BIOMETRIC_STRONG)
        call.resolve(JSObject().put("available", r != BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE && r != BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE).put("enrolled", r == BiometricManager.BIOMETRIC_SUCCESS))
    }

    private fun key(create: Boolean): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (create || !ks.containsAlias(alias)) {
            if (ks.containsAlias(alias)) ks.deleteEntry(alias)
            val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
                .apply {
                    // Every use needs a fresh strong biometric. The API-30 call does not exist on Android 8–10.
                    if (Build.VERSION.SDK_INT >= 30) setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                    else @Suppress("DEPRECATION") setUserAuthenticationValidityDurationSeconds(-1)
                }.build()
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
        }
        return ks.getKey(alias, null) as SecretKey
    }

    private fun prompt(cipher: Cipher, title: String, call: PluginCall, onOk: (Cipher) -> Unit) {
        activity.runOnUiThread {
            val p = BiometricPrompt(activity as FragmentActivity, ContextCompat.getMainExecutor(context), object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { try { onOk(result.cryptoObject!!.cipher!!) } catch (e: Exception) { call.reject(e.message) } }
                override fun onAuthenticationError(code: Int, msg: CharSequence) { call.reject(msg.toString()) }
            })
            p.authenticate(BiometricPrompt.PromptInfo.Builder().setTitle(title).setNegativeButtonText("Use PIN").setAllowedAuthenticators(BIOMETRIC_STRONG).build(), BiometricPrompt.CryptoObject(cipher))
        }
    }

    @PluginMethod
    fun enroll(call: PluginCall) {
        val secret = call.getString("secret") ?: return call.reject("secret required")
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key(true)) }
        prompt(c, "Enable fingerprint unlock", call) { ci ->
            val ct = ci.doFinal(secret.toByteArray())
            prefs().edit().putString("ct", Base64.encodeToString(ct, Base64.NO_WRAP)).putString("iv", Base64.encodeToString(ci.iv, Base64.NO_WRAP)).apply()
            call.resolve()
        }
    }

    @PluginMethod
    fun unlock(call: PluginCall) {
        val ct = prefs().getString("ct", null); val iv = prefs().getString("iv", null)
        if (ct == null || iv == null) return call.reject("Fingerprint not set up")
        try {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP))) }
            prompt(c, call.getString("reason") ?: "Unlock", call) { ci -> val plain = ci.doFinal(Base64.decode(ct, Base64.NO_WRAP)); try { call.resolve(JSObject().put("secret", String(plain))) } finally { plain.fill(0) } }
        } catch (e: Exception) { prefs().edit().clear().apply(); call.reject("Fingerprint changed — use PIN and enable again") }
    }
}
