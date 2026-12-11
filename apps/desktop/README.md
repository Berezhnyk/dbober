# DBober desktop app

DBober as a native app for macOS, Windows and Linux, with no Docker. It is a [Tauri 2](https://v2.tauri.app/)
shell around the same DBober server the Docker image runs:

- On launch the shell starts a bundled Node.js runtime with the bundled server on `127.0.0.1`, on a free
  port, with an access token that is new every launch. It waits for `/healthz`, then opens the window on the
  sign-in link, so there is no login screen.
- The server exits when the shell exits, even after a crash: it watches the pipe on its stdin.
- The window uses the system webview: WebKit on macOS and Linux, WebView2 on Windows.
- Data lives in the OS app-data folder (`~/Library/Application Support/app.dbober.desktop` on macOS,
  `%APPDATA%\app.dbober.desktop` on Windows, `~/.local/share/app.dbober.desktop` on Linux). The server's log
  is in the app's log folder as `server.log`.
- Files the UI exports (CSV, backups) are saved to the Downloads folder.
- AI provider keys are added in the app under **AI models** (the key button in the top bar), and are stored
  encrypted like connection passwords.
- On launch and once a day the app checks GitHub Releases. When a newer version is published it asks, then
  downloads it, checks its signature and restarts.

## Run it locally

You need Rust (stable), Node 22 and pnpm, and on Linux the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/#linux).

```sh
pnpm install
cd apps/desktop
pnpm prepare-sidecar   # builds the web UI, bundles the server, downloads Node for this machine
pnpm tauri dev         # or: pnpm tauri build --no-sign --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The updater only runs in release builds.

## Releasing

The `Desktop app` workflow (`.github/workflows/desktop.yml`) runs on the same `v*` tags as the Docker image.
It builds macOS (Apple Silicon and Intel, signed and notarized), Windows x64 and Linux x64, and uploads the
installers and `latest.json` to a **draft** GitHub Release. Installed apps see the update only once you
publish the draft.

1. Bump the version in `package.json`, `apps/*/package.json` and `apps/desktop/src-tauri/Cargo.toml`. The
   workflow stops if the tag and `apps/desktop/package.json` disagree.
2. Push the tag, for example `git tag v0.3.0 && git push origin v0.3.0`.
3. When the workflow is green, review the draft release and publish it.

### One-time setup

**Updater key.** Every update is signed; the app refuses updates that are not.

```sh
cd apps/desktop
pnpm tauri signer generate -w ~/.tauri/dbober.key
```

- Repository variable `TAURI_UPDATER_PUBKEY`: the public key it prints (the contents of `dbober.key.pub`).
- Repository secrets `TAURI_SIGNING_PRIVATE_KEY` (the contents of `dbober.key`) and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

Keep the private key in a password manager. If it is lost, installed apps can never update again and
everyone has to reinstall.

**Apple signing and notarization.** From a Developer ID Application certificate:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | The certificate exported as `.p12`, base64-encoded (`base64 -i cert.p12`) |
| `APPLE_CERTIFICATE_PASSWORD` | The password chosen when exporting the `.p12` |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Ivan Berezhnyk (TEAMID)` |
| `APPLE_ID` | The Apple ID email |
| `APPLE_PASSWORD` | An app-specific password for that Apple ID |
| `APPLE_TEAM_ID` | The team ID |

**Windows signing** is not set up yet. Unsigned installers work, but SmartScreen warns until the app has
built a reputation. Adding Azure Trusted Signing later needs no change to the app.

## Platforms

| Platform | Installers | Updates itself |
| --- | --- | --- |
| macOS 11+ (Apple Silicon, Intel) | `.dmg` | Yes |
| Windows 10+ x64 | `-setup.exe`, `.msi` | Yes |
| Linux x64 | `.AppImage`, `.deb`, `.rpm` | AppImage only; `.deb`/`.rpm` update by installing the new package |

The app identifier `app.dbober.desktop` must never change: updates and the data folder depend on it.
