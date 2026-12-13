package io.egregorelabs.lens.phone;

import android.app.Activity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.util.function.Consumer;

/** Native entry remains available when the selected node is offline. */
final class NodeEntry {
    private final Activity activity;
    private final View panel;
    private final TextView title;
    private final TextView detail;
    private final EditText address;
    private final Button action;
    private final Button alternate;

    NodeEntry(Activity activity, FrameLayout parent) {
        this.activity = activity;
        panel = activity.getLayoutInflater().inflate(R.layout.lens_entry, parent, false);
        parent.addView(panel);
        title = panel.findViewById(R.id.lens_title);
        detail = panel.findViewById(R.id.lens_detail);
        address = panel.findViewById(R.id.lens_address);
        action = panel.findViewById(R.id.lens_continue);
        alternate = panel.findViewById(R.id.lens_alternate);
    }

    void pick(Consumer<Relay> select) {
        Relay saved = RelayStore.load(activity);
        title.setText("Open Lens");
        detail.setText("Connect to your Nexus node.");
        address.setVisibility(View.VISIBLE);
        address.setText(saved == null ? "" : saved.nodeId);
        address.setSelectAllOnFocus(true);
        address.setOnEditorActionListener((v, id, event) -> id == EditorInfo.IME_ACTION_GO && action.performClick());
        Consumer<Relay> preview = relay -> {
            address.setText(relay.nodeId);
            detail.setText(relay.origin);
        };
        Runnable invalid = () -> detail.setText("Use Copy for Lens on your node, or enter its address or node ID.");
        action.setText("Connect");
        action.setOnClickListener(v -> {
            String input = address.getText().toString().trim();
            Relay relay = Relay.parse(input);
            if (relay == null) {
                if (input.startsWith("nx_pair_")) {
                    address.setText("");
                    detail.setText("Use Copy for Lens or enter the node ID first.");
                } else {
                    invalid.run();
                }
                return;
            }
            preview.accept(relay);
            activity.getSystemService(InputMethodManager.class).hideSoftInputFromWindow(address.getWindowToken(), 0);
            address.setText("");
            address.setVisibility(View.GONE);
            select.accept(relay);
        });
        alternate.setText("Scan or open a QR code");
        alternate.setOnClickListener(v -> RelayScanner.start(activity, preview, invalid));
    }

    void show(String heading, String message, String label, Runnable proceed, Runnable switchNode) {
        panel.setVisibility(View.VISIBLE);
        title.setText(heading);
        detail.setText(message);
        action.setText(label);
        action.setEnabled(proceed != null);
        action.setOnClickListener(v -> { if (proceed != null) proceed.run(); });
        alternate.setText("Switch node");
        alternate.setOnClickListener(v -> switchNode.run());
    }

    boolean visible() { return panel.isShown(); }
    void hide() { panel.setVisibility(View.GONE); }
}
