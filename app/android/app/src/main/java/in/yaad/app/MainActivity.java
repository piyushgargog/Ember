package in.yaad.app;

import android.content.Intent;
import android.net.Uri;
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
import app.yaad.plugins.WidgetPlugin;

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

    // "Share to Ember": turn shared text into an ember://share link so the web layer receives it
    // through the same deep-link path as the widget. The app only pre-fills the assistant with it.
    private static Intent shareAsLink(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return intent;
        CharSequence body = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (body == null) return intent;
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        String text = body.toString();
        if (subject != null && !subject.isEmpty() && !text.contains(subject)) text = subject + "\n" + text;
        if (text.length() > 4000) text = text.substring(0, 4000);
        Uri link = new Uri.Builder().scheme("ember").authority("share").appendQueryParameter("text", text).build();
        return new Intent(Intent.ACTION_VIEW, link);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(shareAsLink(intent));
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        setIntent(shareAsLink(getIntent()));
        registerPlugin(GemmaPlugin.class);
        registerPlugin(PasskeyPlugin.class);
        registerPlugin(PinProtectionPlugin.class);
        registerPlugin(BiometricPlugin.class);
        registerPlugin(SmsPlugin.class);
        registerPlugin(SpeechPlugin.class);
        registerPlugin(GoogleAuthPlugin.class);
        registerPlugin(ReminderPushPlugin.class);
        registerPlugin(SecureClipboardPlugin.class);
        registerPlugin(WidgetPlugin.class);
        super.onCreate(savedInstanceState);
        // No screenshots, screen recording or Recents thumbnail anywhere in the app.
        if (!BuildConfig.EMBER_TEST) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        EdgeToEdge.enable(this);
    }
}
