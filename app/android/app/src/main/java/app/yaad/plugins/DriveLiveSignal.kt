package app.yaad.plugins

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.net.URI
import java.net.URL
import java.security.KeyStore
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.HttpsURLConnection

internal object DriveLiveSignal {
    private const val KEY_ALIAS = "ember-drive-live-signal-v1"
    private val contextData = KEY_ALIAS.toByteArray(Charsets.UTF_8)
    private val routeFormat = Regex("^[a-f0-9]{32}$")
    private val tokenFormat = Regex("^[A-Za-z0-9_-]{43}$")
    private val vaultFormat = Regex("^[A-Za-z0-9+/]{64}$")
    private val foreground = ThreadPoolExecutor(
        1, 1, 0, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1), ThreadPoolExecutor.DiscardOldestPolicy(),
    )
    private fun prefs(context: Context) = context.getSharedPreferences(KEY_ALIAS, Context.MODE_PRIVATE)
    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)
    private fun decode(value: String) = Base64.decode(value, Base64.NO_WRAP)

    @Synchronized
    fun configure(context: Context, endpoint: String, route: String, publisher: String, vault: String) {
        val uri = URI(endpoint)
        require(uri.scheme == "https" && uri.host != null && uri.userInfo == null && uri.rawQuery == null && uri.rawFragment == null)
        require(routeFormat.matches(route) && tokenFormat.matches(publisher) && vaultFormat.matches(vault))
        val account = requireNotNull(DriveBackground.account(context))
        val key = keyStore().getKey(KEY_ALIAS, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
            generateKey()
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(contextData)
        val clear = JSONObject().put("endpoint", endpoint).put("route", route).put("publisher", publisher)
            .put("account", account).put("vault", vault).toString().toByteArray(Charsets.UTF_8)
        try {
            check(prefs(context).edit().putString("iv", encode(cipher.iv)).putString("box", encode(cipher.doFinal(clear))).commit())
        } finally { clear.fill(0) }
    }

    @Synchronized
    fun clear(context: Context) {
        check(prefs(context).edit().clear().commit())
        keyStore().deleteEntry(KEY_ALIAS)
    }

    @Synchronized
    private fun open(context: Context): JSONObject? {
        val settings = prefs(context)
        val box = settings.getString("box", null) ?: return null
        val iv = settings.getString("iv", null) ?: return null
        val key = keyStore().getKey(KEY_ALIAS, null) as? SecretKey ?: return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, decode(iv)))
        cipher.updateAAD(contextData)
        val clear = cipher.doFinal(decode(box))
        return try { JSONObject(String(clear, Charsets.UTF_8)) } finally { clear.fill(0) }
    }

    fun publishInBackground(context: Context, vault: String) {
        val application = context.applicationContext
        foreground.execute { publish(application, vault) }
    }

    fun publish(context: Context, vault: String) {
        try {
            val state = open(context) ?: return
            if (state.getString("account") != DriveBackground.account(context) || state.optString("vault") != vault) return
            val connection = URL(state.getString("endpoint")).openConnection() as HttpsURLConnection
            val body = JSONObject().put("action", "drive-signal").put("route", state.getString("route"))
                .put("credential", state.getString("publisher")).toString().toByteArray(Charsets.UTF_8)
            try {
                connection.connectTimeout = 4000
                connection.readTimeout = 4000
                connection.instanceFollowRedirects = false
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "text/plain;charset=UTF-8")
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
                connection.inputStream.close()
            } finally {
                body.fill(0)
                connection.disconnect()
            }
        } catch (_: Exception) {
            // The encrypted upload is already durable. Browsers can reconcile from Drive.
        }
    }
}
