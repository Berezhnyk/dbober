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
- The key that encrypts saved passwords and AI keys lives in the OS keychain (Keychain on macOS, Credential
  Manager on Windows, the Secret Service, e.g. GNOME Keyring or KWallet, on Linux), under
  `app.dbober.desktop` / `connection-encryption-key`. The shell hands it to the server over stdin, so a copy
  of the data folder alone can't decrypt anything. Installs from 0.3.0 move their `secret.key` file into
  the keychain on first launch and delete it. On Linux without a Secret Service the file stays and is used
  as before. If the key is in the keychain but the keychain can't be read (locked), the app says so and
  stops rather than making a new key. Backups made with **Backup** carry their own passphrase, so they
  restore on any machine.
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
It builds macOS (Apple Silicon and Intel, signed and notarized), Windows x64, Linux x64 and an Arch Linux
package, and uploads the installers and `latest.json` to a **draft** GitHub Release. Installed apps see the update only once you
publish the draft.

The `Version` workflow (`.github/workflows/version.yml`) raises the patch version after every merge into
`main`, in every file that carries it, and gives the changelog's `Unreleased` section that version. For a new
minor or major version, run `node apps/desktop/scripts/bump-version.mjs minor` (or `major`) in the pull
request; the workflow then leaves the version alone.

1. Wait for the `Version` workflow to finish on `main`, then pull.
2. Tag that commit with the version it has, for example `git tag v0.4.3 && git push origin v0.4.3`. The
   workflow stops if the tag and `apps/desktop/package.json` disagree.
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

**Windows signing** (optional) uses [Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/quickstart)
(formerly Trusted Signing). Without it Windows builds are unsigned: they work, but SmartScreen warns.
The workflow signs as soon as the variables below are set; nothing else changes.

1. An Azure subscription (pay-as-you-go is fine). Under **Subscriptions → Resource providers**, register
   `Microsoft.CodeSigning`.
2. Create an **Artifact Signing account** (Basic SKU) in a resource group, in a region near you, e.g. West
   Europe. Note its name and its **Account URI** on the Overview page, e.g. `https://weu.codesigning.azure.net`.
3. On the account, **Access control (IAM)**: give yourself **Artifact Signing Identity Verifier**.
4. **Identity validations → New identity → Public.** Public Trust is open to organizations in the EU (and
   other listed countries), but to individual developers only in the US and Canada, so this needs an
   organization: legal name, business ID, an email on the organization's own domain. Validation takes
   1–30 business days.
5. When it shows **Completed**: **Certificate profiles → Create → Public Trust**, pick the validation. Note
   the profile name.
6. **Microsoft Entra ID → App registrations → New registration** (e.g. `dbober-signing`), then
   **Certificates & secrets → New client secret**. Note the Application (client) ID, Directory (tenant) ID
   and the secret's value.
7. On the signing account, **Access control (IAM) → Add role assignment → Artifact Signing Certificate
   Profile Signer** → the app registration.
8. In GitHub, **Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `ARTIFACT_SIGNING_ENDPOINT` | The Account URI, e.g. `https://weu.codesigning.azure.net` |
| Variable | `ARTIFACT_SIGNING_ACCOUNT` | The signing account's name |
| Variable | `ARTIFACT_SIGNING_PROFILE` | The certificate profile's name |
| Secret | `AZURE_CLIENT_ID` | The app registration's Application (client) ID |
| Secret | `AZURE_TENANT_ID` | The Directory (tenant) ID |
| Secret | `AZURE_CLIENT_SECRET` | The client secret's value (it expires: renew it before then) |

Release builds then install [`artifact-signing-cli`](https://github.com/levminer/trusted-signing-cli) and
Tauri runs it on the app and the installers. Check a release with **Properties → Digital Signatures** on the
`-setup.exe`.

**AUR** (optional). The `AUR` workflow (`.github/workflows/aur.yml`) pushes the PKGBUILD from each published
release to the AUR package `dbober-bin`. The AUR downloads the `.deb` from GitHub Releases, so the repository
must be public.

1. Create an account on [aur.archlinux.org](https://aur.archlinux.org/register) and add an SSH public key to
   it (**My Account → SSH Public Key**), from `ssh-keygen -t ed25519 -f aur -N ""`.
2. Repository secret `AUR_SSH_PRIVATE_KEY`: the contents of the private key file `aur`.

The first push creates the package, with your account as its maintainer. Without the secret the workflow
skips; the `.pkg.tar.zst` is still on every release. To publish an existing release, run the workflow by
hand with its tag.

## Platforms

| Platform | Installers | Updates itself |
| --- | --- | --- |
| macOS 11+ (Apple Silicon, Intel) | `.dmg` | Yes |
| Windows 10+ x64 | `-setup.exe`, `.msi` | Yes |
| Linux x64 | `.AppImage`, `.deb`, `.rpm` | AppImage only; `.deb`/`.rpm` update by installing the new package |
| Arch Linux x64 | `.pkg.tar.zst`, AUR `dbober-bin` | No: pacman (or an AUR helper) updates it |

On Arch Linux, install the package from the release with `sudo pacman -U dbober-bin-<version>-1-x86_64.pkg.tar.zst`,
or from the AUR with `yay -S dbober-bin`. It is the `.deb` repackaged (`packaging/arch/PKGBUILD`), with the
bundled Node.js moved from `/usr/bin/node` to `/usr/lib/DBober/node`, so it installs next to the `nodejs`
package. It adds the file `/usr/lib/DBober/package-manager`, which turns the app's own updater off. To build
it yourself on Arch: `packaging/arch/build.sh DBober_<version>_amd64.deb out`.

The app identifier `app.dbober.desktop` must never change: updates and the data folder depend on it.
