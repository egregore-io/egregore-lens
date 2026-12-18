package io.egregorelabs.lens.phone;

import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ActionMode;
import android.view.MenuItem;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.PermissionRequest;
import android.webkit.CookieManager;
import android.widget.FrameLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;
import java.io.IOException;
import java.net.URI;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends BridgeActivity {
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private FrameLayout content;
    private NodeEntry entry;
    private WebView view;
    private Relay node;
    private Passkey pending;
    private boolean webPasskey;
    private boolean inPlaceUnlock;
    private final SpeechInput speech = new SpeechInput(this);

    @Override protected void onCreate(Bundle saved) {
        // The process did not survive the Custom Tab: no pending PKCE proof.
        // In particular never expose the callback to Capacitor's launch URL.
        setIntent(new Intent(Intent.ACTION_MAIN));
        super.onCreate(saved);
    }

    @Override protected void load() {
        super.load();
        view = bridge.getWebView();
        view.stopLoading();
        // Keep Capacitor's local plugin origin separate from the remote site, including
        // the legacy JavascriptInterface fallback on old versions of System WebView.
        view.removeJavascriptInterface("androidBridge");
        view.removeJavascriptInterface("CapacitorCookiesAndroidInterface");
        view.removeJavascriptInterface("CapacitorHttpAndroidInterface");
        // Capacitor installs a process-wide CookieHandler that otherwise
        // mirrors native HTTP responses before we can check the node or reply.
        // Lens owns this process; only WebView should manage web cookies.
        java.net.CookieHandler.setDefault(null);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setJavaScriptCanOpenWindowsAutomatically(false);
        // Capacitor prompts Android for RECORD_AUDIO. Only forward a
        // microphone-only request from the selected node's Lens surface.
        view.setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override public void onPermissionRequest(PermissionRequest request) {
                String[] resources = request.getResources();
                if (node == null || entry == null || entry.visible() ||
                        resources.length != 1 || !PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0]) ||
                        !node.permitsMicrophone(request.getOrigin().toString(), view.getUrl())) {
                    request.deny();
                    return;
                }
                super.onPermissionRequest(request);
            }
        });
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        content = findViewById(android.R.id.content);
        applySystemShellAppearance();
        ViewCompat.setOnApplyWindowInsetsListener(content, (root, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            root.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);

        entry = new NodeEntry(this, content);
        entry.pick(this::connect);
    }

    private void connect(Relay selected) {
        node = selected;
        RelayStore.save(this, node);
        webPasskey = BuildConfig.WEBVIEW_PASSKEY &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION);
        if (webPasskey) WebSettingsCompat.setWebAuthenticationSupport(view.getSettings(),
                WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(view, "lensSpeech", Collections.singleton(selected.origin),
                (sender, message, origin, mainFrame, reply) -> {
                    if (!mainFrame || sender != view ||
                        message.getType() != androidx.webkit.WebMessageCompat.TYPE_STRING) return;
                    speech.receive(message.getData(), reply, () -> selected == node &&
                        !isFinishing() && !isDestroyed() && view.isShown() && !entry.visible() &&
                        selected.permitsMicrophone(origin.toString(), view.getUrl()));
                });
            WebViewCompat.addWebMessageListener(view, "lensNode", Collections.singleton(node.origin),
                (sender, message, origin, mainFrame, reply) -> {
                    if (mainFrame && "switch".equals(message.getData())) switchNode();
                });
            WebViewCompat.addWebMessageListener(view, "lensAuth", Collections.singleton(node.origin),
                (sender, message, origin, mainFrame, reply) -> {
                    if (mainFrame && "unlock".equals(message.getData())) {
                        inPlaceUnlock = true;
                        beginPasskey();
                    }
                });
            WebViewCompat.addWebMessageListener(view, "lensHaptic", Collections.singleton(node.origin),
                (sender, message, origin, mainFrame, reply) -> {
                    if (mainFrame && "hold".equals(message.getData())) {
                        sender.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
                    }
                });
            WebViewCompat.addWebMessageListener(view, "lensAppearance", Collections.singleton(selected.origin),
                (sender, message, origin, mainFrame, reply) -> {
                    if (!mainFrame || sender != view || selected != node ||
                        message.getType() != androidx.webkit.WebMessageCompat.TYPE_STRING) return;
                    ShellAppearance next = ShellAppearance.parse(message.getData());
                    if (next == null) return;
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed() && selected == node && (entry == null || !entry.visible())) {
                            applyShellAppearance(next.light, next.backgroundColor);
                        }
                    });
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
                    String file = selected.asset(URI.create(request.getUrl().toString()));
                    if (file != null) return new WebResourceResponse(Relay.mime(file), null, getAssets().open(file));
                } catch (IOException | IllegalArgumentException missing) {
                    // Another desktop release, or an unknown path: let HTTPS serve it.
                }
                return null;
            }

            @Override public void onReceivedError(WebView web, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !entry.visible()) offline();
            }

            @Override public void onReceivedHttpError(WebView web, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame() && response.getStatusCode() >= 400) offline();
            }

            @Override public void onPageStarted(WebView web, String url, android.graphics.Bitmap icon) {
                speech.abort();
                if (!webPasskey && loginUri(url)) {
                    web.stopLoading();
                    login(null);
                    return;
                }
                super.onPageStarted(web, url, icon);
            }
        });
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                String current = view.getUrl();
                if (entry.visible()) {
                    switchNode();
                    return;
                }
                if (current == null || !current.startsWith(selected.entry)) {
                    moveTaskToBack(true);
                    return;
                }
                view.evaluateJavascript("window.dispatchEvent(new Event('lens:android-back',{cancelable:true}))",
                    unhandled -> { if ("true".equals(unhandled)) moveTaskToBack(true); });
            }
        });
        openNode();
    }

    private ActionMode selectionMode;

    @Override public void onActionModeStarted(ActionMode mode) {
        super.onActionModeStarted(mode);
        if (mode.getType() != ActionMode.TYPE_FLOATING || node == null || view == null ||
            view.getUrl() == null || !view.getUrl().startsWith(node.entry)) return;
        selectionMode = mode;
        // Keep selected text in the renderer. Ask only whether this selection
        // belongs to a writable comment target; recheck on activation.
        view.evaluateJavascript("!window.dispatchEvent(new Event('lens:can-comment',{cancelable:true}))", ok -> {
            if (mode != selectionMode || !"true".equals(ok)) return;
            MenuItem item = mode.getMenu().add(0, View.generateViewId(), 0, "Comment");
            item.setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM);
            item.setOnMenuItemClickListener(ignored -> {
                if (selectionMode != mode || node == null || view.getUrl() == null ||
                    !view.getUrl().startsWith(node.entry)) return false;
                view.evaluateJavascript("!window.dispatchEvent(new Event('lens:comment-selection',{cancelable:true}))",
                    handled -> { if (mode == selectionMode && "true".equals(handled)) mode.finish(); });
                return true;
            });
            mode.invalidate();
        });
    }

    @Override public void onActionModeFinished(ActionMode mode) {
        if (selectionMode == mode) selectionMode = null;
        super.onActionModeFinished(mode);
    }

    private void applySystemShellAppearance() {
        boolean isNight = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
        int surface = ContextCompat.getColor(this, R.color.lens_surface);
        applyShellAppearance(!isNight, surface);
    }

    private void applyShellAppearance(boolean light, int backgroundColor) {
        if (view != null) view.setBackgroundColor(backgroundColor);
        if (content != null) content.setBackgroundColor(backgroundColor);
        getWindow().setStatusBarColor(backgroundColor);
        getWindow().setNavigationBarColor(backgroundColor);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
            getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(light);
            controller.setAppearanceLightNavigationBars(light);
        }
    }

    private void switchNode() {
        speech.abort();
        pending = null;
        applySystemShellAppearance();
        // Never reuse the previous node's navigation history or listeners.
        view.stopLoading();
        recreate();
    }

    private void openNode() {
        entry.hide();
        view.loadUrl(node.entry);
    }

    private void offline() {
        speech.abort();
        applySystemShellAppearance();
        entry.show("Can’t open Lens", node.origin, "Try again", this::openNode, this::switchNode);
    }

    private boolean loginUri(String raw) {
        try {
            URI parsed = URI.create(raw);
            return node.owns(parsed) && Passkey.isLogin(parsed);
        } catch (IllegalArgumentException ignored) { return false; }
    }

    private void login(String message) {
        speech.abort();
        applySystemShellAppearance();
        entry.show("Sign in to Lens", (message == null ? "" : message + "\n") + node.origin,
            "Continue with passkey", this::beginPasskey, this::switchNode);
    }

    private void beginPasskey() {
        pending = new Passkey(SystemClock.elapsedRealtime());
        CustomTabsIntent tab = new CustomTabsIntent.Builder().build();
        Intent service = new Intent("android.support.customtabs.action.CustomTabsService").setPackage("com.android.chrome");
        if (getPackageManager().resolveService(service, 0) != null) tab.intent.setPackage("com.android.chrome");
        try {
            tab.launchUrl(this, Uri.parse(pending.authorize(node.origin)));
        } catch (android.content.ActivityNotFoundException unavailable) {
            pending = null;
            login("Install Chrome to continue.");
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        // Capacitor forwards intent data to the page. This callback is native-only.
        super.onNewIntent(new Intent(Intent.ACTION_MAIN));
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || pending == null) return;
        String json = pending.redeem(intent.getDataString(), SystemClock.elapsedRealtime());
        if (json == null) return;
        Passkey attempt = pending;
        String origin = node.origin;
        entry.show("Signing in", origin, "Please wait…", null, this::switchNode);
        network.execute(() -> {
            String reply;
            try {
                reply = Passkey.exchange(origin, json);
            } catch (IOException | SecurityException failure) {
                reply = null;
            }
            String cookie = reply;
            runOnUiThread(() -> {
                if (pending != attempt || isDestroyed() || isFinishing()) return;
                if (cookie == null) {
                    pending = null;
                    login("Sign-in expired or was interrupted. Try again.");
                    return;
                }
                CookieManager.getInstance().setCookie(origin, cookie, accepted -> {
                    if (pending != attempt || isDestroyed() || isFinishing()) return;
                    pending = null;
                    boolean resumeInPlace = inPlaceUnlock;
                    inPlaceUnlock = false;
                    if (Boolean.TRUE.equals(accepted)) {
                        CookieManager.getInstance().flush();
                        String currentUrl = view.getUrl();
                        if (resumeInPlace && currentUrl != null && currentUrl.startsWith(node.entry)) {
                            entry.hide();
                            view.evaluateJavascript("window.dispatchEvent(new Event('lens:auth-unlocked'))", null);
                        } else {
                            openNode();
                        }
                    } else {
                        login("Sign-in could not be saved. Try again.");
                    }
                });
            });
        });
    }

    @Override public void onResume() {
        super.onResume();
        speech.resume();
    }

    @Override public void onPause() {
        speech.pause();
        super.onPause();
    }

    @Override public void onStop() {
        speech.abort();
        super.onStop();
    }

    @Override public void onDestroy() {
        speech.abort();
        pending = null;
        network.shutdownNow();
        super.onDestroy();
    }

    private boolean route(Uri uri, boolean topLevel) {
        try {
            if (topLevel && !webPasskey && loginUri(uri.toString())) {
                login(null);
                return true;
            }
            if (node.owns(URI.create(uri.toString()))) return false;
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
