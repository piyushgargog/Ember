package app.yaad.plugins

import android.app.Activity
import android.content.Intent
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.OpenApiTool
import com.google.ai.edge.litertlm.ResponseFormat
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.tool
import android.content.Context
import android.os.Build
import java.io.File
import java.security.MessageDigest
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * On-device LLM via Google LiteRT-LM (Apache-2.0). Model files live in Ember's own app folder (internal
 * storage before Android 11, where other apps could write to the external one). Only the official builds,
 * checked by SHA-256, are ever loaded into the native engine.
 */
@CapacitorPlugin(name = "Gemma")
class GemmaPlugin : Plugin() {
    private val io = Executors.newSingleThreadExecutor()
    private var engine: Engine? = null
    private var backendName: String? = null
    @Volatile private var cancelDownload = false

    private class PreviewTool(private val schema: String) : OpenApiTool {
        override fun getToolDescriptionJsonString() = schema
        override fun execute(paramsJsonString: String): String = error("Tool calls require review")
    }

    private val assistantTools = listOf(
        tool(PreviewTool("""{"name":"manage_record","description":"Find, open, or preview changes to an existing Ember record. Adding text to an existing note is append_note. This tool never saves changes.","parameters":{"type":"object","properties":{"operation":{"type":"string","enum":["find","edit","rename","append_note","trash"]},"query":{"type":"string","description":"Existing record title or search phrase"},"kind":{"type":"string","enum":["task","note","bill","date","item","expense","med"]},"value":{"type":"string","description":"New title for rename or new text for append_note"}},"required":["operation","query"]}}""")),
        tool(PreviewTool("""{"name":"draft_reminder","description":"Preview a new reminder from an explicit relative duration.","parameters":{"type":"object","properties":{"title":{"type":"string"},"afterSeconds":{"type":"integer","description":"The explicit delay converted to seconds"}},"required":["title","afterSeconds"]}}""")),
    )

    private fun modelDir() = File(if (Build.VERSION.SDK_INT >= 30) context.getExternalFilesDir(null) ?: context.filesDir else context.filesDir, "models").apply { mkdirs() }

    private companion object {
        /** Official LiteRT-LM builds on Hugging Face (litert-community): SHA-256 to exact size. */
        val TRUSTED = mapOf(
            "181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c" to 2588147712L, // gemma-4-E2B-it, rev 0cf3bf1
            "0b2a8980ce155fd97673d8e820b4d29d9c7d99b8fa6806f425d969b145bd52e0" to 3659530240L, // gemma-4-E4B-it, rev f254b5b
        )
        val SAFE_NAME = Regex("^[A-Za-z0-9._-]{1,80}\\.litertlm$")
    }

    private fun verifiedPrefs() = context.getSharedPreferences("gemma-verified", Context.MODE_PRIVATE)
    private fun stamp(f: File) = "${f.canonicalPath}|${f.length()}|${f.lastModified()}"

    /** Hashes the file once (10–30 s for 2.6 GB) and remembers it by path, size and time in app-private storage. */
    private fun isOfficial(f: File): Boolean {
        if (verifiedPrefs().getBoolean(stamp(f), false)) return true
        if (f.length() !in TRUSTED.values) return false
        val md = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { inp -> val buf = ByteArray(1 shl 20); var n: Int; while (inp.read(buf).also { n = it } >= 0) md.update(buf, 0, n) }
        val sha = md.digest().joinToString("") { "%02x".format(it) }
        val ok = TRUSTED[sha] == f.length()
        if (ok) verifiedPrefs().edit().clear().putBoolean(stamp(f), true).apply()
        return ok
    }

    private fun insideModelDir(f: File) = f.canonicalFile.parentFile == modelDir().canonicalFile
    /** The model already checked against TRUSTED wins; a newer file dropped in the folder cannot push it out. */
    private fun currentModel(): File? {
        val all = modelDir().listFiles { f -> f.name.endsWith(".litertlm") && f.length() > 100_000_000 } ?: return null
        return all.firstOrNull { verifiedPrefs().getBoolean(stamp(it), false) } ?: all.maxByOrNull { it.lastModified() }
    }

    @PluginMethod
    fun status(call: PluginCall) {
        val m = currentModel()
        call.resolve(JSObject().apply {
            put("available", m != null); put("loaded", engine != null)
            if (m != null) { put("modelPath", m.absolutePath); put("sizeBytes", m.length()) }
            if (backendName != null) put("backend", backendName)
        })
    }

