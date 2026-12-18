package io.egregorelabs.lens.phone;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.util.regex.Pattern;

/** T-1726: validated shell appearance payload sent by the Lens web workbench. */
final class ShellAppearance {
    private static final int MAX_BYTES = 256;
    private static final Pattern HEX_RGB = Pattern.compile("^#[0-9a-fA-F]{6}$");

    final boolean light;
    final int backgroundColor;

    ShellAppearance(boolean light, int backgroundColor) {
        this.light = light;
        this.backgroundColor = backgroundColor;
    }

    static ShellAppearance parse(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_BYTES) return null;
        try {
            JsonElement parsed = JsonParser.parseString(raw);
            if (!parsed.isJsonObject()) return null;
            JsonObject obj = parsed.getAsJsonObject();
            JsonElement themeEl = obj.get("theme");
            JsonElement bgEl = obj.get("background");
            if (themeEl == null || !themeEl.isJsonPrimitive() || !themeEl.getAsJsonPrimitive().isString()) return null;
            if (bgEl == null || !bgEl.isJsonPrimitive() || !bgEl.getAsJsonPrimitive().isString()) return null;
            String theme = themeEl.getAsString();
            if (!"light".equals(theme) && !"dark".equals(theme)) return null;
            String bg = bgEl.getAsString();
            if (!HEX_RGB.matcher(bg).matches()) return null;
            int rgb = Integer.parseInt(bg.substring(1), 16);
            return new ShellAppearance("light".equals(theme), 0xFF000000 | rgb);
        } catch (RuntimeException ignored) {
            return null;
        }
    }
}
