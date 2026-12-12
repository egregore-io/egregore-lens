package io.egregorelabs.lens.phone;

import java.net.URI;

public final class RelayTest {
    public static void main(String[] args) {
        String entry = "https://7c45f2b5-aafc-52cd-a731-83d661ea3806.node.egregorelabs.io/lens/";
        assert Relay.ENTRY.equals(entry);
        assert Relay.owns(URI.create(Relay.ORIGIN + "/login?mode=device"));
        assert !Relay.owns(URI.create(entry.replace("https:", "http:")));
        assert !Relay.owns(URI.create(Relay.ORIGIN + ".example.org/lens/"));
        assert !Relay.owns(URI.create(Relay.ORIGIN + ":8080/lens/"));
        assert Relay.asset(URI.create(entry + "assets/main-2mxq_8TG.js")).equals("public/assets/main-2mxq_8TG.js");
        for (String path : new String[] { "", "socket", "index.html", "assets/plain.js",
                "assets/../settings.json", "assets/f-12345678.js?change=1", "assets/h-12345678.html" }) {
            assert Relay.asset(URI.create(entry + path)) == null : path;
        }
        assert Relay.asset(URI.create("https://example.org/lens/assets/main-2mxq_8TG.js")) == null;
        System.out.println("Relay origin and packaged assets passed");
    }
}
