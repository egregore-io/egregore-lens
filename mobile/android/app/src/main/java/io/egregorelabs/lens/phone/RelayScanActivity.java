package io.egregorelabs.lens.phone;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.IOException;

/** The camera writes a full-resolution picture to a temporary app-private
 * file; the picker grants only the chosen image. Neither leaves this device. */
public final class RelayScanActivity extends Activity {
    private static final int CAMERA = 1, PICK = 2;
    private File photo;
    private boolean waiting;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (saved != null) {
            String file = saved.getString("photo");
            if (file != null) photo = new File(file);
            if (saved.getBoolean("waiting")) return;
        }
        new AlertDialog.Builder(this)
            .setTitle("Pair with a Nexus node")
            .setItems(new String[]{"Use camera", "Choose an image"}, (d, which) -> select(which))
            .setOnCancelListener(d -> finish())
            .show();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        out.putBoolean("waiting", waiting);
        if (photo != null) out.putString("photo", photo.getAbsolutePath());
        super.onSaveInstanceState(out);
    }

    private Uri captureUri() {
        return FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", photo);
    }

    private void select(int which) {
        waiting = true;
        try {
            if (which == 0) {
                photo = File.createTempFile("qr-", ".jpg", getExternalFilesDir(Environment.DIRECTORY_PICTURES));
                startActivityForResult(new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                    .putExtra(MediaStore.EXTRA_OUTPUT, captureUri())
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION), CAMERA);
            } else {
                startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("image/*"), PICK);
            }
        } catch (IOException | RuntimeException unavailable) {
            complete(null);
        }
    }

    @Override protected void onActivityResult(int request, int status, Intent data) {
        super.onActivityResult(request, status, data);
        waiting = false;
        if (status != RESULT_OK) {
            finish();
            return;
        }
        Uri uri = request == CAMERA && photo != null ? captureUri()
            : request == PICK && data != null ? data.getData() : null;
        if (uri == null || !"content".equals(uri.getScheme())) {
            complete(null);
            return;
        }
        new Thread(() -> {
            Relay node = decode(uri);
            runOnUiThread(() -> complete(node));
        }, "lens-node-qr").start();
    }

    private Relay decode(Uri uri) {
        try {
            Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(getContentResolver(), uri),
                (decoder, info, source) -> {
                    int extent = Math.max(info.getSize().getWidth(), info.getSize().getHeight());
                    decoder.setTargetSampleSize(Math.max(1, (extent + 2047) / 2048));
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                });
            int width = bitmap.getWidth(), height = bitmap.getHeight();
            int[] pixels = new int[width * height];
            bitmap.getPixels(pixels, 0, width, 0, 0, width, height);
            bitmap.recycle();
            return RelayQr.decode(pixels, width, height);
        } catch (IOException | RuntimeException invalid) {
            return null;
        }
    }

    private void complete(Relay node) {
        if (node != null) setResult(RESULT_OK, new Intent().putExtra("node", node.nodeId));
        else setResult(RESULT_FIRST_USER);
        finish();
    }

    @Override protected void onDestroy() {
        if (isFinishing() && photo != null) photo.delete();
        super.onDestroy();
    }
}
