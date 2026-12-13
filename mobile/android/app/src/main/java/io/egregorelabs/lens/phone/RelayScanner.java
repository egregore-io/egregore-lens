package io.egregorelabs.lens.phone;

import android.app.Activity;
import android.content.Intent;
import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import java.util.UUID;
import java.util.function.Consumer;

/** Result routing is local to the visible entry activity; no static callback. */
final class RelayScanner {
    private ActivityResultLauncher<Intent> launcher;

    static void start(Activity activity, Consumer<Relay> scanned, Runnable unavailable) {
        RelayScanner request = new RelayScanner();
        request.launcher = ((ComponentActivity) activity).getActivityResultRegistry().register(
            "lens-scan-" + UUID.randomUUID(), new ActivityResultContracts.StartActivityForResult(), result -> {
                request.launcher.unregister();
                if (result.getResultCode() == Activity.RESULT_CANCELED) return;
                Relay relay = result.getData() == null ? null : Relay.parse(result.getData().getStringExtra("node"));
                if (relay == null) unavailable.run();
                else scanned.accept(relay);
            });
        request.launcher.launch(new Intent(activity, RelayScanActivity.class));
    }
}
