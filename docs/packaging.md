# Packaging and releases

## Building installers

`npm run package:win`, `npm run package:linux`, and `npm run package:mac` build into `dist/`.

The Windows build makes an installer and a portable exe. Both carry their own Node (for the audio process), libmpv, and the Windows binaries of Koffi and esbuild. You can build it on Windows, or on Linux with Wine. It needs a libmpv build first (see below).

Windows names an app in its media flyout and notifications by finding a Start menu shortcut with the app's id (`appId`, `dev.squiggly.music`). The installer's shortcuts carry it. The portable exe adds a "Squiggly Music" shortcut to the user's Start menu on first launch, unless one already exists; without it the flyout says "Unknown app".

The Linux build makes a Fedora RPM, a Debian and Ubuntu deb, and an AppImage, all for x86_64. Each carries its own Node and the Linux binaries of Koffi and esbuild. None of them ships libmpv: the RPM depends on Fedora's `mpv-libs`, the deb on `libmpv2 | libmpv1`, and the AppImage, which can't depend on packages, needs a libmpv installed (see below). electron-builder's fpm builds both the RPM and the deb. It needs `rpmbuild` for the RPM and `libcrypt.so.1`, which its Ruby links against; the deb needs no dpkg tools. electron-builder downloads its AppImage tools the first time.

```bash
sudo dnf install rpm-build libxcrypt-compat
```

