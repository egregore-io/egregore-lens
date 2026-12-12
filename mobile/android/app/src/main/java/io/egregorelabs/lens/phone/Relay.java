package io.egregorelabs.lens.phone;

import java.net.URI;
import java.util.regex.Pattern;

/** Only immutable Vite assets from the exact relay release are eligible for local delivery. */
final class Relay {
    private static final String NODE = "7c45f2b5-aafc-52cd-a731-83d661ea3806.node.egregorelabs.io";
    static final String ORIGIN = "https://" + NODE;
    static final String ENTRY = ORIGIN + "/lens/";
    private static final Pattern HASHED = Pattern.compile(
        "/lens/assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\\.(js|mjs|css|woff2|wasm|png|svg|webp)");

    static boolean owns(URI url) {
        return "https".equals(url.getScheme()) && NODE.equals(url.getRawAuthority());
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

    static String asset(URI url) {
        String path = url.getRawPath();
        if (!owns(url) || url.getRawQuery() != null || path == null || !HASHED.matcher(path).matches()) return null;
        return "public/" + path.substring("/lens/".length());
    }
}
