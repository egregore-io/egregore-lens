package io.egregorelabs.lens.phone;

import android.content.Context;

/** Remember only the selected UUID. No QR, passkey or browser state here. */
final class RelayStore {
    private static final String PREFS = "lens.node";

    static Relay load(Context context) {
        return Relay.parse(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString("selected", null));
    }

    static void save(Context context, Relay relay) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString("selected", relay.nodeId).apply();
    }
}