The macOS build makes a zip for Apple silicon (arm64) and one for Intel (x64), and on a Mac a dmg of each too. It carries its own Node and the macOS binaries of Koffi and esbuild, and uses Homebrew's libmpv instead of shipping one. It is built on Linux and hasn't been tested on a Mac yet. See [macOS](#macos) below.

electron-builder can't collect the app's dependencies through a symlinked `node_modules` (a git worktree sharing another checkout's install, say): it fails with "cannot find path for dependency", and the notice check then lists the packages missing from `app.asar`. Package from a checkout with its own `npm ci`.

## libmpv on Linux

The RPM and deb depend on the distribution's libmpv: `mpv-libs` on Fedora, `libmpv2` on Debian 12 and Ubuntu 24.04 or later, `libmpv1` on Ubuntu 22.04. The audio host loads `libmpv.so.2`, then `libmpv.so.1`, through the system loader.

The AppImage doesn't include libmpv either. It uses whichever the system has, the same way, and when there is none the deck says so: "This AppImage doesn't include it", with the package to install on Debian and Ubuntu, Fedora, and Arch. Restart the audio engine after installing it; the new audio process finds it.

Bundling libmpv in the AppImage was measured and rejected. Fedora's libmpv 0.41 pulls in 320 shared libraries (about 250 MB); leaving out the ones the AppImage exclude list expects every system to have still leaves 290 (about 232 MB) from 181 source packages, under more than 40 license expressions, including GPL-3.0-or-later ones (Fedora's FFmpeg, Samba's client libraries, libcdio). 74 of those libraries need glibc 2.43, newer than Debian 13 (2.41) or Ubuntu 24.04 (2.39), so the bundle wouldn't run where it is most needed. A libmpv built for the AppImage, audio only like the Windows one, would avoid that, but it doesn't exist yet. `scripts/release-notices.mjs` fails if a Linux package bundles a libmpv, so one can't be added without its licenses.

Fedora 45's (`mpv-libs`) and Ubuntu 26.04's (`libmpv2`) libmpv 0.41 have been tested. Debian and older Ubuntu ship older versions (0.34 to 0.40), and the audio host refuses one that rejects an option it needs, with a message saying which.

The AppImage uses electron-builder's default runtime, which needs FUSE 2 (`libfuse2`) to mount itself. Ubuntu 24.04 doesn't install it by default. Without it, `--appimage-extract-and-run` runs the AppImage from a temporary copy instead. AppRun adds `--no-sandbox` by itself when the system doesn't allow the user namespaces Chromium's sandbox needs.

electron-builder's AppImage toolset normally puts six desktop libraries in every AppImage's `usr/lib`: libappindicator, libindicator, libgconf-2, libnotify, libXss, and libXtst. Electron links none of them, Squiggly doesn't use libnotify, and libindicator is GPL-3.0-only in Fedora's package of it. `scripts/package-linux.mjs` stages the pinned `appimage-12.0.1` toolset into `.local/appimage-tools` with `lib/x64` and `lib/ia32` emptied and passes `APPIMAGE_TOOLS_PATH` to electron-builder, so none of those libraries ship in the AppImage (and the system's `mpv-libs` loads the system's `libXss` instead of an older bundled copy). `scripts/release-notices.mjs` fails if an extracted AppImage's `usr/lib` contains any file. Always build Linux packages with `npm run package:linux`, not a bare `electron-builder --linux`.

## Windows libmpv

The Windows `libmpv-2.dll` is built in this repository from source, by the recipe in `build/libmpv`. It is an audio-only build of mpv 0.41.0 and FFmpeg 8.1.3, licensed as a whole under the LGPL 2.1 or later. It is about 10 MB. It has WASAPI output, the decoders and demuxers a music player needs, HTTP and HTTPS (TLS through Windows Schannel), and no video output, scripting, disc support, or hardware decoding. `build/libmpv/README.md` lists the exact components.

```bash
npm run libmpv:build     # podman, or docker if podman is missing
```

This writes `.local/libmpv-windows/`: the DLL, `manifest.json`, the license files, and `libmpv-windows-x64-source.tar`, the source bundle each release attaches. It takes a few minutes the first time (it builds the toolchain image) and about 90 seconds after that. It does nothing when the output already matches the recipe; pass `-- --force` to rebuild anyway.

How the recipe stays reproducible:

- `build/libmpv/sources.json` pins every source tarball by URL and SHA-256. `build.mjs` downloads them into `.local/downloads` and checks them, and `build.sh` checks them again inside the container.
- The toolchain image is Debian trixie pinned by digest, with packages from snapshot.debian.org at a fixed date.
- The build runs with no network, with fixed paths and `SOURCE_DATE_EPOCH`. It gives the same DLL every time, and `build.mjs` fails unless the DLL matches `expectedDllSha256` in `sources.json`. After changing the build on purpose, update that value.
- The build fails if FFmpeg reports a GPL, version 3, or nonfree configuration, if mpv compiles one of its GPL-only files, or if the DLL imports anything other than Windows system libraries.

`scripts/fetch-windows-runtime.mjs` packages the DLL only when `.local/libmpv-windows/manifest.json` was built from the current recipe, every file still matches its recorded SHA-256, and the DLL itself matches `expectedDllSha256`. It also checks that the license files the build extracted from the sources match the copies committed in `licenses/libmpv-windows/`. Set `SQUIGGLY_LIBMPV_WINDOWS_DIR` to package a build from another directory, such as the `libmpv-windows` artifact from the release workflow.

To update a component, change its entry in `sources.json` (version, URL, SHA-256, commit), run `npm run libmpv:build`, set the new `expectedDllSha256`, copy any changed license file from `.local/libmpv-windows/licenses/` to `licenses/libmpv-windows/`, and update `licenses/libmpv-windows/NOTICE.md`.

## macOS

`npm run package:mac` builds, runs `scripts/fetch-macos-runtime.mjs`, and then `scripts/package-macos.mjs`. It writes:

- `Squiggly-Music-<version>-macos-arm64.zip` and `-macos-x64.zip`, each with its `.zip.blockmap`
- `latest-mac.yml`, which lists both zips for the updater
- `dist/mac-arm64` and `dist/mac`, the unpacked arm64 and x64 apps

On a Mac it also makes `Squiggly-Music-<version>-macos-arm64.dmg` and `-macos-x64.dmg`. It can't on Linux: electron-builder's dmg step runs `sips` and `hdiutil`, and its dmgbuild bundle is a macOS program. Releases built on this machine carry the zips only. The dmg settings in `electron-builder.yml` have never run.

The apps need macOS 13 or later (Electron 44's minimum). Each has one CPU's binaries: its own Node from nodejs.org, and Koffi's and esbuild's darwin packages from npm, all fetched by `fetch-macos-runtime.mjs` into `.local/macos-runtime/<arch>` and checked to be Mach-O files for that CPU. There is no universal build. Node ships one executable per CPU, and joining the two needs `lipo`, which only macOS has.

electron-builder zips a macOS app with 7-Zip, which follows symlinks unless it's given `-snl`. Without it every `.framework` in the app is flattened (Electron Framework's 200 MB binary is stored three times) and the bundle's layout breaks. On a Mac electron-builder uses the system `zip`, which keeps the links. Elsewhere, `package-macos.mjs` sets `ELECTRON_BUILDER_7ZIP_PATH` to a small wrapper that adds `-snl` to electron-builder's own 7za (or to `7z` on the PATH), and names both CPUs, since electron-builder builds only the host's CPU without them. Off a Mac, build the macOS packages with `npm run package:mac`, not a bare `electron-builder --mac`. Each zip should hold 14 symlinks:

```bash
zipinfo dist/Squiggly-Music-<version>-macos-arm64.zip | awk '{print substr($1,1,1)}' | sort | uniq -c
```

### macOS libmpv

The app doesn't bundle libmpv. The audio host tries `libmpv.2.dylib` in `/opt/homebrew/lib` (Homebrew on Apple silicon), `/usr/local/lib` (Homebrew on Intel), and `/opt/local/lib` (MacPorts). When none loads, the engine reports itself unavailable and the deck says to run `brew install mpv`, or with MacPorts `sudo port install mpv +libmpv` (MacPorts builds libmpv only with that variant), then restart the audio engine. `SQUIGGLY_LIBMPV_PATH` points it at a specific file instead.

The library must be built for the app's CPU: the arm64 app needs Homebrew in `/opt/homebrew`, and the x64 app, on an Intel Mac or under Rosetta, needs an Intel Homebrew in `/usr/local`. A library for the wrong CPU fails to load and the deck gives the same message. Homebrew lists no Intel macOS bottle for mpv (checked 2026-09-30), so on an Intel Mac `brew install mpv` compiles it.

Homebrew's mpv is a full build (video, scripting, and more), licensed GPL-2.0-or-later and LGPL-2.1-or-later, not the audio-only LGPL build the Windows app ships. Squiggly doesn't distribute it: the user installs it and the audio host loads it at run time. The host still ignores any mpv config and scripts, so Homebrew's `etc/mpv` has no effect.

### Signing and first launch

Electron's fuse changes invalidate the Apple silicon framework's original signature. Sign the whole app after setting the fuses and before building the ZIP and blockmap. On a Mac, electron-builder signs ad hoc with `identity: "-"`. On Linux, `package-macos.mjs` registers `scripts/sign-macos.mjs` as the `afterSign` hook. It verifies the pinned rcodesign download and signs each bundle in place. The packaging and runtime checks look for the app and framework signature files on Linux and run `codesign --verify --deep --strict` on a Mac.

Ad-hoc signing doesn't identify the developer. The app has no Developer ID or Apple notarization. If Gatekeeper can't verify the developer:

- macOS 15 and later: open the app once, then choose Open Anyway in System Settings, Privacy & Security. Apple removed the Control-click way round in macOS 15.
- macOS 14 and earlier: Control-click the app, choose Open, and confirm.

For a “damaged” warning, check the ZIP against its release checksum and run `codesign --verify --deep --strict --verbose=2 "/Applications/Squiggly Music.app"`. If either check fails, discard the copy. Clearing quarantine won't repair a broken signature. If both pass and you trust the download, look for Open Anyway in Privacy & Security. If macOS still blocks the app, leave quarantine in place and report the macOS version, ZIP filename and exact warning in [Issues](https://github.com/parth-thakre/squiggly-music/issues).

The updater still reads `latest-mac.yml` for the version and only announces macOS updates. Squirrel.Mac needs a consistent signing identity across releases.

Built on Linux, not yet tested on a Mac. What only a Mac can show: that the app starts and how Gatekeeper treats it; that the bundled Node loads Homebrew's libmpv; Keychain prompts when the app saves a sign-in; the Local Network prompt for a Navidrome on the local network; the system media controls through the silent clip; the tray icon; the application menu and Cmd shortcuts (the default keys use Ctrl; `keybindings.json` accepts `meta`); reopening a window hidden to the tray from the Dock; and the dmg.

## Pinned runtimes

The scripts in `scripts/fetch-*.mjs` download Node and the Windows binaries of Koffi and esbuild into `.local/`. `fetch-macos-runtime.mjs` does the same for macOS, for each CPU, into `.local/macos-runtime/<arch>`. Each download is checked against a SHA-256 digest (or npm integrity hash) written in the script, never against metadata fetched at the same time. The Koffi and esbuild pins must also match `package-lock.json`. Archives are cached in `.local/downloads` and re-hashed on every run; a mismatch means a fresh download. Comments in each script say how the pins were checked.

## App layout

The app ships in `resources/app.asar`. A few files run outside Electron and can't read the archive, so they stay unpacked in `resources/app.asar.unpacked`:

- `out/main/**`: the audio host (`player.js`) runs under the bundled Node, not Electron. `out/main/package.json` marks the unpacked output as ES modules.
- Koffi and its platform binary, which the audio host loads.
- esbuild's platform binary, which the extension loader spawns.

`asarUnpack` in `electron-builder.yml` lists them. The Windows and macOS binaries are mapped in from `.local/` and matched by their source folders' names (`koffi-darwin-*`, `esbuild-darwin-*`). A macOS app keeps all of this in `Squiggly Music.app/Contents/Resources` instead of `resources`. If the audio host starts importing another npm package, add it there; the smoke test fails if the host can't start.

Chromium ships only its `en-US` locale pack, because the interface is English only.

## Portable exe

The portable exe unpacks the whole app into a temporary folder on every launch and deletes it on exit. Windows Defender scans each new file, so first-launch time depends on the number and size of files. With the app in `app.asar` and the smaller libmpv, the portable payload is 120 files and 458 MB (it was 3,214 files and 624 MB). Under Wine, launch-to-app time dropped from 5.4 s to 1.7 s. Real Windows with Defender should gain more, since most of the old cost was per file.

electron-builder's portable template always deletes and re-extracts the folder, so `portable.unpackDirName` can't make it reuse an earlier extraction. Storing the payload uncompressed would cut about 0.9 s under Wine, but the exe would grow from 134 MB to 458 MB, so the build keeps the default compression.

## Notices

After electron-builder copies the app, `scripts/release-notices.mjs` reads `resources/app.asar` and writes `resources/licenses/npm-packages.txt`. The build fails if a required notice is missing or a shipped package has a license nobody has reviewed. On Windows it also requires every file in `licenses/libmpv-windows/`. On Linux it fails if a package bundles a libmpv, whose licenses nothing here covers. electron-builder deletes Electron's `LICENSE` and `LICENSES.chromium.html` from a macOS app, so the same script, run as the `afterExtract` hook, copies them into the bundle's `Contents/Resources/licenses` first, and the check requires them there. A macOS package fails the check if it contains any libmpv. [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) lists everything the installers include.

## Checking a build

`npm run smoke:runtime -- <app dir>` checks the packaged runtime with the packaged Node. It runs the unpacked esbuild binary and checks its version, then starts the audio process from `app.asar.unpacked`, checks that libmpv loads, decodes a generated WAV to the null output, and exits cleanly. Point it at `dist/win-unpacked`, or at `"/opt/Squiggly Music" --expect-system-libmpv` after installing the RPM or the deb. `--expect-system-libmpv` also fails if the package bundles a libmpv. For macOS, point it at `dist/mac-arm64` or `dist/mac` (or a `.app`). On a Mac with Homebrew's mpv it verifies the signature with `codesign` and runs the full test. Other hosts check for the app and framework signature files, the correct CPU's Node, Koffi and esbuild binaries, and the absence of other CPU variants and libmpv. Add `--sample <file>=<codec>` to also decode your own files, for example `--sample song.flac=flac`.

On Linux, you can check the Windows build under Wine with its own Node:

```bash
wine dist/win-unpacked/resources/runtime/node.exe scripts/smoke-runtime.mjs dist/win-unpacked > smoke.log 2>&1
```

Redirect the output to a file: Node under Wine fails to open a piped stderr.

The Linux packages can be checked without installing them. Unpack each one into the git-ignored `.local` folder (`dpkg-deb -x` works for the deb where it's installed; `ar` and `tar` work everywhere):

```bash
mkdir -p .local/check/deb .local/check/rpm .local/check/appimage
(cd .local/check/deb && ar x ../../../dist/squiggly-music_*_amd64.deb && tar -xf data.tar.xz && tar -xf control.tar.xz ./control && cat control)
(cd .local/check/rpm && rpm2cpio ../../../dist/squiggly-music-*.x86_64.rpm | cpio -idm)
(cd .local/check/appimage && ../../../dist/Squiggly-Music-*-x86_64.AppImage --appimage-extract)
for tree in ".local/check/deb/opt/Squiggly Music" ".local/check/rpm/opt/Squiggly Music" .local/check/appimage/squashfs-root; do
  node scripts/smoke-runtime.mjs "$tree" --expect-system-libmpv
  node scripts/release-notices.mjs "$tree" linux
done
```

`smoke-runtime.mjs` uses the system's libmpv. Without one installed, put an unpacked copy on the loader path with `LD_LIBRARY_PATH=.local/runtime/usr/lib64`. `release-notices.mjs` reads `package-lock.json` and `node_modules`, so run it from the repository.

`npm run smoke:packaged -- <executable>` starts a packaged app and checks that its window has the preload bridge without Node, that the audio engine is ready, and that the update mode is the package's (`notify` unless you pass `--update-mode`). It uses a private profile, the null audio output, and no session bus. It gives the app 60 seconds to open its DevTools port and as long again to come up (`--timeout <seconds>` changes both), then fails, even when the page never answers. It needs a display; on a machine without one, use Xvfb:

```bash
xvfb-run -a -s "-screen 0 1280x800x24" node scripts/packaged-smoke.mjs .local/check/appimage/squashfs-root/AppRun
xvfb-run -a -s "-screen 0 1280x800x24" node scripts/packaged-smoke.mjs dist/Squiggly-Music-*-x86_64.AppImage
xvfb-run -a -s "-screen 0 1280x800x24" node scripts/packaged-smoke.mjs ".local/check/deb/opt/Squiggly Music/squiggly-music" -- --no-sandbox
```

An AppImage runs with `APPIMAGE_EXTRACT_AND_RUN`, so it needs no FUSE; `--mount` runs it the usual way. The unpacked deb or RPM needs `--no-sandbox` after `--`, because its `chrome-sandbox` isn't setuid until the package installs it. Neither package has maintainer scripts of its own: they run electron-builder's default after-install script, which links `/usr/bin/squiggly-music`, makes `chrome-sandbox` setuid root only where unprivileged user namespaces don't work (and 0755 where they do), and installs electron-builder's AppArmor profile where AppArmor supports it.

`npm run release:checksums` writes `dist/SHA256SUMS`. The release workflow uses the same script.

## Icons

Every icon comes from `apps/desktop/renderer/public/icon.svg`. After changing it, run `npm run icons` (ImageMagick 7 with librsvg) and commit `build/`. That regenerates the Linux PNGs, the Windows `.ico`, and the tray icon. The macOS `.icns` isn't committed: electron-builder makes it from `build/icon.png` when it packages the app (ImageMagick here can't write ICNS). The first time, it downloads its icon tool.

## Releasing

The version in `package.json` is the one that ships, and the tag is `v` plus that version. The app's updater (`apps/desktop/main/updates.ts`) compares its own version with the newest GitHub release, so every release needs a new version, and must include `latest.yml`, `latest-linux.yml`, `latest-mac.yml`, and the installer's and zips' `.blockmap` files alongside the installers (the AppImage carries its block map inside, and `latest-linux.yml` lists the AppImage, the RPM, and the deb): electron-updater reads the version and SHA-512 from them. Versions with a hyphen go out as prereleases, which the updater skips.

Releases are built on this machine and uploaded. The Release workflow is disabled in the repository's Actions settings, so pushing a tag builds nothing on GitHub:

```bash
git switch main && git pull
npm version patch --no-git-tag-version   # or minor, major
git commit -am "release: v$(node -p "require('./package.json').version")"
npm ci && npm run check
npm run libmpv:build                     # or keep .local/libmpv-windows; package:win verifies it
npm run package:win && npm run package:linux && npm run package:mac
npm run android:build                    # when shipping Android; needs the Android toolchain and release key (docs/android.md)
node scripts/smoke-runtime.mjs dist/win-unpacked   # under Wine: wine dist/win-unpacked/resources/runtime/node.exe ...
node scripts/smoke-runtime.mjs dist/mac-arm64 && node scripts/smoke-runtime.mjs dist/mac   # static checks off a Mac
mkdir release && cp dist/*.exe dist/*.exe.blockmap dist/latest.yml dist/*.rpm dist/*.deb dist/*.AppImage dist/latest-linux.yml release/
cp dist/*-macos-*.zip dist/*-macos-*.zip.blockmap dist/latest-mac.yml release/
# When shipping Android too:
cp dist/android/squiggly-$(node -p "require('./package.json').version")-release.apk "release/Squiggly-Music-$(node -p "require('./package.json').version")-android.apk"
cp .local/libmpv-windows/libmpv-windows-x64-source.tar "release/Squiggly-Music-$(node -p "require('./package.json').version")-libmpv-windows-x64-source.tar"
node scripts/release-checksums.mjs release   # stops if anything was built with diagnostics
git push && gh release create "v$(node -p "require('./package.json').version")" release/* --target main --title "Squiggly Music $(node -p "require('./package.json').version")" --notes-file <notes>
```

The notes start from `.github/release-notes-header.md` with `{{VERSION}}`, `{{TAG}}`, and `{{REPO}}` filled in; drop the attestation section, since locally built files have no GitHub attestation.

Then publish the website, which doesn't update by itself: run `npm run build:site` and push the contents of `site/`, with `site/try/`, to `gh-pages` ([development.md](development.md#the-website)). Its download links follow the newest release, but its page and the app on it are whatever was last pushed.

Before `npm run check`, add the new version to the top of `<releases>` in `build/flatpak/dev.squiggly.music.metainfo.xml`, with the release date, so the newest entry there matches `package.json`.

With the workflow enabled again, pushing a `v*` tag runs `.github/workflows/release.yml` instead. It typechecks and builds. In parallel, it builds the Windows libmpv from `build/libmpv`, cached by the recipe's contents. Then it builds the Windows installer and portable exe with that libmpv, and the RPM, deb, and AppImage. It smoke-tests each package's runtime (the RPM installed, the deb and AppImage unpacked, all three on Fedora's `mpv-libs`) and stops if anything fails. Last, it writes `SHA256SUMS`, adds build provenance attestations, and publishes a GitHub release with the libmpv source bundle attached as `Squiggly-Music-<version>-libmpv-windows-x64-source.tar`. Versions with a hyphen, like `1.2.0-beta.1`, go out as prereleases.

To build without publishing, open Actions, pick Release, and choose Run workflow. The files end up in the `release-assets` artifact.

The workflow doesn't build macOS. A macOS job would need a macOS runner (for the dmg), `brew install mpv` for the smoke test, and a new artifact pattern in the assemble job, which downloads only artifacts named `*-x64`.

## Flatpak

`build/flatpak/dev.squiggly.music.yml` is a Flatpak manifest, with its desktop file, metainfo, and launcher beside it. It is untested: flatpak-builder wasn't available when it was written, so it has never been built or run. Its YAML parses, `appstreamcli validate` and `desktop-file-validate` pass.

- It copies `dist/linux-unpacked` from `npm run package:linux`, so the app, and the Node its audio process runs on (`resources/runtime/node`), are the same as in the other Linux packages. Neither the Freedesktop runtime nor the Electron base app has a Node.
- It builds libmpv from the sources the Windows build pins (`build/libmpv/sources.json`): mpv 0.41.0 with `-Dgpl=false`, and FFmpeg 8.1.3 with the Windows build's component list, GnuTLS in place of Schannel, and no GPL, version 3, or nonfree parts. libass and libplacebo are built only because mpv requires them. The runtime supplies FreeType, HarfBuzz, FriBiDi, GnuTLS, ALSA, PulseAudio, and PipeWire. The license texts go in `/app/share/licenses/dev.squiggly.music/libmpv`.
- It uses the Freedesktop 26.08 runtime and the Electron base app of the same branch, with Chromium under zypak as Flathub's Electron apps run it. 24.08's two years of support ended in August 2026, and the `ffmpeg-full` extension stops at 24.08, which is why FFmpeg is built here.
- The app turns its update check off in a Flatpak (`FLATPAK_ID` is set), since its store updates it, and names its MPRIS entry after the Flatpak's desktop file.
- It can talk to the desktop keyring (`--talk-name=org.freedesktop.secrets`), so a saved sign-in is encrypted as in the other packages. The trade-off: the Secret Service has no per-app access control, so code running in the app could read every unlocked secret in the keyring, not only its own. The Secret portal (`org.freedesktop.portal.Secret`) would avoid that, but not yet. The app uses the synchronous `safeStorage`, which Electron 44 keeps on Chromium's old libsecret code: it asks the Secret Service over D-Bus, and without it reports `basic_text`, which the app refuses to save a password with. Chromium's portal key provider serves only the asynchronous API, and encrypts with the portal only behind `SecretPortalKeyProviderUseForEncryption`, off by default in Chromium 152. Flathub's Chromium, VS Code, Signal, and Obsidian grant the same name. Checked 2026-09-30.

To try it (none of this has been run):

```bash
npm run package:linux
flatpak install --user flathub org.freedesktop.Platform//26.08 org.freedesktop.Sdk//26.08 org.electronjs.Electron2.BaseApp//26.08 org.flatpak.Builder
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest build/flatpak/dev.squiggly.music.yml
flatpak run org.flatpak.Builder --user --install --force-clean --state-dir .local/flatpak-builder .local/flatpak-build build/flatpak/dev.squiggly.music.yml
flatpak run dev.squiggly.music
```

Fedora also packages flatpak-builder (`sudo dnf install flatpak-builder`). The parts most likely to need work are the libmpv modules (mpv's option set, FFmpeg's configure inside the SDK), the desktop-name patch of `app.asar`, and whether zypak's environment reaches the audio process. Submitting it to Flathub would also need an app id Flathub accepts: `dev.squiggly.music` implies control of `squiggly.dev`, and Flathub may ask for an `io.github` id instead.

## Diagnostics builds

Nothing published has diagnostics: no GitHub release, beta or stable, and no other download. A diagnostics build is only for the developer's own devices, copied to them directly, to debug a real install live. The rules:

- A desktop build has remote diagnostics (`apps/desktop/main/remoteDiagnostics.ts`) only when `SQUIGGLY_DIAG_URL` and `SQUIGGLY_DIAG_TOKEN` are both set while it builds. The app never reads them at run time. Without them, nothing is compiled in, and the setting, the marker, and the "Send diagnostics now" command don't appear. The browser build never has diagnostics.
- Only a prerelease version (a hyphen, like `0.3.0-beta.1`) may be built with them. With either variable set and a stable version in `package.json`, `electron.vite.config.ts` stops the build: "Diagnostics are for beta builds only…" (the check is `scripts/diagnostics-build.ts`). That covers `npm run build`, `package:win`, `package:linux`, and `npm run dev`.
- Every diagnostics build carries a marker (`DIAGNOSTICS_MARKER`) in its compiled code. `scripts/release-checksums.mjs`, which every release runs, looks for it in the release assets and in the unpacked builds in `dist/` (`scripts/release-clean.mjs`), and stops with the files that have it. Rebuild those without the variables.
- The Release workflow never gets the variables, and its Linux and Windows jobs fail before building if they're set.
- A diagnostics build says so. The window title and tray tooltip end in "Beta · sends diagnostics", and a "Beta · sends diagnostics" link under the deck opens the switch in Settings (on the connect screen it shows the switch in place). **Send diagnostics to the developer** is on by default. Off, nothing is queued, sent, or appended to the local copy, and anything waiting is dropped. On again, it carries on from there.
- What's sent: startup facts (versions, paths, GPU), a heartbeat every 5 s, main-process and window console output and errors, the audio process's lifecycle and output, IPC failures and counts, extension changes, and updater events. Subsonic credential parameters (`u`, `t`, `s`, `p`, `apiKey`, `token`, `password`) are removed from every string, as are the signed-in password and a username of three or more characters. The saved sign-in isn't sent. The same events go to `<userData>/diagnostics/remote-YYYYMMDD.ndjson`. Each audio process also writes libmpv's own verbose log to `<userData>/diagnostics/mpv-<time>.log`; libmpv writes it from its own thread, so it keeps going while the audio process is stuck in a call. It starts again past 8 MB, and the newest five are kept. When the audio process stops answering, the last 300 lines go out with a `host.stuck` event, followed by `host.recovered`, with each line cut at its first address. Songs reach libmpv through the relay's local addresses, so the log holds no server credentials. A station's address reaches libmpv as the server lists it and may carry a key, so the log of an audio process that was given a station is never sent. Turning diagnostics off stops the running audio process's log too.
- The token is built into the app, so anyone holding a diagnostics build can read it. It only stops strangers posting to the collector: use a fresh random one for each beta series, and never one used for anything else.

Build one on this machine:

```bash
npm version 0.3.0-beta.1 --no-git-tag-version
export SQUIGGLY_DIAG_URL=http://pc.tail1e2a66.ts.net:47800/ingest
export SQUIGGLY_DIAG_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")"
npm ci && npm run check
npm run package:win && npm run package:linux
unset SQUIGGLY_DIAG_URL SQUIGGLY_DIAG_TOKEN
```

The build prints `Beta 0.3.0-beta.1 with diagnostics: events go to …`. Copy the result to the device (Taildrop: `tailscale file cp <file> <device>:`), never into `release/`. Keep the token: the collector needs it.

Run the collector on the machine the URL names. `pc.tail1e2a66.ts.net` is a Tailscale MagicDNS name, which resolves only inside the tailnet, so bind the collector to this machine's Tailscale address:

```bash
node scripts/diag-collector.mjs --host "$(tailscale ip -4)" --port 47800 --token "$SQUIGGLY_DIAG_TOKEN" --out .local/diag
```

It prints one line per event, appends every event to `.local/diag/events.ndjson`, and keeps the newest heartbeat in `.local/diag/latest-heartbeat.json`. `GET /health` answers `ok`. Copies that can't reach it (off the tailnet, the name doesn't resolve, or the collector is down) fail quietly. They log nothing and show nothing, keep up to 5,000 events in memory, and try again after 2 s, doubling up to once a minute. Their local copy is still written.

## Verifying a download

```bash
sha256sum --ignore-missing -c SHA256SUMS
gh attestation verify <file> -R parth-thakre/squiggly-music
```

On Windows, compare `(Get-FileHash <file> -Algorithm SHA256).Hash.ToLower()` with the line in `SHA256SUMS`. On macOS, `shasum` checks one file's line:

```bash
grep ' Squiggly-Music-.*-macos-arm64.zip$' SHA256SUMS | shasum -a 256 -c
```

The attestation shows the release workflow built the file from the tagged commit. Windows builds are unsigned. Mac builds are signed ad hoc.
