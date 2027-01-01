# Desktop releases on GitHub

Run **Release Offlook** (`workflow_dispatch`) from `main`. Enter a three-part version (`X.Y.Z`), a positive build number higher than the live build(s), and choose `platforms` (`both`, `windows-x64`, or `macos-arm64`). Leave `publish_release` off for a rehearsal. Pull requests automatically run an unsigned dry-run rehearsal without accessing the `release` environment.

## Configuration

Restrict the GitHub environment `release` to `main`.

- Set release environment variables `OFFLOOK_GOOGLE_CLIENT_ID` and `OFFLOOK_MICROSOFT_CLIENT_ID`, and the matching Google **Desktop app** secret `OFFLOOK_GOOGLE_CLIENT_SECRET`. Only production jobs populate the desktop defaults in their disposable checkout. The installed application contains these public-client values. Never use server credentials. Keep the committed defaults empty. The callback is `http://127.0.0.1:<dynamic-port>/callback`. Configure Microsoft as a public desktop client with the loopback redirect `http://127.0.0.1/callback`. Google requires verification of the restricted Gmail scope before general availability.
- Set `OFFLOOK_UPDATE_PUBLIC_KEY` to the base64 Ed25519 public key and secret `OFFLOOK_UPDATE_SIGNING_KEY` to its base64 32-byte seed. For rotation, ship `OFFLOOK_UPDATE_NEXT_PUBLIC_KEY` first and allow clients to adopt it before changing signers.
- The feed defaults to `https://github.com/AFK-surf/offlook/releases/latest/download`. Only override `OFFLOOK_PUBLIC_RELEASE_BASE_URL` for an HTTPS endpoint serving the same flat asset names.
- Set `CERTUM_SIMPLYSIGN_USER` and `CERTUM_SIMPLYSIGN_TOTP_SECRET` for Authenticode. An optional `OFFLOOK_WIN_SIGN_PUBLISHER` overrides the expected certificate common name.
- For Developer ID use `MAC_DEVELOPER_P12_B64`, `MAC_DEVELOPER_P12_PASSWORD`, `MAC_SIGNING_SHA1` and the existing notarization key (`ASC_PRIVATE_KEY_B64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`). The legacy split keychain is also supported.

## Installers & Publication

Publishing requires platform signatures (and macOS notarization when `macos-arm64` is selected). Only the publish job has repository write permission and uses the built-in GitHub token. Before creating a draft, the job validates every selected installer and update archive against expected metadata and keys, rejects existing releases or drafts across all pages, verifies tag commits, and checks live manifests for strictly increasing build numbers.

The job creates a draft for the build commit and uploads the selected platform assets in order:

1. User-facing installers: `Offlook-<version>-macos-arm64.dmg` (UDZO disk image with `Offlook.app` and `/Applications` symlink), `Offlook-Setup-<version>-windows-x64.exe` (per-user NSIS installer to `%LOCALAPPDATA%\Programs\Offlook`, isolated from `%LOCALAPPDATA%\Offlook` user mail data), and `Offlook-<version>-windows-x64.msix` (signed direct-install MSIX package exposing `offlook-cli.exe` via `AppExecutionAlias` and omitting `offlook-updater.exe` / `resources/build.json`).
2. Auto-updater archives and checksums: `Offlook-<version>-macos-arm64.zip`, `Offlook-<version>-windows-x64-build<NN>.zip` (Invar reads the trial build number from the ZIP basename), and `SHA256SUMS.txt` covering all installers, `Offlook.appinstaller`, and update archives.
3. Signed manifests and App Installer feed: `latest-macos-arm64.json`, `latest-windows-x64.json`, and `Offlook.appinstaller` (pointing `MainPackage` at the immutable tag URL `/releases/download/v<version>/Offlook-<version>-windows-x64.msix`). Each JSON manifest continues to reference its platform `.zip` archive. For single-platform releases, if the unselected platform already has a live release history, its latest Ed25519-verified manifest and `.zip` archive (plus `Offlook.appinstaller` on macOS-only releases) are automatically carried forward so `/releases/latest` never 404s.

One final edit publishes the draft as latest. On failure the job attempts to remove the unpublished draft and keeps any existing Git tag or live release intact.

## Rehearsals

Every rehearsal (manual `publish_release: false` or PR dry-run) uses a fresh disposable test key and `https://offlook.invalid`, even when production credentials are configured. Only Actions artifacts are uploaded. Never distribute rehearsal packages.

Local builds normally disable updates. To rehearse, export `PUBLISH=false`, `OFFLOOK_PLATFORMS=both` (or `macos-arm64` / `windows-x64`), and a fresh `OFFLOOK_TEST_NONCE` from `openssl rand -hex 32`. Run `node scripts/release/configure-build.mjs` with `GITHUB_ENV` pointing to an empty temporary file and export its values before building. Place the built files under `out/archives` (`macos-arm64.zip`, `macos-arm64.dmg`, `windows-x64.zip`, `windows-x64-setup.exe`, `windows-x64.msix`), then run `node scripts/release/publish-release.mjs --dry-run`.
