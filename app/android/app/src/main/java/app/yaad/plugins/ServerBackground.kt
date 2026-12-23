package app.yaad.plugins

import android.app.Application
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import android.util.Log
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/*
 * Background sync with the owner's own Ember server (server/ in the repo).
 * While the vault is open the app seals pending changes and hands them here, so they still upload after the app closes.
 * A Firebase "sync" message from the server, or the 15-minute schedule, prefetches new encrypted files for a quick open.
 * Nothing here can read the vault: every file is sealed on the device.
 */

internal val ServerUploadQueue = UploadQueue("server-outbox") { ServerBackground.account(it) }

internal object ServerBackground {
    private const val KEY_ALIAS = "ember-server-link-v1"
    private const val PERIODIC = "ember-server-prefetch"
    private const val WAKE = "ember-server-wake"
    private val contextData = KEY_ALIAS.toByteArray(Charsets.UTF_8)
    private val tokenFormat = Regex("^[A-Za-z0-9_-]{20,200}$")
    private val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /** The device token, plus (after the post-quantum upgrade) the device id and its signing seed. */
    data class Link(val url: String, val token: String, val device: String? = null, val seed: String? = null)

    private data class Session(val url: String, val token: String, val expires: Long)
    @Volatile private var session: Session? = null

    private fun prefs(context: Context) = context.getSharedPreferences(KEY_ALIAS, Context.MODE_PRIVATE)
    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)
    private fun decode(value: String) = Base64.decode(value, Base64.NO_WRAP)

    fun validUrl(url: String): Boolean {
        val uri = try { URI(url) } catch (_: Exception) { return false }
        val local = uri.host == "localhost" || uri.host == "127.0.0.1"
        return (uri.scheme == "https" || (local && uri.scheme == "http")) && uri.host != null && uri.userInfo == null &&
            (uri.rawPath ?: "").isEmpty() && uri.rawQuery == null && uri.rawFragment == null
    }

    /** The server address this phone syncs with, or null. Not secret; the device token is kept encrypted. */
    fun account(context: Context): String? = prefs(context).getString("account", null)

    @Synchronized
    fun configure(context: Context, url: String, token: String, device: String? = null, seed: String? = null) {
        require(validUrl(url) && tokenFormat.matches(token))
        require(device == null || Regex("^[a-f0-9]{16}$").matches(device))
        require(seed == null || decode(seed).size == 32)
        session = null
        val previous = account(context)
        val key = keyStore().getKey(KEY_ALIAS, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
            generateKey()
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(contextData)
        val json = JSONObject().put("url", url).put("token", token)
        if (device != null && seed != null) json.put("device", device).put("seed", seed)
        val clear = json.toString().toByteArray(Charsets.UTF_8)
        try {
            check(prefs(context).edit().putString("account", url).putString("iv", encode(cipher.iv))
                .putString("box", encode(cipher.doFinal(clear))).commit())
        } finally { clear.fill(0) }
        if (previous != null && previous != url) cacheDirectory(context, previous).deleteRecursively()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<ServerBackgroundWorker>(15, TimeUnit.MINUTES).setConstraints(constraints).build())
        wake(context)
    }

    @Synchronized
    fun link(context: Context): Link? {
        val settings = prefs(context)
        val box = settings.getString("box", null) ?: return null
        val iv = settings.getString("iv", null) ?: return null
        val key = keyStore().getKey(KEY_ALIAS, null) as? SecretKey ?: return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, decode(iv)))
        cipher.updateAAD(contextData)
        val clear = cipher.doFinal(decode(box))
        val value = try { JSONObject(String(clear, Charsets.UTF_8)) } finally { clear.fill(0) }
        val url = value.getString("url")
        return if (url == account(context)) Link(url, value.getString("token"), value.optString("device").ifEmpty { null }, value.optString("seed").ifEmpty { null }) else null
    }

    @Synchronized
    fun clear(context: Context) {
        account(context)?.let { cacheDirectory(context, it).deleteRecursively() }
        check(prefs(context).edit().clear().commit())
        keyStore().deleteEntry(KEY_ALIAS)
        ServerUploadQueue.clear(context)
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
        WorkManager.getInstance(context).cancelUniqueWork(WAKE)
    }

    fun wake(context: Context) {
        if (account(context) == null) return
        WorkManager.getInstance(context).enqueueUniqueWork(WAKE, ExistingWorkPolicy.APPEND_OR_REPLACE,
            OneTimeWorkRequestBuilder<ServerBackgroundWorker>().setConstraints(constraints).build())
    }

    fun cacheDirectory(context: Context, account: String): File =
        File(context.cacheDir, "server-background/${DriveBackground.digest(account)}").apply { mkdirs() }

    fun cacheFile(context: Context, account: String, id: String, modified: String): File =
        File(cacheDirectory(context, account), DriveBackground.digest("$id\u0000$modified"))

    /** Firebase gave this phone a new push address: tell the server, even while the app is closed. */
    fun registerPushToken(context: Context, token: String) {
        try {
            val link = link(context) ?: return
            if (!FirebaseSetup.configured(context)) return
            val body = JSONObject().put("token", token).toString().toByteArray(Charsets.UTF_8)
            val (status, _) = call(link, "PUT", "push", body, mapOf("Content-Type" to "application/json"))
            if (status !in 200..299) Log.w("EmberServer", "Server did not accept the new push token ($status)")
        } catch (_: Exception) {
            Log.w("EmberServer", "Could not send the new push token")
        }
    }

    /**
     * The token for a request: a 1-hour session from a hybrid ML-DSA-65 + Ed25519 signed login once this device has
     * its key, otherwise (or if signing is impossible) the device token.
     */
    private fun authorization(link: Link, fresh: Boolean): String {
        val seed = link.seed ?: return link.token
        val device = link.device ?: return link.token
        val now = System.currentTimeMillis()
        if (!fresh) session?.let { if (it.url == link.url && it.expires - 60_000 > now) return it.token }
        val seedBytes = decode(seed)
        val signature = try { PqNative.signOrNull(seedBytes, "device-login", "ember-login/v1\n$device\n$now".toByteArray(Charsets.UTF_8)) } finally { seedBytes.fill(0) }
        if (signature == null) { Log.w("EmberServer", "Could not sign the device login; using the device token"); return link.token }
        return try {
            val body = JSONObject().put("device", device).put("t", now).put("sig", encode(signature)).toString().toByteArray(Charsets.UTF_8)
            val (status, reply) = request(link.url, "POST", "login", body, mapOf("Content-Type" to "application/json"), null, 16 * 1024)
            if (status != 200) { Log.w("EmberServer", "Signed login refused ($status)"); return link.token }
            val value = JSONObject(String(reply, Charsets.UTF_8))
            val token = value.getString("token")
            require(tokenFormat.matches(token))
            session = Session(link.url, token, value.getLong("expires"))
            token
        } catch (e: Exception) { Log.w("EmberServer", "Signed login failed (${e.javaClass.simpleName})"); link.token }
    }

    fun call(link: Link, method: String, path: String, body: ByteArray? = null, headers: Map<String, String> = emptyMap(), limit: Int = 256 * 1024): Pair<Int, ByteArray> {
        val first = request(link.url, method, path, body, headers, authorization(link, false), limit)
        // An expired or unknown session: sign in again once.
        if (first.first == 401 && link.seed != null) return request(link.url, method, path, body, headers, authorization(link, true), limit)
        return first
    }

    private fun request(url: String, method: String, path: String, body: ByteArray?, headers: Map<String, String>, token: String?, limit: Int): Pair<Int, ByteArray> {
        val connection = URL("$url/api/v1/$path").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 15_000
            connection.readTimeout = 30_000
            connection.instanceFollowRedirects = false
            connection.requestMethod = method
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            for ((name, value) in headers) connection.setRequestProperty(name, value)
            if (body != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val bytes = stream?.use { input ->
                val out = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (out.size() + read > limit) throw IOException("Server reply exceeded limit")
                    out.write(buffer, 0, read)
                }
                out.toByteArray()
            } ?: ByteArray(0)
            return status to bytes
        } finally { connection.disconnect() }
    }
}

class ServerBackgroundWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val link = try { ServerBackground.link(applicationContext) } catch (_: Exception) { null } ?: return Result.success()
        return try {
            synchronized(lock) {
                flushUploads(link)
                prefetch(link)
            }
            Result.success()
        } catch (e: IOException) {
            // Often the network is only just waking up; WorkManager tries again after 30 seconds. The class says why, never what was sent.
            Log.i("EmberServer", "Background sync will retry (${e.javaClass.simpleName})")
            Result.retry()
        } catch (e: Exception) {
            Log.w("EmberServer", "Background sync failed (${e.javaClass.simpleName})")
            if (runAttemptCount < 2) Result.retry() else Result.failure()
        }
    }

    private fun files(link: ServerBackground.Link): List<JSONObject> {
        val (status, bytes) = ServerBackground.call(link, "GET", "files", limit = 2 * 1024 * 1024)
        if (status != 200) throw IOException("Server listing failed")
        val array = JSONObject(String(bytes, Charsets.UTF_8)).optJSONArray("files") ?: JSONArray()
        return (0 until array.length()).map { array.getJSONObject(it) }
    }

    private fun download(link: ServerBackground.Link, id: String): ByteArray {
        val (status, bytes) = ServerBackground.call(link, "GET", "files/${URLEncoder.encode(id, "UTF-8")}", limit = MAX_FILE_BYTES.toInt())
        if (status != 200) throw IOException("Server download failed")
        return bytes
    }

    private fun flushUploads(link: ServerBackground.Link) {
        val context = applicationContext
        val account = link.url
        val names = ServerUploadQueue.pendingNames(context, account)
        if (names.none { ServerUploadQueue.next(context, account, it) != null }) return
        val listing = files(link)
        val headers = listing.filter { it.optString("name") == "ember-vault.json" }.ifEmpty { listing.filter { it.optString("name") == "header.json" } }
        // Only upload into the same vault the changes were sealed for.
        val vault = headers.map { header ->
            val id = header.optString("id")
            if (!DriveBackground.validId(id)) return
            JSONObject(String(download(link, id), Charsets.UTF_8)).getJSONObject("recovery").getString("c")
        }.distinct().singleOrNull() ?: return
        var uploaded = 0
        for (name in names) {
            if (isStopped || account != ServerBackground.account(context)) break
            val job = ServerUploadQueue.next(context, account, name) ?: continue
            if (job.vault != vault) continue
            val id = job.id ?: randomId()
            if (job.id == null) ServerUploadQueue.update(context, account, job.copy(id = id))
            val body = job.body.toByteArray(Charsets.UTF_8)
            val (status, _) = ServerBackground.call(link, "PUT", "files/$id", body,
                mapOf("Content-Type" to "text/plain; charset=utf-8", "X-Ember-Name" to job.name, "If-None-Match" to "*"))
            // 412: an earlier try already stored it. Accept only if the stored copy is exactly ours.
            if (status == 412) { if (!download(link, id).contentEquals(body)) throw IOException("Server has a different file") }
            else if (status !in 200..299) throw IOException("Server upload failed ($status)")
            ServerUploadQueue.update(context, account, job.copy(body = "", id = id, sent = true))
            uploaded++
        }
        if (uploaded > 0) Log.i("EmberServer", "Background upload of $uploaded encrypted batches")
    }

    private fun prefetch(link: ServerBackground.Link) {
        val context = applicationContext
        val account = link.url
        val candidates = files(link).filter {
            BATCH_NAME.matches(it.optString("name")) && DriveBackground.valid(it.optString("id"), it.optString("modifiedTime")) && it.optLong("size") in 1..MAX_FILE_BYTES
        }.sortedByDescending { it.optString("modifiedTime") }.take(48)
        val keep = mutableSetOf<String>()
        var planned = 0L
        var downloaded = 0
        for (file in candidates) {
            if (isStopped || account != ServerBackground.account(context)) return
            val size = file.optLong("size")
            if (planned + size > MAX_CACHE_BYTES) continue
            planned += size
            val target = ServerBackground.cacheFile(context, account, file.getString("id"), file.getString("modifiedTime"))
            keep += target.name
            if (target.isFile) continue
            val bytes = download(link, file.getString("id"))
            if (bytes.size.toLong() != size) continue
            val atomic = AtomicFile(target)
            val output = atomic.startWrite()
            try {
                output.write(bytes)
                atomic.finishWrite(output)
                downloaded++
            } catch (error: IOException) {
                atomic.failWrite(output)
                throw error
            }
        }
        ServerBackground.cacheDirectory(context, account).listFiles()?.forEach { if (it.name !in keep) it.delete() }
        if (downloaded > 0) Log.i("EmberServer", "Background check staged $downloaded encrypted files")
    }

    private fun randomId(): String = ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }

    companion object {
        private val lock = Any()
        private val BATCH_NAME = Regex("^[a-f0-9]{32}\\.bin$")
        private const val MAX_FILE_BYTES = 8L * 1024 * 1024
        private const val MAX_CACHE_BYTES = 48L * 1024 * 1024
    }
}

