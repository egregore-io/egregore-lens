package io.egregorelabs.lens.phone;

import java.net.URI;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.util.Base64;
import java.util.HexFormat;
import java.nio.charset.StandardCharsets;
import com.google.zxing.BarcodeFormat;
import com.google.zxing.qrcode.QRCodeWriter;

public final class RelayTest {
    private static Relay screenshot(String value) throws Exception {
        var qr = new QRCodeWriter().encode(value, BarcodeFormat.QR_CODE, 530, 530);
        int[] pixels = new int[720 * 1340];
        java.util.Arrays.fill(pixels, 0xff111111);
        for (int y = 0; y < 530; y++)
            for (int x = 0; x < 530; x++)
                pixels[(y + 370) * 720 + 95 + x] = qr.get(x, y) ? 0xff000000 : 0xffffffff;
        return RelayQr.decode(pixels, 720, 1340);
    }

    public static void main(String[] args) throws Exception {
        String id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        String host = id + ".node.egregorelabs.io";
        String origin = "https://" + host;
        String entry = origin + "/lens/";
        Relay relay = Relay.parse(id);
        assert relay.permitsMicrophone(origin, entry);
        assert relay.permitsMicrophone(origin + "/", entry + "#chat");
        assert !relay.permitsMicrophone(origin + ".example.org", entry);
        assert !relay.permitsMicrophone(origin, origin + "/login");
        assert !relay.permitsMicrophone(origin, null);
        for (String value : new String[] {id, host, origin, entry, origin + "/", "  " + id.toUpperCase() + "  "}) {
            assert Relay.parse(value).entry.equals(entry);
        }
        for (String value : new String[] {"", "nx_pair_" + "x".repeat(32), "http://" + host,
                origin + ".example.org", origin + ":443", origin + "/login", origin + "?pair=a",
                "https://evil@" + host, origin + "@elsewhere.test", origin + "/lens/#bad", "{"}) {
            assert Relay.parse(value) == null : value;
        }
        assert relay.owns(URI.create(origin + "/login?mode=device"));
        assert !relay.owns(URI.create(entry.replace("https:", "http:")));
        assert !relay.owns(URI.create(origin + ".example.org/lens/"));
        assert !relay.owns(URI.create(origin + ":8080/lens/"));
        assert relay.asset(URI.create(entry + "assets/main-2mxq_8TG.js")).equals("public/assets/main-2mxq_8TG.js");
        for (String path : new String[] { "", "socket", "index.html", "assets/plain.js",
                "assets/../settings.json", "assets/f-12345678.js?change=1", "assets/h-12345678.html" }) {
            assert relay.asset(URI.create(entry + path)) == null : path;
        }
        assert relay.asset(URI.create("https://example.org/lens/assets/main-2mxq_8TG.js")) == null;
        assert Relay.pairing(entry) == null; // no generic website QR
        var keys = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
        byte[] der = keys.getPublic().getEncoded();
        String fp = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(der));
        long expiry = System.currentTimeMillis() + 120000;
        var signer = Signature.getInstance("Ed25519");
        signer.initSign(keys.getPrivate());
        signer.update(("nexus-enroll-qr-v1|" + id + "|1|denr_" + id + "|" + expiry).getBytes(StandardCharsets.UTF_8));
        String payload = """
            {"version":1,"nodeId":"%s","keyEpoch":1,"signingFingerprint":"%s",
            "publicKeySpkiB64":"%s","enrollmentId":"denr_%s","pairingCode":"nx_pair_%s",
            "confirmationCode":"123456","expiresAt":%d,"publicUrl":"%s",
            "webAuthnRpId":"node.egregorelabs.io","nodeSignature":"%s"}
            """.formatted(id, fp, Base64.getEncoder().encodeToString(der), id, "x".repeat(32),
                expiry, origin, Base64.getUrlEncoder().withoutPadding().encodeToString(signer.sign()));
        assert Relay.parse(payload).entry.equals(entry);
        assert Relay.pairing(payload).nodeId.equals(id);
        assert screenshot(payload).nodeId.equals(id);
        assert screenshot(entry) == null;
        assert screenshot(payload.replace("Epoch\":1", "Epoch\":2")) == null;
        assert RelayQr.decode(new int[100], 10, 10) == null;
        assert Relay.parse(payload.replace("Epoch\":1", "Epoch\":2")) == null;
        assert Relay.parse(payload.replace(origin, "https://elsewhere.test")) == null;
        assert Relay.parse(payload.replace(fp, "0".repeat(64))) == null;
        assert Relay.parse(payload.replace("nx_pair_", "other_")) == null;
        assert Relay.parse(payload.replaceFirst("version", "version\":1,\"version")) == null;
        assert Relay.parse(payload + "{}") == null;
        System.out.println("Relay origin and packaged assets passed");
    }
}
