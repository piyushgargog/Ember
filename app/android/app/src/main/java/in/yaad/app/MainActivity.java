package in.yaad.app;

import android.os.Bundle;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import com.getcapacitor.WebViewListener;
import android.view.WindowManager;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import app.yaad.plugins.BiometricPlugin;
import app.yaad.plugins.GemmaPlugin;
import app.yaad.plugins.GoogleAuthPlugin;
import app.yaad.plugins.PasskeyPlugin;
import app.yaad.plugins.PinProtectionPlugin;
import app.yaad.plugins.ReminderPushPlugin;
import app.yaad.plugins.SecureClipboardPlugin;
import app.yaad.plugins.SmsPlugin;
import app.yaad.plugins.SpeechPlugin;

public class MainActivity extends BridgeActivity {
    // Capacitor doesn't recover when Android kills the WebView's renderer (low memory, e.g. while the
    // 2.5 GB Gemma model is loaded) — the screen just stays black. Rebuild the activity instead.
    // Data is safe: everything is already saved encrypted; the app opens on the lock screen.
    @Override
    protected void load() {
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.w("Ember", "WebView renderer gone (crash=" + detail.didCrash() + "), recreating");
                runOnUiThread(MainActivity.this::recreate);
                return true;
            }
        });
        super.load();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(GemmaPlugin.class);
        registerPlugin(PasskeyPlugin.class);
        registerPlugin(PinProtectionPlugin.class);
        registerPlugin(BiometricPlugin.class);
        registerPlugin(SmsPlugin.class);
        registerPlugin(SpeechPlugin.class);
        registerPlugin(GoogleAuthPlugin.class);
        registerPlugin(ReminderPushPlugin.class);
        registerPlugin(SecureClipboardPlugin.class);
        super.onCreate(savedInstanceState);
        // No screenshots, screen recording or Recents thumbnail anywhere in the app.
        if (!BuildConfig.EMBER_TEST) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        EdgeToEdge.enable(this);
    }
}
