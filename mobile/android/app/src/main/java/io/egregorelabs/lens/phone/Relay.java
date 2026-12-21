package io.egregorelabs.lens.phone;

import java.net.URI;
import java.io.IOException;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import com.google.crypto.tink.subtle.Ed25519Verify;
import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;

/** Only immutable Vite assets from the exact relay release are eligible for local delivery. */
final class Relay {
    private static final String SUFFIX = ".node.egregorelabs.io";
    private static final String UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
    private static final Pattern ADDRESS = Pattern.compile(
        "(?:https://)?(" + UUID + ")" + Pattern.quote(SUFFIX) + "(?:/lens)?/?");
    final String nodeId;
    final String origin;
    final String entry;

    private Relay(String id) {
        nodeId = id;
        origin = "https://" + id + SUFFIX;
        entry = origin + "/lens/";
    }

    static Relay parse(String raw) {
        if (raw == null || raw.length() > 4096) return null;
        String value = raw.trim();
        if (value.startsWith("{")) return pairing(value);
        value = value.toLowerCase(Locale.ROOT);
        if (value.matches(UUID)) return new Relay(value);
        Matcher address = ADDRESS.matcher(value);
        return address.matches() ? new Relay(address.group(1)) : null;
    }

    /** Only the signed Nexus revision 1 enrollment shape fills a node from a QR.
     * Its included public key is not a trust anchor: this checks consistency,
     * never authenticates, and never takes a redirect from the payload. */
    static Relay pairing(String raw) {
        if (raw == null || raw.length() > 4096) return null;
        try (JsonReader reader = new JsonReader(new StringReader(raw))) {
            Map<String,String> fields = new HashMap<>();
            reader.beginObject();
            while (reader.hasNext()) {
                String name = reader.nextName();
                if (fields.containsKey(name)) return null;
                JsonToken type = reader.peek();
                if (type == JsonToken.NULL) {
                    reader.nextNull();
                    fields.put(name, null);
                } else if (type == JsonToken.STRING || type == JsonToken.NUMBER) {
                    fields.put(name, reader.nextString());
                } else return null;
            }
            reader.endObject();
            if (reader.peek() != JsonToken.END_DOCUMENT || !"1".equals(fields.get("version"))) return null;
            String id = fields.get("nodeId");
            String epoch = fields.get("keyEpoch");
            String enrollment = fields.get("enrollmentId");
            String expires = fields.get("expiresAt");
            String code = fields.get("pairingCode");
            if (id == null || !id.matches(UUID) || epoch == null || !epoch.matches("[1-9][0-9]*")
                    || enrollment == null || !enrollment.matches("denr_" + UUID)
                    || code == null || !code.matches("nx_pair_[A-Za-z0-9_-]{32}")
                    || expires == null || Long.parseLong(expires) <= System.currentTimeMillis()) return null;
            Relay relay = new Relay(id);
            String url = fields.get("publicUrl");
            if (url != null && !relay.origin.equals(url) && !(relay.origin + "/").equals(url)) return null;
            String der = fields.get("publicKeySpkiB64");
            String signature = fields.get("nodeSignature");
            if (der == null || signature == null) return null;
            byte[] spki = Base64.getDecoder().decode(der);
            byte[] ed25519Prefix = Base64.getDecoder().decode("MCowBQYDK2VwAyEA");
            if (spki.length != ed25519Prefix.length + 32 ||
                    !Arrays.equals(ed25519Prefix, Arrays.copyOf(spki, ed25519Prefix.length))) return null;
            StringBuilder fp = new StringBuilder();
            for (byte b : MessageDigest.getInstance("SHA-256").digest(spki)) {
                fp.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            }
            if (!fp.toString().equals(fields.get("signingFingerprint"))) return null;
            String statement = "nexus-enroll-qr-v1|" + id + "|" + epoch + "|" + enrollment + "|" + expires;
            new Ed25519Verify(Arrays.copyOfRange(spki, ed25519Prefix.length, spki.length))
                .verify(Base64.getUrlDecoder().decode(signature), statement.getBytes(StandardCharsets.UTF_8));
            return relay;
        } catch (IOException | GeneralSecurityException | IllegalStateException | IllegalArgumentException invalid) {
            return null;
        }
    }
    private static final Pattern HASHED = Pattern.compile(
        "/lens/assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\\.(js|mjs|css|woff2|wasm|png|svg|webp)");

    boolean owns(URI url) {
        return "https".equals(url.getScheme()) && (nodeId + SUFFIX).equals(url.getRawAuthority());
    }

    boolean permitsMicrophone(String requester, String page) {
        return (origin.equals(requester) || (origin + "/").equals(requester))
                && page != null && page.startsWith(entry);
    }

    static String mime(String file) {
        switch (file.substring(file.lastIndexOf('.') + 1)) {
            case "css": return "text/css";
            case "wasm": return "application/wasm";
            case "woff2": return "font/woff2";
            case "svg": return "image/svg+xml";
            case "webp": return "image/webp";
            case "png": return "image/png";
            default: return "text/javascript";
        }
    }

    String asset(URI url) {
        String path = url.getRawPath();
        if (!owns(url) || url.getRawQuery() != null || path == null || !HASHED.matcher(path).matches()) return null;
        return "public/" + path.substring("/lens/".length());
    }
}
