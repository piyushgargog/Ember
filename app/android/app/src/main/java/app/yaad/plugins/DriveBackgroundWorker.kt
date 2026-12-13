package app.yaad.plugins

import android.accounts.Account
import android.content.Context
import android.util.AtomicFile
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
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit

class DriveBackgroundWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val context = applicationContext
        val account = DriveBackground.account(context) ?: return Result.success()
        var uploadedVault: String? = null
        return try {
            val request = AuthorizationRequest.builder()
                .setAccount(Account(account, "com.google"))
                .setRequestedScopes(listOf(Scope("https://www.googleapis.com/auth/drive.appdata")))
                .setOptOutIncludingGrantedScopes(true)
                .build()
            val auth = Tasks.await(Identity.getAuthorizationClient(context).authorize(request), 20, TimeUnit.SECONDS)
            val token = auth.accessToken
            if (auth.hasResolution() || token.isNullOrEmpty()) return Result.success()
            try {
                synchronized(cacheLock) { flushUploads(account, token) { uploadedVault = it } }
            } finally {
                uploadedVault?.let { DriveLiveSignal.publish(context, it) }
                synchronized(cacheLock) { prefetch(account, token) }
            }
            Result.success()
        } catch (_: IOException) {
            Result.retry()
        } catch (_: Exception) {
            if (runAttemptCount < 2) Result.retry() else Result.failure()
        }
    }

    private fun flushUploads(account: String, token: String, onUploaded: (String) -> Unit) {
        val context = applicationContext
        val names = DriveUploadQueue.pendingNames(context, account)
        if (names.none { DriveUploadQueue.next(context, account, it) != null }) return
        val query = URLEncoder.encode("name = 'ember-vault.json' or name = 'header.json'", "UTF-8")
        val listing = json(request("?spaces=appDataFolder&pageSize=100&q=$query&fields=nextPageToken,files(id,name)", token, 256 * 1024))
        if (listing.optString("nextPageToken").isNotEmpty()) return
        val matches = listing.optJSONArray("files") ?: return
        val headers = (0 until matches.length()).map { matches.getJSONObject(it) }
        val current = headers.filter { it.optString("name") == "ember-vault.json" }.ifEmpty { headers.filter { it.optString("name") == "header.json" } }
        val vault = current.map { header ->
            val id = header.optString("id")
            if (!DriveBackground.validId(id)) return
            json(request("/$id?alt=media", token, MAX_FILE_BYTES.toInt())).getJSONObject("recovery").getString("c")
        }.distinct().singleOrNull() ?: return
        var uploaded = 0
        for (name in names) {
            if (isStopped || account != DriveBackground.account(context)) break
            val job = DriveUploadQueue.next(context, account, name) ?: continue
            if (job.vault != vault) continue
            val id = job.id ?: json(request("/generateIds?count=1&space=appDataFolder", token, 16 * 1024)).getJSONArray("ids").getString(0)
            if (!DriveBackground.validId(id)) throw IOException("Invalid Drive upload ID")
            if (job.id == null) DriveUploadQueue.update(context, account, job.copy(id = id))
            val body = job.body.toByteArray(Charsets.UTF_8)
            try {
                upload(token, id, job.name, job.body)
            } catch (error: IOException) {
                if (!request("/$id?alt=media", token, DriveUploadQueue.MAX_BATCH_BYTES).contentEquals(body)) throw error
            }
            DriveUploadQueue.update(context, account, job.copy(body = "", id = id, sent = true))
            onUploaded(vault)
            uploaded++
        }
        if (uploaded > 0) Log.i("EmberDrive", "Background Drive uploaded $uploaded encrypted batches")
    }

    private fun json(bytes: ByteArray) = JSONObject(String(bytes, Charsets.UTF_8))

    private fun upload(token: String, id: String, name: String, body: String) {
        val boundary = "ember-${UUID.randomUUID()}"
        val meta = JSONObject().put("id", id).put("name", name).put("parents", JSONArray().put("appDataFolder"))
        val bytes = ("--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n$meta\r\n" +
            "--$boundary\r\nContent-Type: application/octet-stream\r\n\r\n$body\r\n--$boundary--").toByteArray(Charsets.UTF_8)
        val connection = URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10000
            connection.readTimeout = 15000
            connection.instanceFollowRedirects = false
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Content-Type", "multipart/related; boundary=$boundary")
            connection.outputStream.use { it.write(bytes) }
            if (connection.responseCode !in 200..299 || json(readLimited(connection, 16 * 1024)).optString("id") != id) {
                throw IOException("Drive upload was not confirmed")
            }
        } finally { connection.disconnect() }
    }

    private fun prefetch(account: String, token: String) {
        val candidates = mutableListOf<DriveBatch>()
        var nextPage = ""
        var pages = 0
        do {
            if (isStopped || account != DriveBackground.account(applicationContext)) return
            val query = "?spaces=appDataFolder&pageSize=100&orderBy=modifiedTime%20desc&fields=nextPageToken,files(id,name,modifiedTime,size)"
            val page = if (nextPage.isEmpty()) "" else "&pageToken=${URLEncoder.encode(nextPage, "UTF-8")}"
            val body = JSONObject(String(request(query + page, token, 256 * 1024), Charsets.UTF_8))
            val files = body.optJSONArray("files") ?: JSONArray()
            for (index in 0 until files.length()) {
                val file = files.getJSONObject(index)
                val id = file.optString("id")
                val modified = file.optString("modifiedTime")
                val size = file.optLong("size")
                if (BATCH_NAME.matches(file.optString("name")) && DriveBackground.valid(id, modified) && size in 1..MAX_FILE_BYTES) {
                    candidates.add(DriveBatch(id, modified, size))
                }
            }
            nextPage = body.optString("nextPageToken")
            pages++
        } while (nextPage.isNotEmpty() && candidates.size < 48 && pages < 5)

        val keep = mutableSetOf<String>()
        var plannedBytes = 0L
        var downloaded = 0
        for (file in candidates.take(48)) {
            if (isStopped || account != DriveBackground.account(applicationContext)) return
            if (plannedBytes + file.size > MAX_CACHE_BYTES) continue
            plannedBytes += file.size
            val target = DriveBackground.cacheFile(applicationContext, account, file.id, file.modified)
            keep += target.name
            if (target.isFile) continue
            val encrypted = request("/${file.id}?alt=media", token, MAX_FILE_BYTES.toInt())
            if (encrypted.size.toLong() != file.size || account != DriveBackground.account(applicationContext)) continue
            val atomic = AtomicFile(target)
            val output = atomic.startWrite()
            try {
                output.write(encrypted)
                atomic.finishWrite(output)
                downloaded++
            } catch (error: IOException) {
                atomic.failWrite(output)
                throw error
            }
        }
        DriveBackground.cacheDirectory(applicationContext, account).listFiles()?.forEach { file ->
            if (file.name !in keep) file.delete()
        }
        Log.i("EmberDrive", "Background Drive check completed ($downloaded encrypted files staged)")
    }

    private fun request(path: String, token: String, limit: Int): ByteArray {
        val connection = URL("https://www.googleapis.com/drive/v3/files$path").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Authorization", "Bearer $token")
            if (connection.responseCode != 200) throw IOException("Drive transfer failed")
            return readLimited(connection, limit)
        } finally { connection.disconnect() }
    }

    private fun readLimited(connection: HttpURLConnection, limit: Int) = connection.inputStream.use { stream ->
        val result = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            if (result.size() + read > limit) throw IOException("Drive transfer exceeded cache limit")
            result.write(buffer, 0, read)
        }
        result.toByteArray()
    }

    private data class DriveBatch(val id: String, val modified: String, val size: Long)

    companion object {
        private val cacheLock = Any()
        private val BATCH_NAME = Regex("^[a-f0-9]{32}\\.bin$")
        private const val MAX_FILE_BYTES = 8L * 1024 * 1024
        private const val MAX_CACHE_BYTES = 48L * 1024 * 1024
    }
}

