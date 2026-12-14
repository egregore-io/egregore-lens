package io.egregorelabs.lens.phone;

import java.io.IOException;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;

/** One foreground sign-in attempt. Nothing is persisted across a process exit. */
final class Passkey {
    private static final String LOGIN = "/login?mode=device&returnTo=%2Flens%2F";
    private static final Pattern CALLBACK = Pattern.compile(
        "io\\.egregorelabs\\.lens\\.phone://passkey/finish\\?code=([a-zA-Z0-9_-]{43})&state=([a-zA-Z0-9_-]{43})");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Base64.Encoder URL_SAFE = Base64.getUrlEncoder().withoutPadding();
    private final long started;
    private final String verifier = random();
    private final String state = random();
    private boolean used;

    Passkey(long now) { started = now; }

    private static String random() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return URL_SAFE.encodeToString(bytes);
    }

    static String challenge(String verifier) {
        try {
            return URL_SAFE.encodeToString(MessageDigest.getInstance("SHA-256")
                .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    // Caller checks the selected node first.
    static boolean isLogin(URI uri) {
        return "/login".equals(uri.getRawPath()) && "mode=device&returnTo=/lens/".equals(uri.getQuery())
            && uri.getRawFragment() == null;
    }

    String authorize(String origin) {
        return origin + LOGIN + "&lensApp=android&code_challenge=" + challenge(verifier) + "&state=" + state;
    }

    // The Gateway gives the actual code a 60-second lifetime. This longer
    // browser round-trip budget includes time spent choosing a passkey.
    String redeem(String callback, long now) {
        if (used || now < started || now - started >= 300_000 || callback == null || callback.length() > 200) return null;
        Matcher fields = CALLBACK.matcher(callback);
        if (!fields.matches() || !state.equals(fields.group(2))) return null;
        used = true;
        return "{\"code\":\"" + fields.group(1) + "\",\"state\":\"" + state + "\",\"codeVerifier\":\"" + verifier + "\"}";
    }

    static boolean acceptCookie(String value) {
        if (value == null || value.contains("\n") || value.contains("\r")) return false;
        String[] fields = value.split(";", -1);
        if (fields.length < 5 || fields.length > 6 || !fields[0].matches("nexus_device_session=nx_dev_[A-Za-z0-9_-]{43}")) return false;
        Set<String> attributes = new HashSet<>();
        boolean sawMaxAge = false;
        for (int i = 1; i < fields.length; i++) {
            String attr = fields[i].trim().toLowerCase(Locale.ROOT);
            if (attr.startsWith("max-age=")) {
                if (sawMaxAge || !attr.matches("max-age=[1-9][0-9]{0,9}")) return false;
                sawMaxAge = true;
            } else if (!attributes.add(attr)) {
                return false;
            }
        }
        int expectedFixed = sawMaxAge ? fields.length - 2 : fields.length - 1;
        return attributes.size() == 4 && expectedFixed == 4 &&
            attributes.contains("path=/") && attributes.contains("secure") &&
            attributes.contains("httponly") && attributes.contains("samesite=lax");
    }

    /** Worker thread only. No redirects, callback-supplied host, or browser cookie import. */
    static String exchange(String origin, String json) throws IOException {
        URL url = URI.create(origin + "/api/v1/device-auth/android/exchange").toURL();
        HttpsURLConnection request = (HttpsURLConnection) url.openConnection();
        try {
            request.setInstanceFollowRedirects(false);
            request.setUseCaches(false);
            request.setConnectTimeout(10_000);
            request.setReadTimeout(15_000);
            request.setRequestMethod("POST");
            request.setRequestProperty("Content-Type", "application/json");
            request.setRequestProperty("Origin", origin);
            request.setDoOutput(true);
            byte[] data = json.getBytes(StandardCharsets.UTF_8);
            request.setFixedLengthStreamingMode(data.length);
            try (OutputStream out = request.getOutputStream()) { out.write(data); }
            if (request.getResponseCode() != 204) return null;
            String value = request.getHeaderField("Set-Cookie");
            return acceptCookie(value) ? value : null;
        } finally {
            request.disconnect();
        }
    }
}
