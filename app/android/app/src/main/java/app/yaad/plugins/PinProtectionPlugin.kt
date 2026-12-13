package app.yaad.plugins

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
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

@CapacitorPlugin(name = "PinProtection")
class PinProtectionPlugin : Plugin() {
    @PluginMethod
    @Synchronized
    fun protect(call: PluginCall) {
        try {
            val factor = decode(call.getString("factor") ?: "")
            try {
                require(factor.size == 32)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
                cipher.updateAAD(binding(call))
                call.resolve(JSObject().put("iv", encode(cipher.iv)).put("box", encode(cipher.doFinal(factor))))
            } finally { factor.fill(0) }
        } catch (_: Exception) { call.reject("PIN protection unavailable on this phone") }
    }

    @PluginMethod
    @Synchronized
    fun unprotect(call: PluginCall) {
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            val iv = decode(call.getString("iv") ?: "")
            val box = decode(call.getString("box") ?: "")
            require(iv.size == 12 && box.size == 48)
            cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, iv))
            cipher.updateAAD(binding(call))
            val factor = cipher.doFinal(box)
            try { call.resolve(JSObject().put("factor", encode(factor))) }
            finally { factor.fill(0) }
        } catch (_: Exception) { call.reject("PIN protection unavailable. Unlock with your passkey and set a new PIN.") }
    }

    private fun binding(call: PluginCall): ByteArray {
        val salt = call.getString("salt") ?: throw IllegalArgumentException("Missing salt")
        require(decode(salt).size == 16)
        return "ember/android-pin/v1/$salt".toByteArray(Charsets.UTF_8)
    }

    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = store.getKey(ALIAS, null) as? SecretKey
        if (existing != null) return existing
        check(create)
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)
    private fun decode(value: String) = Base64.decode(value, Base64.NO_WRAP)

    companion object { private const val ALIAS = "ember-pin-protection-v1" }
}
