package io.egregorelabs.lens.phone;

import com.google.gson.JsonParser;

// Standalone JVM test, no microphone or Android runtime required.
public final class SpeechRequestTest {
    public static void main(String[] args) {
        String id = "a12bcdef".repeat(4);
        String request = "{\"id\":\"" + id + "\",\"action\":\"start\",\"lang\":\"en-PH\"}";
        SpeechRequest start = SpeechRequest.parse(request);
        assert start.id.equals(id) && start.language.equals("en-PH") && start.action.equals("start");
        for (String op : new String[]{"stop", "cancel"}) {
            assert SpeechRequest.parse(request.replace("start", op)).action.equals(op);
        }
        assert SpeechRequest.parse(request.replace(id, id.toUpperCase())) == null;
        assert SpeechRequest.parse(request.replace(id, "abcd")) == null;
        assert SpeechRequest.parse(request.replace("start", "listen")) == null;
        assert SpeechRequest.parse(request.replace("en-PH", "file:///tmp")) == null;
        assert SpeechRequest.parse(request + " ".repeat(512)) == null;
        assert SpeechRequest.parse(null) == null;
        assert SpeechRequest.parse("{}") == null;
        assert SpeechRequest.parse("{") == null;
        for (String type : new String[]{"ready", "partial", "final", "error"}) {
            String content = type.equals("ready") ? null : "test \"new\"\nline";
            var response = JsonParser.parseString(start.response(type, content)).getAsJsonObject();
            assert response.get("id").getAsString().equals(id);
            assert response.get("type").getAsString().equals(type);
            if (content == null) assert response.size() == 2;
            else assert response.get(type.equals("error") ? "error" : "text").getAsString().equals(content);
        }
    }
}
