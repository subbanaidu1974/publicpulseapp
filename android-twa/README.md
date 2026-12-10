# Android app (Trusted Web Activity)

A thin Android shell that opens https://teluguvoter.com/lite full-screen. Config: `twa-manifest.json`.

## One-time setup
1. JDK 17+ (Temurin 21 is fine).
2. Android SDK. Command-line tools unpacked at `C:\Users\<you>\android-sdk\cmdline-tools\latest`, then:
   `sdkmanager --sdk_root=C:\Users\<you>\android-sdk --licenses` (you accept Google's licence)
   `sdkmanager --sdk_root=C:\Users\<you>\android-sdk "platform-tools" "platforms;android-35" "build-tools;35.0.0"`
3. `npm i -g @bubblewrap/cli`, then `~/.bubblewrap/config.json`:
   `{ "jdkPath": "<JDK dir>", "androidSdkPath": "C:/Users/<you>/android-sdk" }`

## Build a sideloadable APK
Deploy `public/icon-512.png` and `public/civic.webmanifest` first (the dev branch ships to the VPS), then from this folder:
`bubblewrap build`  → `app-release-signed.apk`. Copy it to a phone and open it.

## Before any public release
- Replace the placeholder icon (`scripts/make-twa-icon.mjs`).
- Serve `/.well-known/assetlinks.json` with the signing key's SHA-256 (`bubblewrap fingerprint`), or the app shows a browser URL bar.
- Use a real release keystore kept outside git; the debug one here is only for testing.

## Build notes (Windows)
- `bubblewrap build` may fail at the signing step when the JDK path has a space (`Program Files`). Gradle still produces `app-release-unsigned-aligned.apk`; sign it with `build-tools\36.1.0\apksigner.bat sign ...`.
- Bubblewrap needs an empty `tools` folder in the SDK root and `build-tools;36.1.0`.
- `twa-manifest.json` needs `splashScreenFadeOutDuration`, or the generated `build.gradle` does not parse.
