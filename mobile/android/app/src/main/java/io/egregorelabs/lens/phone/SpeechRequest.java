package io.egregorelabs.lens.phone;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

final class SpeechRequest {
    final String id, action, language;

    private SpeechRequest(String id, String action, String language) {
        this.id = id;
        this.action = action;
        this.language = language;
    }

    static SpeechRequest parse(String raw) {
        if (raw == null || raw.length() > 512) return null;
        try {
            JsonObject obj = JsonParser.parseString(raw).getAsJsonObject();
            String id = string(obj, "id");
            String action = string(obj, "action");
            String lang = obj.has("lang") ? string(obj, "lang") : "";
            if (!id.matches("[a-f0-9]{32}") || !action.matches("start|stop|cancel") ||
                (!lang.isEmpty() && !lang.matches("[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8}){0,5}"))) return null;
            return new SpeechRequest(id, action, lang);
        } catch (RuntimeException malformed) {
            return null;
        }
    }

    private static String string(JsonObject obj, String name) {
        var value = obj.get(name);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()
            ? value.getAsString() : "";
    }

    String response(String type, String value) {
        JsonObject obj = new JsonObject();
        obj.addProperty("id", id);
        obj.addProperty("type", type);
        if (value != null) obj.addProperty(type.equals("error") ? "error" : "text", value);
        return obj.toString();
    }
}