    @PluginMethod
    fun download(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("url required")
        val name = call.getString("fileName") ?: "model.litertlm"
        if (!url.startsWith("https://") || !SAFE_NAME.matches(name)) return call.reject("Only official model downloads are allowed")
        cancelDownload = false
        io.execute {
            val target = File(modelDir(), name)
            val part = File(modelDir(), "$name.part")
            try {
                var conn = URL(url).openConnection() as HttpURLConnection
                conn.instanceFollowRedirects = true
                if (part.exists()) conn.setRequestProperty("Range", "bytes=${part.length()}-")
                conn.connect()
                var redirects = 0
                while (conn.responseCode in 300..399 && redirects++ < 5) {
                    val loc = URL(conn.url, conn.getHeaderField("Location")); conn.disconnect()
                    if (loc.protocol != "https") throw Exception("refused a non-https redirect")
                    conn = URL(loc.toString()).openConnection() as HttpURLConnection
                    if (part.exists()) conn.setRequestProperty("Range", "bytes=${part.length()}-")
                    conn.connect()
                }
                val append = conn.responseCode == 206
                if (!append && conn.responseCode != 200) throw Exception("HTTP ${conn.responseCode}")
                val already = if (append) part.length() else 0L
                val total = already + conn.contentLengthLong
                conn.inputStream.use { input ->
                    java.io.FileOutputStream(part, append).use { out ->
                        val buf = ByteArray(1 shl 16); var got = already; var last = 0L; var n: Int
                        while (input.read(buf).also { n = it } >= 0) {
                            if (cancelDownload) throw Exception("Download cancelled")
                            out.write(buf, 0, n); got += n
                            if (got - last > 8_000_000) { last = got; notifyListeners("downloadProgress", JSObject().put("received", got).put("total", total)) }
                        }
                    }
                }
                if (!isOfficial(part)) { part.delete(); throw Exception("the file did not match the official model, so it was deleted") }
                part.renameTo(target)
                verifiedPrefs().edit().clear().putBoolean(stamp(target), true).apply()
                notifyListeners("downloadProgress", JSObject().put("received", target.length()).put("total", target.length()))
                call.resolve(JSObject().put("path", target.absolutePath))
            } catch (e: Exception) { call.reject("Download failed: ${e.message} (it will resume next time)") }
        }
    }

    @PluginMethod
    fun pickModel(call: PluginCall) {
        val i = Intent(Intent.ACTION_OPEN_DOCUMENT).apply { addCategory(Intent.CATEGORY_OPENABLE); type = "*/*" }
        startActivityForResult(call, i, "onPicked")
    }

    @ActivityCallback
    private fun onPicked(call: PluginCall, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) return call.reject("No file chosen")
        io.execute {
            try {
                val raw = (uri.lastPathSegment?.substringAfterLast('/') ?: "model").replace(Regex("[^A-Za-z0-9._-]"), "_").removeSuffix(".litertlm").take(70)
                val target = File(modelDir(), "$raw.litertlm")
                context.contentResolver.openInputStream(uri)!!.use { inp -> target.outputStream().use { inp.copyTo(it, 1 shl 16) } }
                if (!isOfficial(target)) { target.delete(); return@execute call.reject("This is not an official Gemma 4 LiteRT-LM file, so Ember did not import it") }
                call.resolve(JSObject().put("path", target.absolutePath))
            } catch (e: Exception) { call.reject("Import failed: ${e.message}") }
        }
    }

    @PluginMethod
    fun deleteModel(call: PluginCall) {
        engine?.close(); engine = null
        modelDir().listFiles()?.forEach { it.delete() }
        call.resolve()
    }

    @PluginMethod
    fun load(call: PluginCall) {
        val path = call.getString("path") ?: return call.reject("path required")
        val gpu = call.getString("backend") == "gpu"
        io.execute {
            try {
                val file = File(path)
                if (!insideModelDir(file) || !isOfficial(file)) return@execute call.reject("This model file is not the official Gemma build. Delete it and download again.")
                engine?.close(); engine = null
                val e = Engine(EngineConfig(modelPath = path, backend = if (gpu) Backend.GPU() else Backend.CPU(), cacheDir = context.cacheDir.path))
                e.initialize()
                engine = e; backendName = if (gpu) "gpu" else "cpu"
                call.resolve(JSObject().put("backend", backendName))
            } catch (t: Throwable) { call.reject("Model load failed on ${if (gpu) "GPU" else "CPU"}: ${t.message}") }
        }
    }

    @PluginMethod
    fun generate(call: PluginCall) {
        val e = engine ?: return call.reject("Model not loaded")
        val system = call.getString("system") ?: ""
        val prompt = call.getString("prompt") ?: return call.reject("prompt required")
        val maxTokens = call.getInt("maxTokens") ?: 512
        val useTools = call.getBoolean("tools") == true
        // A JSON schema: the engine lets Gemma write only answers that fit it (constrained decoding),
        // so a small model cannot break the format. Agent turns are also sampled near-greedy, for the same answer every time.
        val schema = call.getString("schema")?.takeIf { it.isNotBlank() }
        io.execute {
            try {
                fun ask(strict: Boolean): com.google.ai.edge.litertlm.Message {
                    val cfg = ConversationConfig(
                        systemInstruction = Contents.of(system),
                        samplerConfig = if (schema != null) SamplerConfig(topK = 1, topP = 1.0, temperature = 0.1) else SamplerConfig(topK = 40, topP = 0.95, temperature = 0.3),
                        maxOutputToken = maxTokens,
                        tools = if (useTools) assistantTools else emptyList(),
                        automaticToolCalling = false,
                        enableResponseFormat = strict,
                    )
                    return e.createConversation(cfg).use { conversation ->
                        if (strict) conversation.sendMessage(prompt, responseFormat = ResponseFormat.json(schema!!)) else conversation.sendMessage(prompt)
                    }
                }
                // If this engine or model can't constrain, answer the old way: JS still checks every answer.
                val message = if (schema != null) try { ask(true) } catch (t: Throwable) { android.util.Log.w("Gemma", "constrained decoding unavailable: ${t.message}"); ask(false) } else ask(false)
                val invocation = message.toolCalls.singleOrNull()
                val key = when (invocation?.name) {
                    "manage_record" -> "action"
                    "draft_reminder" -> "reminder"
                    else -> null
                }
                val text = if (invocation != null && key != null) JSONObject().put(key, JSONObject(invocation.arguments)).toString()
                    else if (message.toolCalls.isEmpty()) message.toString() else "{}"
                call.resolve(JSObject().put("text", text))
            } catch (t: Throwable) { call.reject("Generation failed: ${t.message}") }
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) { cancelDownload = true; call.resolve() }
}