/** Firebase settings come from the owner's server at run time, so one public APK works with anyone's Firebase project. */
object FirebaseSetup {
    private val formats = mapOf(
        "appId" to Regex("^1:[0-9]{6,20}:android:[0-9a-f]{6,40}$"),
        "apiKey" to Regex("^AIza[0-9A-Za-z_-]{35}$"),
        "projectId" to Regex("^[a-z][a-z0-9-]{4,29}$"),
        "senderId" to Regex("^[0-9]{6,20}$"),
    )
    private fun prefs(context: Context) = context.getSharedPreferences("ember-firebase", Context.MODE_PRIVATE)

    fun configured(context: Context) = prefs(context).getString("appId", null) != null

    @Synchronized
    fun configure(context: Context, values: Map<String, String>) {
        for ((key, format) in formats) require(format.matches(values[key] ?: "")) { "Invalid Firebase $key" }
        val editor = prefs(context).edit()
        for (key in formats.keys) editor.putString(key, values[key])
        check(editor.commit())
        apply(context)
    }

    @Synchronized
    fun forget(context: Context) { check(prefs(context).edit().clear().commit()) }

    @Synchronized
    fun restore(context: Context) {
        try { apply(context) } catch (_: Exception) { Log.w("EmberServer", "Saved Firebase settings could not be applied") }
    }

