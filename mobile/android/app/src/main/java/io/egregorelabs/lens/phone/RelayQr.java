package io.egregorelabs.lens.phone;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.util.Collections;

final class RelayQr {
    static Relay decode(int[] pixels, int width, int height) {
        BinaryBitmap image = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(width, height, pixels)));
        try {
            return Relay.pairing(new QRCodeReader().decode(image,
                Collections.singletonMap(DecodeHintType.TRY_HARDER, true)).getText());
        } catch (ReaderException invalid) {
            return null;
        }
    }
}
