# Lens Android test client

This project packages the Lens renderer, not a second app or server. The
desktop should run the same commit for native Back, haptics and local asset
hits. The desktop's HTML chooses the release. If it references a different
asset hash the WebView uses HTTPS.

Build the Vite renderer into the repository's `dist/` first. With Node 22+,
JDK 21, Gradle 8.11.1, Android SDK 35 and build tools 34/35, from this directory:

    npm ci
    npm run sync
    gradle -p android :app:assembleRelease

The APK in `android/app/build/outputs/apk/release/` is unsigned. Sign it
outside the checkout with the approved test certificate. Keep the keystore
and password outside the build container and source tree. Verify the signed
artifact with `apksigner verify --verbose --print-certs`.

There is no default node. Enter the UUID or exact HTTPS node address, paste
the node's Copy for Lens text, or scan its pairing QR from the camera or a
saved image. Check the node and choose Connect. Lens remembers only that
selection. A bare pairing code without a node cannot identify the destination.

On the node's Lens login redirect, Continue with passkey opens a Custom Tab.
Complete the passkey prompt and select Return to Lens within 60 seconds.
The app accepts only the active attempt's one-time callback and completes
the PKCE exchange directly with the selected HTTPS node. The Gateway must
support this flow. Browser cookies are never imported. If the app exited
during the browser step, start again. Switch node discards the pending flow.
The previous WebView passkey path is opt-in at build time only, using
`-PlensWebViewPasskey=true` with a compatible WebView and credentials DAL.

Device check on mobile data: sign in, send to a busy chat, check the
delivery state, open a ticket, comment on a file, and test chip tap,
double-tap, hold and Back. Rotate with the keyboard open. Reconnect after
backgrounding and verify a send is not duplicated.

For the standalone routing checks, compile `tests/{RelayTest,PasskeyTest}.java`
together with `android/app/src/main/java/io/egregorelabs/lens/phone/{Relay,RelayQr,Passkey}.java`
and the Gradle Gson, ZXing core and Tink classes, then run both test classes under
`io.egregorelabs.lens.phone` with assertions enabled.