internal object DriveBackground {
    private const val PERIODIC = "ember-drive-prefetch"
    private const val WAKE = "ember-drive-wake"
    private val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
    private val idPattern = Regex("^[A-Za-z0-9_-]{1,128}$")
    private val modifiedPattern = Regex("^[0-9T:.Z+-]{10,35}$")
    private fun prefs(context: Context) = context.getSharedPreferences("ember-drive-background", Context.MODE_PRIVATE)

    fun account(context: Context): String? = prefs(context).getString("account", null)

    fun configure(context: Context, account: String) {
        val previous = account(context)
        if (previous != account) {
            if (previous != null) cacheDirectory(context, previous).deleteRecursively()
            check(prefs(context).edit().putString("account", account).commit())
        }
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<DriveBackgroundWorker>(15, TimeUnit.MINUTES).setConstraints(constraints).build())
        if (previous != account) wake(context)
    }

    fun wake(context: Context) {
        if (account(context) == null) return
        WorkManager.getInstance(context).enqueueUniqueWork(WAKE, ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<DriveBackgroundWorker>().setConstraints(constraints).build())
    }

    @Synchronized
    fun wakeFromPush(context: Context, updatedAt: Long) {
        if (account(context) == null) return
        val prefs = prefs(context)
        if (updatedAt <= prefs.getLong("lastWake", 0)) return
        if (prefs.edit().putLong("lastWake", updatedAt).commit()) wake(context)
    }

    fun validId(id: String) = idPattern.matches(id)
    fun valid(id: String, modified: String) = validId(id) && modifiedPattern.matches(modified)

    fun cacheDirectory(context: Context, account: String): File =
        File(context.cacheDir, "drive-background/${digest(account)}").apply { mkdirs() }

    fun cacheFile(context: Context, account: String, id: String, modified: String): File =
        File(cacheDirectory(context, account), digest("$id\u0000$modified"))

    fun digest(value: String): String = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}
