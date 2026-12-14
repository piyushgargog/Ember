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
            call.reject("Ember ko microphone permission chahiye.")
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
        if (pending != null) return call.reject("Voice input already chal raha hai.")
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
            return call.reject("Is phone par offline speech recognition available nahi hai.")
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
                    if (guesses.isEmpty()) finish(error = "Awaaz samajh nahi aayi. Dobara bolo.") else finish(guesses.first(), alternatives = guesses.drop(1))
                }
                override fun onError(error: Int) {
                    if (recognizer !== service) return
                    val message = when (error) {
                        SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                runCatching { service.triggerModelDownload(intent) }
                            }
                            "Hindi offline speech pack chahiye. Pack ready hone ke baad dobara try karo."
                        }
                        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> "Is phone ka offline recognizer Hindi support nahi karta."
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "Awaaz samajh nahi aayi. Dobara bolo."
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Ember ko microphone permission chahiye."
                        else -> "Offline voice input nahi chal paaya. Dobara try karo."
                    }
                    finish(error = message)
                }
            })
            service.startListening(intent)
        } catch (_: RuntimeException) {
            if (pending === call) finish(error = "Offline voice input start nahi hua.")
            else call.reject("Offline voice input start nahi hua.")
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
