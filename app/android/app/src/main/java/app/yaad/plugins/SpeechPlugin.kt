package app.yaad.plugins

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(name = "Speech", permissions = [Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")])
class SpeechPlugin : Plugin() {
    private var recognizer: SpeechRecognizer? = null
    private var pending: PluginCall? = null

    @PluginMethod
    fun listen(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "microphonePermission")
            return
        }
        activity.runOnUiThread { startRecognition(call) }
    }

    @PermissionCallback
    private fun microphonePermission(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Ember needs permission to use the microphone.")
            return
        }
        activity.runOnUiThread { startRecognition(call) }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        activity.runOnUiThread {
            if (pending != null) finish(error = "Voice input cancelled.", cancel = true)
            call.resolve()
        }
    }

    @Suppress("DEPRECATION")
    private fun startRecognition(call: PluginCall) {
        if (pending != null) return call.reject("Ember is already listening.")
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
            return call.reject("This phone has no offline speech recognition.")
        }
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, "hi-IN")
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 5)
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                putExtra(RecognizerIntent.EXTRA_ENABLE_LANGUAGE_SWITCH, RecognizerIntent.LANGUAGE_SWITCH_BALANCED)
                putStringArrayListExtra(RecognizerIntent.EXTRA_LANGUAGE_SWITCH_ALLOWED_LANGUAGES, arrayListOf("hi-IN", "en-IN"))
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                // Words people say to Ember, so the on-device model prefers them over look-alikes.
                putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, BIASING)
            }
        }
        try {
            val service = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
            recognizer = service
            pending = call
            service.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) = Unit
                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEndOfSpeech() = Unit
                override fun onPartialResults(partialResults: Bundle?) = Unit
                override fun onEvent(eventType: Int, params: Bundle?) = Unit
                override fun onResults(results: Bundle?) {
                    if (recognizer !== service) return
                    val guesses = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty().map { it.trim() }.filter { it.isNotEmpty() }.distinct()
                    if (guesses.isEmpty()) finish(error = "I could not hear that. Say it again.") else finish(guesses.first(), alternatives = guesses.drop(1))
                }
                override fun onError(error: Int) {
                    if (recognizer !== service) return
                    val message = when (error) {
                        SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                runCatching { service.triggerModelDownload(intent) }
                            }
                            "The offline Hindi speech pack is needed. Try again once it has been downloaded."
                        }
                        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> "This phone's offline speech recognition has no Hindi."
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "I could not hear that. Say it again."
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Ember needs permission to use the microphone."
                        else -> "Voice input did not work. Try again."
                    }
                    finish(error = message)
                }
            })
            service.startListening(intent)
        } catch (_: RuntimeException) {
            if (pending === call) finish(error = "Voice input did not start.")
            else call.reject("Voice input did not start.")
        }
    }

    private fun finish(text: String? = null, error: String? = null, cancel: Boolean = false, alternatives: List<String> = emptyList()) {
        val call = pending
        val current = recognizer
        pending = null
        recognizer = null
        if (cancel) current?.cancel()
        current?.destroy()
        if (text != null) call?.resolve(JSObject().put("text", text).put("alternatives", JSArray(alternatives)))
        if (error != null) call?.reject(error)
    }

    private companion object {
        val BIASING = arrayListOf(
            "याद दिलाना", "बजे", "कल", "परसों", "सुबह", "शाम", "रात", "मिनट", "घंटे", "हर", "बाद", "उधार", "वापस", "रुपये",
            "कॉल", "मीटिंग", "बिल", "रिचार्ज", "दवाई", "नोट", "yaad dilana", "baje", "remind me", "meeting", "bill",
        )
    }
}