    private fun apply(context: Context) {
        val saved = prefs(context)
        val appId = saved.getString("appId", null) ?: return
        val senderId = saved.getString("senderId", null) ?: return
        val existing = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
        if (existing != null) {
            if (existing.options.applicationId == appId && existing.options.gcmSenderId == senderId) return
            existing.delete()
        }
        FirebaseApp.initializeApp(context, FirebaseOptions.Builder()
            .setApplicationId(appId).setApiKey(saved.getString("apiKey", null)!!)
            .setProjectId(saved.getString("projectId", null)!!).setGcmSenderId(senderId).build())
    }
}

class EmberApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        FirebaseSetup.restore(this)
    }
}

@CapacitorPlugin(name = "EmberServer")
class EmberServerPlugin : Plugin() {
    override fun load() { current = WeakReference(this) }

    @PluginMethod
    fun configure(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("Missing server address.")
        val token = call.getString("token") ?: return call.reject("Missing device token.")
        try { ServerBackground.configure(context, url, token, call.getString("device"), call.getString("seed")); call.resolve() } catch (_: Exception) { call.reject("Android could not save the server connection.") }
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        try { ServerBackground.clear(context); call.resolve() } catch (_: Exception) { call.reject("Android could not forget the server connection.") }
    }

    @PluginMethod
    fun stage(call: PluginCall) {
        val account = call.getString("account"); val name = call.getString("name"); val vault = call.getString("vault"); val body = call.getString("body")
        if (account == null || name == null || vault == null || body == null) return call.reject("Missing upload details.")
        try {
            val staged = ServerUploadQueue.stage(context, account, name, vault, body)
            if (staged) ServerBackground.wake(context)
            call.resolve(JSObject().put("staged", staged))
        } catch (_: Exception) { call.resolve(JSObject().put("staged", false)) }
    }

    @PluginMethod
    fun receipt(call: PluginCall) {
        val account = call.getString("account"); val name = call.getString("name")
        if (account == null || name == null) return call.reject("Missing upload details.")
        try { call.resolve(JSObject().put("id", ServerUploadQueue.receipt(context, account, name))) } catch (_: Exception) { call.resolve(JSObject()) }
    }

    @PluginMethod
    fun acknowledge(call: PluginCall) {
        val account = call.getString("account"); val name = call.getString("name"); val id = call.getString("id")
        if (account == null || name == null || id == null) return call.reject("Missing upload details.")
        try { ServerUploadQueue.acknowledge(context, account, name, id); call.resolve() } catch (_: Exception) { call.resolve() }
    }

    @PluginMethod
    fun readCached(call: PluginCall) {
        val account = call.getString("account"); val id = call.getString("id"); val modified = call.getString("modified")
        if (account == null || account != ServerBackground.account(context) || id == null || modified == null || !DriveBackground.valid(id, modified)) {
            return call.resolve(JSObject())
        }
        val file = ServerBackground.cacheFile(context, account, id, modified)
        call.resolve(if (file.isFile) JSObject().put("body", file.readText(Charsets.UTF_8)) else JSObject())
    }

    @PluginMethod
    fun firebase(call: PluginCall) {
        val values = listOf("appId", "apiKey", "projectId", "senderId").associateWith { call.getString(it) ?: "" }
        try { FirebaseSetup.configure(context, values); call.resolve() } catch (_: Exception) { call.reject("These Firebase settings do not work on this phone.") }
    }

    @PluginMethod
    fun forgetFirebase(call: PluginCall) { FirebaseSetup.forget(context); call.resolve() }

    companion object {
        private var current: WeakReference<EmberServerPlugin>? = null
        /** The server says something changed. If the app is open, its live sync runs now. */
        fun changed() { current?.get()?.notifyListeners("changed", JSObject()) }
    }
}
