package com.homesaver.ai;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends AppCompatActivity {
    private WebView webView;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        AlertNotifier.ensureChannels(this);
        AlertNotifier.clearAllAlerts(this);
        requestAppPermissions();
        startAlertService();

        webView = new WebView(this);
        setContentView(webView);

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.addJavascriptInterface(new NativeBridge(), "HomeSaverNative");
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> request.grant(request.getResources()));
            }
        });

        String shortcutPath = getIntent() != null ? getIntent().getStringExtra("shortcut_path") : null;
        String appUrl = "https" + "://" + HomeSaverAlertService.SERVER_HOST
            + (shortcutPath != null && shortcutPath.startsWith("/") ? shortcutPath : "/?source=android_apk");
        webView.loadUrl(appUrl);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String shortcutPath = intent != null ? intent.getStringExtra("shortcut_path") : null;
        if (shortcutPath != null && shortcutPath.startsWith("/") && webView != null) {
            String escaped = shortcutPath.replace("'", "");
            webView.evaluateJavascript(
                "if (typeof window.__homesaverOpenShortcut === 'function') { window.__homesaverOpenShortcut('" + escaped + "'); }",
                null
            );
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        AlertNotifier.clearAllAlerts(this);
    }

    private void requestAppPermissions() {
        List<String> needed = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.POST_NOTIFICATIONS);
            }
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO);
        }
        if (!needed.isEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toArray(new String[0]), 101);
        }
    }

    private void startAlertService() {
        try {
            Intent svc = new Intent(this, HomeSaverAlertService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc);
            } else {
                startService(svc);
            }
        } catch (Exception ignored) {}
    }

    private long lastBackPressMs = 0L;

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript(
                "(typeof window.__homesaverHandleBack === 'function' ? window.__homesaverHandleBack() : 'home')",
                value -> runOnUiThread(() -> {
                    String cleaned = value == null ? "" : value.replace("\"", "").trim();
                    if ("handled".equals(cleaned)) {
                        return;
                    }
                    long now = System.currentTimeMillis();
                    if (now - lastBackPressMs < 2000L) {
                        finish();
                    } else {
                        lastBackPressMs = now;
                        android.widget.Toast.makeText(
                            MainActivity.this,
                            "اضغط رجوع مرة أخرى للخروج · Press back again to exit",
                            android.widget.Toast.LENGTH_SHORT
                        ).show();
                    }
                })
            );
            return;
        }
        super.onBackPressed();
    }

    private final class NativeBridge {
        @JavascriptInterface
        public boolean isNativeApp() {
            return true;
        }

        @JavascriptInterface
        public void triggerAlert(String title, String body, boolean isTest) {
            AlertNotifier.showAlert(MainActivity.this, title, body, isTest);
        }
    }
}
