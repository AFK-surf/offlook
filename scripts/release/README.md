# Desktop releases on GitHub

Run **Release Offlook** from main. Enter a three-part version and a positive build number higher than both live builds. Leave `publish_release` off for a rehearsal. A push of a `vX.Y.Z` tag publishes a commit from main history using 200 plus the workflow run number. If a previous manual build is higher, continue using manual publishing until the counter catches up.

## Configuration

Restrict the GitHub environment `release` to main and `v*` tags.

- Set `OFFLOOK_UPDATE_PUBLIC_KEY` to the base64 Ed25519 public key and secret `OFFLOOK_UPDATE_SIGNING_KEY` to its base64 32-byte seed. For rotation, ship `OFFLOOK_UPDATE_NEXT_PUBLIC_KEY` first and allow clients to adopt it before changing signers.
- The feed defaults to `https://github.com/AFK-surf/offlook/releases/latest/download`. Only override `OFFLOOK_PUBLIC_RELEASE_BASE_URL` for an HTTPS endpoint serving the same flat asset names.
- Set `CERTUM_SIMPLYSIGN_USER` and `CERTUM_SIMPLYSIGN_TOTP_SECRET` for Authenticode. An optional `OFFLOOK_WIN_SIGN_PUBLISHER` overrides the expected certificate common name.
- For Developer ID use `MAC_DEVELOPER_P12_B64`, `MAC_DEVELOPER_P12_PASSWORD`, `MAC_SIGNING_SHA1` and the existing notarization key (`ASC_PRIVATE_KEY_B64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`). The legacy split keychain is also supported.

## Publication

Publishing requires both platform signatures and macOS notarization. Only the publish job has repository write permission. It uses the built-in GitHub token. The job checks both ZIPs against their expected metadata and keys, rejects existing releases and checks both available manifests on the latest stable release for increasing build numbers.

The job creates a draft for the build commit and uploads the following assets in order.

1. `Offlook-<version>-macos-arm64.zip`, `Offlook-<version>-windows-x64-build<NN>.zip` and `SHA256SUMS.txt`. The Windows host reads the trial build number from the ZIP name.
2. `latest-macos-arm64.json` and `latest-windows-x64.json`. Each signed manifest names the ZIP beside it.

One final edit publishes the draft as latest. On failure the job attempts to remove the unpublished draft and keeps the Git tag. A remaining same-tag draft blocks retries until reviewed and discarded. Never publish it manually or replace a published asset.

## Rehearsals

By default the workflow signs Windows and allows ad hoc macOS builds when credentials are absent. Every rehearsal uses a fresh test key and `https://offlook.invalid`, even with production credentials configured. Only Actions artifacts are uploaded. Never distribute rehearsal packages.

Local builds normally disable updates. To rehearse, export `PUBLISH=false` and a fresh `OFFLOOK_TEST_NONCE` from `openssl rand -hex 32` for both builds and the dry run. Run `node scripts/release/configure-build.mjs` with `GITHUB_ENV` pointing to an empty temporary file and export its values before building. Place the two ZIPs under `out/archives` as `macos-arm64.zip` and `windows-x64.zip`. Run `node scripts/release/publish-release.mjs --dry-run` to check the archives and generate the signed manifests locally.
