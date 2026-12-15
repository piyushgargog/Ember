package app.yaad.plugins

import android.content.Context
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.io.IOException

/** Encrypted batches waiting for the Drive background worker. */
internal val DriveUploadQueue = UploadQueue("drive-outbox") { DriveBackground.account(it) }

/** Stores encrypted batches independently of the WebView and its vault session. */
internal class UploadQueue(private val folder: String, private val owner: (Context) -> String?) {
    private val namePattern = Regex("^[a-f0-9]{32}\\.bin$")
    val MAX_BATCH_BYTES = 8 * 1024 * 1024
    private val MAX_QUEUE_BYTES = 48L * 1024 * 1024
    private val MAX_PENDING = 48

    fun clear(context: Context) { File(context.noBackupFilesDir, folder).deleteRecursively() }

    data class Job(val name: String, val vault: String, val body: String, val id: String?, val sent: Boolean)

    private fun directory(context: Context, account: String) =
        File(context.noBackupFilesDir, "$folder/${DriveBackground.digest(account)}").apply { mkdirs() }

    private fun file(context: Context, account: String, name: String) = AtomicFile(File(directory(context, account), name))
    private fun read(file: AtomicFile): Job? {
        if (!file.baseFile.isFile) return null
        val value = JSONObject(String(file.readFully(), Charsets.UTF_8))
        return Job(file.baseFile.name, value.getString("vault"), value.getString("body"), value.optString("id").ifBlank { null }, value.optBoolean("sent"))
    }

    private fun write(file: AtomicFile, job: Job) {
        val value = JSONObject().put("vault", job.vault).put("body", job.body).put("id", job.id).put("sent", job.sent)
        val stream = file.startWrite()
        try {
            stream.write(value.toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(stream)
        } catch (error: IOException) {
            file.failWrite(stream)
            throw error
        }
    }

    @Synchronized
    fun stage(context: Context, account: String, name: String, vault: String, body: String): Boolean {
        if (account != owner(context) || !namePattern.matches(name) || vault.length !in 16..1024 || body.isEmpty() || body.length > MAX_BATCH_BYTES) return false
        val file = file(context, account, name)
        val existing = read(file)
        if (existing != null) return existing.vault == vault && (existing.sent || existing.body == body)
        val files = directory(context, account).listFiles().orEmpty().filter { namePattern.matches(it.name) }
        if (files.size >= MAX_PENDING || files.sumOf { it.length() } + body.length > MAX_QUEUE_BYTES) return false
        write(file, Job(name, vault, body, null, false))
        return true
    }

    @Synchronized
    fun pendingNames(context: Context, account: String): List<String> = directory(context, account).listFiles().orEmpty()
        .filter { namePattern.matches(it.name) }.sortedBy { it.lastModified() }.map { it.name }

    @Synchronized
    fun next(context: Context, account: String, name: String): Job? = read(file(context, account, name))?.takeUnless { it.sent }

    @Synchronized
    fun update(context: Context, account: String, job: Job) {
        check(account == owner(context))
        write(file(context, account, job.name), job)
    }

    @Synchronized
    fun receipt(context: Context, account: String, name: String): String? {
        if (account != owner(context) || !namePattern.matches(name)) return null
        return read(file(context, account, name))?.takeIf { it.sent }?.id
    }

    @Synchronized
    fun acknowledge(context: Context, account: String, name: String, id: String) {
        if (receipt(context, account, name) == id) file(context, account, name).delete()
    }
}
