# Desktop releases

Run **Release Offlook** from main. Enter a three-part version and a positive build number greater than both live builds. A vX.Y.Z tag publishes immediately using 200 plus the workflow run number. After a manual release with a larger build, use manual publishing until the counter catches up.

Keep the GitHub environment named `release` restricted to main and v* tags. Configure these values there.

- Set `OFFLOOK_PUBLIC_RELEASE_BASE_URL` to the public HTTPS bucket root, `OFFLOOK_UPDATE_PUBLIC_KEY` to the base64 Ed25519 public key and secret `OFFLOOK_UPDATE_SIGNING_KEY` to its base64 32-byte seed. For rotation, ship `OFFLOOK_UPDATE_NEXT_PUBLIC_KEY` first and allow existing clients to adopt it before changing signers.
- Set secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` for object reads and writes. The bucket defaults to `offlook-releases`. Override with `OFFLOOK_RELEASES_BUCKET`.
- Set `CERTUM_SIMPLYSIGN_USER` and `CERTUM_SIMPLYSIGN_TOTP_SECRET` for Authenticode. An optional `OFFLOOK_WIN_SIGN_PUBLISHER` overrides the expected certificate common name.
- For Developer ID use `MAC_DEVELOPER_P12_B64`, `MAC_DEVELOPER_P12_PASSWORD`, `MAC_SIGNING_SHA1` and the existing notarization key (`ASC_PRIVATE_KEY_B64`, `ASC_KEY_ID`, `ASC_ISSUER_ID`). The legacy split keychain is also supported.

By default the run signs Windows, allows ad hoc macOS builds when credentials are absent and uploads only dry-run artifacts to Actions. Missing update configuration selects disposable test keys and an unreachable feed. Never distribute rehearsal builds. Publishing requires both platform signatures, notarization and production credentials.

The workflow is the single writer. It checks existing objects directly on R2 before writing. Both ZIPs and the Windows copy ending in -buildNN.zip (required by the host) precede either latest feed. Each feed changes in one object write. R2 does not switch two keys transactionally. After a partial upload, use a new version and higher build.

Local packages default to version 0.2.0, build 200 and updates disabled. Set `OFFLOOK_VERSION`, `OFFLOOK_BUILD_NUMBER`, `OFFLOOK_FEED_BASE` and the public keys before building. With both platform ZIPs under `out/archives` named macos-arm64.zip and windows-x64.zip, run `node scripts/release/publish-r2-release.mjs --dry-run` to verify metadata and generate signed manifests locally.
