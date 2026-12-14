package io.egregorelabs.lens.phone;

import java.net.URI;
import java.util.regex.Pattern;

/** Synthetic inputs only. No browser, profile, or real network access. */
public final class PasskeyTest {
    public static void main(String[] args) {
        String origin = "https://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.node.egregorelabs.io";
        String login = origin + "/login?mode=device&returnTo=%2Flens%2F";
        assert Passkey.isLogin(URI.create(login));
        assert !Passkey.isLogin(URI.create(login + "&returnTo=/elsewhere"));
        assert !Passkey.isLogin(URI.create(origin + "/login?mode=device&returnTo=/other"));
        assert Passkey.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
            .equals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        Passkey pending = new Passkey(123L);
        String start = pending.authorize(origin);
        String prefix = login + "&lensApp=android&code_challenge=";
        assert start.matches(Pattern.quote(prefix) + "[A-Za-z0-9_-]{43}&state=[A-Za-z0-9_-]{43}");
        assert !new Passkey(123L).authorize(origin).equals(start);
        String state = start.substring(start.lastIndexOf('=') + 1);
        String code = "A".repeat(43);
        String callback = "io.egregorelabs.lens.phone://passkey/finish?code=" + code + "&state=" + state;
        assert pending.redeem(callback.replace("passkey/", "other/"), 456L) == null;
        assert pending.redeem(callback.replace("finish", "finish/"), 456L) == null;
        assert pending.redeem(callback + "&state=" + state, 456L) == null;
        assert pending.redeem(callback.replace(state, code), 456L) == null;
        assert pending.redeem(callback.replace(code, "%20"), 456L) == null;
        assert pending.redeem(callback + "#more", 456L) == null;
        String body = pending.redeem(callback, 456L);
        assert body.contains("\"code\":\"" + code + "\"") && body.contains("\"state\":\"" + state + "\"");
        String verifier = body.split("\"codeVerifier\":\"")[1].split("\"")[0];
        assert verifier.length() == 43 && !start.contains(verifier);
        assert start.contains("code_challenge=" + Passkey.challenge(verifier) + "&");
        assert pending.redeem(callback, 457L) == null;
        Passkey expired = new Passkey(123L);
        String next = expired.authorize(origin);
        assert expired.redeem(callback.replace(state, next.substring(next.lastIndexOf('=') + 1)), 600_123L) == null;
        String cookie = "nexus_device_session=nx_dev_" + code + "; HttpOnly; SameSite=Lax; Path=/; Secure";
        assert Passkey.acceptCookie(cookie);
        String persistentCookie = "nexus_device_session=nx_dev_" + code + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure";
        assert Passkey.acceptCookie(persistentCookie);
        for (String invalid : new String[] {
            "; Domain=node.egregorelabs.io",
            "; Path=/api",
            "; Max-Age=0",
            "; Max-Age=-1",
            "; Max-Age=abc",
            "\r\n",
            ", extra=1",
        })
            assert !Passkey.acceptCookie(cookie + invalid);
        assert !Passkey.acceptCookie(persistentCookie + "; Max-Age=60");
        assert !Passkey.acceptCookie(cookie.replace("; Secure", ""));
        assert !Passkey.acceptCookie(cookie.replace("HttpOnly", "none"));
        System.out.println("Passkey PKCE, callback, retry and cookie checks passed");
    }
}
