package io.egregorelabs.lens.phone;

import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.FrameLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.io.IOException;
import java.net.URI;
import java.util.Collections;

public final class MainActivity extends BridgeActivity {
    private static final int DARK = Color.rgb(16, 16, 20);

    @Override protected void load() {
        super.load();
        WebView view = bridge.getWebView();
        view.stopLoading();
        // Keep Capacitor's local plugin origin separate from the remote site, including
        // the legacy JavascriptInterface fallback on old versions of System WebView.
        view.removeJavascriptInterface("androidBridge");
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setJavaScriptCanOpenWindowsAutomatically(false);
        view.setBackgroundColor(DARK);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        FrameLayout content = findViewById(android.R.id.content);
        content.setBackgroundColor(DARK);
        ViewCompat.setOnApplyWindowInsetsListener(content, (root, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            root.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);

        Button retry = new Button(this);
        retry.setBackgroundColor(DARK);
        retry.setTextColor(Color.WHITE);
        retry.setAllCaps(false);
        retry.setText("Lens is offline. Tap to reconnect.");
        retry.setOnClickListener(v -> {
            retry.setVisibility(View.GONE);
            view.loadUrl(Relay.ENTRY);
        });
        content.addView(retry, new FrameLayout.LayoutParams(-1, -1));
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            retry.setText("Update Android System WebView to use passkeys. Tap to open Lens in your browser.");
            retry.setOnClickListener(v -> {
                try {
                    new CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(Relay.ENTRY));
                } catch (android.content.ActivityNotFoundException missing) {
                    openBrowser(Uri.parse(Relay.ENTRY));
                }
            });
            return;
        }
        retry.setVisibility(View.GONE);
        WebSettingsCompat.setWebAuthenticationSupport(view.getSettings(),
            WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(view, "lensHaptic", Collections.singleton(Relay.ORIGIN),
                (sender, message, origin, mainFrame, reply) -> {
                    if (mainFrame && "hold".equals(message.getData())) {
                        sender.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
                    }
                });
        }

        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
                return route(request.getUrl(), request.isForMainFrame());
            }

            @Override public boolean shouldOverrideUrlLoading(WebView web, String url) {
                return route(Uri.parse(url), true);
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                if (!"GET".equals(request.getMethod()) || request.isForMainFrame()) return null;
                try {
                    String file = Relay.asset(URI.create(request.getUrl().toString()));
                    if (file != null) return new WebResourceResponse(Relay.mime(file), null, getAssets().open(file));
                } catch (IOException | IllegalArgumentException missing) {
                    // Another desktop release, or an unknown path: let HTTPS serve it.
                }
                return null;
            }

            @Override public void onReceivedError(WebView web, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) retry.setVisibility(View.VISIBLE);
            }

            @Override public void onReceivedHttpError(WebView web, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame() && response.getStatusCode() >= 500) retry.setVisibility(View.VISIBLE);
            }
        });
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                String current = view.getUrl();
                if (current == null || !current.startsWith(Relay.ENTRY) || retry.isShown()) {
                    moveTaskToBack(true);
                    return;
                }
                view.evaluateJavascript("window.dispatchEvent(new Event('lens:android-back',{cancelable:true}))",
                    unhandled -> { if ("true".equals(unhandled)) moveTaskToBack(true); });
            }
        });
        view.loadUrl(Relay.ENTRY);
    }

    private boolean route(Uri uri, boolean topLevel) {
        try {
            if (Relay.owns(URI.create(uri.toString()))) return false;
        } catch (IllegalArgumentException invalid) {
            return true;
        }
        if (topLevel && "https".equals(uri.getScheme())) openBrowser(uri);
        return true;
    }

    private void openBrowser(Uri uri) {
        Intent browser = new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE);
        try {
            startActivity(browser);
        } catch (android.content.ActivityNotFoundException missing) {
            android.widget.Toast.makeText(this, "No browser installed", android.widget.Toast.LENGTH_SHORT).show();
        }
    }
}
