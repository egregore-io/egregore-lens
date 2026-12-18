package io.egregorelabs.lens.phone;

// Standalone JVM test, no Android runtime required.
public final class ShellAppearanceTest {
    public static void main(String[] args) {
        ShellAppearance light = ShellAppearance.parse("{\"theme\":\"light\",\"background\":\"#f6f3ec\"}");
        assert light != null && light.light && light.backgroundColor == 0xFFF6F3EC;

        ShellAppearance dark = ShellAppearance.parse("{\"theme\":\"dark\",\"background\":\"#000000\"}");
        assert dark != null && !dark.light && dark.backgroundColor == 0xFF000000;

        assert ShellAppearance.parse("{\"theme\":\"system\",\"background\":\"#000000\"}") == null;
        assert ShellAppearance.parse("{\"theme\":\"light\",\"background\":\"#fff\"}") == null;
        assert ShellAppearance.parse("{\"theme\":\"light\",\"background\":\"red\"}") == null;
        assert ShellAppearance.parse("{\"theme\":\"light\",\"background\":\"#f6f3ec\"}" + " ".repeat(300)) == null;
        assert ShellAppearance.parse(null) == null;
        assert ShellAppearance.parse("") == null;
        assert ShellAppearance.parse("{") == null;
    }
}
