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
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.tool
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

/** On-device LLM via Google LiteRT-LM (Apache-2.0). Model files live in app-private storage. */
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

    private fun modelDir() = File(context.getExternalFilesDir(null) ?: context.filesDir, "models").apply { mkdirs() }
    private fun currentModel(): File? = modelDir().listFiles { f -> f.name.endsWith(".litertlm") && f.length() > 100_000_000 }?.maxByOrNull { it.lastModified() }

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
                    val loc = conn.getHeaderField("Location"); conn.disconnect()
                    conn = URL(loc).openConnection() as HttpURLConnection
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
                part.renameTo(target)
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
                val name = (uri.lastPathSegment?.substringAfterLast('/') ?: "model.litertlm").let { if (it.endsWith(".litertlm")) it else "$it.litertlm" }
                val target = File(modelDir(), name)
                context.contentResolver.openInputStream(uri)!!.use { inp -> target.outputStream().use { inp.copyTo(it, 1 shl 16) } }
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
        io.execute {
            try {
                val cfg = ConversationConfig(
                    systemInstruction = Contents.of(system),
                    samplerConfig = SamplerConfig(topK = 40, topP = 0.95, temperature = 0.3),
                    maxOutputToken = maxTokens,
                    tools = if (useTools) assistantTools else emptyList(),
                    automaticToolCalling = false,
                )
                val message = e.createConversation(cfg).use { conversation -> conversation.sendMessage(prompt) }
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
