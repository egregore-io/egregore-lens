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

The RP host must associate `io.egregorelabs.lens.phone` and the signing
certificate via `delegate_permission/common.get_login_creds` in
`/.well-known/assetlinks.json`. No URL-handling grant is needed. The node
is pinned in Relay.java. Sign in as a paired owner in this WebView; it has
its own cookie store. The app never extracts a session from Chrome.

Device check on mobile data: sign in, send to a busy chat, check the
delivery state, open a ticket, comment on a file, and test chip tap,
double-tap, hold and Back. Rotate with the keyboard open. Reconnect after
backgrounding and verify a send is not duplicated.

For the standalone routing check, compile `tests/RelayTest.java` together
with `android/app/src/main/java/io/egregorelabs/lens/phone/Relay.java`
and run `io.egregorelabs.lens.phone.RelayTest` with assertions enabled.
