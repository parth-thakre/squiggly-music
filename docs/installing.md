# Installing

Download a build from [Releases](https://github.com/parth-thakre/squiggly-music/releases), along with `SHA256SUMS` from the same release, and check it:

```bash
sha256sum --ignore-missing -c SHA256SUMS
```

## Windows

Run the setup program (`-windows-x64-setup.exe`) or the portable exe. They aren't signed yet, so SmartScreen will warn you. Choose More info, then Run anyway.

## Linux

- Fedora: `sudo dnf install ./squiggly-music-<version>.x86_64.rpm` installs Squiggly and pulls in `mpv-libs`.
- Debian and Ubuntu: `sudo apt install ./squiggly-music_<version>_amd64.deb` installs Squiggly and pulls in `libmpv2` (`libmpv1` on Ubuntu 22.04).
- Anything else: make `Squiggly-Music-<version>-x86_64.AppImage` executable (`chmod +x`) and run it. It doesn't include libmpv, so install your distribution's (`libmpv2` on Debian and Ubuntu, `mpv-libs` on Fedora, `mpv` on Arch). Without one, the player says which to install. It needs FUSE 2 (`libfuse2`) to start, or run it with `--appimage-extract-and-run`.

Fedora 45's and Ubuntu 26.04's libmpv 0.41 have been tested. Debian and older Ubuntu ship older versions.

## macOS 13 or later

If you downloaded `Squiggly-Music-0.5.0-macos-arm64.zip`, discard that copy and get **0.5.1 or newer**. The original ZIP passes its published checksum, but the Electron Framework signature inside it is broken. This can make macOS say Squiggly Music “is damaged”.

The Mac builds are made on Linux. Launch on a Mac is still untested. If a newer build shows the same warning, [check the app signature](packaging.md#signing-and-first-launch).

With the ZIP and its matching `SHA256SUMS` in Downloads, run this in Terminal (replace `arm64` with `x64` for Intel):

```bash
cd ~/Downloads
grep ' Squiggly-Music-.*-macos-arm64.zip$' SHA256SUMS | shasum -a 256 -c
```

1. Open `Squiggly-Music-<version>-macos-arm64.zip` (Apple silicon) or `-macos-x64.zip` (Intel) and move Squiggly Music to Applications.
2. It plays through Homebrew's libmpv, so run `brew install mpv` too.
3. The app is signed ad hoc and Apple hasn't notarized it. If macOS can't verify the developer, open the app once, then choose Open Anyway in System Settings › Privacy & Security. On macOS 13 or 14 you can also Control-click it and choose Open.

## Android 7 or later

The Android app is in beta on the [0.3.0-beta.4 pre-release](https://github.com/parth-thakre/squiggly-music/releases/tag/v0.3.0-beta.4). Open `Squiggly-Music-0.3.0-beta.4-android.apk` on the phone and allow your file manager to install apps when Android asks. [android.md](android.md) covers building and signing the APK yourself.

## Connecting

Enter your Navidrome address with any port or subpath (`music.example.com/navidrome` works), your username, and your password. Without `https://` or `http://`, Squiggly tries HTTPS and asks before using plain HTTP.

Squiggly remembers the sign-in and reconnects at launch. It keeps the password only as your system encrypts it: Windows' user-account encryption, the macOS Keychain, the Linux keyring, or the Android Keystore. Without one, it keeps the password in memory for the session only. Disconnecting in Settings forgets it.

## Updates

Squiggly checks this repository's releases for a newer version at launch and every six hours. Nothing about you is sent, and Settings › Updates turns the check off.

The installed Windows app downloads a new version in the background and installs it when you restart or quit. The portable exe, the Mac builds, the RPM, the deb, and the AppImage can't replace themselves, so they say a new version is out and link to it.
